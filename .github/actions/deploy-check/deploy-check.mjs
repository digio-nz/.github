// Check a deployed host of a Gated product from outside.
// Only the local proxy holds the job's OIDC token, and only after the Vercel API names the host as the approved deployment. README.md owns the contract.
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { request as httpsRequest } from "node:https";
import { setTimeout as delay } from "node:timers/promises";

import { DEPLOYMENT_ID, ReleaseError, SHA, deploymentCommits, githubMask, requireThat, runMain, vercelApi, vercelConfig } from "../release-lib/common.mjs";

export const DEPLOYMENT_HOST = /^[a-z0-9-]+\.vercel\.app$/;
export const OIDC_HEADER = "x-vercel-trusted-oidc-idp-token";
const DOMAIN = /^[a-z0-9-]+(\.[a-z0-9-]+)+$/;
const JWT = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;
const AUDIENCE = /^[\x21-\x7e]{1,200}$/;
const RETRY_MS = 20000;
const PRODUCT_CHECK_MS = 300000;
const REFRESH_S = 60;
const MASK = "<OIDC token>";
const HOP = new Set(["connection", "keep-alive", "proxy-connection", "transfer-encoding", "upgrade", "te", "trailer", "content-length"]);
const NOT_FORWARDED = new Set(["host", "accept-encoding", "x-vercel-protection-bypass", "x-vercel-set-bypass-cookie", OIDC_HEADER]);
const SECRET_NAMES = ["VERCEL_TOKEN", "OP_SERVICE_ACCOUNT_TOKEN", "ACTIONS_ID_TOKEN_REQUEST_TOKEN", "ACTIONS_ID_TOKEN_REQUEST_URL", "VERCEL_AUTOMATION_BYPASS_SECRET"];

export function parseHost(host) {
  requireThat(DOMAIN.test(host ?? ""), `'${host}' is not a host name`, 2);
  requireThat(!host.endsWith(".vercel.app") || DEPLOYMENT_HOST.test(host), `${host} is not a deployment's own <name>.vercel.app host`, 2);
  return host;
}

/** The Vercel API must name the host as the approved deployment. A refusal names each field that differs, and nothing reaches the host. */
export async function verifyDeployment(api, config, host) {
  requireThat(DEPLOYMENT_HOST.test(host), `${host} is not a *.vercel.app deployment host; no token is sent to a custom domain`);
  const { status, data } = await api(`/v13/deployments/${host}?teamId=${config.team}&withGitRepoInfo=true`, { accept: [400, 403, 404] });
  requireThat(status === 200 && data, `the Vercel API names no deployment at ${host} (HTTP ${status}); nothing was sent to it`);
  const commits = deploymentCommits(data);
  const differs = [];
  if (data.projectId !== config.project) differs.push(`project ${data.projectId ?? "<none>"}, not ${config.project}`);
  if (data.url !== host) differs.push(`the host is not the deployment's own URL ${data.url ?? "<none>"}`);
  if (data.id !== config.deploymentId) differs.push(`deployment ${data.id ?? "<none>"}, not ${config.deploymentId}`);
  if (data.target !== "production") differs.push(`target ${data.target ?? "preview"}, not production`);
  if (commits.length === 0 || commits.some((sha) => sha !== config.expected))
    differs.push(`commit ${commits.join(", ") || "<none>"}, not ${config.expected}`);
  requireThat(differs.length === 0, `${host} is not the approved deployment: ${differs.join("; ")}; nothing was sent to it`);
  return { id: data.id, target: data.target };
}

function jwtExpiry(token) {
  if (typeof token !== "string" || !JWT.test(token)) return undefined;
  const parts = token.split(".");
  try {
    const exp = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8")).exp;
    return Number.isFinite(exp) ? exp : undefined;
  } catch {
    return undefined;
  }
}

/** The job's GitHub OIDC token for the audience. It mints a new token when less than a minute is left, and masks each token before use. */
export function oidcTokens({ env, audience, fetchImpl = fetch, mask, now = Date.now }) {
  const url = env.ACTIONS_ID_TOKEN_REQUEST_URL ?? "";
  const bearer = env.ACTIONS_ID_TOKEN_REQUEST_TOKEN ?? "";
  requireThat(Boolean(url && bearer), "the job cannot mint a GitHub OIDC token; give the job `permissions: id-token: write`", 2);
  let request;
  try {
    request = new URL(url);
  } catch {
    request = undefined;
  }
  requireThat(request?.protocol === "https:", "ACTIONS_ID_TOKEN_REQUEST_URL must be an https URL", 2);
  request.searchParams.set("audience", audience);
  const minted = new Set();
  let current;
  return {
    minted,
    async get() {
      if (current && current.exp - now() / 1000 > REFRESH_S) return current.value;
      let response;
      try {
        response = await fetchImpl(request, {
          headers: { Authorization: `Bearer ${bearer}`, Accept: "application/json" },
          redirect: "error",
          signal: AbortSignal.timeout(30000),
        });
      } catch {
        throw new ReleaseError("the GitHub OIDC token request failed; transport details withheld", 3);
      }
      requireThat(response.ok, `the GitHub OIDC token request failed with HTTP ${response.status}`, 3);
      let value;
      try {
        value = (await response.json())?.value;
      } catch {
        value = undefined;
      }
      const exp = jwtExpiry(value);
      requireThat(exp !== undefined, "the GitHub OIDC token response holds no token with an expiry; nothing was sent", 3);
      mask(value);
      minted.add(value);
      current = { value, exp };
      return value;
    },
  };
}

const maskTokens = (text, tokens) => [...tokens].reduce((out, token) => out.split(token).join(MASK), text);

/**
 * A local HTTP origin that forwards each request to https://<host> only, and follows no redirect.
 * With `token`, it adds the OIDC header with a token from `token.get()`, and masks each token of `token.minted` in a response.
 */
export function startProxy({ host, token, upstream = { request: httpsRequest, port: 443, address: host } }) {
  const tokens = token?.minted ?? new Set();
  const state = { failure: undefined };
  const server = createServer(async (incoming, outgoing) => {
    const refuse = (status, message) => {
      outgoing.writeHead(status, { "content-type": "text/plain" });
      outgoing.end(`deploy-check proxy: ${message}\n`);
    };
    if (!incoming.url?.startsWith("/")) return refuse(400, "only a path is forwarded");
    const headers = {};
    for (const [name, value] of Object.entries(incoming.headers)) if (!HOP.has(name) && !NOT_FORWARDED.has(name)) headers[name] = value;
    headers.host = host;
    headers["accept-encoding"] = "identity";
    if (token) {
      try {
        headers[OIDC_HEADER] = await token.get();
      } catch (error) {
        state.failure ??= error;
        return refuse(502, "no OIDC token, so nothing was sent");
      }
    }
    const forward = upstream.request(
      { host: upstream.address, servername: host, port: upstream.port, method: incoming.method, path: incoming.url, headers, timeout: 20000 },
      (response) => {
        const chunks = [];
        response.on("data", (chunk) => chunks.push(chunk));
        response.on("end", () => {
          const body = Buffer.from(maskTokens(Buffer.concat(chunks).toString("latin1"), tokens), "latin1");
          const out = {};
          for (const [name, value] of Object.entries(response.headers))
            if (!HOP.has(name)) out[name] = Array.isArray(value) ? value.map((v) => maskTokens(v, tokens)) : maskTokens(value, tokens);
          if (incoming.method !== "HEAD") out["content-length"] = body.length;
          outgoing.writeHead(response.statusCode, out);
          outgoing.end(incoming.method === "HEAD" ? undefined : body);
        });
        response.on("error", () => {
          if (!outgoing.headersSent) refuse(502, "the upstream response failed");
          else outgoing.destroy();
        });
      },
    );
    forward.on("timeout", () => forward.destroy(new Error("timeout")));
    forward.on("error", () => {
      if (!outgoing.headersSent) refuse(502, `the request to ${host} failed`);
    });
    incoming.pipe(forward);
  });
  return new Promise((resolve) =>
    server.listen(0, "127.0.0.1", () =>
      resolve({ origin: `http://127.0.0.1:${server.address().port}`, state, close: () => new Promise((done) => server.close(done)) }),
    ),
  );
}

async function sharedChecks(origin, expected, deployment) {
  const results = [];
  const check = (name, ok, detail) => results.push({ name, ok, detail });
  const get = async (path) => {
    try {
      const response = await fetch(`${origin}${path}`, { redirect: "manual", signal: AbortSignal.timeout(30000) });
      return { status: response.status, headers: response.headers, body: await response.text() };
    } catch {
      return { status: 0, headers: new Headers(), body: "" };
    }
  };
  const root = await get("/");
  const server = root.headers.get("server");
  const vercelId = root.headers.get("x-vercel-id");
  check("served by Vercel", server === "Vercel" && Boolean(vercelId), `server '${server ?? "<none>"}', x-vercel-id '${vercelId ?? "<none>"}'`);

  const health = await get("/api/healthz");
  let report;
  try {
    report = JSON.parse(health.body);
  } catch {
    report = undefined;
  }
  const denied = deployment && [401, 403].includes(health.status) ? "; Vercel Authentication refused the request, so check the Trusted Sources rule" : "";
  check("healthz", health.status === 200 && report?.ok === true, `HTTP ${health.status}${denied}, body ${health.body.slice(0, 200)}`);
  const commit = report?.build?.commit;
  check(`build commit ${expected}`, commit === expected, `serves '${commit ?? "<none>"}'`);
  return results;
}

function runProductCheck(command, env, cwd) {
  return new Promise((resolve) => {
    const child = spawn(command, [], { cwd, env, stdio: "inherit", timeout: PRODUCT_CHECK_MS });
    child.on("error", (error) => resolve(`could not start: ${error.code ?? error.message}`));
    child.on("exit", (code, signal) => resolve(code === 0 ? null : `exited ${code ?? signal}`));
  });
}

export function parseCheckEnv(env) {
  const config = {
    ...vercelConfig(env),
    expected: env.EXPECTED_COMMIT ?? "",
    productCheck: env.PRODUCT_CHECK ?? "",
    deploymentId: env.DEPLOYMENT_ID ?? "",
    audience: env.OIDC_AUDIENCE ?? "",
    attempts: Number(env.ATTEMPTS || "1"),
    token: env.VERCEL_TOKEN ?? "",
  };
  requireThat(SHA.test(config.expected), "EXPECTED_COMMIT must be the 40-character commit that the host must serve", 2);
  requireThat(config.deploymentId === "" || DEPLOYMENT_ID.test(config.deploymentId), "DEPLOYMENT_ID must be dpl_... or empty", 2);
  requireThat(config.audience === "" || AUDIENCE.test(config.audience), "OIDC_AUDIENCE must be 1 to 200 printable characters with no space", 2);
  requireThat(Number.isInteger(config.attempts) && config.attempts >= 1 && config.attempts <= 10, "ATTEMPTS must be 1 to 10", 2);
  return config;
}

export async function deployCheck({ env, host, api, oidcFetch, now, upstream, cwd = process.cwd(), wait = delay, log = console.log, mask = githubMask(env) }) {
  parseHost(host);
  const config = parseCheckEnv(env);
  const deployment = DEPLOYMENT_HOST.test(host);
  let token;
  if (deployment) {
    requireThat(Boolean(config.token), `a check of ${host} needs VERCEL_TOKEN, to ask the Vercel API what the host is`, 2);
    requireThat(Boolean(config.deploymentId), `a check of ${host} needs DEPLOYMENT_ID, the deployment that the release promotes`, 2);
    requireThat(Boolean(config.audience), `a check of ${host} needs OIDC_AUDIENCE, the audience of the Trusted Sources rule`, 2);
    token = oidcTokens({ env, audience: config.audience, mask, ...(oidcFetch ? { fetchImpl: oidcFetch } : {}), ...(now ? { now } : {}) });
    const named = await verifyDeployment(api ?? vercelApi(config.token), config, host);
    log(`ok   ${host} is deployment ${named.id} of ${config.project}, target production, commit ${config.expected}`);
  }
  const proxy = await startProxy({ host, token, ...(upstream ? { upstream } : {}) });
  const productEnv = { ...env, DEPLOY_HOST: host, DEPLOY_ORIGIN: proxy.origin, DEPLOY_TARGET: deployment ? "deployment" : "domain" };
  for (const name of SECRET_NAMES) delete productEnv[name];
  try {
    for (let attempt = 1; ; attempt++) {
      const results = await sharedChecks(proxy.origin, config.expected, deployment);
      if (proxy.state.failure) throw proxy.state.failure;
      if (config.productCheck) {
        const failure = await runProductCheck(config.productCheck, productEnv, cwd);
        results.push({ name: `product check ${config.productCheck}`, ok: failure === null, detail: failure });
        if (proxy.state.failure) throw proxy.state.failure;
      }
      for (const { name, ok, detail } of results) log(ok ? `ok   ${name}` : `FAIL ${name}: ${maskTokens(String(detail), token?.minted ?? [])}`);
      if (results.every((result) => result.ok)) return { host, attempts: attempt };
      if (attempt >= config.attempts)
        throw new ReleaseError(`${host} failed the deployment check after ${attempt} attempt${attempt > 1 ? "s" : ""}`);
      log(`attempt ${attempt} failed; retrying in ${RETRY_MS / 1000} s`);
      await wait(RETRY_MS);
    }
  } finally {
    await proxy.close();
  }
}

runMain(import.meta.url, "deploy-check", async ([mode, host, ...rest]) => {
  requireThat(mode === "check" && host && rest.length === 0, "Usage: deploy-check.mjs check <host>", 2);
  await deployCheck({ env: process.env, host });
});
