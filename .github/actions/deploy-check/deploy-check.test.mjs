// Offline fixtures only: a fake Vercel API, a fake GitHub OIDC endpoint and a local HTTP server in place of the deployed host.
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";

import { OIDC_HEADER, deployCheck, oidcTokens, startProxy, verifyDeployment } from "./deploy-check.mjs";

const SHA = "a".repeat(40);
const HOST = "full-abc123-digio.vercel.app";
const AUDIENCE = "vercel-trusted-sources-full";
const CONFIG = { team: "team_shared", project: "prj_full", deploymentId: "dpl_abc", expected: SHA };
const ENV = {
  PATH: process.env.PATH,
  VERCEL_ORG_ID: "team_shared",
  VERCEL_PROJECT_ID: "prj_full",
  EXPECTED_COMMIT: SHA,
  VERCEL_TOKEN: "vercel-token",
  DEPLOYMENT_ID: "dpl_abc",
  OIDC_AUDIENCE: AUDIENCE,
  ACTIONS_ID_TOKEN_REQUEST_URL: "https://token.actions.example/request?api-version=2.0",
  ACTIONS_ID_TOKEN_REQUEST_TOKEN: "request-bearer",
};
const STAGED = { id: "dpl_abc", projectId: "prj_full", url: HOST, target: "production", gitSource: { sha: SHA }, meta: { githubCommitSha: SHA } };

const jwt = (n, exp = Math.floor(Date.now() / 1000) + 300) =>
  [{ alg: "none" }, { exp, n }, "sig"].map((part) => Buffer.from(typeof part === "string" ? part : JSON.stringify(part)).toString("base64url")).join(".");

// The deployed host. Each request is recorded with its headers.
const site = { requests: [], commit: SHA, echo: false };
let server;
let upstream;
before(async () => {
  server = createServer((req, res) => {
    site.requests.push({ path: req.url, method: req.method, headers: req.headers });
    const headers = { server: "Vercel", "x-vercel-id": "syd1::abc", "content-type": "application/json" };
    const echo = site.echo ? String(req.headers[OIDC_HEADER]) : "";
    if (req.url === "/api/healthz") {
      res.writeHead(200, headers);
      res.end(JSON.stringify({ ok: true, build: { commit: site.commit }, echo }));
      return;
    }
    res.writeHead(307, { ...headers, location: "https://digio.nz/login?returnTo=%2F", "x-echo": echo });
    res.end();
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  upstream = { request: httpRequest, port: server.address().port, address: "127.0.0.1" };
});
after(() => server.close());
beforeEach(() => {
  site.requests = [];
  site.commit = SHA;
  site.echo = false;
});

function fakeVercel(answers = {}) {
  const calls = [];
  const api = async (path, { accept = [] } = {}) => {
    calls.push(path);
    const host = path.match(/^\/v13\/deployments\/([^?]+)/)?.[1];
    const answer = structuredClone(answers[host] ?? { status: 200, data: STAGED });
    if (answer.data && new URLSearchParams(path.split("?")[1]).get("withGitRepoInfo") !== "true") delete answer.data.gitSource;
    assert.ok(answer.status === 200 || accept.includes(answer.status));
    return answer;
  };
  return { api, calls };
}

function fakeOidc({ status = 200, values = [jwt(1)] } = {}) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url: String(url), authorization: init.headers.Authorization });
    const value = values[Math.min(calls.length, values.length) - 1];
    return new Response(JSON.stringify({ value }), { status });
  };
  return { fetchImpl, calls, values };
}

const run = (env = {}, host = HOST, { vercel = fakeVercel(), oidc = fakeOidc(), ...extra } = {}) => {
  const lines = [];
  const masked = [];
  const result = deployCheck({
    env: { ...ENV, ...env },
    host,
    api: vercel.api,
    oidcFetch: oidc.fetchImpl,
    upstream,
    log: (line) => lines.push(line),
    mask: (value) => masked.push(value),
    wait: async () => {},
    ...extra,
  });
  return { result, lines, masked, vercel, oidc };
};

describe("deployment check", () => {
  it("accepts a host that the Vercel API names as the approved deployment", async () => {
    assert.deepEqual(await verifyDeployment(fakeVercel().api, CONFIG, HOST), { id: "dpl_abc", target: "production" });
  });

  it("refuses an alias, which can move to another deployment, and a host that is not a deployment's own", async () => {
    const alias = "full-git-main-digio.vercel.app";
    const vercel = fakeVercel({ [alias]: { status: 200, data: { ...STAGED, alias: [alias] } } });
    await assert.rejects(verifyDeployment(vercel.api, CONFIG, alias), /not the deployment's own URL/);
    await assert.rejects(run({}, "a.b.vercel.app").result, (error) => error.exitCode === 2 && /not a deployment's own/.test(error.message));
  });

  for (const [what, data, named] of [
    ["another project", { projectId: "prj_other" }, /project prj_other, not prj_full/],
    ["another commit", { gitSource: { sha: "b".repeat(40) } }, new RegExp(`commit ${"b".repeat(40)}, ${SHA}, not ${SHA}`)],
    ["a commit that the API does not report", { gitSource: undefined, meta: {} }, /commit <none>, not/],
    ["a Git commit that differs from the reported one", { meta: {}, gitSource: { sha: "b".repeat(40) } }, /commit b{40}, not/],
    ["a Preview target", { target: null }, /target preview, not production/],
    ["another deployment", { id: "dpl_other" }, /deployment dpl_other, not dpl_abc/],
    ["a host that is not the deployment's own URL", { url: "full-zzz-digio.vercel.app", alias: [HOST] }, /not the deployment's own URL/],
  ])
    it(`refuses ${what}, names it, and sends nothing`, async () => {
      const vercel = fakeVercel({ [HOST]: { status: 200, data: { ...STAGED, ...data } } });
      const { result, oidc } = run({}, HOST, { vercel });
      await assert.rejects(result, (error) => error.exitCode === 1 && named.test(error.message) && /nothing was sent/.test(error.message));
      assert.deepEqual(oidc.calls, []);
      assert.deepEqual(site.requests, []);
    });

  it("refuses a host that the Vercel API does not know", async () => {
    const vercel = fakeVercel({ [HOST]: { status: 404, data: null } });
    const { result, oidc } = run({}, HOST, { vercel });
    await assert.rejects(result, /names no deployment at .*HTTP 404/);
    assert.deepEqual(oidc.calls, []);
    assert.deepEqual(site.requests, []);
  });

  it("refuses a custom domain in the deployment verification without asking the API", async () => {
    const vercel = fakeVercel();
    await assert.rejects(verifyDeployment(vercel.api, CONFIG, "full.example.nz"), /no token is sent to a custom domain/);
    assert.deepEqual(vercel.calls, []);
  });

  it("sends the OIDC token, for the audience, on each request to the approved deployment, after the match", async () => {
    const { result, lines, masked, vercel, oidc } = run();
    assert.deepEqual(await result, { host: HOST, attempts: 1 });
    assert.equal(vercel.calls.length, 1);
    assert.equal(oidc.calls.length, 1);
    assert.equal(new URL(oidc.calls[0].url).searchParams.get("audience"), AUDIENCE);
    assert.equal(oidc.calls[0].authorization, "Bearer request-bearer");
    assert.deepEqual(masked, oidc.values);
    assert.ok(site.requests.length >= 2);
    for (const request of site.requests) {
      assert.equal(request.headers[OIDC_HEADER], oidc.values[0]);
      assert.equal(request.headers["x-vercel-protection-bypass"], undefined);
      assert.equal(request.headers.host, HOST);
    }
    assert.ok(!lines.join("\n").includes(oidc.values[0]));
  });

  it("never sends a bypass header, even when the step's environment or a caller holds one", async () => {
    const { result } = run({ VERCEL_AUTOMATION_BYPASS_SECRET: "bypass-value" });
    await result;
    const proxy = await startProxy({ host: HOST, token: oidcTokens({ env: ENV, audience: AUDIENCE, fetchImpl: fakeOidc().fetchImpl, mask: () => {} }), upstream });
    await fetch(`${proxy.origin}/x`, {
      headers: { "x-vercel-protection-bypass": "from-caller", "x-vercel-set-bypass-cookie": "true", [OIDC_HEADER]: "from-caller" },
      redirect: "manual",
    });
    await proxy.close();
    assert.ok(site.requests.length >= 3);
    for (const request of site.requests) {
      assert.equal(request.headers["x-vercel-protection-bypass"], undefined);
      assert.equal(request.headers["x-vercel-set-bypass-cookie"], undefined);
      assert.notEqual(request.headers[OIDC_HEADER], "from-caller");
    }
  });

  it("checks a custom domain with no token, no OIDC request and no API call", async () => {
    const { result, vercel, oidc } = run({ VERCEL_TOKEN: "" }, "full.example.nz");
    await result;
    assert.deepEqual(vercel.calls, []);
    assert.deepEqual(oidc.calls, []);
    assert.ok(site.requests.length >= 2);
    for (const request of site.requests) {
      assert.equal(request.headers[OIDC_HEADER], undefined);
      assert.equal(request.headers["x-vercel-protection-bypass"], undefined);
    }
  });

  it("refuses a deployment host without the Vercel token, the deployment, the audience or the id-token permission", async () => {
    for (const [env, named] of [
      [{ VERCEL_TOKEN: "" }, /needs VERCEL_TOKEN/],
      [{ DEPLOYMENT_ID: "" }, /needs DEPLOYMENT_ID/],
      [{ OIDC_AUDIENCE: "" }, /needs OIDC_AUDIENCE/],
      [{ OIDC_AUDIENCE: "two words" }, /OIDC_AUDIENCE must be/],
      [{ ACTIONS_ID_TOKEN_REQUEST_TOKEN: undefined }, /id-token: write/],
      [{ ACTIONS_ID_TOKEN_REQUEST_URL: "http://token.actions.example/request" }, /must be an https URL/],
    ]) {
      const { result, vercel, oidc } = run(env);
      await assert.rejects(result, (error) => error.exitCode === 2 && named.test(error.message));
      assert.deepEqual(vercel.calls, []);
      assert.deepEqual(oidc.calls, []);
    }
    assert.deepEqual(site.requests, []);
  });

  it("stops before the first request and before the product check when GitHub gives no token", async () => {
    const dir = mkdtempSync(join(tmpdir(), "deploy-check-"));
    const script = join(dir, "product-check.sh");
    writeFileSync(script, `#!/usr/bin/env bash\ntouch "${dir}/ran"\n`);
    chmodSync(script, 0o755);
    for (const oidc of [fakeOidc({ status: 500 }), fakeOidc({ values: ["not-a-jwt"] }), fakeOidc({ values: [`${jwt(1)}\n::stop-commands::x`] })]) {
      const { result, masked } = run({ PRODUCT_CHECK: script }, HOST, { oidc });
      await assert.rejects(result, (error) => error.exitCode === 3 && /OIDC token/.test(error.message));
      assert.deepEqual(masked, []);
    }
    assert.deepEqual(site.requests, []);
    assert.ok(!existsSync(join(dir, "ran")));
  });

  it("fails with the token error when a refresh fails during the product check, even if the product check passes", async () => {
    const dir = mkdtempSync(join(tmpdir(), "deploy-check-"));
    const script = join(dir, "product-check.sh");
    writeFileSync(script, `#!/usr/bin/env bash\ncurl -s -o /dev/null "$DEPLOY_ORIGIN/late"\nexit 0\n`);
    chmodSync(script, 0o755);
    let calls = 0;
    const oidc = {
      calls: [],
      fetchImpl: async () => {
        calls += 1;
        if (calls > 1) return new Response("", { status: 503 });
        return new Response(JSON.stringify({ value: jwt(1) }), { status: 200 });
      },
    };
    // The clock jumps an hour once the shared checks have reached the host, so the product check needs a new token.
    const now = () => Date.now() + (site.requests.some((r) => r.path === "/api/healthz") ? 3600000 : 0);
    const { result } = run({ PRODUCT_CHECK: script }, HOST, { oidc, now });
    await assert.rejects(result, (error) => error.exitCode === 3 && /HTTP 503/.test(error.message));
    assert.deepEqual(site.requests.map((r) => r.path), ["/", "/api/healthz"]);
    assert.equal(calls, 2);
  });

  it("mints a new token when the current one has less than a minute left", async () => {
    const now = Math.floor(Date.now() / 1000);
    const oidc = fakeOidc({ values: [jwt(1, now + 30), jwt(2, now + 300)] });
    const tokens = oidcTokens({ env: ENV, audience: AUDIENCE, fetchImpl: oidc.fetchImpl, mask: () => {} });
    assert.equal(await tokens.get(), oidc.values[0]);
    assert.equal(await tokens.get(), oidc.values[1]);
    assert.equal(await tokens.get(), oidc.values[1]);
    assert.equal(oidc.calls.length, 2);
    assert.deepEqual([...tokens.minted], oidc.values);
  });

  it("fails when the host serves another commit, after each attempt", async () => {
    site.commit = "b".repeat(40);
    const { result, lines } = run({ ATTEMPTS: "3" });
    await assert.rejects(result, /after 3 attempts/);
    assert.equal(lines.filter((line) => line.startsWith("FAIL build commit")).length, 3);
  });

  it("names a refusal by Vercel Authentication", async () => {
    const denying = createServer((req, res) => {
      res.writeHead(401, { server: "Vercel", "x-vercel-id": "syd1::denied" });
      res.end("Authentication Required");
    });
    await new Promise((done) => denying.listen(0, "127.0.0.1", done));
    const { result, lines } = run({}, HOST, { upstream: { request: httpRequest, port: denying.address().port, address: "127.0.0.1" } });
    await assert.rejects(result, /failed the deployment check/);
    denying.close();
    assert.ok(lines.some((line) => /^FAIL healthz: HTTP 401; Vercel Authentication refused .*Trusted Sources rule/.test(line)));
  });

  it("masks the token when a response carries it", async () => {
    site.echo = true;
    const oidc = fakeOidc();
    const { result, lines } = run({}, HOST, { oidc });
    await result;
    const proxy = await startProxy({ host: HOST, token: oidcTokens({ env: ENV, audience: AUDIENCE, fetchImpl: oidc.fetchImpl, mask: () => {} }), upstream });
    const health = await fetch(`${proxy.origin}/api/healthz`);
    const root = await fetch(`${proxy.origin}/`, { redirect: "manual" });
    await proxy.close();
    assert.match(await health.text(), /<OIDC token>/);
    assert.equal(root.headers.get("x-echo"), "<OIDC token>");
    assert.ok(!lines.join("\n").includes(oidc.values[0]));
  });

  it("forwards only a path", async () => {
    const proxy = await startProxy({ host: "full.example.nz", upstream });
    const status = await new Promise((done) =>
      httpRequest({ host: "127.0.0.1", port: new URL(proxy.origin).port, path: "http://elsewhere.example/", method: "GET" }, (res) => {
        res.resume();
        done(res.statusCode);
      }).end(),
    );
    await proxy.close();
    assert.equal(status, 400);
    assert.deepEqual(site.requests, []);
  });

  it("runs the product check against the proxy origin, with no token and no way to mint one", async () => {
    const dir = mkdtempSync(join(tmpdir(), "deploy-check-"));
    const script = join(dir, "product-check.sh");
    writeFileSync(
      script,
      `#!/usr/bin/env bash
env > "${dir}/env"
curl -sS -o /dev/null -w '%{http_code}' -H 'Cookie: __session=junk' "$DEPLOY_ORIGIN/api/auth/session" > "${dir}/status"
[ "$DEPLOY_TARGET" = deployment ] && [ "$DEPLOY_HOST" = "${HOST}" ] && [ "$EXPECTED_COMMIT" = "${SHA}" ]
`,
    );
    chmodSync(script, 0o755);
    const oidc = fakeOidc();
    const { result } = run({ PRODUCT_CHECK: script, OP_SERVICE_ACCOUNT_TOKEN: "op", VERCEL_AUTOMATION_BYPASS_SECRET: "bypass-value" }, HOST, { oidc });
    await result;
    const productEnv = readFileSync(join(dir, "env"), "utf8");
    for (const name of ["VERCEL_TOKEN", "OP_SERVICE_ACCOUNT_TOKEN", "ACTIONS_ID_TOKEN_REQUEST_TOKEN", "ACTIONS_ID_TOKEN_REQUEST_URL", "VERCEL_AUTOMATION_BYPASS_SECRET"])
      assert.doesNotMatch(productEnv, new RegExp(`^${name}=`, "m"));
    assert.ok(!productEnv.includes(oidc.values[0]));
    const reached = site.requests.find((r) => r.path === "/api/auth/session");
    assert.equal(reached.headers.cookie, "__session=junk");
    assert.equal(reached.headers[OIDC_HEADER], oidc.values[0]);
  });

  it("fails when the product check fails or cannot start", async () => {
    const dir = mkdtempSync(join(tmpdir(), "deploy-check-"));
    const script = join(dir, "fails.sh");
    writeFileSync(script, "#!/usr/bin/env bash\nexit 4\n");
    chmodSync(script, 0o755);
    const failing = run({ PRODUCT_CHECK: script });
    await assert.rejects(failing.result, /failed the deployment check/);
    assert.ok(failing.lines.some((l) => /^FAIL product check .*exited 4/.test(l)));
    await assert.rejects(run({ PRODUCT_CHECK: join(dir, "absent.sh") }).result, /failed the deployment check/);
  });
});
