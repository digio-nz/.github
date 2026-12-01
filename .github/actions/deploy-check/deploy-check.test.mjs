// Offline fixtures only: a fake Vercel API and a local HTTP server in place of the deployed host.
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";

import { deployCheck, startProxy, verifyHost } from "./deploy-check.mjs";

const SHA = "a".repeat(40);
const SECRET = "bypass-0123456789abcdef";
const HOST = "full-abc123-digio.vercel.app";
const CONFIG = { team: "team_shared", project: "prj_full" };
const ENV = {
  PATH: process.env.PATH,
  VERCEL_ORG_ID: "team_shared",
  VERCEL_PROJECT_ID: "prj_full",
  EXPECTED_COMMIT: SHA,
  VERCEL_TOKEN: "vercel-token",
  VERCEL_AUTOMATION_BYPASS_SECRET: SECRET,
  DEPLOYMENT_ID: "dpl_abc",
};

// The deployed host. Each request is recorded with its headers.
const site = { requests: [], commit: SHA, echo: false };
let server;
let upstream;
before(async () => {
  server = createServer((req, res) => {
    site.requests.push({ path: req.url, method: req.method, headers: req.headers });
    const headers = { server: "Vercel", "x-vercel-id": "syd1::abc", "content-type": "application/json" };
    if (req.url === "/api/healthz") {
      res.writeHead(200, headers);
      res.end(JSON.stringify({ ok: true, build: { commit: site.commit }, echo: site.echo ? req.headers["x-vercel-protection-bypass"] : undefined }));
      return;
    }
    res.writeHead(307, { ...headers, location: "https://digio.nz/login?returnTo=%2F", "x-echo": site.echo ? String(req.headers["x-vercel-protection-bypass"]) : "" });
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
    const answer = answers[host] ?? { status: 200, data: { id: "dpl_abc", projectId: "prj_full", url: HOST, target: "production" } };
    assert.ok(answer.status === 200 || accept.includes(answer.status));
    return answer;
  };
  return { api, calls };
}

const check = (env = {}, host = HOST, vercel = fakeVercel(), extra = {}) =>
  deployCheck({ env: { ...ENV, ...env }, host, api: vercel.api, upstream, log: () => {}, wait: async () => {}, ...extra });

describe("host check", () => {
  it("accepts a host that the Vercel API names as a deployment of the project", async () => {
    assert.deepEqual(await verifyHost(fakeVercel().api, CONFIG, HOST), { id: "dpl_abc", target: "production", readyState: undefined });
  });

  it("accepts a *.vercel.app alias of the deployment", async () => {
    const alias = "full-git-main-digio.vercel.app";
    const vercel = fakeVercel({ [alias]: { status: 200, data: { id: "dpl_abc", projectId: "prj_full", url: HOST, alias: [alias] } } });
    assert.equal((await verifyHost(vercel.api, CONFIG, alias)).id, "dpl_abc");
  });

  it("refuses a custom domain without asking the API", async () => {
    const vercel = fakeVercel();
    await assert.rejects(verifyHost(vercel.api, CONFIG, "full.example.nz"), /never sent to a custom domain/);
    assert.deepEqual(vercel.calls, []);
  });

  it("refuses a host of another project, an unknown host and a host that the deployment does not carry", async () => {
    const other = "other-abc-digio.vercel.app";
    const vercel = fakeVercel({
      [other]: { status: 200, data: { id: "dpl_x", projectId: "prj_other", url: other } },
      "gone-digio.vercel.app": { status: 404, data: null },
      "alias-digio.vercel.app": { status: 200, data: { id: "dpl_abc", projectId: "prj_full", url: HOST, alias: [] } },
    });
    await assert.rejects(verifyHost(vercel.api, CONFIG, other), /does not name other-abc-digio.vercel.app.*prj_other.*not sent/);
    await assert.rejects(verifyHost(vercel.api, CONFIG, "gone-digio.vercel.app"), /HTTP 404/);
    await assert.rejects(verifyHost(vercel.api, CONFIG, "alias-digio.vercel.app"), /does not name/);
  });
});

describe("deployment check", () => {
  it("checks a staged deployment through the proxy, which alone sends the bypass secret", async () => {
    assert.deepEqual(await check(), { host: HOST, attempts: 1 });
    assert.ok(site.requests.length >= 2);
    for (const request of site.requests) {
      assert.equal(request.headers["x-vercel-protection-bypass"], SECRET);
      assert.equal(request.headers.host, HOST);
    }
  });

  it("sends nothing to a host that the Vercel API does not name, and names the host", async () => {
    const vercel = fakeVercel({ [HOST]: { status: 200, data: { id: "dpl_x", projectId: "prj_other", url: HOST } } });
    await assert.rejects(check({}, HOST, vercel), new RegExp(`does not name ${HOST}`));
    assert.deepEqual(site.requests, []);
  });

  it("refuses a host that is another deployment than the one the release promotes", async () => {
    await assert.rejects(check({ DEPLOYMENT_ID: "dpl_other" }), /is deployment dpl_abc, not dpl_other/);
    assert.deepEqual(site.requests, []);
    assert.deepEqual(await check({ DEPLOYMENT_ID: "dpl_abc" }), { host: HOST, attempts: 1 });
  });

  it("refuses a bypass secret for a custom domain, and sends no request", async () => {
    await assert.rejects(check({}, "full.example.nz"), (error) => error.exitCode === 2 && /custom domain/.test(error.message));
    assert.deepEqual(site.requests, []);
  });

  it("checks a custom domain with no bypass header and no API call", async () => {
    const vercel = fakeVercel();
    await check({ VERCEL_AUTOMATION_BYPASS_SECRET: "", VERCEL_TOKEN: "" }, "full.example.nz", vercel);
    assert.deepEqual(vercel.calls, []);
    assert.ok(site.requests.length >= 2);
    for (const request of site.requests) assert.equal(request.headers["x-vercel-protection-bypass"], undefined);
  });

  it("refuses a deployment host without a token or a secret", async () => {
    await assert.rejects(check({ VERCEL_TOKEN: "" }), (error) => error.exitCode === 2);
    await assert.rejects(check({ VERCEL_AUTOMATION_BYPASS_SECRET: "" }), (error) => error.exitCode === 2);
    await assert.rejects(check({ DEPLOYMENT_ID: "" }), (error) => error.exitCode === 2 && /needs DEPLOYMENT_ID/.test(error.message));
    assert.deepEqual(site.requests, []);
  });

  it("fails when the host serves another commit, after each attempt", async () => {
    site.commit = "b".repeat(40);
    const lines = [];
    await assert.rejects(check({ ATTEMPTS: "3" }, HOST, fakeVercel(), { log: (line) => lines.push(line) }), /after 3 attempts/);
    assert.equal(lines.filter((line) => line.startsWith(`FAIL build commit`)).length, 3);
  });

  it("masks the secret when a response carries it", async () => {
    site.echo = true;
    const lines = [];
    await check({}, HOST, fakeVercel(), { log: (line) => lines.push(line) });
    const proxy = await startProxy({ host: HOST, secret: SECRET, upstream });
    const response = await fetch(`${proxy.origin}/api/healthz`);
    const root = await fetch(`${proxy.origin}/`, { redirect: "manual" });
    await proxy.close();
    assert.match(await response.text(), /<bypass secret>/);
    assert.equal(root.headers.get("x-echo"), "<bypass secret>");
    assert.ok(!lines.join("\n").includes(SECRET));
  });

  it("replaces a bypass header that a caller sends, and forwards only a path", async () => {
    const proxy = await startProxy({ host: "full.example.nz", secret: "", upstream });
    await fetch(`${proxy.origin}/x`, { headers: { "x-vercel-protection-bypass": "from-caller" }, redirect: "manual" });
    const absolute = await new Promise((done) =>
      httpRequest({ host: "127.0.0.1", port: new URL(proxy.origin).port, path: "http://elsewhere.example/", method: "GET" }, (res) => {
        res.resume();
        done(res.statusCode);
      }).end(),
    );
    await proxy.close();
    assert.equal(absolute, 400);
    assert.deepEqual(site.requests.map((r) => [r.path, r.headers["x-vercel-protection-bypass"]]), [["/x", undefined]]);
  });

  it("runs the product check against the proxy origin, without any secret in its environment", async () => {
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
    await check({ PRODUCT_CHECK: script, OP_SERVICE_ACCOUNT_TOKEN: "op" });
    const productEnv = readFileSync(join(dir, "env"), "utf8");
    for (const name of ["VERCEL_TOKEN", "VERCEL_AUTOMATION_BYPASS_SECRET", "OP_SERVICE_ACCOUNT_TOKEN"]) assert.doesNotMatch(productEnv, new RegExp(`^${name}=`, "m"));
    assert.ok(!productEnv.includes(SECRET));
    const reached = site.requests.find((r) => r.path === "/api/auth/session");
    assert.equal(reached.headers.cookie, "__session=junk");
    assert.equal(reached.headers["x-vercel-protection-bypass"], SECRET);
  });

  it("fails when the product check fails or cannot start", async () => {
    const dir = mkdtempSync(join(tmpdir(), "deploy-check-"));
    const script = join(dir, "fails.sh");
    writeFileSync(script, "#!/usr/bin/env bash\nexit 4\n");
    chmodSync(script, 0o755);
    const lines = [];
    await assert.rejects(check({ PRODUCT_CHECK: script }, HOST, fakeVercel(), { log: (l) => lines.push(l) }), /failed the deployment check/);
    assert.ok(lines.some((l) => /^FAIL product check .*exited 4/.test(l)));
    await assert.rejects(check({ PRODUCT_CHECK: join(dir, "absent.sh") }), /failed the deployment check/);
  });
});
