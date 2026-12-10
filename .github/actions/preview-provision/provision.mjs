// Provision only synthetic Preview branches for a Gated product, from trusted main code,
// and delete them when the git branch has no open PR. No request writes or deletes a
// Production resource or promotes a deployment.
// README.md owns the contract. Run with Node 24 and no installed dependencies.
import { spawnSync } from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";
import { dirname, join, matchesGlob, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";

import { assertDatabaseUrl, MARKER } from "./guard.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const STANDING = "standing-preview";
const PREVIEW = new RegExp(`^(pr:[1-9][0-9]*|ci-run:[1-9][0-9]*|${STANDING})$`);
const BRANCH = "branch:";
const SELECTOR = new RegExp(`${PREVIEW.source}|^${BRANCH}\\S+$`);
const CI_PATH = ".github/workflows/ci.yml";
const PROVISIONER = "v1";
const BUILD_STATES = ["QUEUED", "INITIALIZING", "BUILDING"];
const BUILD_DEADLINE_MS = 20 * 60 * 1000;
// GitHub lists at most 3,000 files of a PR, so a longer list cannot prove a skip.
const FILE_PAGE = 100;
const FILE_PAGES = 30;

export const SOURCES = {
  config: "scripts/preview/provision.json",
  guard: "scripts/preview/database-guard.mjs",
  workflow: ".github/workflows/preview-provision.yml",
  vercel: "vercel.json",
};

class ProvisionError extends Error {
  constructor(message, exitCode = 1) {
    super(message);
    this.exitCode = exitCode;
  }
}

function requireThat(condition, message, exitCode = 1) {
  if (!condition) throw new ProvisionError(message, exitCode);
}

function exactKeys(value, keys, label) {
  requireThat(
    value &&
      typeof value === "object" &&
      !Array.isArray(value) &&
      JSON.stringify(Object.keys(value).sort()) === JSON.stringify([...keys].sort()),
    `Invalid provisioning config: ${label} must have exactly ${keys.join(", ")}`,
    2,
  );
}

export function parseConfig(config) {
  const check = (condition, label) =>
    requireThat(condition, `Invalid provisioning config: ${label}`, 2);
  const text = (value, pattern) => typeof value === "string" && pattern.test(value);
  const optional = "skipPaths" in config ? ["skipPaths"] : [];
  exactKeys(config, ["schema", "repo", "vercel", "neon", "variables", ...optional], "the root");
  exactKeys(config.vercel, ["project", "team", "name"], "vercel");
  exactKeys(config.neon, ["project", "root", "hostSuffix", "database", "role"], "neon");
  exactKeys(config.neon.root, ["branch", "endpoint"], "neon.root");
  exactKeys(config.variables, ["pooled", "direct"], "variables");
  check(config.schema === 1, "schema must be 1");
  check(text(config.repo, /^digio-nz\/[a-z0-9._-]+$/), "repo");
  check(text(config.vercel.project, /^prj_[A-Za-z0-9]+$/), "vercel.project");
  check(text(config.vercel.team, /^team_[A-Za-z0-9]+$/), "vercel.team");
  check(text(config.vercel.name, /^[a-z0-9-]+$/), "vercel.name");
  check(text(config.neon.project, /^[a-z0-9-]+$/), "neon.project");
  check(text(config.neon.root.branch, /^br-[a-z0-9-]+$/), "neon.root.branch");
  check(text(config.neon.root.endpoint, /^ep-[a-z0-9-]+$/), "neon.root.endpoint");
  check(text(config.neon.hostSuffix, /^(\.[a-z0-9-]+)+\.neon\.tech$/), "neon.hostSuffix");
  check(text(config.neon.database, /^[a-z_][a-z0-9_]*$/), "neon.database");
  check(text(config.neon.role, /^[a-z_][a-z0-9_]*$/), "neon.role");
  const { pooled, direct } = config.variables;
  check(Array.isArray(pooled) && pooled.includes("DATABASE_URL"), "variables.pooled");
  check(Array.isArray(direct) && direct.length > 0, "variables.direct");
  const keys = [...pooled, ...direct];
  check(new Set(keys).size === keys.length, "variables must not repeat");
  check(
    keys.every((key) => text(key, /^DATABASE_URL(_[A-Z]+)*$/)),
    "variables must be database URL names",
  );
  if (optional.length) {
    const globs = config.skipPaths;
    check(
      Array.isArray(globs) &&
        globs.length > 0 &&
        globs.every((glob) => text(glob, /^[A-Za-z0-9._*/{},-]+$/) && !glob.startsWith("/")),
      "skipPaths must be repository-relative globs",
    );
  }
  return config;
}

const managedKeys = (config) => [...config.variables.pooled, ...config.variables.direct, MARKER];
const targets = (env) => [env.target ?? []].flat();

export function assertTrustedSources(root) {
  const read = (path) => readFileSync(join(root, path), "utf8");
  const pinless = (text) => text.replace(/(preview-provision@)[0-9a-f]{40}\b/g, "$1PIN");
  requireThat(
    read(SOURCES.guard) === readFileSync(join(HERE, "guard.mjs"), "utf8"),
    `${SOURCES.guard} differs from the shared guard at this action's commit`,
  );
  requireThat(
    pinless(read(SOURCES.workflow)) ===
      pinless(readFileSync(join(HERE, "trusted-workflow.yml"), "utf8")),
    `${SOURCES.workflow} differs from the shared trusted workflow at this action's commit`,
  );
  const enabled = JSON.parse(read(SOURCES.vercel)).git?.deploymentEnabled ?? {};
  requireThat(
    enabled["**"] === false &&
      typeof enabled.main === "boolean" &&
      Object.entries(enabled).every(([branch, on]) => branch === "main" || on === false),
    `${SOURCES.vercel} must name main and disable automatic Git deployments for every other branch`,
  );
  return parseConfig(JSON.parse(read(SOURCES.config)));
}

function isCiProof(run, repo, sha, events) {
  return (
    run?.path === CI_PATH &&
    run.status === "completed" &&
    run.conclusion === "success" &&
    run.head_sha === sha &&
    events.includes(run.event) &&
    run.repository?.full_name === repo &&
    run.head_repository?.full_name === repo
  );
}

async function requireCiProof(api, repo, sha, events) {
  const query = new URLSearchParams({ head_sha: sha, status: "success", per_page: "100" });
  const { workflow_runs: runs } = await api("github", `/repos/${repo}/actions/runs?${query}`);
  requireThat(Array.isArray(runs), "GitHub workflow run inventory is missing");
  requireThat(
    runs.some((run) => isCiProof(run, repo, sha, events)),
    `No successful ${CI_PATH} run (${events.join(" or ")}) proves ${sha}`,
  );
}

async function changedFiles(api, repo, number) {
  const files = [];
  for (let page = 1; page <= FILE_PAGES; page += 1) {
    const query = new URLSearchParams({ per_page: String(FILE_PAGE), page: String(page) });
    const batch = await api("github", `/repos/${repo}/pulls/${number}/files?${query}`);
    requireThat(Array.isArray(batch), "GitHub PR file inventory is missing");
    for (const file of batch) {
      files.push(file.filename);
      if (file.previous_filename) files.push(file.previous_filename);
    }
    if (batch.length < FILE_PAGE) return files;
  }
  return null;
}

// An automatic wake-up skips a draft, and a PR that changes only the product's skipPaths.
async function skipReason(api, config, pr, number) {
  if (pr.draft === true) return "draft";
  if (!config.skipPaths) return null;
  const files = await changedFiles(api, config.repo, number);
  const skippable =
    files?.length > 0 &&
    files.every((file) => config.skipPaths.some((glob) => matchesGlob(file, glob)));
  return skippable ? "skip-paths" : null;
}

async function pullFromCiRun(api, repo, runId) {
  const run = await api("github", `/repos/${repo}/actions/runs/${runId}`);
  requireThat(
    run.id === Number(runId) && isCiProof(run, repo, run.head_sha, ["pull_request"]),
    `CI run ${runId} is not a successful same-repository pull_request run of ${CI_PATH}`,
  );
  let numbers = (run.pull_requests ?? [])
    .filter((pr) => pr.base?.repo?.full_name === repo && pr.base.ref === "main")
    .map((pr) => pr.number);
  if (numbers.length === 0) {
    const query = new URLSearchParams({
      state: "open",
      base: "main",
      head: `${repo.split("/")[0]}:${run.head_branch}`,
    });
    const pulls = await api("github", `/repos/${repo}/pulls?${query}`);
    requireThat(Array.isArray(pulls), "GitHub PR inventory is missing");
    numbers = pulls.map((pr) => pr.number);
  }
  requireThat(
    numbers.length === 1,
    `CI run ${runId} maps to ${numbers.length} open PRs into main; dispatch pr:<number> instead`,
  );
  return { number: numbers[0], sha: run.head_sha };
}

/** Refuses main, the standing branch, a merge-queue branch and a ref alias before any request. */
function assertEligibleRef(ref) {
  requireThat(
    typeof ref === "string" &&
      ref !== "main" &&
      ref !== STANDING &&
      !/^(gh-readonly-queue|refs|heads)\//i.test(ref),
    "Ref is not an eligible PR branch",
  );
  requireThat(
    ref.length > 0 && ref.length <= 180 && !/[\x00-\x20\x7f]/.test(ref),
    "Invalid Preview ref",
  );
}

export async function selectPreview(api, config, selector) {
  const { repo } = config;
  if (selector === STANDING) {
    const repository = await api("github", `/repos/${repo}`);
    const main = await api("github", `/repos/${repo}/git/ref/heads/main`);
    const standing = await api("github", `/repos/${repo}/git/ref/heads/${STANDING}`);
    requireThat(main.object.sha === standing.object.sha, `${STANDING} does not match current main`);
    requireThat(/^[a-f0-9]{40}$/.test(standing.object.sha), `Invalid ${STANDING} SHA`);
    await requireCiProof(api, repo, standing.object.sha, ["merge_group", "push"]);
    return { branch: selector, sha: standing.object.sha, repoId: repository.id };
  }
  requireThat(PREVIEW.test(selector), `Expected pr:<number>, ci-run:<id> or ${STANDING}`);
  const wake = selector.startsWith("ci-run:")
    ? await pullFromCiRun(api, repo, selector.slice(7))
    : { number: selector.slice(3) };
  const pr = await api("github", `/repos/${repo}/pulls/${wake.number}`);
  requireThat(
    pr.state === "open" && pr.base.ref === "main" && pr.base.repo.full_name === repo,
    "Preview requires an open PR into this repository's main",
  );
  requireThat(
    pr.head.repo?.full_name === repo && pr.head.repo.id === pr.base.repo.id,
    "Fork previews are not provisioned",
  );
  const { ref, sha } = pr.head;
  assertEligibleRef(ref);
  requireThat(/^[a-f0-9]{40}$/.test(sha), "Invalid Preview SHA");
  requireThat(
    !wake.sha || wake.sha === sha,
    "The CI run proves an older PR head; the current head waits for its own CI",
  );
  const skipped = wake.sha ? await skipReason(api, config, pr, wake.number) : null;
  if (skipped) return { branch: ref, sha, skipped };
  await requireCiProof(api, repo, sha, ["pull_request"]);
  return { branch: ref, sha, repoId: pr.head.repo.id };
}

async function snapshot(api, config) {
  const { project, team } = config.vercel;
  const live = await api("vercel", `/v9/projects/${project}?teamId=${team}`);
  requireThat(live.id === project && live.accountId === team, "Unexpected Vercel project or team");
  requireThat(
    `${live.link?.org}/${live.link?.repo}` === config.repo && live.link.productionBranch === "main",
    "Unexpected Vercel repository or Production branch",
  );
  requireThat(
    live.ssoProtection?.deploymentType === "all_except_custom_domains" &&
      live.autoAssignCustomDomains === false,
    "Vercel protection or manual-promotion setting differs",
  );
  requireThat(
    live.gitForkProtection === true && !live.customEnvironments?.length,
    "Vercel fork protection or custom environment setting differs",
  );
  requireThat(
    /^dpl_[a-zA-Z0-9]+$/.test(live.targets?.production?.id ?? ""),
    "Production target inventory is missing",
  );
  const { envs, pagination } = await api("vercel", `/v10/projects/${project}/env?teamId=${team}`);
  requireThat(
    Array.isArray(envs) && !pagination?.next,
    "Vercel environment inventory is incomplete",
  );
  const production = envs
    .filter((env) => targets(env).includes("production"))
    .sort((a, b) => a.id.localeCompare(b.id));
  requireThat(
    production.some((env) => env.key === "DATABASE_URL"),
    "Production database variable is missing",
  );
  return {
    project: live,
    envs,
    production: JSON.stringify(production),
    target: JSON.stringify(live.targets.production),
  };
}

function assertNoUnsafeEntries(envs, config) {
  const managed = managedKeys(config);
  const shared = envs.filter(
    (env) =>
      managed.includes(env.key) &&
      targets(env).includes("production") &&
      targets(env).includes("preview"),
  );
  requireThat(
    shared.length === 0,
    `Preview shares ${[...new Set(shared.map((env) => env.key))].join(", ")} with Production; split the scopes in a reviewed operation first`,
  );
  const coupled = envs.filter(
    (env) => targets(env).includes("preview") && managed.includes(env.key) && env.configurationId,
  );
  requireThat(
    coupled.length === 0,
    `An integration owns Preview variables ${[...new Set(coupled.map((env) => env.key))].join(", ")}; stop it and remove them first`,
  );
}

function assertProductionUnchanged(before, after, moment) {
  requireThat(
    after.production === before.production && after.target === before.target,
    `Production configuration changed ${moment}; stop and inspect`,
  );
}

export async function listBranches(api, config) {
  const result = [];
  const cursors = new Set();
  let cursor = "";
  do {
    const page = await api(
      "neon",
      `/projects/${config.neon.project}/branches?limit=100${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`,
    );
    requireThat(Array.isArray(page.branches), "Neon branch inventory is missing");
    result.push(...page.branches);
    cursor = page.pagination?.next ?? "";
    requireThat(!cursor || !cursors.has(cursor), "Neon branch pagination repeated a cursor");
    cursors.add(cursor);
  } while (cursor);
  return result;
}

async function assertRoot(api, config) {
  const { project, root } = config.neon;
  const { branch } = await api("neon", `/projects/${project}/branches/${root.branch}`);
  requireThat(
    branch.id === root.branch &&
      branch.project_id === project &&
      branch.name === "preview" &&
      !branch.parent_id &&
      !branch.expires_at &&
      !branch.archived,
    "Synthetic Preview root is not the configured independent root",
  );
  const { endpoints } = await api("neon", `/projects/${project}/branches/${root.branch}/endpoints`);
  requireThat(
    endpoints.some((endpoint) => endpoint.id === root.endpoint),
    "Synthetic Preview root does not use the configured endpoint",
  );
}

function assertChild(branch, name, config) {
  const { project, root } = config.neon;
  requireThat(
    branch.project_id === project &&
      branch.name === name &&
      branch.parent_id === root.branch &&
      branch.id !== root.branch &&
      !branch.expires_at &&
      !branch.archived,
    "Preview branch has unexpected project, ancestry or lifecycle",
  );
}

async function ensureChild(api, config, mode, name) {
  const find = (list) => {
    const matches = list.filter((branch) => branch.name === name);
    requireThat(matches.length <= 1, "Duplicate Preview branch names");
    return matches[0];
  };
  let branch = find(await listBranches(api, config));
  if (!branch && mode === "apply") {
    try {
      await api("neon", `/projects/${config.neon.project}/branches`, {
        branch: { name, parent_id: config.neon.root.branch },
        endpoints: [{ type: "read_write" }],
      });
    } catch (error) {
      // A concurrent creator or lost response can leave a valid branch; read it before retrying.
      branch = find(await listBranches(api, config));
      if (!branch) throw error;
    }
    branch = find(await listBranches(api, config));
  }
  requireThat(branch, "Preview database branch is missing");
  assertChild(branch, name, config);
  return branch;
}

async function childEndpoint(api, config, branch) {
  const { project, root, hostSuffix } = config.neon;
  const { endpoints } = await api("neon", `/projects/${project}/branches/${branch.id}/endpoints`);
  const writable = endpoints.filter(
    (endpoint) =>
      endpoint.type === "read_write" && endpoint.branch_id === branch.id && !endpoint.disabled,
  );
  requireThat(writable.length === 1, "Preview requires exactly one enabled read-write endpoint");
  const [endpoint] = writable;
  requireThat(
    /^ep-[a-z0-9-]+$/.test(endpoint.id) &&
      endpoint.id !== root.endpoint &&
      endpoint.host === `${endpoint.id}${hostSuffix}`,
    "Unexpected Preview endpoint hostname",
  );
  return endpoint;
}

async function writeVariables(api, config, selection, branch, endpoint) {
  const { neon, variables, vercel } = config;
  const query = new URLSearchParams({
    branch_id: branch.id,
    endpoint_id: endpoint.id,
    database_name: neon.database,
    role_name: neon.role,
  });
  const path = `/projects/${neon.project}/connection_uri?${query}`;
  const { uri: pooled } = await api("neon", `${path}&pooled=true`);
  const { uri: direct } = await api("neon", `${path}&pooled=false`);
  const pooledHost = `${endpoint.id}-pooler${neon.hostSuffix}`;
  for (const [uri, host] of [
    [pooled, pooledHost],
    [direct, endpoint.host],
  ]) {
    try {
      assertDatabaseUrl(uri, host, neon, "Neon connection URI");
    } catch (error) {
      throw new ProvisionError(error.message);
    }
  }
  const entry = (key, value, type) => ({
    key,
    value,
    type,
    target: ["preview"],
    gitBranch: selection.branch,
  });
  const written = await api(
    "vercel",
    `/v10/projects/${vercel.project}/env?teamId=${vercel.team}&upsert=true`,
    [
      ...variables.pooled.map((key) => entry(key, pooled, "sensitive")),
      ...variables.direct.map((key) => entry(key, direct, "sensitive")),
      entry(MARKER, endpoint.host, "plain"),
    ],
  );
  requireThat(
    !written?.failed?.length,
    "Vercel refused a Preview variable write; response withheld",
  );
}

function assertPreviewScopes(after, config, selection, endpoint) {
  for (const key of managedKeys(config)) {
    const matches = after.envs.filter(
      (env) => env.key === key && env.gitBranch === selection.branch,
    );
    requireThat(
      matches.length === 1 &&
        JSON.stringify(targets(matches[0])) === '["preview"]' &&
        !matches[0].configurationId &&
        matches[0].type === (key === MARKER ? "plain" : "sensitive"),
      `Preview variable ${key} has missing or unexpected scope`,
    );
    if (key === MARKER) {
      requireThat(matches[0].value === endpoint.host, "Preview endpoint marker differs");
    }
  }
}

function isOwnPreview(built, config, selection, branch, endpoint) {
  return (
    /^dpl_[a-zA-Z0-9]+$/.test(built.id) &&
    built.projectId === config.vercel.project &&
    [undefined, null, "preview"].includes(built.target) &&
    /^[a-z0-9-]+\.vercel\.app$/.test(built.url) &&
    built.gitSource?.type === "github" &&
    Number(built.gitSource.repoId) === selection.repoId &&
    built.gitSource.ref === selection.branch &&
    built.gitSource.sha === selection.sha &&
    built.meta?.previewProvisioner === PROVISIONER &&
    built.meta.previewDatabaseBranch === branch.id &&
    built.meta.previewDatabaseHost === endpoint.host
  );
}

// The list response carries no gitSource, so each candidate is read back in full before reuse.
async function findReusable(api, config, selection, branch, endpoint) {
  const { project, team } = config.vercel;
  const query = new URLSearchParams({
    projectId: project,
    teamId: team,
    sha: selection.sha,
    branch: selection.branch,
    limit: "20",
  });
  const { deployments } = await api("vercel", `/v7/deployments?${query}`);
  requireThat(Array.isArray(deployments), "Vercel deployment inventory is missing");
  for (const listed of deployments) {
    const live = [...BUILD_STATES, "READY"].includes(listed.readyState);
    if (!live || ![undefined, null, "preview"].includes(listed.target)) continue;
    const built = await api("vercel", `/v13/deployments/${listed.uid}?teamId=${team}&withGitRepoInfo=true`);
    if (
      built.id === listed.uid &&
      [...BUILD_STATES, "READY"].includes(built.readyState) &&
      isOwnPreview(built, config, selection, branch, endpoint)
    ) {
      return built;
    }
  }
  return undefined;
}

async function deployExactHead(api, config, selection, branch, endpoint, before) {
  const { project, team, name } = config.vercel;
  const deployment =
    (await findReusable(api, config, selection, branch, endpoint)) ??
    (await api("vercel", `/v13/deployments?teamId=${team}`, {
      name,
      project,
      gitSource: {
        type: "github",
        repoId: selection.repoId,
        ref: selection.branch,
        sha: selection.sha,
      },
      meta: {
        previewDatabaseBranch: branch.id,
        previewDatabaseHost: endpoint.host,
        previewProvisioner: PROVISIONER,
      },
    }));
  requireThat(
    /^dpl_[a-zA-Z0-9]+$/.test(deployment.id) &&
      [undefined, null, "preview"].includes(deployment.target) &&
      /^[a-z0-9-]+\.vercel\.app$/.test(deployment.url),
    "Vercel returned an unexpected Preview deployment",
  );
  const deadline = Date.now() + BUILD_DEADLINE_MS;
  while (Date.now() < deadline) {
    const built = await api("vercel", `/v13/deployments/${deployment.id}?teamId=${team}&withGitRepoInfo=true`);
    requireThat(
      built.id === deployment.id && isOwnPreview(built, config, selection, branch, endpoint),
      "Deployment read-back does not match the requested Preview",
    );
    if (built.readyState === "READY") {
      assertProductionUnchanged(before, await snapshot(api, config), "during the Preview build");
      return { deploymentId: deployment.id, url: `https://${deployment.url}` };
    }
    requireThat(
      BUILD_STATES.includes(built.readyState),
      "Preview deployment failed or was cancelled",
    );
    if (Date.now() >= deadline) break;
    await delay(10000);
  }
  throw new ProvisionError("Preview deployment did not become READY within twenty minutes");
}

export async function provisionPreview(api, config, mode, selector) {
  requireThat(mode === "check" || mode === "apply", "Expected check or apply");
  if (selector.startsWith(BRANCH)) {
    return cleanupPreview(api, config, mode, selector.slice(BRANCH.length));
  }
  const selection = await selectPreview(api, config, selector);
  if (selection.skipped) return selection;
  const before = await snapshot(api, config);
  requireThat(
    Number(before.project.link.repoId) === selection.repoId,
    "Vercel repository ID differs",
  );
  assertNoUnsafeEntries(before.envs, config);
  await assertRoot(api, config);
  const branch = await ensureChild(api, config, mode, `preview/${selection.branch}`);
  const endpoint = await childEndpoint(api, config, branch);
  if (mode === "apply") await writeVariables(api, config, selection, branch, endpoint);
  const after = await snapshot(api, config);
  assertProductionUnchanged(before, after, "during provisioning");
  assertPreviewScopes(after, config, selection, endpoint);
  requireThat(
    JSON.stringify(await selectPreview(api, config, selector)) === JSON.stringify(selection),
    "Preview source changed during provisioning; rerun for the current head",
  );
  const result = { ...selection, branchId: branch.id, host: endpoint.host };
  if (mode === "check") return { ...result, verification: "metadata-only" };
  const deployed = await deployExactHead(api, config, selection, branch, endpoint, before);
  return { ...result, ...deployed };
}

async function listDeployments(api, config, branch) {
  const { project, team } = config.vercel;
  const result = [];
  const cursors = new Set();
  let until = "";
  do {
    const query = new URLSearchParams({ projectId: project, teamId: team, branch, limit: "100" });
    if (until) query.set("until", until);
    const { deployments, pagination } = await api("vercel", `/v7/deployments?${query}`);
    requireThat(Array.isArray(deployments), "Vercel deployment inventory is missing");
    result.push(...deployments);
    until = String(pagination?.next ?? "");
    requireThat(!until || !cursors.has(until), "Vercel deployment pagination repeated a cursor");
    cursors.add(until);
  } while (until);
  return result;
}

// The list filter also matches meta refs, so each deployment is read back and kept only for its own git branch.
async function cleanupInventory(api, config, branch, snap) {
  const { team } = config.vercel;
  const neon = (await listBranches(api, config)).filter((b) => b.name === `preview/${branch}`);
  const envs = snap.envs.filter((env) => env.gitBranch === branch);
  const deployments = [];
  for (const listed of await listDeployments(api, config, branch)) {
    const built = await api("vercel", `/v13/deployments/${listed.uid}?teamId=${team}&withGitRepoInfo=true`);
    if (
      built.id === listed.uid &&
      built.gitSource?.ref === branch
    ) {
      deployments.push(built);
    }
  }
  return { neon, envs, deployments };
}

/** Refuses the whole cleanup before any delete request if one planned deletion is not this branch's Preview resource. */
export function assertDeletable(plan, config, branch, production) {
  const { project, root } = config.neon;
  for (const b of plan.neon) {
    requireThat(
      b.id !== root.branch &&
        b.project_id === project &&
        b.parent_id === root.branch &&
        b.name === `preview/${branch}` &&
        b.name !== `preview/${STANDING}`,
      `Cleanup refuses Neon branch ${b.id} (${b.name}): not a Preview child of this branch`,
    );
  }
  for (const env of plan.envs) {
    requireThat(
      typeof env.gitBranch === "string" &&
        env.gitBranch === branch &&
        env.gitBranch !== STANDING &&
        JSON.stringify(targets(env)) === '["preview"]' &&
        !env.configurationId,
      `Cleanup refuses Vercel variable ${env.key} (${env.id}): not a Preview variable scoped to this branch`,
    );
  }
  for (const d of plan.deployments) {
    requireThat(
      /^dpl_[a-zA-Z0-9]+$/.test(d.id) &&
        [undefined, null, "preview"].includes(d.target) &&
        d.id !== production.target &&
        d.projectId === config.vercel.project &&
        Number(d.gitSource?.repoId) === Number(production.repoId) &&
        d.gitSource?.ref === branch &&
        branch !== STANDING,
      `Cleanup refuses Vercel deployment ${d.id}: not a Preview deployment of this branch`,
    );
  }
}

const deletions = (config, plan) => {
  const { project, team } = config.vercel;
  return [
    ...plan.deployments.map((d) => ({
      label: `Vercel deployment ${d.id}`,
      id: d.id,
      service: "vercel",
      path: `/v13/deployments/${d.id}?teamId=${team}`,
    })),
    ...plan.envs.map((env) => ({
      label: `Vercel variable ${env.key} (${env.id})`,
      id: env.id,
      service: "vercel",
      path: `/v9/projects/${project}/env/${env.id}?teamId=${team}`,
    })),
    ...plan.neon.map((b) => ({
      label: `Neon branch ${b.id} (${b.name})`,
      id: b.id,
      service: "neon",
      path: `/projects/${config.neon.project}/branches/${b.id}`,
    })),
  ];
};

/** Deletes the Preview resources of a git branch that has no open PR into main. */
async function cleanupPreview(api, config, mode, branch) {
  assertEligibleRef(branch);
  const owner = config.repo.split("/")[0];
  const query = new URLSearchParams({ state: "open", base: "main", head: `${owner}:${branch}` });
  const pulls = await api("github", `/repos/${config.repo}/pulls?${query}`);
  requireThat(Array.isArray(pulls), "GitHub PR inventory is missing");
  requireThat(
    pulls.length === 0,
    `${branch} has open PR #${pulls.map((pr) => pr.number).join(", #")} into main; its Preview stays`,
  );
  const before = await snapshot(api, config);
  const production = { target: before.project.targets.production.id, repoId: before.project.link.repoId };
  const plan = await cleanupInventory(api, config, branch, before);
  assertDeletable(plan, config, branch, production);
  const planned = deletions(config, plan);
  if (mode === "check") {
    requireThat(
      planned.length === 0,
      `Preview resources remain for ${branch}: ${planned.map((d) => d.label).join("; ")}`,
    );
    return { branch, remaining: [] };
  }
  const failed = [];
  for (const deletion of planned) {
    try {
      await api(deletion.service, deletion.path, undefined, "DELETE");
    } catch (error) {
      failed.push({ ...deletion, cause: error instanceof Error ? error.message : "request failed" });
    }
  }
  const after = await snapshot(api, config);
  assertProductionUnchanged(before, after, "during cleanup");
  // A failed request for a resource that is gone on a fresh read is a success, so a rerun is safe.
  if (failed.length) {
    const present = new Set(
      deletions(config, await cleanupInventory(api, config, branch, after)).map((d) => d.id),
    );
    const remaining = failed.filter((d) => present.has(d.id));
    requireThat(
      remaining.length === 0,
      `Could not delete for ${branch}: ${remaining.map((d) => `${d.label} (${d.cause})`).join("; ")}`,
    );
  }
  return { branch, deleted: planned.map((d) => d.label) };
}

export function apiClient(cli) {
  const origins = {
    github: "https://api.github.com",
    neon: "https://console.neon.tech/api/v2",
    vercel: "https://api.vercel.com",
  };
  const tokens = {
    github: process.env.GITHUB_TOKEN,
    neon: process.env.NEON_PREVIEW_API_KEY,
    vercel: process.env.VERCEL_PREVIEW_TOKEN,
  };
  if (!cli) {
    for (const service of Object.keys(tokens)) {
      requireThat(tokens[service], `Missing ${service} provisioning credential`);
    }
  }
  return async (service, path, body, method = body === undefined ? "GET" : "POST") => {
    if (cli) {
      const command = service === "github" ? "gh" : service;
      const args = ["api", path, "-X", method];
      if (service === "neon") args.push("--no-analytics");
      if (body !== undefined) args.push(service === "neon" ? "-d" : "--input", "-");
      const result = spawnSync(command, args, {
        input: body === undefined ? undefined : JSON.stringify(body),
        encoding: "utf8",
        timeout: 60000,
        maxBuffer: 8 * 1024 * 1024,
      });
      requireThat(result.status === 0, `${service} ${method} request failed; response withheld`, 3);
      try {
        return JSON.parse(result.stdout);
      } catch {
        throw new ProvisionError(`${service} returned invalid JSON`, 3);
      }
    }
    let response;
    try {
      response = await fetch(origins[service] + path, {
        method,
        redirect: "error",
        signal: AbortSignal.timeout(60000),
        headers: {
          Authorization: `Bearer ${tokens[service]}`,
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    } catch {
      throw new ProvisionError(
        `${service} ${method} request failed; transport details withheld`,
        3,
      );
    }
    requireThat(
      response.ok,
      `${service} ${method} request failed with HTTP ${response.status}; response withheld`,
      3,
    );
    try {
      return await response.json();
    } catch {
      throw new ProvisionError(`${service} returned invalid JSON`, 3);
    }
  };
}

function runTests(root) {
  const env = {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    PREVIEW_PROVISION_CONFIGS: resolve(root, SOURCES.config),
  };
  const result = spawnSync(process.execPath, ["--test", join(HERE, "provision.test.mjs")], {
    stdio: "inherit",
    timeout: 120000,
    env,
  });
  requireThat(result.status === 0, "Preview provisioning self-test failed");
}

const USAGE = `Usage: provision.mjs <apply|check|export> <pr:number|ci-run:id|${STANDING}|${BRANCH}name> [--root dir] [--cli-auth], list [--root dir] [--cli-auth], or test [--root dir]`;

export function parseArgs(argv) {
  const options = { root: ".", cli: false, positional: [] };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--cli-auth") options.cli = true;
    else if (argv[i] === "--root" && argv[i + 1]) options.root = argv[++i];
    else options.positional.push(argv[i]);
  }
  const [mode, selector] = options.positional;
  const count = options.positional.length;
  requireThat(
    ((mode === "list" || mode === "test") && count === 1 && !(mode === "test" && options.cli)) ||
      (["apply", "check", "export"].includes(mode) &&
        count === 2 &&
        SELECTOR.test(selector)),
    USAGE,
    2,
  );
  return { ...options, mode, selector };
}

async function main(argv) {
  const { root, cli, mode, selector } = parseArgs(argv);
  const config = assertTrustedSources(root);
  if (mode === "test") {
    runTests(root);
    return;
  }
  const api = apiClient(cli);
  const result =
    mode === "list"
      ? (await listBranches(api, config)).map(({ id, name, project_id, parent_id }) => ({
          id,
          name,
          project_id,
          parent_id,
        }))
      : await provisionPreview(api, config, mode === "apply" ? "apply" : "check", selector);
  console.log(JSON.stringify(result));
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(
      `[preview-provision] ${error instanceof Error ? error.message : "Provisioning failed"}`,
    );
    process.exitCode = error instanceof ProvisionError ? error.exitCode : 1;
  });
}
