// README.md owns the dispatch, database rehearsal and recovery contracts.
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { createRequire } from "node:module";
import { spawnSync } from "node:child_process";
import { appendFileSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";

import { assertDatabaseUrl, MARKER } from "./guard.mjs";
import { migratePreview } from "./migration.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const STANDING = "standing-preview";
const BRANCH = "branch:";
const MIGRATED = "PREVIEW_MIGRATED_COMMIT";
const OPERATION = "PREVIEW_OPERATION";
const SHA = /^[a-f0-9]{40}$/;
const ACTION_SHA = /^(?!0{40}$)[a-f0-9]{40}$/;
const CI_PATH = ".github/workflows/ci.yml";
const PROVISIONER = "v1";
const BUILD_STATES = ["QUEUED", "INITIALIZING", "BUILDING"];
const BUILD_DEADLINE_MS = 12 * 60 * 1000;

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
  const check = (condition, label) => requireThat(condition, `Invalid provisioning config: ${label}`, 2);
  const text = (value, pattern) => typeof value === "string" && pattern.test(value);
  exactKeys(config, ["schema", "repo", "vercel", "neon", "variables", "migrationLockKey"], "the root");
  exactKeys(config.vercel, ["project", "team", "name", "standingHost"], "vercel");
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
  check(text(config.vercel.standingHost, /^[a-z0-9-]+\.vercel\.app$/), "vercel.standingHost");
  check(text(config.migrationLockKey, /^[1-9][0-9]{0,18}$/), "migrationLockKey");
  const { pooled, direct } = config.variables;
  check(Array.isArray(pooled) && pooled.includes("DATABASE_URL"), "variables.pooled");
  check(Array.isArray(direct) && direct.length > 0, "variables.direct");
  const keys = [...pooled, ...direct];
  check(new Set(keys).size === keys.length, "variables must not repeat");
  check(
    keys.every((key) => text(key, /^DATABASE_URL(_[A-Z]+)*$/)),
    "variables must be database URL names",
  );
  return config;
}

const managedKeys = (config) => [...config.variables.pooled, ...config.variables.direct, MARKER];
const targets = (env) => [env.target ?? []].flat();

export function assertTrustedSources(root, actionCommit) {
  const read = (path) => readFileSync(join(root, path), "utf8");
  const pin = /(preview-provision(?:\/driver)?@)([0-9a-f]{40})\b/g;
  const workflow = read(SOURCES.workflow);
  const pins = [...workflow.matchAll(pin)];
  requireThat(
    pins.length === 3 && pins.every((match) => match[2] === pins[0][2]),
    "Preview provision action pins differ or are missing",
  );
  const version = pins[0][2];
  requireThat(
    ACTION_SHA.test(version) && (actionCommit === undefined || version === actionCommit),
    "Running Preview action differs from the workflow pin",
  );
  requireThat(
    read(SOURCES.guard) === readFileSync(join(HERE, "guard.mjs"), "utf8"),
    `${SOURCES.guard} differs from the shared guard at this action's commit`,
  );
  requireThat(
    workflow ===
      readFileSync(join(HERE, "trusted-workflow.yml"), "utf8").replace(pin, (_, prefix) => prefix + version),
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
    (run.event === "merge_group"
      ? run.head_branch?.startsWith("gh-readonly-queue/main/")
      : run.head_branch === "main") &&
    run.repository?.full_name === repo &&
    run.head_repository?.full_name === repo
  );
}

async function requiredChecks(api, repo, sha) {
  const file = await api("github", `/repos/${repo}/contents/.digio.json?ref=${sha}`);
  requireThat(
    file?.type === "file" && file.encoding === "base64" && typeof file.content === "string",
    "Missing .digio.json at the selected commit",
  );
  let policy;
  try {
    policy = JSON.parse(Buffer.from(file.content, "base64").toString("utf8"));
  } catch {
    throw new ProvisionError("Invalid .digio.json at the selected commit");
  }
  requireThat(policy?.deploymentPath === "gated", "Expected gated deploymentPath in .digio.json");
  const checks = policy.requiredChecks;
  requireThat(
    Array.isArray(checks) &&
      checks.length > 0 &&
      new Set(checks).size === checks.length &&
      checks.every((name) =>
        typeof name === "string" && name !== "" && name.trim() === name && !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(name)
      ),
    "Invalid .digio.json requiredChecks: expected distinct, nonempty job names",
  );
  return checks;
}

async function requireCiProof(api, repo, sha, events) {
  const checks = await requiredChecks(api, repo, sha);
  // GitHub's status filter can omit successful runs. Check the conclusion in isCiProof.
  const pageSize = 100;
  const query = new URLSearchParams({ head_sha: sha, per_page: String(pageSize) });
  for (let page = 1; ; page++) {
    query.set("page", String(page));
    const { workflow_runs: runs } = await api("github", `/repos/${repo}/actions/runs?${query}`);
    requireThat(Array.isArray(runs), "GitHub workflow run inventory is missing");
    for (const run of runs.filter((item) => isCiProof(item, repo, sha, events))) {
      requireThat(
        Number.isSafeInteger(run.id) && Number.isSafeInteger(run.run_attempt),
        "Missing CI run identity",
      );
      const jobs = [];
      for (let index = 1; ; index++) {
        const path = `/repos/${repo}/actions/runs/${run.id}/attempts/${run.run_attempt}/jobs?per_page=100&page=${index}`;
        const result = await api("github", path);
        requireThat(Array.isArray(result.jobs), "Missing CI jobs");
        jobs.push(...result.jobs);
        if (result.jobs.length < pageSize) break;
      }
      if (
        checks.every((name) => {
          const matching = jobs.filter((job) => job.name === name);
          return (
            matching.length === 1 && matching[0].head_sha === sha && matching[0].conclusion === "success"
          );
        })
      )
        return;
    }
    if (runs.length < pageSize) break;
  }
  throw new ProvisionError(
    `No successful ${CI_PATH} run (${events.join(" or ")}) proves ${sha} for ${checks.join(", ")}`,
  );
}

/** Refuses main, the standing branch, a merge-queue branch and a ref alias before any request. */
function assertEligibleRef(ref) {
  requireThat(
    typeof ref === "string" &&
      ref.toLowerCase() !== "main" &&
      ref.toLowerCase() !== STANDING &&
      !/^(gh-readonly-queue|refs|heads)\//i.test(ref),
    "Ref is not an eligible PR branch",
  );
  requireThat(
    ref.length > 0 && ref.length <= 180 && !ref.startsWith("-") && !ref.includes("\0") &&
      spawnSync("git", ["check-ref-format", `refs/heads/${ref}`], { env: { PATH: process.env.PATH } }).status === 0,
    "Invalid Preview ref",
  );
}

export async function selectPreview(api, config, selector) {
  const { repo } = config;
  requireThat(selector === STANDING, "Expected standing-preview", 2);
  const repository = await api("github", `/repos/${repo}`);
  const main = await api("github", `/repos/${repo}/git/ref/heads/main`);
  const standing = await api("github", `/repos/${repo}/git/ref/heads/${STANDING}`);
  requireThat(main.object.sha === standing.object.sha, `${STANDING} does not match current main`);
  requireThat(SHA.test(standing.object.sha), `Invalid ${STANDING} SHA`);
  await requireCiProof(api, repo, standing.object.sha, ["merge_group", "push", "workflow_dispatch"]);
  return { branch: selector, sha: standing.object.sha, repoId: repository.id };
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
  const envs = await vercelPages(api, `/v10/projects/${project}/env`, { teamId: team }, "envs");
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
  const managed = [...managedKeys(config), MIGRATED, OPERATION];
  requireThat(
    !envs.some(
      (entry) =>
        [MIGRATED, OPERATION].includes(entry.key) &&
        (entry.gitBranch !== STANDING || JSON.stringify(targets(entry)) !== '["preview"]'),
    ),
    "Deployment markers must belong only to the standing Preview",
  );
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

async function standingChild(api, config) {
  const name = `preview/${STANDING}`;
  const children = (await listBranches(api, config)).filter((b) => b.name === name);
  requireThat(children.length === 1, "Missing or duplicate standing Preview branch");
  assertChild(children[0], name, config);
  return children[0];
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

async function urls(api, config, branch, endpoint) {
  const { neon } = config;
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
  return { pooled, direct };
}

async function writeVariables(api, config, selection, endpoint, connections, operation) {
  const { variables, vercel } = config;
  const { pooled, direct } = connections;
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
      entry(MIGRATED, selection.sha, "plain"),
      entry(OPERATION, operation, "plain"),
    ],
  );
  requireThat(!written?.failed?.length, "Vercel refused a Preview variable write; response withheld");
}

function assertPreviewScopes(after, config, selection, endpoint) {
  for (const key of managedKeys(config)) {
    const matches = after.envs.filter((env) => env.key === key && env.gitBranch === selection.branch);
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

async function vercelPages(api, path, filters, key) {
  const result = [];
  const cursors = new Set();
  const query = new URLSearchParams({ ...filters, limit: "100" });
  for (;;) {
    const page = await api("vercel", `${path}?${query}`);
    requireThat(Array.isArray(page[key]), `Vercel ${key} inventory is missing`);
    result.push(...page[key]);
    const next = page.pagination?.next;
    if (next == null) return result;
    requireThat(
      Number.isSafeInteger(Number(next)) && Number(next) > 0 && !cursors.has(String(next)),
      "Invalid Vercel pagination",
    );
    cursors.add(String(next));
    query.set("until", String(next));
  }
}

async function listDeployments(api, config, branch) {
  const { project, team } = config.vercel;
  return vercelPages(
    api,
    "/v7/deployments",
    { projectId: project, teamId: team, ...(branch ? { branch } : {}) },
    "deployments",
  );
}

async function detail(api, config, id) {
  requireThat(/^dpl_[a-zA-Z0-9]+$/.test(id), "Invalid Vercel deployment ID");
  const built = await api(
    "vercel",
    `/v13/deployments/${id}?teamId=${config.vercel.team}&withGitRepoInfo=true`,
  );
  requireThat(built.id === id, "Deployment ID mismatch");
  return built;
}

// The list filter also matches meta refs, so each deployment is read back and kept only for its own git branch.
async function cleanupInventory(api, config, branch, snap) {
  const neon = (await listBranches(api, config)).filter((b) => b.name === `preview/${branch}`);
  const envs = snap.envs.filter((env) => env.gitBranch === branch);
  const deployments = [];
  for (const listed of await listDeployments(api, config, branch)) {
    const built = await detail(api, config, listed.uid);
    requireThat(built.gitSource?.ref, "Unknown deployment branch during cleanup");
    if (built.gitSource.ref === branch) {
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
      /^br-[a-z0-9-]+$/.test(b.id) &&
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
        !env.configurationId &&
        managedKeys(config).includes(env.key) &&
        /^[a-zA-Z0-9_-]+$/.test(env.id),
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
        d.gitSource?.type === "github" &&
        d.gitSource.ref === branch &&
        d.meta?.previewProvisioner === PROVISIONER &&
        /^br-[a-z0-9-]+$/.test(d.meta.previewDatabaseBranch) &&
        d.meta.previewDatabaseBranch !== root.branch &&
        (!plan.neon.length || plan.neon.some((b) => b.id === d.meta.previewDatabaseBranch)) &&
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

async function assertClosed(api, config, branch) {
  const owner = config.repo.split("/")[0];
  for (const state of ["closed", "open"]) {
    const query = new URLSearchParams({ state, head: `${owner}:${branch}`, per_page: "100" });
    const pulls = await api("github", `/repos/${config.repo}/pulls?${query}`);
    requireThat(Array.isArray(pulls), "GitHub PR inventory is missing");
    if (state === "open") requireThat(pulls.length === 0, `${branch} has an open PR; its Preview stays`);
    else
      requireThat(
        pulls.some(
          (pr) =>
            pr.state === "closed" &&
            pr.head?.ref === branch &&
            pr.head.repo?.full_name === config.repo &&
            pr.base?.repo?.full_name === config.repo,
        ),
        "No confirmed closed PR for this branch",
      );
  }
}

export async function cleanupPreview(api, config, mode, branch, expectedCommit) {
  assertEligibleRef(branch);
  await assertClosed(api, config, branch);
  await assertRoot(api, config);
  const before = await snapshot(api, config);
  const production = {
    target: before.project.targets.production.id,
    repoId: before.project.link.repoId,
  };
  const plan = await cleanupInventory(api, config, branch, before);
  assertDeletable(plan, config, branch, production);
  const planned = deletions(config, plan);
  if (mode === "check") {
    requireThat(
      !planned.length,
      `Preview resources remain for ${branch}: ${planned.map((d) => d.label).join("; ")}`,
    );
    return { branch, remaining: [] };
  }
  requireThat(mode === "cleanup", "Only an explicit cleanup can delete resources");
  for (const deletion of planned) {
    const live = await snapshot(api, config);
    assertProductionUnchanged(before, live, "before cleanup");
    const current = await cleanupInventory(api, config, branch, live);
    assertDeletable(current, config, branch, production);
    if (!deletions(config, current).some((item) => item.path === deletion.path)) continue;
    requireThat(
      Number(live.project.link.repoId) === Number(production.repoId),
      "Repository changed before cleanup",
    );
    await assertClosed(api, config, branch);
    const main = await api("github", `/repos/${config.repo}/git/ref/heads/main`);
    requireThat(SHA.test(expectedCommit) && main.object?.sha === expectedCommit, "Main changed before cleanup");
    try {
      await api(deletion.service, deletion.path, undefined, "DELETE");
    } catch {
      const remaining = await cleanupInventory(api, config, branch, await snapshot(api, config));
      requireThat(
        !deletions(config, remaining).some((item) => item.path === deletion.path),
        `Could not delete ${deletion.label}`,
      );
    }
  }
  const after = await snapshot(api, config);
  assertProductionUnchanged(before, after, "during cleanup");
  const left = deletions(config, await cleanupInventory(api, config, branch, after));
  requireThat(!left.length, `Unresolved resources: ${left.map((item) => item.label).join(", ")}`);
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
      throw new ProvisionError(`${service} ${method} request failed; transport details withheld`, 3);
    }
    if (response.status === 404 && service === "vercel" && path.startsWith("/v4/aliases/")) return null;
    if (response.status === 204 && method === "DELETE") return {};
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
  const tests = ["provision.test.mjs", "migration.test.mjs"].map((file) => join(HERE, file));
  const result = spawnSync(process.execPath, ["--test", ...tests], {
    stdio: "inherit",
    timeout: 120000,
    env,
  });
  requireThat(result.status === 0, "Preview provisioning self-test failed");
}

function branchValue(snapshot, key) {
  const rows = snapshot.envs.filter((row) => row.key === key && row.gitBranch === STANDING);
  if (!rows.length) return null;
  const [row] = rows;
  requireThat(
    rows.length === 1 &&
      row.type === "plain" &&
      typeof row.value === "string" &&
      !row.configurationId &&
      JSON.stringify(targets(row)) === '["preview"]',
    `Invalid ${key} scope`,
  );
  return row.value;
}

async function assigned(api, config, selection, branch, endpoint) {
  const { standingHost, team, project } = config.vercel;
  const alias = await api("vercel", `/v4/aliases/${standingHost}?teamId=${team}&projectId=${project}`);
  if (alias === null) return null;
  requireThat(
    alias.alias === standingHost && alias.projectId === project,
    "Unverified standing address",
  );
  const deployment = await detail(api, config, alias.deploymentId);
  const sha = deployment.gitSource?.sha;
  requireThat(
    SHA.test(sha) &&
      deployment.readyState === "READY" &&
      isOwnPreview(deployment, config, { ...selection, sha }, branch, endpoint),
    "Unknown assignment on standing address",
  );
  return deployment;
}

async function inspect(api, config, candidate) {
  const selection = await selectPreview(api, config, STANDING);
  requireThat(selection.sha === candidate, "The expected commit is no longer current");
  const before = await snapshot(api, config);
  requireThat(Number(before.project.link.repoId) === selection.repoId, "Vercel repository ID differs");
  assertNoUnsafeEntries(before.envs, config);
  await assertRoot(api, config);
  const branch = await standingChild(api, config);
  const endpoint = await childEndpoint(api, config, branch);
  const active = await assigned(api, config, selection, branch, endpoint);
  const operation = branchValue(before, OPERATION);
  requireThat(
    operation === null || /^[a-f0-9]{40}:\d+:[1-9]\d*:[a-f0-9-]{36}$/.test(operation),
    "Invalid persisted operation",
  );
  let reconciled = operation === null;
  let match = null;
  // Read every active build and both relevant revisions. Older terminal deployments can predate this writer.
  const historical = (sha) => SHA.test(sha) && sha !== candidate && !operation?.startsWith(sha + ":");
  const terminal = (status) => ["READY", "ERROR", "CANCELED"].includes(status);
  for (const item of await listDeployments(api, config, STANDING)) {
    if (terminal(item.readyState) && historical(item.meta?.githubCommitSha)) continue;
    const deployment = await detail(api, config, item.uid);
    requireThat(deployment.gitSource?.ref, "Unknown deployment source in standing inventory");
    if (deployment.gitSource.ref !== STANDING) continue;
    const sha = deployment.gitSource.sha;
    if (terminal(deployment.readyState) && historical(sha)) continue;
    requireThat(
      SHA.test(sha) && isOwnPreview(deployment, config, { ...selection, sha }, branch, endpoint),
      "Unverified standing deployment in inventory",
    );
    const status = deployment.readyState;
    requireThat(
      [...BUILD_STATES, "READY", "ERROR", "CANCELED"].includes(status),
      "Unknown deployment state",
    );
    if (operation && deployment.meta.previewOperation === operation) {
      requireThat(operation.startsWith(sha + ":"), "Operation commit mismatch");
      reconciled = true;
    }
    if (BUILD_STATES.includes(status))
      requireThat(sha === candidate, "Another commit is building; wait and reselect main");
    if (sha !== candidate || ["ERROR", "CANCELED"].includes(status)) continue;
    if (!match || (status === "READY" && match.readyState !== "READY")) match = deployment;
  }
  if (active?.gitSource.sha === candidate) {
    match = active;
    if (operation && active.meta.previewOperation === operation) {
      requireThat(operation.startsWith(candidate + ":"), "Serving operation commit mismatch");
      reconciled = true;
    }
  }
  requireThat(
    reconciled,
    "Unresolved deployment operation. Verify the provider record before another build",
  );
  if (match) assertPreviewScopes(before, config, selection, endpoint);
  return { selection, before, branch, endpoint, active, match };
}

async function ledger(client, initial) {
  const exists = await client.query("SELECT to_regclass('drizzle.__drizzle_migrations') AS ledger");
  if (initial) {
    const tables = await client.query(
      "SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname NOT IN ('pg_catalog','information_schema','pg_toast') AND c.relkind IN ('r','p','m') LIMIT 1",
    );
    requireThat(
      !exists.rows[0].ledger && !tables.rows.length,
      "First deployment requires a verified empty database",
    );
    return [];
  }
  requireThat(exists.rows[0].ledger, "Missing standing migration ledger");
  const { rows } = await client.query(
    'SELECT hash, created_at::text AS "createdAt" FROM drizzle.__drizzle_migrations ORDER BY created_at, id',
  );
  requireThat(
    rows.length && rows.every((row) => /^[0-9a-f]{64}$/.test(row.hash) && /^\d+$/.test(row.createdAt)),
    "Invalid migration ledger",
  );
  return rows;
}

function identify(state) {
  return {
    candidate: state.selection.sha,
    serving: state.active?.gitSource.sha ?? null,
    deploymentId: state.active?.id ?? null,
    endpointId: state.endpoint.id,
  };
}

export function ledgerDigest(rows) {
  return createHash("sha256")
    .update(JSON.stringify(rows.map((row) => [row.hash, row.createdAt])))
    .digest("hex");
}

export function validateDispatch(config, env, mode, selector) {
  requireThat(["prepare", "execute", "cleanup"].includes(mode), "Invalid Preview write mode", 2);
  parseArgs([mode, selector]);
  const requester = env.PREVIEW_REQUESTER_ID;
  const account = (id) => typeof id === "string" && /^[1-9][0-9]*$/.test(id);
  requireThat(account(requester), "Missing or invalid PREVIEW_REQUESTER_ID");
  if (mode === "cleanup") {
    const operator = env.PREVIEW_OPERATOR_ID;
    requireThat(
      account(operator) && operator !== requester && env.GITHUB_ACTOR_ID === operator,
      "Only a distinct Preview operator can clean up a branch",
    );
  } else {
    requireThat(
      env.GITHUB_ACTOR_ID === requester,
      "Only the configured Preview requester can build the standing Preview",
    );
  }
  requireThat(
    Boolean(env.GITHUB_ACTOR) && env.GITHUB_TRIGGERING_ACTOR === env.GITHUB_ACTOR,
    "Only the original account can rerun a Preview request",
  );
  requireThat(
    env.GITHUB_EVENT_NAME === "workflow_dispatch" &&
      env.GITHUB_REF === "refs/heads/main" &&
      env.GITHUB_REPOSITORY === config.repo &&
      env.GITHUB_WORKFLOW_REF ===
        `${config.repo}/.github/workflows/preview-provision.yml@refs/heads/main`,
    "Only a trusted main dispatch can change Preview",
  );
  requireThat(
    SHA.test(env.EXPECTED_COMMIT) && env.EXPECTED_COMMIT === env.GITHUB_SHA,
    "Expected current main commit",
  );
  requireThat(
    /^\d+$/.test(env.GITHUB_RUN_ID) && /^[1-9]\d*$/.test(env.GITHUB_RUN_ATTEMPT),
    "Invalid workflow run",
  );
  requireThat(
    /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(env.REQUEST_ID),
    "Invalid request identifier",
  );
  requireThat(
    ACTION_SHA.test(env.ACTION_COMMIT),
    "Missing or invalid running Preview action commit",
  );
  return {
    action_commit: env.ACTION_COMMIT,
    request_id: env.REQUEST_ID,
    product: config.repo.split("/")[1],
    commit: env.EXPECTED_COMMIT,
    run_id: env.GITHUB_RUN_ID,
    run_attempt: env.GITHUB_RUN_ATTEMPT,
  };
}

const operationFor = (request) =>
  [request.commit, request.run_id, request.run_attempt, request.request_id].join(":");

export async function prepare(api, config, request, Client) {
  const state = await inspect(api, config, request.commit);
  const intent = {
    ...request,
    operation: operationFor(request),
    deployment: state.match?.id ?? null,
    branchId: state.branch.id,
  };
  if (state.match) return { intent };
  const { direct } = await urls(api, config, state.branch, state.endpoint);
  const client = new Client({ connectionString: direct });
  try {
    await client.connect();
    const rows = await ledger(client, !state.active);
    const input = { ...identify(state), ledger: rows };
    return { intent: { ...intent, ...identify(state), ledgerDigest: ledgerDigest(rows) }, input };
  } finally {
    await client.end();
  }
}

export async function execute(
  api,
  config,
  request,
  intent,
  proof,
  result,
  { Client, cwd, migrate = migratePreview, sleep = delay, now = Date.now, signal },
) {
  result.action_commit = request.action_commit;
  result.failed_step = "verify intent";
  requireThat(
    ACTION_SHA.test(request.action_commit) &&
      Object.entries(request).every(([key, value]) => intent[key] === value) &&
      intent.operation === operationFor(request),
    "Intent belongs to another request, action commit or run attempt",
  );
  const state = await inspect(api, config, request.commit);
  const { selection, before, branch, endpoint } = state;
  const { project, team, name } = config.vercel;
  requireThat(intent.branchId === branch.id, "Standing branch changed after preparation");
  let deployment = state.match;
  if (deployment) {
    result.decision = deployment.readyState === "READY" ? "reused" : "joined";
  } else {
    requireThat(intent.deployment === null, "Prepared deployment disappeared; refusing a duplicate");
    result.failed_step = "verify rehearsal";
    const identity = identify(state);
    const verify = (live) => {
      requireThat(
        isDeepStrictEqual(identify(live), identity) &&
          live.branch.id === branch.id &&
          !live.match &&
          Object.entries(identity).every(([k, v]) => intent[k] === v) &&
          proof?.ledgerDigest === intent.ledgerDigest &&
          /^[a-f0-9]{64}$/.test(proof?.finalLedgerDigest) &&
          Object.entries(identity).every(([k, v]) => proof[k] === v) &&
          proof.clean === true &&
          proof.upgrade === true &&
          proof.readsAndWrites === true,
        "Missing or stale rehearsal evidence, target, assignment or ledger",
      );
    };
    verify(state);
    const connections = await urls(api, config, branch, endpoint);
    result.failed_step = "locked migration";
    let verified = false;
    await migrate({
      env: {
        GITHUB_ACTIONS: process.env.GITHUB_ACTIONS,
        MIGRATE_DATABASE_URL: connections.direct,
        ...(config.repo === "digio-nz/fcdispatch" && { FCD_MIGRATION_TARGET: "preview" }),
        ...(config.repo === "digio-nz/he-mobility" && { HEM_MIGRATION_TARGET: "preview" }),
        LOCK_KEY: config.migrationLockKey,
      },
      cwd,
      Client,
      signal,
      beforeMigrate: async (client) => {
        const live = await inspect(api, config, request.commit);
        verify(live);
        requireThat(
          ledgerDigest(await ledger(client, !state.active)) === intent.ledgerDigest,
          "Missing or stale rehearsal ledger",
        );
      },
      afterMigrate: async (client) => {
        requireThat(
          ledgerDigest(await ledger(client, false)) === proof.finalLedgerDigest,
          "Standing ledger differs from the final rehearsed ledger",
        );
        verified = true;
      },
    });
    requireThat(verified, "Missing locked verification of the final ledger");
    result.failed_step = "record operation";
    const fresh = await inspect(api, config, request.commit);
    verify(fresh);
    assertProductionUnchanged(before, fresh.before, "before provisioning");
    await writeVariables(api, config, selection, endpoint, connections, operationFor(request));
    const after = await snapshot(api, config);
    assertProductionUnchanged(before, after, "during provisioning");
    assertPreviewScopes(after, config, selection, endpoint);
    requireThat(
      branchValue(after, OPERATION) === intent.operation &&
        branchValue(after, MIGRATED) === request.commit,
      "Deployment operation was not persisted",
    );
    requireThat(
      isDeepStrictEqual(selection, await selectPreview(api, config, STANDING)),
      "Preview source changed before deployment",
    );
    result.failed_step = "create deployment";
    result.decision = "created";
    deployment = await api("vercel", `/v13/deployments?teamId=${team}`, {
      name,
      project,
      gitSource: { type: "github", repoId: selection.repoId, ref: STANDING, sha: selection.sha },
      meta: {
        previewDatabaseBranch: branch.id,
        previewDatabaseHost: endpoint.host,
        previewProvisioner: PROVISIONER,
        previewOperation: operationFor(request),
      },
    });
  }
  requireThat(
    /^dpl_[a-zA-Z0-9]+$/.test(deployment.id) && [undefined, null, "preview"].includes(deployment.target),
    "Invalid Preview deployment identifier or target",
  );
  result.deployment_id = deployment.id;
  const deadline = now() + BUILD_DEADLINE_MS;
  result.failed_step = "wait for deployment";
  while (now() < deadline) {
    const built = await detail(api, config, deployment.id);
    requireThat(
      isOwnPreview(built, config, selection, branch, endpoint) &&
        (result.decision !== "created" || built.meta.previewOperation === intent.operation),
      "Deployment read-back mismatch",
    );
    if (built.readyState === "READY") {
      result.failed_step = "standing address";
      if ((await assigned(api, config, selection, branch, endpoint))?.id === built.id) {
        assertProductionUnchanged(before, await snapshot(api, config), "during the Preview build");
        requireThat(
          isDeepStrictEqual(selection, await selectPreview(api, config, STANDING)),
          "Main changed during deployment",
        );
        result.failed_step = null;
        return result;
      }
    } else
      requireThat(
        BUILD_STATES.includes(built.readyState),
        `Deployment ${built.id} failed or was cancelled`,
      );
    await sleep(10000);
  }
  throw new ProvisionError(`Timed out waiting for deployment ${deployment.id} and standing address`);
}

export async function inventory(api, config) {
  const snapshotNow = await snapshot(api, config);
  const neon = await listBranches(api, config);
  const deployments = [];
  for (const listed of await listDeployments(api, config)) {
    const d = await detail(api, config, listed.uid);
    deployments.push({
      id: d.id,
      branch: d.gitSource?.ref,
      repoId: d.gitSource?.repoId,
      project: d.projectId,
      target: d.target,
      owner: d.meta?.previewProvisioner,
    });
  }
  return {
    neon: neon.map(({ id, name, project_id, parent_id }) => ({ id, name, project_id, parent_id })),
    envs: snapshotNow.envs
      .filter((e) => e.gitBranch)
      .map(({ id, key, gitBranch, target }) => ({ id, key, gitBranch, target })),
    deployments,
  };
}

export function parseArgs(argv) {
  const [mode, ...args] = argv;
  const cli = args.includes("--cli-auth");
  const index = args.indexOf("--root");
  const root = index === -1 ? "." : args.splice(index, 2)[1];
  if (cli) args.splice(args.indexOf("--cli-auth"), 1);
  const [selector] = args;
  const readOnly = ["check", "export"].includes(mode);
  const valid = ["test", "list"].includes(mode)
    ? args.length === 0
    : args.length === 1 &&
      ((selector === STANDING && (readOnly || ["prepare", "execute"].includes(mode))) ||
        (selector?.startsWith(BRANCH) && (readOnly || mode === "cleanup")));
  requireThat(
    root && valid && (!cli || readOnly || mode === "list"),
    "Invalid Preview operation or target",
    2,
  );
  if (selector?.startsWith(BRANCH)) assertEligibleRef(selector.slice(BRANCH.length));
  return { mode, selector, root, cli };
}

// Persist only bounded identifiers, never a provider response or connection string.
const artifactFields = {
  request_id: /^[0-9a-f-]{36}$/,
  product: /^[a-z0-9-]{1,100}$/,
  commit: SHA,
  action_commit: ACTION_SHA,
  run_id: /^\d{1,20}$/,
  run_attempt: /^\d{1,10}$/,
  operation: /^[a-f0-9]{40}:\d{1,20}:\d{1,10}:[a-f0-9-]{36}$/,
  deployment: /^dpl_[A-Za-z0-9]{1,80}$/,
  deployment_id: /^dpl_[A-Za-z0-9]{1,80}$/,
  branchId: /^br-[a-z0-9-]{1,100}$/,
  endpointId: /^ep-[a-z0-9-]{1,100}$/,
  serving: SHA,
  candidate: SHA,
  deploymentId: /^dpl_[A-Za-z0-9]{1,80}$/,
  ledgerDigest: /^[a-f0-9]{64}$/,
  decision: /^(created|joined|reused)$/,
  failed_step: /^(prepare|execute|verify intent|verify rehearsal|locked migration|record operation|create deployment|wait for deployment|standing address)$/,
};

export function writeEvidence(file, data, actionCommit) {
  if (data.failed_step === null) {
    requireThat(
      ACTION_SHA.test(actionCommit) && data.action_commit === actionCommit,
      "Missing or mismatched action commit in successful Preview result",
    );
  }
  for (const [field, value] of Object.entries(data)) {
    if (field === "ledger") {
      requireThat(Array.isArray(value) && value.every(row =>
        Object.keys(row).length === 2 && typeof row.hash === "string" && /^[a-f0-9]{64}$/.test(row.hash) &&
        typeof row.createdAt === "string" && /^\d{1,20}$/.test(row.createdAt)
      ), "Invalid ledger in evidence");
    } else {
      requireThat(Object.hasOwn(artifactFields, field) &&
        (value === null || (typeof value === "string" && artifactFields[field].test(value))),
        "Invalid field in Preview evidence");
    }
  }
  const content = JSON.stringify(data);
  if (!/^[a-zA-Z0-9_ ,":{}[\]\-]+$/.test(content)) throw new ProvisionError("Unexpected evidence format");
  writeFileSync(file, content, { mode: 0o600, flag: "wx" });
}

async function main(argv) {
  const { root, cli, mode, selector } = parseArgs(argv);
  const config = assertTrustedSources(root, process.env.ACTION_COMMIT || undefined);
  if (mode === "test") return runTests(root);
  const request = ["list", "check", "export"].includes(mode)
    ? null
    : validateDispatch(config, process.env, mode, selector);
  const api = apiClient(cli);
  if (mode === "list") return console.log(JSON.stringify(await inventory(api, config)));
  if (selector.startsWith(BRANCH)) {
    return console.log(
      JSON.stringify(
        await cleanupPreview(
          api,
          config,
          mode === "cleanup" ? mode : "check",
          selector.slice(BRANCH.length),
          request?.commit,
        ),
      ),
    );
  }
  if (["check", "export"].includes(mode)) {
    const { sha } = await selectPreview(api, config, STANDING);
    const state = await inspect(api, config, sha);
    assertPreviewScopes(state.before, config, state.selection, state.endpoint);
    return console.log(
      JSON.stringify({
        ...state.selection,
        branchId: state.branch.id,
        host: state.endpoint.host,
        verification: "metadata-only",
      }),
    );
  }
  const result = { ...request, deployment_id: null, decision: null, failed_step: mode };
  const file = (name) => join(process.env.RUNNER_TEMP, name + ".json");
  const write = (name, data) => writeEvidence(file(name), data, request.action_commit);
  const read = (name) => JSON.parse(readFileSync(file(name), "utf8"));
  try {
    const driver = join(process.env.RUNNER_TEMP, "preview-driver/node_modules/pg");
    const { Client } = createRequire(import.meta.url)(driver);
    if (mode === "prepare") {
      const { intent, input } = await prepare(api, config, request, Client);
      write("preview-intent", intent);
      if (input) write("migration-input", input);
      appendFileSync(process.env.GITHUB_OUTPUT, `rehearse=${Boolean(input)}\n`);
      return;
    }
    const intent = read("preview-intent");
    const proof = intent.deployment ? null : read("rehearsal/migration-proof");
    const interrupted = new AbortController();
    for (const name of ["SIGINT", "SIGTERM"]) process.on(name, () => interrupted.abort());
    await execute(api, config, request, intent, proof, result, {
      Client,
      cwd: resolve(root),
      signal: interrupted.signal,
    });
  } finally {
    write("preview-result", result);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(
      `[preview-provision] ${error instanceof ProvisionError ? error.message : "Provisioning failed; details withheld"}`,
    );
    process.exitCode = error instanceof ProvisionError ? error.exitCode : 1;
  });
}
