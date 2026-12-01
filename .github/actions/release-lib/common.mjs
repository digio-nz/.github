// Shared code of the Gated release actions. The README of each action owns its contract.
// Run with Node 24 or later and no installed dependencies.
import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";

export const SHA = /^[0-9a-f]{40}$/;
export const DEPLOYMENT_ID = /^dpl_[A-Za-z0-9]+$/;

export class ReleaseError extends Error {
  constructor(message, exitCode = 1) {
    super(message);
    this.exitCode = exitCode;
  }
}

export function requireThat(condition, message, exitCode = 1) {
  if (!condition) throw new ReleaseError(message, exitCode);
}

export function vercelConfig(env, { domain = false } = {}) {
  const config = { team: env.VERCEL_ORG_ID ?? "", project: env.VERCEL_PROJECT_ID ?? "" };
  requireThat(/^team_[A-Za-z0-9]+$/.test(config.team), "VERCEL_ORG_ID must name a team", 2);
  requireThat(/^prj_[A-Za-z0-9]+$/.test(config.project), "VERCEL_PROJECT_ID must name a project", 2);
  if (domain) {
    config.domain = env.PRODUCTION_DOMAIN ?? "";
    requireThat(/^[a-z0-9.-]+\.[a-z]+$/.test(config.domain), "PRODUCTION_DOMAIN must be a host", 2);
  }
  return config;
}

/** Each commit that a Vercel deployment reports. A deployment of one commit reports at least one, and only that one. */
export function deploymentCommits(deployment) {
  return [deployment?.gitSource?.sha, deployment?.meta?.githubCommitSha].filter((sha) => sha !== undefined);
}

/** Masks a value in the rest of the job's log. The runner decodes %25, %0D and %0A in command data, so the value is encoded first. */
export function githubMask(env, write = (line) => process.stderr.write(line)) {
  return (value) => {
    if (env.GITHUB_ACTIONS !== "true" || !value) return;
    write(`::add-mask::${value.replaceAll("%", "%25").replaceAll("\r", "%0D").replaceAll("\n", "%0A")}\n`);
  };
}

export function repository(env) {
  const repo = env.GITHUB_REPOSITORY ?? "";
  requireThat(/^[\w.-]+\/[\w.-]+$/.test(repo), "GITHUB_REPOSITORY must be owner/name", 2);
  return repo;
}

// A JSON client that never prints a response or a credential. `accept` lists the
// statuses other than 2xx that the caller handles; they return { status, data: null }.
export function jsonClient(base, label, headers, fetchImpl = fetch) {
  return async (path, { method = "GET", body, accept = [] } = {}) => {
    let response;
    try {
      response = await fetchImpl(`${base}${path}`, {
        method,
        redirect: "error",
        signal: AbortSignal.timeout(60000),
        headers: { Accept: "application/json", "Content-Type": "application/json", ...headers },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    } catch {
      throw new ReleaseError(`${label} ${method} request failed; transport details withheld`, 3);
    }
    if (accept.includes(response.status)) return { status: response.status, data: null };
    requireThat(
      response.ok,
      `${label} ${method} ${path.split("?")[0]} failed with HTTP ${response.status}; response withheld`,
      3,
    );
    try {
      const text = await response.text();
      return { status: response.status, data: text === "" ? null : JSON.parse(text) };
    } catch {
      throw new ReleaseError(`${label} ${method} ${path.split("?")[0]} answered HTTP ${response.status} with invalid JSON`, 3);
    }
  };
}

export function vercelApi(token, fetchImpl) {
  requireThat(Boolean(token), "VERCEL_TOKEN must hold the product's Vercel token", 2);
  return jsonClient("https://api.vercel.com", "Vercel", { Authorization: `Bearer ${token}` }, fetchImpl);
}

export function githubApi(token, fetchImpl) {
  requireThat(Boolean(token), "GITHUB_TOKEN must hold a GitHub token", 2);
  return jsonClient(
    "https://api.github.com",
    "GitHub",
    { Authorization: `Bearer ${token}`, "X-GitHub-Api-Version": "2022-11-28" },
    fetchImpl,
  );
}

// Runs main when the file is the entry point. A refusal is one line on stderr.
// A process that would exit before main settles fails, so a wait that never settles cannot look like success.
export function runMain(importMetaUrl, name, main) {
  if (!process.argv[1] || importMetaUrl !== pathToFileURL(realpathSync(process.argv[1])).href) return;
  let settled = false;
  process.on("exit", () => {
    if (settled) return;
    console.error(`[${name}] REFUSED the process ended before ${name} finished`);
    process.exitCode = 1;
  });
  main(process.argv.slice(2)).then(
    () => {
      settled = true;
    },
    (error) => {
      settled = true;
      console.error(`[${name}] REFUSED ${error instanceof Error ? error.message : `${name} failed`}`);
      process.exitCode = error instanceof ReleaseError ? error.exitCode : 1;
    },
  );
}
