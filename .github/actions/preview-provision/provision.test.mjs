// Offline fixtures only: stub APIs, no network and no credential.
// PREVIEW_PROVISION_CONFIGS adds real product configurations, separated by ":".
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { assertPreviewDatabase } from "./guard.mjs";
import {
  apiClient,
  assertDeletable,
  assertTrustedSources,
  parseArgs,
  parseConfig,
  provisionPreview,
  selectPreview,
  SOURCES,
} from "./provision.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const SHA = "a".repeat(40);
const OTHER_SHA = "b".repeat(40);
const PR = "pr:7";
const FEATURE = "feature/example";

const threeVariables = {
  schema: 1,
  repo: "digio-nz/full-three",
  vercel: { project: "prj_three", team: "team_shared", name: "full-three" },
  neon: {
    project: "three-preview-1",
    root: { branch: "br-three-root", endpoint: "ep-three-root" },
    hostSuffix: ".c-5.eu-central-1.aws.neon.tech",
    database: "neondb",
    role: "neondb_owner",
  },
  variables: {
    pooled: ["DATABASE_URL"],
    direct: ["DATABASE_URL_UNPOOLED", "DATABASE_URL_DIRECT"],
  },
};
const twoVariables = {
  schema: 1,
  repo: "digio-nz/full-two",
  vercel: { project: "prj_two", team: "team_shared", name: "full-two" },
  neon: {
    project: "two-preview-2",
    root: { branch: "br-two-root", endpoint: "ep-two-root" },
    hostSuffix: ".c-7.eu-central-1.aws.neon.tech",
    database: "two_preview",
    role: "two_preview_owner",
  },
  variables: { pooled: ["DATABASE_URL"], direct: ["DATABASE_URL_UNPOOLED"] },
};
const extra = (process.env.PREVIEW_PROVISION_CONFIGS ?? "")
  .split(":")
  .filter(Boolean)
  .map((path) => JSON.parse(readFileSync(path, "utf8")));
const CONFIGS = [threeVariables, twoVariables, ...extra];

const hostOf = (config) => `ep-fixture${config.neon.hostSuffix}`;
const uriOf = (config, pooled = false) =>
  `postgresql://${config.neon.role}:fixture-only@${
    pooled ? `ep-fixture-pooler${config.neon.hostSuffix}` : hostOf(config)
  }/${config.neon.database}?sslmode=require`;

function fixture(config) {
  const { neon, vercel, repo } = config;
  const [org, name] = repo.split("/");
  const parent = { id: neon.root.branch, project_id: neon.project, name: "preview" };
  const child = {
    id: "br-fixture",
    project_id: neon.project,
    parent_id: neon.root.branch,
    name: `preview/${FEATURE}`,
  };
  const project = {
    id: vercel.project,
    accountId: vercel.team,
    link: { org, repo: name, productionBranch: "main", repoId: 42 },
    ssoProtection: { deploymentType: "all_except_custom_domains" },
    autoAssignCustomDomains: false,
    gitForkProtection: true,
    customEnvironments: [],
    targets: { production: { id: "dpl_PROD" }, preview: {} },
  };
  const pr = {
    state: "open",
    user: { login: "person" },
    base: { ref: "main", repo: { full_name: repo, id: 42 } },
    head: { ref: FEATURE, sha: SHA, repo: { full_name: repo, id: 42 } },
  };
  const ciRun = (overrides = {}) => ({
    id: 555,
    path: ".github/workflows/ci.yml",
    status: "completed",
    conclusion: "success",
    event: "pull_request",
    head_sha: SHA,
    head_branch: FEATURE,
    repository: { full_name: repo },
    head_repository: { full_name: repo },
    pull_requests: [{ number: 7, base: { ref: "main", repo: { full_name: repo } } }],
    ...overrides,
  });
  const production = {
    id: "prod",
    key: "DATABASE_URL",
    target: ["production"],
    type: "sensitive",
    value: "withheld",
    updatedAt: 1,
  };
  const state = {
    parent,
    child,
    project,
    pr,
    production,
    branches: [],
    envs: [production],
    endpoint: {
      id: "ep-fixture",
      branch_id: child.id,
      host: hostOf(config),
      type: "read_write",
      disabled: false,
    },
    rootEndpoints: [{ id: neon.root.endpoint }],
    readyState: "READY",
    returnedTarget: null,
    returnedSha: SHA,
    standingSha: SHA,
    race: false,
    stale: false,
    wrongUri: false,
    ignoredWrite: false,
    productionDrift: false,
    productionTargetDrift: false,
    driftDuringBuild: false,
    coupledReadBack: false,
    failedWrite: false,
    envPagination: undefined,
    prReads: 0,
    ciRun: ciRun(),
    runs: [ciRun(), ciRun({ id: 556, event: "merge_group", head_branch: "gh-readonly-queue/x" })],
    openPulls: [{ number: 7 }],
    files: [{ filename: "src/app.ts" }],
    deployments: [],
  };
  const detail = (id) => ({
    id,
    url: `${vercel.name}-${id.toLowerCase().replace("_", "-")}.vercel.app`,
    projectId: vercel.project,
    target: state.returnedTarget,
    readyState: state.readyState,
    gitSource: {
      type: "github",
      repoId: 42,
      ref: state.deployRef ?? state.pr.head.ref,
      sha: state.returnedSha,
    },
    meta: {
      previewDatabaseBranch: child.id,
      previewDatabaseHost: state.endpoint.host,
      previewProvisioner: "v1",
    },
  });
  const calls = [];
  const api = async (service, path, body, method = body === undefined ? "GET" : "POST") => {
    calls.push({ service, path, body, method });
    let result;
    if (method === "DELETE") {
      const id = path.split("?")[0].split("/").pop();
      if (state.failDelete?.includes(id)) throw new Error("Refused delete");
      const lists = {
        [`/v13/deployments/${id}`]: "deployments",
        [`/v9/projects/${vercel.project}/env/${id}`]: "envs",
        [`/projects/${neon.project}/branches/${id}`]: "branches",
      };
      const list = lists[path.split("?")[0]];
      if (!list) throw new Error(`Unexpected fixture delete ${service} ${path}`);
      const key = list === "deployments" ? "uid" : "id";
      state[list] = state[list].filter((x) => x[key] !== id);
      if (state.driftOnDelete) state.production.updatedAt = 4;
      return {};
    }
    if (service === "github" && path === `/repos/${repo}/pulls/7`) {
      state.prReads += 1;
      result =
        state.stale && state.prReads > 1 ? { ...pr, head: { ...pr.head, sha: OTHER_SHA } } : pr;
    } else if (service === "github" && path.startsWith(`/repos/${repo}/pulls/7/files?`)) {
      const query = new URLSearchParams(path.split("?")[1]);
      const size = Number(query.get("per_page"));
      const start = (Number(query.get("page")) - 1) * size;
      result = state.files.slice(start, start + size);
    } else if (service === "github" && path.startsWith(`/repos/${repo}/actions/runs?`)) {
      const query = new URLSearchParams(path.split("?")[1]);
      const sha = query.get("head_sha");
      const size = Number(query.get("per_page"));
      const start = (Number(query.get("page") ?? 1) - 1) * size;
      const runs = query.has("status") ? state.filteredRuns ?? state.runs : state.runs;
      result = { workflow_runs: runs.filter((run) => run.head_sha === sha).slice(start, start + size) };
    } else if (service === "github" && path === `/repos/${repo}/actions/runs/555`)
      result = state.ciRun;
    else if (service === "github" && path.startsWith(`/repos/${repo}/pulls?`))
      result = state.openPulls;
    else if (service === "github" && path === `/repos/${repo}`) result = { id: 42 };
    else if (service === "github" && path.endsWith("/git/ref/heads/main"))
      result = { object: { sha: SHA } };
    else if (service === "github" && path.endsWith("/git/ref/heads/standing-preview"))
      result = { object: { sha: state.standingSha } };
    else if (path.startsWith(`/v9/projects/${vercel.project}?`)) result = project;
    else if (path.startsWith(`/v10/projects/${vercel.project}/env?`)) {
      if (body && !state.ignoredWrite) {
        for (const [i, env] of body.entries()) {
          const existing = state.envs.find(
            (old) =>
              old.key === env.key &&
              (old.gitBranch ?? null) === env.gitBranch &&
              old.target.some((target) => env.target.includes(target)),
          );
          const replacement = {
            ...env,
            id: existing?.id ?? `preview-${state.envs.length}-${i}`,
            ...(state.coupledReadBack ? { configurationId: "icfg_coupled" } : {}),
          };
          if (existing) Object.assign(existing, replacement);
          else state.envs.push(replacement);
        }
        if (state.productionDrift) state.production.updatedAt = 2;
        if (state.productionTargetDrift) project.targets.production.id = "dpl_OTHER";
      }
      result = body
        ? { created: body, failed: state.failedWrite ? [{ error: { code: "fixture" } }] : [] }
        : { envs: state.envs, pagination: state.envPagination };
    } else if (path === `/projects/${neon.project}/branches/${neon.root.branch}`)
      result = { branch: parent };
    else if (path === `/projects/${neon.project}/branches/${neon.root.branch}/endpoints`)
      result = { endpoints: state.rootEndpoints };
    else if (path === `/projects/${neon.project}/branches` && body) {
      state.branches.push(child);
      if (state.race) throw new Error("Lost create response");
      result = { branch: child };
    } else if (path.startsWith(`/projects/${neon.project}/branches?`))
      result = { branches: state.branches };
    else if (path === `/projects/${neon.project}/branches/${child.id}/endpoints`)
      result = { endpoints: [state.endpoint] };
    else if (path.startsWith(`/projects/${neon.project}/connection_uri?`))
      result = {
        uri: state.wrongUri
          ? uriOf(config).replace(hostOf(config), "production.example.invalid")
          : uriOf(config, path.endsWith("pooled=true")),
      };
    else if (path.startsWith("/v7/deployments?")) result = { deployments: state.deployments };
    else if (path.startsWith("/v13/deployments?")) {
      state.deployRef = body.gitSource.ref;
      state.readyState = state.retryReadyState ?? state.readyState;
      result = { ...detail("dpl_TEST"), readyState: "QUEUED" };
    } else if (path.startsWith("/v13/deployments/dpl_TEST?")) {
      project.targets.preview = { id: "dpl_TEST" };
      if (state.driftDuringBuild) state.production.updatedAt = 3;
      result = detail("dpl_TEST");
    } else if (path.startsWith("/v13/deployments/")) {
      const id = path.split("/")[3].split("?")[0];
      const existing = state.deployments.find((d) => d.uid === id);
      result = { ...detail(id), ...existing.detail };
    } else throw new Error(`Unexpected fixture request ${service} ${path}`);
    if (path.startsWith("/v13/deployments/") && new URLSearchParams(path.split("?")[1]).get("withGitRepoInfo") !== "true") delete result.gitSource;
    return structuredClone(result);
  };
  return {
    api,
    state,
    calls,
    writes: () => calls.filter((call) => call.method !== "GET"),
  };
}

const finding = (error) => error.exitCode === 1;

const deploymentRequested = (f) =>
  f.writes().some((call) => call.path.startsWith("/v13/deployments"));

for (const config of CONFIGS) {
  describe(`provisioning ${config.repo}`, () => {
    const { neon, vercel, variables } = config;

    it("accepts the configuration", () => {
      assert.equal(parseConfig(config), config);
    });

    it("creates from the explicit root, scopes credentials to Preview and deploys the exact head", async () => {
      const f = fixture(config);
      const result = await provisionPreview(f.api, config, "apply", PR);
      assert.equal(result.sha, SHA);
      assert.equal(result.branchId, "br-fixture");
      assert.equal(result.deploymentId, "dpl_TEST");
      assert.deepEqual(
        f.writes().map((call) => [call.service, call.path.split("?")[0]]),
        [
          ["neon", `/projects/${neon.project}/branches`],
          ["vercel", `/v10/projects/${vercel.project}/env`],
          ["vercel", "/v13/deployments"],
        ],
      );
      const [branchWrite, envWrite, deployWrite] = f.writes();
      assert.deepEqual(branchWrite.body, {
        branch: { name: `preview/${FEATURE}`, parent_id: neon.root.branch },
        endpoints: [{ type: "read_write" }],
      });
      const scoped = { target: ["preview"], gitBranch: FEATURE };
      assert.deepEqual(envWrite.body, [
        ...variables.pooled.map((key) => ({
          key,
          value: uriOf(config, true),
          type: "sensitive",
          ...scoped,
        })),
        ...variables.direct.map((key) => ({
          key,
          value: uriOf(config),
          type: "sensitive",
          ...scoped,
        })),
        { key: "PREVIEW_DATABASE_HOST", value: hostOf(config), type: "plain", ...scoped },
      ]);
      assert.deepEqual(deployWrite.body, {
        name: vercel.name,
        project: vercel.project,
        gitSource: { type: "github", repoId: 42, ref: FEATURE, sha: SHA },
        meta: {
          previewDatabaseBranch: "br-fixture",
          previewDatabaseHost: hostOf(config),
          previewProvisioner: "v1",
        },
      });
      assert.ok(!JSON.stringify(result).includes("fixture-only"));
    });

    it("preserves the Production entry and target through a complete run", async () => {
      const f = fixture(config);
      const before = structuredClone([f.state.production, f.state.project.targets.production]);
      await provisionPreview(f.api, config, "apply", PR);
      assert.deepEqual([f.state.envs[0], f.state.project.targets.production], before);
      assert.ok(f.writes().every((call) => !JSON.stringify(call.body).includes('"production"')));
    });

    it("fails a read-only check on missing provisioning without creating anything", async () => {
      const f = fixture(config);
      await assert.rejects(provisionPreview(f.api, config, "check", PR), /branch is missing/);
      assert.deepEqual(f.writes(), []);
    });

    for (const race of [false, true]) {
      it(`reuses a verified branch after an existing branch or lost create response, race=${race}`, async () => {
        const f = fixture(config);
        f.state.race = race;
        if (!race) f.state.branches.push(f.state.child);
        await provisionPreview(f.api, config, "apply", PR);
        assert.equal(f.writes().filter((call) => call.service === "neon").length, race ? 1 : 0);
        f.calls.length = 0;
        const checked = await provisionPreview(f.api, config, "check", PR);
        assert.equal(checked.verification, "metadata-only");
        assert.deepEqual(f.writes(), []);
      });
    }

    const refusals = {
      closed: (s) => (s.pr.state = "closed"),
      fork: (s) => (s.pr.head.repo.full_name = "outside/product"),
      "deleted fork": (s) => (s.pr.head.repo = null),
      main: (s) => (s.pr.head.ref = "main"),
      "standing as PR head": (s) => (s.pr.head.ref = "standing-preview"),
      "merge queue": (s) => (s.pr.head.ref = "gh-readonly-queue/main/pr-7"),
      "short SHA": (s) => (s.pr.head.sha = "abc123"),
      "control character in ref": (s) => (s.pr.head.ref = "feature\nexample"),
      "other base": (s) => (s.pr.base.ref = "release"),
      protection: (s) => (s.project.ssoProtection.deploymentType = "none"),
      promotion: (s) => (s.project.autoAssignCustomDomains = true),
      "other Vercel repository": (s) => (s.project.link.repo = "other"),
      "other Vercel repository ID": (s) => (s.project.link.repoId = 43),
      "other Production branch": (s) => (s.project.link.productionBranch = "release"),
      "missing Production target": (s) => Reflect.deleteProperty(s.project.targets, "production"),
      "missing Production database": (s) => (s.production.key = "OTHER"),
      "root with a parent": (s) => (s.parent.parent_id = "br-production"),
      "root renamed": (s) => (s.parent.name = "production"),
      "root from another project": (s) => (s.parent.project_id = "production-project"),
      "root on another endpoint": (s) => (s.rootEndpoints = [{ id: "ep-production" }]),
      "child from Production": (s) => {
        s.child.parent_id = "br-production";
        s.branches.push(s.child);
      },
      "child in another project": (s) => {
        s.child.project_id = "production-project";
        s.branches.push(s.child);
      },
      "child that expires": (s) => {
        s.child.expires_at = "2030-01-01T00:00:00Z";
        s.branches.push(s.child);
      },
      "child is the root": (s) => {
        s.child.id = neon.root.branch;
        s.branches.push(s.child);
      },
      duplicate: (s) => s.branches.push(s.child, s.child),
      "child on the root endpoint": (s) => {
        s.endpoint.id = neon.root.endpoint;
        s.endpoint.host = `${neon.root.endpoint}${neon.hostSuffix}`;
        s.branches.push(s.child);
      },
      "child in another host class": (s) => {
        s.endpoint.host = "ep-fixture.c-9.eu-central-1.aws.neon.tech";
        s.branches.push(s.child);
      },
      "ref alias for main": (s) => (s.pr.head.ref = "refs/heads/main"),
      "short ref alias for main": (s) => (s.pr.head.ref = "heads/main"),
      "fork protection off": (s) => (s.project.gitForkProtection = false),
      "custom environment": (s) => s.project.customEnvironments.push({ id: "env_x" }),
      "incomplete Vercel inventory": (s) => (s.envPagination = { next: 123 }),
      "database variable shared with Production": (s) =>
        s.envs.push({
          id: "shared",
          key: "DATABASE_URL_UNPOOLED",
          target: ["production", "preview"],
          type: "encrypted",
        }),
      "integration-owned Preview variable": (s) =>
        s.envs.push({
          id: "legacy",
          key: "DATABASE_URL",
          target: ["preview"],
          type: "encrypted",
          configurationId: "icfg_coupled",
        }),
    };
    for (const [kind, arrange] of Object.entries(refusals)) {
      it(`refuses ${kind} before any write`, async () => {
        const f = fixture(config);
        arrange(f.state);
        await assert.rejects(provisionPreview(f.api, config, "apply", PR), finding);
        assert.deepEqual(f.writes(), []);
      });
    }

    it("finds CI when GitHub's success filter returns only another workflow", async () => {
      const f = fixture(config);
      const other = { ...f.state.ciRun, id: 557, path: ".github/workflows/other.yml" };
      f.state.filteredRuns = [other];
      f.state.runs = [other, f.state.ciRun];
      const result = await provisionPreview(f.api, config, "apply", PR);
      assert.equal(result.deploymentId, "dpl_TEST");
    });

    it("finds CI after a full page of failed runs", async () => {
      const f = fixture(config);
      const failed = Array.from({ length: 100 }, (_, id) => ({
        ...f.state.ciRun,
        id,
        conclusion: "failure",
      }));
      f.state.runs = [...failed, f.state.ciRun];
      const result = await provisionPreview(f.api, config, "apply", PR);
      assert.equal(result.deploymentId, "dpl_TEST");
    });

    const prProof = (s, change) => (s.runs = [{ ...s.ciRun, ...change(s.ciRun) }]);
    const proofRefusals = {
      "missing CI proof": (s) => (s.runs = []),
      "two pages without a successful CI run": (s) =>
        (s.runs = Array.from({ length: 101 }, (_, id) => ({ ...s.ciRun, id, conclusion: "failure" }))),
      "failed CI": (s) => prProof(s, () => ({ conclusion: "failure" })),
      "cancelled CI": (s) => prProof(s, () => ({ conclusion: "cancelled" })),
      "CI still running": (s) => prProof(s, () => ({ status: "in_progress", conclusion: null })),
      "a workflow named CI at another path": (s) =>
        prProof(s, () => ({ path: ".github/workflows/other.yml" })),
      "CI from a fork": (s) => prProof(s, () => ({ head_repository: { full_name: "outside/x" } })),
      "CI in another repository": (s) => prProof(s, () => ({ repository: { full_name: "other/y" } })),
      "CI for an older head": (s) => prProof(s, () => ({ head_sha: OTHER_SHA })),
      "merge-group proof for a PR": (s) => prProof(s, () => ({ event: "merge_group" })),
    };
    for (const [kind, arrange] of Object.entries(proofRefusals)) {
      it(`refuses ${kind} before any write`, async () => {
        const f = fixture(config);
        arrange(f.state);
        await assert.rejects(provisionPreview(f.api, config, "apply", PR), finding);
        assert.deepEqual(f.writes(), []);
      });
    }

    it("deploys a draft PR on a manual dispatch", async () => {
      const f = fixture(config);
      f.state.pr.draft = true;
      const result = await provisionPreview(f.api, config, "apply", PR);
      assert.equal(result.deploymentId, "dpl_TEST");
    });

    it("refuses a ci-run selector as invalid input before any API request", async () => {
      const f = fixture(config);
      await assert.rejects(
        provisionPreview(f.api, config, "apply", "ci-run:555"),
        (error) => error.exitCode === 2,
      );
      assert.deepEqual(f.calls, []);
    });

    const existing = (uid, readyState, detail = {}) => ({
      uid,
      readyState,
      target: null,
      detail: { readyState: "READY", ...detail },
    });

    for (const state of ["QUEUED", "BUILDING", "READY"]) {
      it(`reuses this provisioner's ${state} deployment of the same head`, async () => {
        const f = fixture(config);
        f.state.branches.push(f.state.child);
        f.state.deployments = [existing("dpl_OLD", state)];
        const result = await provisionPreview(f.api, config, "apply", PR);
        assert.equal(result.deploymentId, "dpl_OLD");
        assert.equal(deploymentRequested(f), false);
        const query = new URLSearchParams(
          f.calls.find((call) => call.path.startsWith("/v7/")).path.split("?")[1],
        );
        assert.deepEqual(
          [query.get("projectId"), query.get("sha"), query.get("branch")],
          [vercel.project, SHA, FEATURE],
        );
      });
    }

    const notReusable = {
      error: existing("dpl_OLD", "ERROR"),
      canceled: existing("dpl_OLD", "CANCELED"),
      "error on read-back": existing("dpl_OLD", "READY", { readyState: "ERROR" }),
      "production target": existing("dpl_OLD", "READY", { target: "production" }),
      "another head": existing("dpl_OLD", "READY", {
        gitSource: { type: "github", repoId: 42, ref: FEATURE, sha: OTHER_SHA },
      }),
      "another branch": existing("dpl_OLD", "READY", {
        gitSource: { type: "github", repoId: 42, ref: "other", sha: SHA },
      }),
      "an automatic Git build": existing("dpl_OLD", "READY", { meta: {} }),
      "another database branch": existing("dpl_OLD", "READY", {
        meta: {
          previewDatabaseBranch: "br-other",
          previewDatabaseHost: hostOf(config),
          previewProvisioner: "v1",
        },
      }),
      "another endpoint host": existing("dpl_OLD", "READY", {
        meta: {
          previewDatabaseBranch: "br-fixture",
          previewDatabaseHost: `ep-other${neon.hostSuffix}`,
          previewProvisioner: "v1",
        },
      }),
    };
    for (const [kind, deployment] of Object.entries(notReusable)) {
      it(`deploys afresh instead of reusing ${kind}`, async () => {
        const f = fixture(config);
        f.state.deployments = [deployment];
        const result = await provisionPreview(f.api, config, "apply", PR);
        assert.equal(result.deploymentId, "dpl_TEST");
        assert.equal(deploymentRequested(f), true);
      });
    }

    it("refuses the standing Preview without merge-group or push proof", async () => {
      const f = fixture(config);
      f.state.child.name = "preview/standing-preview";
      f.state.runs = f.state.runs.filter((run) => run.event === "pull_request");
      await assert.rejects(provisionPreview(f.api, config, "apply", "standing-preview"), finding);
      assert.deepEqual(f.writes(), []);
    });

    for (const kind of [
      "wrongUri",
      "ignoredWrite",
      "productionDrift",
      "productionTargetDrift",
      "coupledReadBack",
      "failedWrite",
      "stale",
    ]) {
      it(`refuses ${kind} before requesting a deployment`, async () => {
        const f = fixture(config);
        f.state[kind] = true;
        await assert.rejects(provisionPreview(f.api, config, "apply", PR), finding);
        assert.equal(deploymentRequested(f), false);
      });
    }

    const readBacks = {
      production: (s) => (s.returnedTarget = "production"),
      "wrong-sha": (s) => (s.returnedSha = OTHER_SHA),
      error: (s) => (s.readyState = "ERROR"),
      "production drift during the build": (s) => (s.driftDuringBuild = true),
    };
    for (const [kind, arrange] of Object.entries(readBacks)) {
      it(`does not report success for ${kind} deployment read-back`, async () => {
        const f = fixture(config);
        arrange(f.state);
        await assert.rejects(provisionPreview(f.api, config, "apply", PR), finding);
      });
    }

    it("requires the standing mirror to equal current main", async () => {
      const f = fixture(config);
      assert.deepEqual(await selectPreview(f.api, config, "standing-preview"), {
        branch: "standing-preview",
        sha: SHA,
        repoId: 42,
      });
      f.state.standingSha = OTHER_SHA;
      await assert.rejects(
        selectPreview(f.api, config, "standing-preview"),
        /does not match current main/,
      );
      assert.deepEqual(f.writes(), []);
    });

    it("provisions the standing branch only under the Preview name", async () => {
      const f = fixture(config);
      f.state.child.name = "preview/standing-preview";
      await provisionPreview(f.api, config, "apply", "standing-preview");
      assert.equal(f.writes()[0].body.branch.name, "preview/standing-preview");
      assert.ok(f.writes()[1].body.every((env) => env.gitBranch === "standing-preview"));
      assert.equal(f.writes()[2].body.gitSource.ref, "standing-preview");
    });

    it("fails when API latency exhausts the build polling deadline", async (t) => {
      const f = fixture(config);
      f.state.readyState = "BUILDING";
      let now = 0;
      t.mock.method(Date, "now", () => now);
      const slow = async (service, path, body) => {
        const result = await f.api(service, path, body);
        if (path.startsWith("/v13/deployments/dpl_TEST?")) now = 20 * 60 * 1000;
        return result;
      };
      await assert.rejects(provisionPreview(slow, config, "apply", PR), /within twenty minutes/);
    });
  });

  describe(`cleanup for ${config.repo}`, () => {
    const { neon, vercel } = config;
    const CLEANUP = `branch:${FEATURE}`;
    const scoped = (id, key, gitBranch, target = ["preview"]) => ({
      id,
      key,
      gitBranch,
      target,
      type: "sensitive",
    });
    const sibling = (id, name) => ({ id, project_id: neon.project, parent_id: neon.root.branch, name });

    function closed() {
      const f = fixture(config);
      const s = f.state;
      s.openPulls = [];
      s.branches = [
        s.parent,
        s.child,
        sibling("br-standing", "preview/standing-preview"),
        sibling("br-other", "preview/other"),
      ];
      s.envs.push(
        { id: "unscoped", key: "DATABASE_URL", target: ["preview"], type: "sensitive" },
        ...[...config.variables.pooled, ...config.variables.direct, "PREVIEW_DATABASE_HOST"].map(
          (key, i) => scoped(`mine-${i}`, key, FEATURE),
        ),
        scoped("other", "DATABASE_URL", "other"),
        scoped("standing", "DATABASE_URL", "standing-preview"),
      );
      s.deployments = [
        { uid: "dpl_MINE", readyState: "READY", target: null, detail: {} },
        {
          uid: "dpl_META",
          readyState: "READY",
          target: null,
          detail: { gitSource: { type: "github", repoId: 42, ref: "other", sha: SHA } },
        },
      ];
      return f;
    }
    const mine = (f) => f.state.envs.filter((env) => env.gitBranch === FEATURE);
    const kept = (f) => [
      f.state.branches.map((b) => b.id),
      f.state.envs.map((env) => env.id),
      f.state.deployments.map((d) => d.uid),
    ];

    it("deletes the branch's deployments, branch-scoped variables and Neon branch, in that order", async () => {
      const f = closed();
      const ids = mine(f).map((env) => env.id);
      const result = await provisionPreview(f.api, config, "apply", CLEANUP);
      assert.deepEqual(
        f.writes().map((call) => [call.method, call.service, call.path.split("?")[0]]),
        [
          ["DELETE", "vercel", "/v13/deployments/dpl_MINE"],
          ...ids.map((id) => ["DELETE", "vercel", `/v9/projects/${vercel.project}/env/${id}`]),
          ["DELETE", "neon", `/projects/${neon.project}/branches/br-fixture`],
        ],
      );
      assert.equal(result.deleted.length, ids.length + 2);
      assert.deepEqual(kept(f), [
        [neon.root.branch, "br-standing", "br-other"],
        ["prod", "unscoped", "other", "standing"],
        ["dpl_META"],
      ]);
      const listed = new URLSearchParams(
        f.calls.find((call) => call.path.startsWith("/v7/")).path.split("?")[1],
      );
      assert.equal(listed.get("branch"), FEATURE);
      const pulls = new URLSearchParams(
        f.calls.find((call) => call.path.includes("/pulls?")).path.split("?")[1],
      );
      assert.deepEqual(
        [pulls.get("state"), pulls.get("base"), pulls.get("head")],
        ["open", "main", `${config.repo.split("/")[0]}:${FEATURE}`],
      );
    });

    it("succeeds with no write when the branch's resources are already gone, and check then passes", async () => {
      const f = closed();
      await provisionPreview(f.api, config, "apply", CLEANUP);
      f.calls.length = 0;
      const again = await provisionPreview(f.api, config, "apply", CLEANUP);
      assert.deepEqual(again.deleted, []);
      assert.deepEqual(await provisionPreview(f.api, config, "check", CLEANUP), {
        branch: FEATURE,
        remaining: [],
      });
      assert.deepEqual(f.writes(), []);
    });

    it("fails a check that finds resources, names them and deletes nothing", async () => {
      const f = closed();
      await assert.rejects(provisionPreview(f.api, config, "check", CLEANUP), (error) => {
        assert.equal(error.exitCode, 1);
        assert.match(error.message, /Vercel deployment dpl_MINE/);
        assert.match(error.message, /Neon branch br-fixture/);
        assert.match(error.message, /Vercel variable DATABASE_URL \(mine-0\)/);
        return true;
      });
      assert.deepEqual(f.writes(), []);
    });

    it("keeps a branch that has an open PR into main", async () => {
      const f = closed();
      f.state.openPulls = [{ number: 9 }];
      await assert.rejects(provisionPreview(f.api, config, "apply", CLEANUP), /open PR #9/);
      assert.deepEqual(f.writes(), []);
    });

    it("tries each deletion, then names each resource that it could not delete", async () => {
      const f = closed();
      f.state.failDelete = ["dpl_MINE", "br-fixture"];
      await assert.rejects(provisionPreview(f.api, config, "apply", CLEANUP), (error) => {
        assert.equal(error.exitCode, 1);
        assert.match(
          error.message,
          /Vercel deployment dpl_MINE \(Refused delete\); Neon branch br-fixture \(preview\/feature\/example\) \(Refused delete\)/,
        );
        return true;
      });
      assert.deepEqual(mine(f), []);
    });

    it("counts a failed request for a resource that is gone as deleted", async () => {
      const f = closed();
      const api = async (service, path, body, method) => {
        const result = await f.api(service, path, body, method);
        if (path.startsWith("/v13/deployments/dpl_MINE?") && method === "DELETE") {
          throw new Error("Lost delete response");
        }
        return result;
      };
      const result = await provisionPreview(api, config, "apply", CLEANUP);
      assert.ok(result.deleted.includes("Vercel deployment dpl_MINE"));
    });

    it("reads every page of the branch's deployments", async () => {
      const f = closed();
      const api = async (service, path, body, method) => {
        if (path.startsWith("/v7/deployments?") && method === undefined) {
          const until = new URLSearchParams(path.split("?")[1]).get("until");
          f.calls.push({ service, path, method: "GET" });
          if (!until) return { deployments: [], pagination: { next: 1700 } };
        }
        return f.api(service, path, body, method);
      };
      const result = await provisionPreview(api, config, "apply", CLEANUP);
      assert.ok(result.deleted.includes("Vercel deployment dpl_MINE"));
      assert.ok(f.calls.some((call) => call.path.includes("until=1700")));
    });

    it("refuses the whole cleanup when a deployment of the branch belongs to another repository", async () => {
      const f = closed();
      f.state.deployments[0].detail = { gitSource: { type: "github", repoId: 43, ref: FEATURE, sha: SHA } };
      await assert.rejects(provisionPreview(f.api, config, "apply", CLEANUP), /dpl_MINE/);
      assert.deepEqual(f.writes(), []);
    });

    it("fails when Production changes during cleanup", async () => {
      const f = closed();
      f.state.driftOnDelete = true;
      await assert.rejects(provisionPreview(f.api, config, "apply", CLEANUP), /Production configuration changed/);
    });

    for (const [kind, ref] of Object.entries({
      main: "main",
      "the standing branch": "standing-preview",
      "a merge-queue branch": "gh-readonly-queue/main/pr-7",
      "a ref alias": "refs/heads/feature",
      "a control character": "feature\nexample",
      "an empty name": "",
    })) {
      it(`refuses ${kind} before any API request`, async () => {
        const f = closed();
        await assert.rejects(provisionPreview(f.api, config, "apply", `branch:${ref}`), finding);
        assert.deepEqual(f.calls, []);
      });
    }

    const plan = () => ({
      neon: [{ id: "br-fixture", project_id: neon.project, parent_id: neon.root.branch, name: `preview/${FEATURE}` }],
      envs: [scoped("mine", "DATABASE_URL", FEATURE)],
      deployments: [
        { id: "dpl_MINE", target: null, projectId: vercel.project, gitSource: { ref: FEATURE, repoId: 42 } },
      ],
    });
    const production = { target: "dpl_PROD", repoId: 42 };
    it("passes a plan of this branch's Preview resources", () => {
      assert.doesNotThrow(() => assertDeletable(plan(), config, FEATURE, production));
    });
    const guarded = {
      "the root branch": (p) => (p.neon[0] = { ...p.neon[0], id: neon.root.branch, parent_id: undefined }),
      "the root branch ID": (p) => (p.neon[0].id = neon.root.branch),
      "the root branch by name": (p) => (p.neon[0].name = "preview"),
      "the standing Neon branch": (p) => (p.neon[0].name = "preview/standing-preview"),
      "a branch from another parent": (p) => (p.neon[0].parent_id = "br-production"),
      "a branch in another project": (p) => (p.neon[0].project_id = "production-project"),
      "a variable with no branch scope": (p) => Reflect.deleteProperty(p.envs[0], "gitBranch"),
      "a variable of another branch": (p) => (p.envs[0].gitBranch = "other"),
      "a standing variable": (p) => (p.envs[0].gitBranch = "standing-preview"),
      "a Production variable": (p) => (p.envs[0].target = ["preview", "production"]),
      "an integration-owned variable": (p) => (p.envs[0].configurationId = "icfg_coupled"),
      "a Production deployment": (p) => (p.deployments[0].target = "production"),
      "the Production target": (p) => (p.deployments[0].id = "dpl_PROD"),
      "a deployment of another branch": (p) => (p.deployments[0].gitSource.ref = "other"),
      "a deployment of another project": (p) => (p.deployments[0].projectId = "prj_other"),
      "a deployment of another repository": (p) => (p.deployments[0].gitSource.repoId = 43),
    };
    for (const [kind, arrange] of Object.entries(guarded)) {
      it(`guard refuses ${kind}`, () => {
        const p = plan();
        arrange(p);
        assert.throws(() => assertDeletable(p, config, FEATURE, production), finding);
      });
    }

    it("refuses the whole cleanup before any delete when one planned deletion fails the guard", async () => {
      const f = closed();
      f.state.envs.find((env) => env.id === "mine-0").configurationId = "icfg_coupled";
      await assert.rejects(provisionPreview(f.api, config, "apply", CLEANUP), /mine-0/);
      assert.deepEqual(f.writes(), []);
    });
  });

  describe(`migration guard for ${config.repo}`, () => {
    const { neon, variables } = config;
    const env = () => ({
      VERCEL_ENV: "preview",
      PREVIEW_DATABASE_HOST: hostOf(config),
      ...Object.fromEntries(variables.pooled.map((key) => [key, uriOf(config, true)])),
      ...Object.fromEntries(variables.direct.map((key) => [key, uriOf(config)])),
    });

    it("accepts one provisioned endpoint", () => {
      assert.doesNotThrow(() => assertPreviewDatabase(env(), config));
    });

    it("refuses every missing value", () => {
      for (const key of Object.keys(env())) {
        assert.throws(
          () => assertPreviewDatabase({ ...env(), [key]: undefined }, config),
          new RegExp(key),
        );
      }
    });

    it("refuses the shared root, another host class and mixed targets", () => {
      assert.throws(
        () =>
          assertPreviewDatabase(
            { ...env(), PREVIEW_DATABASE_HOST: `${neon.root.endpoint}${neon.hostSuffix}` },
            config,
          ),
        /provisioned child/,
      );
      assert.throws(
        () =>
          assertPreviewDatabase(
            { ...env(), PREVIEW_DATABASE_HOST: "ep-fixture.c-9.eu-central-1.aws.neon.tech" },
            config,
          ),
        /provisioned child/,
      );
      for (const key of [...variables.pooled, ...variables.direct]) {
        const value = env()[key];
        for (const [label, broken] of [
          ["host", value.replace(/@[^/]+/, "@production.example.invalid")],
          ["ssl", value.replace("sslmode=require", "sslmode=disable")],
          ["database", value.replace(`/${neon.database}?`, "/other?")],
          ["role", value.replace(`${neon.role}:`, "other:")],
          ["host override", `${value}&host=production.example.invalid`],
          ["second sslmode", `${value}&sslmode=disable`],
        ]) {
          assert.throws(
            () => assertPreviewDatabase({ ...env(), [key]: broken }, config),
            new RegExp(key),
            `${key} ${label}`,
          );
        }
      }
    });

    it("refuses outside Preview", () => {
      assert.throws(() => assertPreviewDatabase({ ...env(), VERCEL_ENV: "production" }, config));
    });
  });
}

describe("configuration", () => {
  const breaks = {
    "unknown key": (c) => (c.extra = true),
    "wrong schema": (c) => (c.schema = 2),
    "repo outside the organisation": (c) => (c.repo = "outside/product"),
    "non-database variable": (c) => c.variables.direct.push("JWT_SECRET"),
    "marker as a variable": (c) => c.variables.direct.push("PREVIEW_DATABASE_HOST"),
    "repeated variable": (c) => c.variables.direct.push("DATABASE_URL"),
    "no pooled DATABASE_URL": (c) => (c.variables.pooled = ["DATABASE_URL_POOLED"]),
    "no direct variable": (c) => (c.variables.direct = []),
    "suffix outside Neon": (c) => (c.neon.hostSuffix = ".example.com"),
    "missing root endpoint": (c) => Reflect.deleteProperty(c.neon.root, "endpoint"),
    "retired skipPaths": (c) => (c.skipPaths = ["docs/**"]),
  };
  for (const [kind, arrange] of Object.entries(breaks)) {
    it(`refuses ${kind} as invalid input`, () => {
      const config = structuredClone(twoVariables);
      arrange(config);
      assert.throws(
        () => parseConfig(config),
        (error) => error.exitCode === 2,
      );
    });
  }
});

describe("trusted sources", () => {
  const roots = [];
  after(() => roots.forEach((root) => rmSync(root, { recursive: true, force: true })));

  function product() {
    const root = mkdtempSync(join(tmpdir(), "preview-provision-"));
    roots.push(root);
    mkdirSync(join(root, "scripts/preview"), { recursive: true });
    mkdirSync(join(root, ".github/workflows"), { recursive: true });
    copyFileSync(join(HERE, "guard.mjs"), join(root, SOURCES.guard));
    writeFileSync(
      join(root, SOURCES.workflow),
      readFileSync(join(HERE, "trusted-workflow.yml"), "utf8").replace(/0{40}/, "c".repeat(40)),
    );
    writeFileSync(join(root, SOURCES.config), JSON.stringify(twoVariables));
    writeFileSync(
      join(root, SOURCES.vercel),
      JSON.stringify({ git: { deploymentEnabled: { "**": false, main: true, "x/**": false } } }),
    );
    return root;
  }

  it("accepts identical copies with any action pin", () => {
    assert.deepEqual(assertTrustedSources(product()), twoVariables);
  });

  it("refuses a guard that differs", () => {
    const root = product();
    writeFileSync(join(root, SOURCES.guard), "export {};\n");
    assert.throws(() => assertTrustedSources(root), /differs from the shared guard/);
  });

  it("refuses a workflow that differs anywhere but the pin", () => {
    const root = product();
    const text = readFileSync(join(root, SOURCES.workflow), "utf8");
    for (const change of [
      text.replace("persist-credentials: false", "persist-credentials: true"),
      text.replace("ref: main", "ref: ${{ github.event.pull_request.head.sha }}"),
      text.replace("mode: apply", "mode: apply\n          root: pr"),
    ]) {
      writeFileSync(join(root, SOURCES.workflow), change);
      assert.throws(() => assertTrustedSources(root), /differs from the shared trusted workflow/);
    }
  });

  it("accepts vercel.json with main disabled", () => {
    const root = product();
    writeFileSync(
      join(root, SOURCES.vercel),
      JSON.stringify({ git: { deploymentEnabled: { "**": false, main: false } } }),
    );
    assert.deepEqual(assertTrustedSources(root), twoVariables);
  });

  for (const [kind, enabled] of Object.entries({
    "no default refusal": { main: true },
    "main unnamed": { "**": false },
    "main not a boolean": { "**": false, main: "true" },
    "another enabled branch": { "**": false, main: true, "preview/**": true },
    "another enabled branch with main disabled": { "**": false, main: false, "x/**": true },
  })) {
    it(`refuses vercel.json with ${kind}`, () => {
      const root = product();
      writeFileSync(
        join(root, SOURCES.vercel),
        JSON.stringify({ git: { deploymentEnabled: enabled } }),
      );
      assert.throws(() => assertTrustedSources(root), /disable automatic Git deployments/);
    });
  }

  it("refuses an invalid configuration as invalid input", () => {
    const root = product();
    writeFileSync(join(root, SOURCES.config), JSON.stringify({ schema: 1 }));
    assert.throws(
      () => assertTrustedSources(root),
      (error) => error.exitCode === 2,
    );
  });

  it("runs the guard CLI through a symbolic link, without a silent pass", () => {
    const root = product();
    const link = `${root}-link`;
    roots.push(link);
    symlinkSync(root, link);
    const run = spawnSync(process.execPath, [join(link, SOURCES.guard)], {
      encoding: "utf8",
      env: { PATH: process.env.PATH, VERCEL_ENV: "preview" },
    });
    assert.equal(run.status, 1);
    assert.match(run.stderr, /PREVIEW_DATABASE_HOST must name/);
  });
});

describe("action entry point", () => {
  const roots = [];
  after(() => roots.forEach((root) => rmSync(root, { recursive: true, force: true })));

  // A fake op and a fake node, which print their arguments and whether they hold the 1Password token.
  function entry(map, env) {
    const root = mkdtempSync(join(tmpdir(), "preview-provision-entry-"));
    roots.push(root);
    mkdirSync(join(root, "bin"));
    mkdirSync(join(root, "scripts/secrets"), { recursive: true });
    if (map) writeFileSync(join(root, "scripts/secrets/environments.json"), JSON.stringify(map));
    writeFileSync(
      join(root, "bin/op"),
      '#!/bin/sh\n[ "$1 $2 $4" = "run --environment --" ] || exit 9\necho "environment=$3"\nshift 4\nexec "$@"\n',
      { mode: 0o755 },
    );
    writeFileSync(
      join(root, "bin/provisioner"),
      '#!/bin/sh\necho "token=${OP_SERVICE_ACCOUNT_TOKEN:-none}"\nshift\necho "args=$*"\n',
      { mode: 0o755 },
    );
    const text = readFileSync(join(HERE, "run.sh"), "utf8").replaceAll(
      'node "$here/provision.mjs"',
      "provisioner x",
    );
    writeFileSync(join(root, "run.sh"), text);
    return spawnSync("bash", [join(root, "run.sh")], {
      encoding: "utf8",
      env: {
        PATH: `${join(root, "bin")}:${dirname(process.execPath)}:${process.env.PATH}`,
        GITHUB_REPOSITORY: "example-org/demo",
        MODE: "apply",
        SELECTOR: "pr:7",
        ROOT: root,
        ...env,
      },
    });
  }

  it("reads the credentials from the product's ci-preview Environment and drops the 1Password token", () => {
    const run = entry(
      { environments: { "demo-ci-preview": "env-preview", "demo-ci-release": "env-release" } },
      { OP_SERVICE_ACCOUNT_TOKEN: "fixture" },
    );
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stdout, /^environment=env-preview\ntoken=none\nargs=apply pr:7 --root /);
  });

  it("stops before any read when the map names no ci-preview Environment", () => {
    const run = entry({ environments: { "demo-ci-release": "env-release" } }, { OP_SERVICE_ACCOUNT_TOKEN: "fixture" });
    assert.equal(run.status, 2);
    assert.match(run.stderr, /names no Environment demo-ci-preview/);
    assert.equal(run.stdout, "");
  });

  it("runs the provisioner directly with no 1Password token", () => {
    const run = entry(null, {});
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stdout, /^token=none\nargs=apply pr:7 --root /);
  });
});

describe("trusted workflow text", () => {
  const text = readFileSync(join(HERE, "trusted-workflow.yml"), "utf8");

  it("installs dependencies only outside the protected job", () => {
    assert.ok(!/^\s*(- )?run:/m.test(text.split("\n  provision:")[1].split("\n  reject:")[0]));
    assert.ok(!/\b(npm|npx|pnpm|yarn|corepack)\b/.test(text.split("\n  provision:")[1].split("\n  reject:")[0]));
    assert.ok(!text.includes("head.sha"));
    assert.match(text, /ref: main\n/);
    assert.match(text, /persist-credentials: false/);
    assert.match(text, /package-manager-cache: false/);
    assert.ok(!text.includes("\n  pull_request:\n"));
    assert.deepEqual(text.match(/^\s*(ref|repository):.*$/gm), ["          ref: ${{ github.sha }}", "          ref: main"]);
  });

  it("cleans up only on the close of a same-repository PR into main, by branch", () => {
    assert.match(text, /\n {2}pull_request_target:\n {4}types: \[closed\]\n/);
    assert.ok(
      text.includes(
        "(github.event_name == 'pull_request_target' &&\n      github.event.pull_request.base.ref == 'main' &&\n      github.event.pull_request.head.repo.full_name == github.repository)",
      ),
    );
    const branch = "github.event_name == 'pull_request_target' && format('branch:{0}', github.event.pull_request.head.ref)";
    assert.ok(text.match(/^ {10}selector: (.+)$/m)[1].includes(branch));
    assert.ok(
      text
        .match(/^ {2}group: (.+)$/m)[1]
        .includes(
          "github.event_name == 'pull_request_target' && (github.event.pull_request.head.repo.full_name == github.repository && github.event.pull_request.base.ref == 'main' && format('pr:{0}', github.event.pull_request.number) || format('skip:{0}', github.run_id))",
        ),
    );
    const group = text.match(/^ {2}group: (.+)$/m)[1];
    assert.ok(group.includes("github.event_name == 'workflow_dispatch' && inputs.selector"));
    assert.ok(!group.includes("workflow_run.head_branch"));
    assert.ok(group.endsWith("|| 'standing-preview' }}"));
  });

  it("pins every action to a full commit", () => {
    const uses = text.match(/uses: \S+/g);
    for (const line of uses) assert.match(line, /@[0-9a-f]{40}$/);
  });

  it("holds its credentials on the provisioning step in a main-only environment", () => {
    assert.deepEqual(text.match(/secrets\.[A-Z_]+/g), ["secrets.OP_PREVIEW_SERVICE_ACCOUNT_TOKEN"]);
    assert.match(text, /environment: preview-provision\n/);
    assert.match(text, /github\.ref == 'refs\/heads\/main'/);
    assert.match(text, /runs-on: ubuntu-latest\n/);
    assert.match(
      text,
      /permissions:\n {6}actions: read\n {6}contents: read\n {6}pull-requests: read\n/,
    );
  });

  it("wakes on workflow_run only for successful same-repository Standing Preview pushes to main", () => {
    assert.match(text, /workflows: \[Standing Preview\]\n {4}types: \[completed\]\n/);
    assert.ok(!text.includes(".github/workflows/ci.yml"));
    assert.ok(!text.includes("ci-run:"));
    for (const condition of [
      "github.event.workflow_run.conclusion == 'success'",
      "github.event.workflow_run.head_repository.full_name == github.repository",
      "github.event.workflow_run.path == '.github/workflows/standing-preview.yml' &&\n      github.event.workflow_run.event == 'push' &&\n      github.event.workflow_run.head_branch == 'main'",
    ]) {
      assert.ok(text.includes(condition), condition);
    }
  });

  it("maps workflow_run only to standing-preview and never defaults an unknown run to standing-preview", () => {
    const selector = text.match(/^ {10}selector: (.+)$/m)[1];
    assert.ok(
      selector.includes(
        "github.event.workflow_run.path == '.github/workflows/standing-preview.yml' && 'standing-preview'",
      ),
    );
    assert.ok(selector.endsWith("|| 'no-selector' }}"));
    assert.match(text, /^ {10}mode: apply$/m);
    assert.throws(
      () => parseArgs(["apply", "no-selector"]),
      (error) => error.exitCode === 2,
    );
    assert.throws(
      () => parseArgs(["apply", "ci-run:555"]),
      (error) => error.exitCode === 2,
    );
  });
});

describe("command line", () => {
  const usage = (argv) =>
    assert.throws(
      () => parseArgs(argv),
      (error) => error.exitCode === 2,
    );

  it("accepts the standard verbs", () => {
    assert.equal(parseArgs(["apply", PR]).selector, PR);
    assert.equal(parseArgs(["check", "standing-preview", "--cli-auth"]).cli, true);
    assert.equal(parseArgs(["export", PR, "--root", "x"]).root, "x");
    assert.equal(parseArgs(["apply", "branch:feature/x"]).selector, "branch:feature/x");
    assert.equal(parseArgs(["list"]).mode, "list");
    assert.equal(parseArgs(["test"]).mode, "test");
  });

  it("refuses bad usage", () => {
    usage([]);
    usage(["apply"]);
    usage(["apply", "main"]);
    usage(["apply", "pr:0"]);
    usage(["apply", "pr:7;rm"]);
    usage(["delete", PR]);
    usage(["list", PR]);
    usage(["apply", "branch:"]);
    usage(["apply", "branch:a b"]);
    usage(["test", "--cli-auth"]);
  });
});

describe("API client", () => {
  const stubCredentials = (t) => {
    const saved = { ...process.env };
    process.env.GITHUB_TOKEN = "github-fixture";
    process.env.NEON_PREVIEW_API_KEY = "neon-fixture";
    process.env.VERCEL_PREVIEW_TOKEN = "vercel-fixture";
    t.after(() => {
      process.env = saved;
    });
  };

  it("names a missing credential before any request", (t) => {
    stubCredentials(t);
    Reflect.deleteProperty(process.env, "VERCEL_PREVIEW_TOKEN");
    const fetcher = t.mock.method(globalThis, "fetch", async () => new Response("{}"));
    assert.throws(() => apiClient(false), /Missing vercel provisioning credential/);
    assert.equal(fetcher.mock.callCount(), 0);
  });

  it("withholds remote error bodies and refuses redirects with credentials", async (t) => {
    stubCredentials(t);
    const fetcher = t.mock.method(
      globalThis,
      "fetch",
      async () => new Response("secret response", { status: 403 }),
    );
    await assert.rejects(apiClient(false)("neon", "/projects/example"), (error) => {
      assert.equal(error.exitCode, 3);
      assert.match(error.message, /HTTP 403; response withheld/);
      assert.ok(!error.message.includes("secret response"));
      return true;
    });
    const [url, options] = fetcher.mock.calls[0].arguments;
    assert.equal(url, "https://console.neon.tech/api/v2/projects/example");
    assert.equal(options.redirect, "error");
    assert.equal(options.headers.Authorization, "Bearer neon-fixture");
  });

  it("withholds transport details", async (t) => {
    stubCredentials(t);
    t.mock.method(globalThis, "fetch", async () => {
      throw new Error("connect failed for secret-host");
    });
    await assert.rejects(apiClient(false)("vercel", "/x"), (error) => {
      assert.equal(error.exitCode, 3);
      assert.ok(!error.message.includes("secret-host"));
      return true;
    });
  });
});

describe("isolated adoption", () => {
  function trial() {
    const config = CONFIGS[0];
    const f = fixture(config);
    const diff = { status: "ahead", merge_base_commit: { sha: OTHER_SHA },
      files: [{ filename: "scripts/release/vercel-build.sh" }] };
    const job = { name: "Check", conclusion: "success" };
    f.state.ciRun.pull_requests = [{ number: 7, head: { sha: SHA, repo: { id: 42 } },
      base: { ref: "main", sha: OTHER_SHA, repo: { id: 42 } } }];
    const api = async (service, path, ...args) => {
      if (path.endsWith("/git/ref/heads/main")) return { object: { sha: OTHER_SHA } };
      if (path.includes("/compare/")) return diff;
      if (path.includes("/actions/workflows/")) return { workflow_runs: [f.state.ciRun] };
      if (path.endsWith("/jobs")) return { total_count: 1, jobs: [job] };
      return f.api(service, path, ...args);
    };
    const run = migrate => provisionPreview(api, config, "apply", PR, { base: OTHER_SHA, migrate });
    return { f, diff, job, run };
  }

  it("records only a migrated commit and removes the marker after deployment", async () => {
    const { f, run } = trial();
    f.state.deployments = [{ uid: "dpl_OLD", readyState: "READY", detail: { readyState: "READY" } }];
    const result = await run(async (direct, check) => {
      assert.equal(direct, uriOf(CONFIGS[0], false));
      await check();
      assert.ok(!f.state.envs.some(e => e.key === "PREVIEW_MIGRATED_COMMIT"));
    });
    assert.equal(result.deploymentId, "dpl_TEST");
    const creation = f.writes().find(call => call.path.startsWith("/v13/deployments?"));
    assert.equal(new URLSearchParams(creation.path.split("?")[1]).get("forceNew"), "1");
    const marker = f.writes().find(call => call.body?.[0]?.key === "PREVIEW_MIGRATED_COMMIT");
    assert.partialDeepStrictEqual(marker.body[0], { key: "PREVIEW_MIGRATED_COMMIT", type: "plain",
      value: SHA, target: ["preview"], gitBranch: FEATURE });
    assert.ok(!f.state.envs.some(e => e.key === "PREVIEW_MIGRATED_COMMIT"));
  });

  it("leaves another branch's migration marker alone", async () => {
    const { f, run } = trial();
    const other = { key: "PREVIEW_MIGRATED_COMMIT", id: "other", gitBranch: "other",
      target: ["preview"], value: OTHER_SHA, type: "plain" };
    f.state.envs.push(other);
    await run(async () => {});
    assert.deepEqual(f.state.envs.filter(e => e.key === other.key), [other]);
  });

  for (const patch of [{ number: 8 }, { base: { ref: "other" } }, { base: { sha: SHA } }]) {
    it("rejects a different PR or base " + JSON.stringify(patch), async () => {
      const { f, run } = trial();
      const pr = f.state.ciRun.pull_requests[0];
      pr.number = patch.number ?? pr.number;
      Object.assign(pr.base, patch.base);
      await assert.rejects(run(async () => {}), /CI does not cover this PR/);
      assert.deepEqual(f.writes(), []);
    });
  }

  it("keeps a competing marker for the same branch and commit after a rejected create", async () => {
    const other = trial();
    await other.run(async () => {});
    const prior = other.f.writes().find(call => call.body?.[0]?.key === "PREVIEW_MIGRATED_COMMIT");
    const { f, run } = trial();
    const api = f.api;
    f.api = async (...args) => {
      const entry = args[2]?.[0];
      if (entry?.key === "PREVIEW_MIGRATED_COMMIT") {
        f.state.envs.push({ ...prior.body[0], id: "other" });
        return { failed: [{}] };
      }
      return api(...args);
    };
    await assert.rejects(run(async () => {}), /Migration marker read-back failed/);
    assert.ok(f.state.envs.some(e => e.id === "other"));
    assert.ok(!f.writes().some(c => c.method === "DELETE"));
  });

  for (const outcome of ["removed", "still present", "Production changed"]) {
    it("checks the result after a lost delete response: " + outcome, async () => {
      const { f, run } = trial();
      const api = f.api;
      f.state.driftOnDelete = outcome === "Production changed";
      f.api = async (...args) => {
        if (args[3] !== "DELETE") return api(...args);
        if (outcome !== "still present") await api(...args);
        throw new Error("response lost");
      };
      const result = run(async () => {});
      if (outcome === "removed") assert.equal((await result).deploymentId, "dpl_TEST");
      else await assert.rejects(result, outcome === "still present"
        ? /Migration marker deletion failed/ : /Production configuration changed/);
    });
  }

  for (const failure of ["write response", "read-back"]) {
    it("removes only the matching marker after a lost " + failure, async () => {
      const { f, run } = trial();
      const api = f.api;
      let wrote = false;
      f.api = async (...args) => {
        const result = await api(...args);
        if (args[2]?.[0]?.key === "PREVIEW_MIGRATED_COMMIT") {
          wrote = true;
          if (failure === "write response") throw new Error("response lost");
        } else if (wrote && args[1].includes("/env?")) {
          wrote = false;
          if (failure === "read-back") throw new Error("response lost");
        }
        return result;
      };
      await assert.rejects(run(async () => {}), /response lost/);
      assert.ok(!f.state.envs.some(e => e.key === "PREVIEW_MIGRATED_COMMIT"));
      assert.ok(!f.writes().some(c => c.path.startsWith("/v13/deployments?")));
    });
  }

  for (const reason of ["changed input", "failed Check", "migration failure", "moved head", "failed build"]) {
    it("fails closed on " + reason, async () => {
      const { f, diff, job, run } = trial();
      if (reason === "changed input") diff.files.push({ filename: "drizzle/change.sql" });
      if (reason === "failed Check") job.conclusion = "skipped";
      if (reason === "failed build") f.state.readyState = "ERROR";
      await assert.rejects(run(async () => {
        if (reason === "migration failure") throw new Error("failed");
        if (reason === "moved head") {
          f.state.stale = true;
          f.state.runs.push({ ...f.state.ciRun, head_sha: OTHER_SHA });
        }
      }), {
        "changed input": /unchanged migration inputs/,
        "failed Check": /Required Check did not pass/,
        "migration failure": /failed/,
        "moved head": /PR changed during adoption/,
        "failed build": /deployment failed or was cancelled/,
      }[reason]);
      assert.ok(!f.state.envs.some(e => e.key === "PREVIEW_MIGRATED_COMMIT"));
      assert.equal(f.writes().some(c => c.path.startsWith("/v13/deployments?")), reason === "failed build");
    });
  }
});

for (const signal of ["SIGINT", "SIGTERM"]) {
  it("passes " + signal + " through the action entry point", { timeout: 5000 }, async t => {
    const root = mkdtempSync(join(tmpdir(), "preview-signal-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    copyFileSync(join(HERE, "run.sh"), join(root, "run.sh"));
    mkdirSync(join(root, "scripts/secrets"), { recursive: true });
    writeFileSync(join(root, "scripts/secrets/environments.json"),
      JSON.stringify({ environments: { "demo-ci-preview": "fixture" } }));
    writeFileSync(join(root, "op"), '#!/bin/sh\nshift 4\nexec "$@"\n', { mode: 0o755 });
    writeFileSync(join(root, "provision.mjs"), `
      process.on("${signal}", () => process.exit(0));
      setTimeout(() => process.exit(1), 2500);
      console.log("ready");
    `);
    const command = readFileSync(join(HERE, "action.yml"), "utf8").match(/^ +run: (.+)$/m)[1];
    const child = spawn("bash", ["-c", command], { env: {
      PATH: root + ":" + process.env.PATH, GITHUB_ACTION_PATH: root, ROOT: root,
      MODE: "apply", SELECTOR: "pr:7", OP_SERVICE_ACCOUNT_TOKEN: "fixture", GITHUB_REPOSITORY: "example/demo",
    } });
    const done = once(child, "exit");
    const [ready] = await once(child.stdout, "data");
    assert.equal(ready.toString().trim(), "ready");
    child.kill(signal);
    assert.deepEqual(await done, [0, null]);
  });
}
