// Check a deployed host of a Gated product from outside, and check that a host is a deployment of the project.
// Only the local proxy holds the bypass secret, and only after the Vercel API names the host. README.md owns the contract.
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { request as httpsRequest } from "node:https";
import { setTimeout as delay } from "node:timers/promises";

import { DEPLOYMENT_ID, ReleaseError, SHA, requireThat, runMain, vercelApi, vercelConfig } from "../release-lib/common.mjs";

export const DEPLOYMENT_HOST = /^[a-z0-9-]+\.vercel\.app$/;
const DOMAIN = /^[a-z0-9-]+(\.[a-z0-9-]+)+$/;
const RETRY_MS = 20000;
const PRODUCT_CHECK_MS = 300000;
const MASK = "<bypass secret>";
const HOP = new Set(["connection", "keep-alive", "proxy-connection", "transfer-encoding", "upgrade", "te", "trailer", "content-length"]);
const SECRET_NAMES = ["VERCEL_TOKEN", "VERCEL_AUTOMATION_BYPASS_SECRET", "OP_SERVICE_ACCOUNT_TOKEN"];

export function parseHost(host) {
  requireThat(DOMAIN.test(host ?? ""), `'${host}' is not a host name`, 2);
  return host;
}

// The deployment that the Vercel API names for the host, or a refusal. Nothing is sent to the host.
export async function verifyHost(api, config, host) {
  requireThat(
    DEPLOYMENT_HOST.test(host),
    `${host} is not a *.vercel.app deployment host; the bypass secret is never sent to a custom domain`,
  );
  const { status, data } = await api(`/v13/deployments/${host}?teamId=${config.team}`, { accept: [400, 403, 404] });
  const named = status === 200 && data?.projectId === config.project && (data.url === host || [data.alias].flat().includes(host));
  requireThat(
    named,
    `the Vercel API does not name ${host} as a deployment of ${config.project} (HTTP ${status}, project '${data?.projectId ?? "<none>"}'); the bypass secret was not sent`,
  );
  return { id: data.id, target: data.target ?? "preview", readyState: data.readyState };
}

const mask = (text, secret) => (secret ? text.split(secret).join(MASK) : text);

// A local HTTP origin that forwards each request to https://<host> and adds the bypass header when a secret is given.
export function startProxy({ host, secret, upstream = { request: httpsRequest, port: 443, address: host } }) {
  const server = createServer((incoming, outgoing) => {
    const refuse = (status, message) => {
      outgoing.writeHead(status, { "content-type": "text/plain" });
      outgoing.end(`deploy-check proxy: ${message}\n`);
    };
    if (!incoming.url?.startsWith("/")) return refuse(400, "only a path is forwarded");
    const headers = {};
    for (const [name, value] of Object.entries(incoming.headers))
      if (!HOP.has(name) && !["host", "accept-encoding", "x-vercel-protection-bypass", "x-vercel-set-bypass-cookie"].includes(name))
        headers[name] = value;
    headers.host = host;
    headers["accept-encoding"] = "identity";
    if (secret) headers["x-vercel-protection-bypass"] = secret;
    const forward = upstream.request(
      { host: upstream.address, servername: host, port: upstream.port, method: incoming.method, path: incoming.url, headers, timeout: 20000 },
      (response) => {
        const chunks = [];
        response.on("data", (chunk) => chunks.push(chunk));
        response.on("end", () => {
          const body = Buffer.from(mask(Buffer.concat(chunks).toString("latin1"), secret), "latin1");
          const out = {};
          for (const [name, value] of Object.entries(response.headers))
            if (!HOP.has(name)) out[name] = Array.isArray(value) ? value.map((v) => mask(v, secret)) : mask(value, secret);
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
      resolve({ origin: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((done) => server.close(done)) }),
    ),
  );
}

async function sharedChecks(origin, expected) {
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
  check("healthz", health.status === 200 && report?.ok === true, `HTTP ${health.status}, body ${health.body.slice(0, 200)}`);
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
    attempts: Number(env.ATTEMPTS || "1"),
    token: env.VERCEL_TOKEN ?? "",
    secret: env.VERCEL_AUTOMATION_BYPASS_SECRET ?? "",
  };
  requireThat(SHA.test(config.expected), "EXPECTED_COMMIT must be the 40-character commit that the host must serve", 2);
  requireThat(config.deploymentId === "" || DEPLOYMENT_ID.test(config.deploymentId), "DEPLOYMENT_ID must be dpl_... or empty", 2);
  requireThat(Number.isInteger(config.attempts) && config.attempts >= 1 && config.attempts <= 10, "ATTEMPTS must be 1 to 10", 2);
  return config;
}

export async function deployCheck({ env, host, api, upstream, cwd = process.cwd(), wait = delay, log = console.log }) {
  parseHost(host);
  const config = parseCheckEnv(env);
  const deployment = DEPLOYMENT_HOST.test(host);
  let secret = "";
  if (deployment) {
    requireThat(Boolean(config.token && config.secret), `a check of ${host} needs VERCEL_TOKEN and VERCEL_AUTOMATION_BYPASS_SECRET`, 2);
    requireThat(Boolean(config.deploymentId), `a check of ${host} needs DEPLOYMENT_ID, the deployment that the release promotes`, 2);
    const named = await verifyHost(api ?? vercelApi(config.token), config, host);
    requireThat(
      named.id === config.deploymentId,
      `${host} is deployment ${named.id}, not ${config.deploymentId}; the check stops before it sends the bypass secret`,
    );
    log(`ok   ${host} is deployment ${named.id} of ${config.project}`);
    secret = config.secret;
  } else {
    requireThat(!config.secret, `${host} is a custom domain; the bypass secret is never sent to one, so do not set it`, 2);
  }
  const proxy = await startProxy({ host, secret, ...(upstream ? { upstream } : {}) });
  const productEnv = { ...env, DEPLOY_HOST: host, DEPLOY_ORIGIN: proxy.origin, DEPLOY_TARGET: deployment ? "deployment" : "domain" };
  for (const name of SECRET_NAMES) delete productEnv[name];
  try {
    for (let attempt = 1; ; attempt++) {
      const results = await sharedChecks(proxy.origin, config.expected);
      if (config.productCheck) {
        const failure = await runProductCheck(config.productCheck, productEnv, cwd);
        results.push({ name: `product check ${config.productCheck}`, ok: failure === null, detail: failure });
      }
      for (const { name, ok, detail } of results) log(ok ? `ok   ${name}` : `FAIL ${name}: ${mask(String(detail), secret)}`);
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

const USAGE = "Usage: deploy-check.mjs check <host>, or deploy-check.mjs host <deployment>.vercel.app";

runMain(import.meta.url, "deploy-check", async ([mode, host, ...rest]) => {
  requireThat(["check", "host"].includes(mode) && host && rest.length === 0, USAGE, 2);
  parseHost(host);
  if (mode === "host") {
    const config = vercelConfig(process.env);
    const named = await verifyHost(vercelApi(process.env.VERCEL_TOKEN), config, host);
    console.log(`deployment_id=${named.id}\ntarget=${named.target}`);
    return;
  }
  await deployCheck({ env: process.env, host });
});
