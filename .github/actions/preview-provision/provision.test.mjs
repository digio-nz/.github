// Offline fixtures only: stub APIs, no network and no credential.
// PREVIEW_PROVISION_CONFIGS adds real product configurations, separated by ":".
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";

import { readWorkflow } from "./workflow-fixture.mjs";
import { assertPreviewDatabase } from "./guard.mjs";
import {
  apiClient,
  assertDeletable,
  assertTrustedSources,
  parseArgs,
  parseConfig,
  prepare,
  execute,
  cleanupPreview,
  validateDispatch,
  writeEvidence,
  ledgerDigest,
  inventory,
  SOURCES,
} from "./provision.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
// NixOS has no coreutils in /usr/bin or /bin.
const COREUTILS = dirname(spawnSync("bash", ["-c", "command -v dirname"], { encoding: "utf8" }).stdout.trim());
const GIT = dirname(spawnSync("bash", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim());
const SHA = "a".repeat(40);
const OTHER_SHA = "b".repeat(40);
const ACTION_COMMIT = "c".repeat(40);
const FEATURE = "feature/example";

const threeVariables = {
  schema: 1,
  migrationLockKey: "42",
  repo: "digio-nz/fcdispatch",
  vercel: {
    standingHost: "fixture-standing.vercel.app",
    project: "prj_three",
    team: "team_shared",
    name: "full-three",
  },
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
  migrationLockKey: "42",
  repo: "digio-nz/he-mobility",
  vercel: {
    standingHost: "fixture-standing.vercel.app",
    project: "prj_two",
    team: "team_shared",
    name: "he-mobility",
  },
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
    run_attempt: 1,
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
  const checks = config === twoVariables ? ["Check"] : ["Check", "E2E"];
  const state = {
    declaration: { deploymentPath: "gated", requiredChecks: checks },
    jobs: checks.map((name) => ({ name, conclusion: "success", head_sha: SHA })),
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
    wrongUri: false,
    ignoredWrite: false,
    productionDrift: false,
    productionTargetDrift: false,
    driftDuringBuild: false,
    coupledReadBack: false,
    failedWrite: false,
    envPagination: undefined,
    ciRun: ciRun(),
    runs: [ciRun(), ciRun({ id: 556, event: "merge_group", head_branch: "gh-readonly-queue/main/x" })],
    openPulls: [{ number: 7 }],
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
    if (service === "github" && path === `/repos/${repo}/contents/.digio.json?ref=${SHA}`) {
      result = {
        type: "file",
        encoding: "base64",
        content: Buffer.from(state.rawDeclaration ?? JSON.stringify(state.declaration)).toString("base64"),
      };
    } else if (service === "github" && path.startsWith(`/repos/${repo}/actions/runs?`)) {
      const query = new URLSearchParams(path.split("?")[1]);
      const sha = query.get("head_sha");
      const size = Number(query.get("per_page"));
      const start = (Number(query.get("page") ?? 1) - 1) * size;
      const runs = query.has("status") ? (state.filteredRuns ?? state.runs) : state.runs;
      result = { workflow_runs: runs.filter((run) => run.head_sha === sha).slice(start, start + size) };
    } else if (service === "github" && path === `/repos/${repo}/actions/runs/555`) result = state.ciRun;
    else if (service === "github" && path.includes("/attempts/1/jobs?"))
      result = { jobs: state.jobs };
    else if (service === "github" && path.startsWith(`/repos/${repo}/pulls?`))
      result = path.includes("state=closed")
        ? (state.closedPulls ?? [{ ...pr, state: "closed" }])
        : state.openPulls;
    else if (path.startsWith("/v4/aliases/"))
      result = state.alias
        ? { alias: vercel.standingHost, projectId: vercel.project, deploymentId: state.alias }
        : null;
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
            id: existing?.id ?? `preview-${i}`,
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
    else if (path.startsWith(`/projects/${neon.project}/branches?`))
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
      state.alias = "dpl_TEST";
      state.operation = body.meta.previewOperation;
      state.deployments.push({ uid: "dpl_TEST" });
      state.readyState = state.retryReadyState ?? state.readyState;
      result = { ...detail("dpl_TEST"), readyState: "QUEUED" };
    } else if (path.startsWith("/v13/deployments/dpl_TEST?")) {
      project.targets.preview = { id: "dpl_TEST" };
      if (state.driftDuringBuild) state.production.updatedAt = 3;
      result = detail("dpl_TEST");
      result.meta.previewOperation = state.operation;
    } else if (path.startsWith("/v13/deployments/")) {
      const id = path.split("/")[3].split("?")[0];
      const existing = state.deployments.find((d) => d.uid === id);
      result = { ...detail(id), ...existing.detail };
    } else throw new Error(`Unexpected fixture request ${service} ${path}`);
    if (
      path.startsWith("/v13/deployments/") &&
      new URLSearchParams(path.split("?")[1]).get("withGitRepoInfo") !== "true"
    )
      delete result.gitSource;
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

const deploymentRequested = (f) => f.writes().some((call) => call.path.startsWith("/v13/deployments"));

for (const config of CONFIGS) {
  describe(`provisioning ${config.repo}`, () => {
    const { neon, vercel, variables } = config;

    it("accepts the configuration", () => {
      assert.equal(parseConfig(config), config);
    });

    const request = {
      request_id: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
      commit: SHA,
      action_commit: ACTION_COMMIT,
      run_id: "1",
      run_attempt: "1",
      product: config.repo.split("/")[1],
    };
    const finalRows = [{ hash: "a".repeat(64), createdAt: "1234" }];
    function standing() {
      const f = fixture(config);
      const state = f.state;
      state.child.name = "preview/standing-preview";
      state.branches.push(state.child);
      state.deployRef = "standing-preview";
      state.rows = [];
      const Client = class {
        async connect() {}
        async end() {}
        async query(sql) {
          if (sql.includes("to_regclass"))
            return { rows: [{ ledger: state.rows.length ? "ledger" : null }] };
          return { rows: state.rows };
        }
      };
      const prepareRun = () => prepare(f.api, config, request, Client);
      const options = {
        Client,
        async migrate({ beforeMigrate, afterMigrate, env }) {
          assert.equal(env.VERCEL_PREVIEW_TOKEN, undefined);
          assert.equal(env.NEON_PREVIEW_API_KEY, undefined);
          assert.equal(env.FCD_MIGRATION_TARGET, config.repo === "digio-nz/fcdispatch" ? "preview" : undefined);
          assert.equal(env.HEM_MIGRATION_TARGET, config.repo === "digio-nz/he-mobility" ? "preview" : undefined);
          await beforeMigrate(new Client());
          state.migrated = true;
          state.rows = finalRows;
          await afterMigrate(new Client());
        },
      };
      const run = async ({ intent, input }, result = {}, overrides = {}) => {
        const proof = input
          ? {
              ...input,
              ledgerDigest: ledgerDigest(input.ledger),
              finalLedgerDigest: ledgerDigest(finalRows),
              clean: true,
              upgrade: true,
              readsAndWrites: true,
            }
          : null;
        return execute(f.api, config, request, intent, proof, result, { ...options, ...overrides });
      };
      return { ...f, prepareRun, run, Client, options };
    }

    it("records intent, migrates under guard, builds once and reuses", async () => {
      const f = standing();
      const plan = await f.prepareRun();
      assert.deepEqual(f.writes(), []);
      assert.equal(plan.input.serving, null);
      assert.equal(plan.intent.action_commit, ACTION_COMMIT);
      const result = await f.run(plan);
      assert.equal(f.state.migrated, true);
      assert.equal(result.decision, "created");
      assert.equal(result.action_commit, ACTION_COMMIT);
      assert.equal(result.deployment_id, "dpl_TEST");
      assert.equal(result.failed_step, null);
      assert.deepEqual(
        f.writes().map((w) => w.path.split("?")[0]),
        [`/v10/projects/${vercel.project}/env`, "/v13/deployments"],
      );
      const [env, deploy] = f.writes();
      assert.equal(deploy.body.meta.previewOperation, plan.intent.operation);
      assert.deepEqual(deploy.body.gitSource, {
        type: "github",
        ref: "standing-preview",
        repoId: 42,
        sha: SHA,
      });
      assert.ok(
        env.body.every((e) => e.gitBranch === "standing-preview" && e.target.join(",") === "preview"),
      );
      assert.equal(env.body.find((e) => e.key === "PREVIEW_MIGRATED_COMMIT").value, SHA);
      assert.equal(env.body.find((e) => e.key === "DATABASE_URL").value, uriOf(config, true));
      assert.ok(!JSON.stringify(plan).includes("fixture-only"));
      f.calls.length = 0;
      const repeat = await f.prepareRun();
      assert.equal(repeat.input, undefined);
      const reused = await f.run(repeat);
      assert.equal(reused.decision, "reused");
      assert.equal(reused.action_commit, ACTION_COMMIT);
      assert.deepEqual(f.writes(), []);
    });

    it("requires the selected product's jobs exactly once on one successful attempt", async () => {
      const f = standing();
      const { jobs } = f.state;
      const last = jobs.at(-1);
      for (const replacement of [
        [], [last, last], [{ ...last, head_sha: OTHER_SHA }],
        [{ ...last, conclusion: "failure" }], [{ ...last, conclusion: "skipped" }],
      ]) {
        f.state.jobs = [...jobs.slice(0, -1), ...replacement];
        await assert.rejects(f.prepareRun(), new RegExp("No successful .*" + last.name));
      }
      f.state.declaration.requiredChecks = ["Product build"];
      f.state.jobs = [{ ...last, name: "Product build" }];
      const plan = await f.prepareRun();
      f.state.jobs = jobs;
      await assert.rejects(f.run(plan), /No successful .*Product build/);
      assert.ok(!f.state.migrated);
      assert.ok(f.calls.every((call) => call.service === "github" || call.method === "GET"));
    });

    it("rejects invalid declarations before contacting a provider", async () => {
      const f = standing();
      for (const invalid of [undefined, null, "Check", [], [""], [42], ["Check", "Check"], [" Check"], ["a\nb"]]) {
        f.state.declaration.requiredChecks = invalid;
        await assert.rejects(f.prepareRun(), /requiredChecks/);
      }
      f.state.declaration = { deploymentPath: "direct", requiredChecks: ["Check"] };
      await assert.rejects(f.prepareRun(), /gated deploymentPath/);
      f.state.rawDeclaration = "{";
      await assert.rejects(f.prepareRun(), /Invalid .digio.json/);
      assert.ok(f.calls.every((call) => call.service === "github"));
    });

    it("rejects an intent from another action version before checking providers", async () => {
      const f = standing();
      const plan = await f.prepareRun();
      f.calls.length = 0;
      for (const action_commit of [undefined, null, OTHER_SHA]) {
        plan.intent.action_commit = action_commit;
        await assert.rejects(f.run(plan), /another request/);
      }
      assert.deepEqual(f.calls, []);
    });

    it("refuses a successful migration with the wrong final ledger", async () => {
      const f = standing();
      const plan = await f.prepareRun();
      await assert.rejects(f.run(plan, {}, {
        migrate: async ({ beforeMigrate, afterMigrate }) => {
          const client = new f.Client();
          await beforeMigrate(client);
          f.state.rows = [{ hash: "d".repeat(64), createdAt: "1234" }];
          await afterMigrate(client);
        },
      }), /final rehearsed ledger/);
      assert.deepEqual(f.writes(), []);
    });

    it("checks the ledger and assignment again inside the lock", async () => {
      const f = standing();
      f.state.alias = "dpl_PREVIOUS";
      f.state.rows = [{ hash: "1".repeat(64), createdAt: "123" }];
      f.state.deployments = [
        {
          uid: "dpl_PREVIOUS",
          detail: { gitSource: { type: "github", ref: "standing-preview", repoId: 42, sha: OTHER_SHA } },
        },
      ];
      const plan = await f.prepareRun();
      assert.equal(plan.input.serving, OTHER_SHA);
      await assert.rejects(
        f.run(
          plan,
          {},
          {
            migrate: async (opts) => {
              f.state.rows.push({ hash: "2".repeat(64), createdAt: "456" });
              return f.options.migrate(opts);
            },
          },
        ),
        /stale rehearsal/,
      );
      assert.ok(!f.state.migrated);
      assert.deepEqual(f.writes(), []);
    });

    it("refuses a displaced run and a missing rehearsal", async () => {
      const f = standing();
      const plan = await f.prepareRun();
      await assert.rejects(
        execute(f.api, config, { ...request, run_attempt: "2" }, plan.intent, null, {}, f.options),
        /another request/,
      );
      await assert.rejects(
        execute(f.api, config, request, plan.intent, null, {}, f.options),
        /stale rehearsal/,
      );
      assert.deepEqual(f.writes(), []);
    });

    it("reconciles a lost response and never retries against a delayed inventory", async () => {
      const f = standing();
      const plan = await f.prepareRun();
      const unavailable = async (...args) => {
        const result = await f.api(...args);
        if (args[1].startsWith("/v13/deployments?")) throw new Error("response lost");
        return result;
      };
      await assert.rejects(
        execute(
          unavailable,
          config,
          request,
          plan.intent,
          {
            ...plan.input,
            ledgerDigest: ledgerDigest([]),
            finalLedgerDigest: ledgerDigest(finalRows),
            clean: true,
            upgrade: true,
            readsAndWrites: true,
          },
          {},
          f.options,
        ),
        /response lost/,
      );
      f.state.alias = null;
      f.state.deployments = [];
      await assert.rejects(f.prepareRun(), /Unresolved deployment/);
      f.state.deployments = [{ uid: "dpl_TEST" }];
      f.state.readyState = "BUILDING";
      const repeat = await f.prepareRun();
      const joined = await f.run(
        repeat,
        {},
        {
          sleep: async () => {
            f.state.readyState = "READY";
            f.state.alias = "dpl_TEST";
          },
        },
      );
      assert.equal(joined.decision, "joined");
      assert.equal(joined.action_commit, ACTION_COMMIT);
      assert.equal(f.writes().filter((w) => w.path.startsWith("/v13/deployments?")).length, 1);
    });

    it("times out instead of creating a replacement for an unassigned ready deployment", async () => {
      const f = standing();
      await f.run(await f.prepareRun());
      f.state.alias = null;
      f.calls.length = 0;
      let time = 0;
      await assert.rejects(
        f.run(
          await f.prepareRun(),
          {},
          {
            now: () => time,
            sleep: async () => {
              time += 1300000;
            },
          },
        ),
        /Timed out/,
      );
      assert.deepEqual(f.writes(), []);
    });

    it("ignores historical terminal deployments outside both revisions", async () => {
      const f = standing();
      f.state.deployments = [
        {
          uid: "dpl_OLD",
          detail: {
            readyState: "ERROR",
            gitSource: { type: "github", ref: "standing-preview", repoId: 42, sha: OTHER_SHA },
            meta: {},
          },
        },
      ];
      assert.equal((await f.prepareRun()).intent.deployment, null);
      assert.deepEqual(f.writes(), []);
    });

    it("rejects an active build of another revision", async () => {
      const f = standing();
      f.state.deployments = [
        {
          uid: "dpl_OTHER",
          detail: {
            readyState: "BUILDING",
            gitSource: { type: "github", ref: "standing-preview", repoId: 42, sha: OTHER_SHA },
          },
        },
      ];
      await assert.rejects(f.prepareRun(), /Another commit/);
      assert.deepEqual(f.writes(), []);
    });

    it("finds eligible CI beyond page one without the status filter", async () => {
      const f = standing();
      f.state.filteredRuns = [];
      f.state.runs.unshift(...Array(100).fill(f.state.ciRun));
      await f.prepareRun();
      assert.ok(f.calls.some((c) => c.path.includes("page=2")));
    });

    for (const failure of [
      "coupledReadBack",
      "failedWrite",
      "ignoredWrite",
      "productionDrift",
      "productionTargetDrift",
    ]) {
      it(`refuses deployment after ${failure}`, async () => {
        const f = standing();
        const plan = await f.prepareRun();
        f.state[failure] = true;
        await assert.rejects(f.run(plan), finding);
        assert.equal(deploymentRequested(f), false);
      });
    }

    it("reports a terminal deployment failure without a second build", async () => {
      const f = standing();
      const result = {};
      f.state.readyState = "ERROR";
      await assert.rejects(f.run(await f.prepareRun(), result), /dpl_TEST failed/);
      assert.equal(result.deployment_id, "dpl_TEST");
      assert.equal(result.failed_step, "wait for deployment");
      assert.equal(result.action_commit, ACTION_COMMIT);
      assert.equal(f.writes().filter((c) => c.path.startsWith("/v13/deployments?")).length, 1);
    });

    it("refuses a different deployment identity or a production change after creation", async () => {
      for (const update of [
        { returnedSha: OTHER_SHA },
        { driftDuringBuild: true },
        { returnedTarget: "production" },
      ]) {
        const f = standing();
        Object.assign(f.state, update);
        await assert.rejects(f.run(await f.prepareRun()), finding);
      }
    });

    const refusals = {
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
      },
      "child in another project": (s) => {
        s.child.project_id = "production-project";
      },
      "child that expires": (s) => {
        s.child.expires_at = "2030-01-01T00:00:00Z";
      },
      "child is the root": (s) => {
        s.child.id = neon.root.branch;
      },
      duplicate: (s) => s.branches.push(s.child, s.child),
      "child on the root endpoint": (s) => {
        s.endpoint.id = neon.root.endpoint;
        s.endpoint.host = `${neon.root.endpoint}${neon.hostSuffix}`;
      },
      "child in another host class": (s) => {
        s.endpoint.host = "ep-fixture.c-9.eu-central-1.aws.neon.tech";
      },

      "fork protection off": (s) => (s.project.gitForkProtection = false),
      "unproved commit": (s) => (s.runs = []),
      "stale standing mirror": (s) => (s.standingSha = OTHER_SHA),
      "unsafe URL": (s) => (s.wrongUri = true),
      "unknown assignment on existing database": (s) =>
        (s.rows = [{ hash: "a".repeat(64), createdAt: "1" }]),
      "custom environment": (s) => (s.project.customEnvironments = [{}]),
      "shared production variable": (s) => s.production.target.push("preview"),
      "missing standing child": (s) => (s.branches = []),
    };
    for (const [kind, arrange] of Object.entries(refusals)) {
      it(`refuses ${kind} before a write`, async () => {
        const f = standing();
        arrange(f.state);
        await assert.rejects(f.prepareRun(), finding);
        assert.deepEqual(f.writes(), []);
      });
    }
  });

  describe(`cleanup for ${config.repo}`, () => {
    const { neon, vercel } = config;
    const CLEANUP = FEATURE;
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
      const result = await cleanupPreview(f.api, config, "cleanup", CLEANUP, SHA);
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
        ["closed", null, `${config.repo.split("/")[0]}:${FEATURE}`],
      );
    });

    it("succeeds with no write when the branch's resources are already gone, and check then passes", async () => {
      const f = closed();
      await cleanupPreview(f.api, config, "cleanup", CLEANUP, SHA);
      f.calls.length = 0;
      const again = await cleanupPreview(f.api, config, "cleanup", CLEANUP, SHA);
      assert.deepEqual(again.deleted, []);
      assert.deepEqual(await cleanupPreview(f.api, config, "check", CLEANUP), {
        branch: FEATURE,
        remaining: [],
      });
      assert.deepEqual(f.writes(), []);
    });

    it("fails a check that finds resources, names them and deletes nothing", async () => {
      const f = closed();
      await assert.rejects(cleanupPreview(f.api, config, "check", CLEANUP), (error) => {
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
      await assert.rejects(cleanupPreview(f.api, config, "cleanup", CLEANUP, SHA), /open PR/);
      assert.deepEqual(f.writes(), []);
    });

    it("stops before subsequent writes if a delete is unconfirmed", async () => {
      const f = closed();
      f.state.failDelete = ["dpl_MINE"];
      await assert.rejects(
        cleanupPreview(f.api, config, "cleanup", CLEANUP, SHA),
        /Could not delete Vercel deployment dpl_MINE/,
      );
      assert.equal(f.writes().length, 1);
    });

    for (const allowed of [0, 1]) {
      it(`stops when main changes after ${allowed} deletions`, async () => {
        const f = closed();
        const api = async (...args) => {
          if (args[0] === "github" && args[1].endsWith("/git/ref/heads/main") && f.writes().length === allowed)
            return { object: { sha: OTHER_SHA } };
          return f.api(...args);
        };
        await assert.rejects(cleanupPreview(api, config, "cleanup", CLEANUP, SHA), /Main changed/);
        assert.equal(f.writes().length, allowed);
      });
    }

    it("checks every base again before the next deletion", async () => {
      const f = closed();
      const api = async (...args) => {
        const result = await f.api(...args);
        if (args[3] === "DELETE") f.state.openPulls = [{ number: 8, base: { ref: "other" } }];
        return result;
      };
      await assert.rejects(cleanupPreview(api, config, "cleanup", FEATURE, SHA), /open PR/);
      assert.equal(f.writes().length, 1);
      for (const call of f.calls.filter((c) => c.path.includes("/pulls?")))
        assert.ok(!call.path.includes("base="));
    });

    it("does not discard Vercel-only resources from inventory or repeated cleanup", async () => {
      const f = closed();
      f.state.branches = [f.state.parent];
      const listed = await inventory(f.api, config);
      assert.equal(listed.deployments.find((d) => d.id === "dpl_MINE").branch, FEATURE);
      await cleanupPreview(f.api, config, "cleanup", FEATURE, SHA);
      assert.deepEqual((await cleanupPreview(f.api, config, "cleanup", FEATURE, SHA)).deleted, []);
    });

    it("keeps unproven branches and refuses a partial inventory", async () => {
      const f = closed();
      f.state.closedPulls = [];
      await assert.rejects(cleanupPreview(f.api, config, "cleanup", FEATURE, SHA), /confirmed closed/);
      delete f.state.closedPulls;
      f.state.envPagination = { next: 1 };
      await assert.rejects(cleanupPreview(f.api, config, "cleanup", FEATURE, SHA), /pagination/);
      assert.deepEqual(f.writes(), []);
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
      const result = await cleanupPreview(api, config, "cleanup", CLEANUP, SHA);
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
      const result = await cleanupPreview(api, config, "cleanup", CLEANUP, SHA);
      assert.ok(result.deleted.includes("Vercel deployment dpl_MINE"));
      assert.ok(f.calls.some((call) => call.path.includes("until=1700")));
    });

    it("refuses the whole cleanup when a deployment of the branch belongs to another repository", async () => {
      const f = closed();
      f.state.deployments[0].detail = {
        gitSource: { type: "github", repoId: 43, ref: FEATURE, sha: SHA },
      };
      await assert.rejects(cleanupPreview(f.api, config, "cleanup", CLEANUP, SHA), /dpl_MINE/);
      assert.deepEqual(f.writes(), []);
    });

    it("fails when Production changes during cleanup", async () => {
      const f = closed();
      f.state.driftOnDelete = true;
      await assert.rejects(
        cleanupPreview(f.api, config, "cleanup", CLEANUP, SHA),
        /Production configuration changed/,
      );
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
        await assert.rejects(cleanupPreview(f.api, config, "cleanup", ref, SHA), finding);
        assert.deepEqual(f.calls, []);
      });
    }

    const plan = () => ({
      neon: [
        {
          id: "br-fixture",
          project_id: neon.project,
          parent_id: neon.root.branch,
          name: `preview/${FEATURE}`,
        },
      ],
      envs: [scoped("mine", "DATABASE_URL", FEATURE)],
      deployments: [
        {
          id: "dpl_MINE",
          target: null,
          projectId: vercel.project,
          gitSource: { type: "github", ref: FEATURE, repoId: 42 },
          meta: { previewProvisioner: "v1", previewDatabaseBranch: "br-fixture" },
        },
      ],
    });
    const production = { target: "dpl_PROD", repoId: 42 };
    it("passes a plan of this branch's Preview resources", () => {
      assert.doesNotThrow(() => assertDeletable(plan(), config, FEATURE, production));
    });
    const guarded = {
      "the root branch": (p) =>
        (p.neon[0] = { ...p.neon[0], id: neon.root.branch, parent_id: undefined }),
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
      "a deployment without an owner": (p) => delete p.deployments[0].meta,
      "a variable outside the managed set": (p) => (p.envs[0].key = "UNRELATED"),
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
      await assert.rejects(cleanupPreview(f.api, config, "cleanup", CLEANUP, SHA), /mine-0/);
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

const dispatch = {
  GITHUB_ACTOR: "requester",
  GITHUB_TRIGGERING_ACTOR: "requester",
  GITHUB_ACTOR_ID: "12",
  PREVIEW_REQUESTER_ID: "12",
  PREVIEW_OPERATOR_ID: "13",
  GITHUB_EVENT_NAME: "workflow_dispatch",
  GITHUB_REF: "refs/heads/main",
  GITHUB_REPOSITORY: twoVariables.repo,
  GITHUB_WORKFLOW_REF: `${twoVariables.repo}/.github/workflows/preview-provision.yml@refs/heads/main`,
  GITHUB_SHA: SHA,
  ACTION_COMMIT,
  EXPECTED_COMMIT: SHA,
  GITHUB_RUN_ID: "901",
  GITHUB_RUN_ATTEMPT: "2",
  REQUEST_ID: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
};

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
      readFileSync(join(HERE, "trusted-workflow.yml"), "utf8").replaceAll(/0{40}/g, ACTION_COMMIT),
    );
    writeFileSync(join(root, SOURCES.config), JSON.stringify(twoVariables));
    writeFileSync(
      join(root, SOURCES.vercel),
      JSON.stringify({ git: { deploymentEnabled: { "**": false, main: true, "x/**": false } } }),
    );
    return root;
  }

  it("rejects a different running commit at the entry point before requesting credentials", () => {
    const result = spawnSync(process.execPath, [join(HERE, "provision.mjs"), "prepare", "standing-preview"], {
      cwd: product(), env: { ACTION_COMMIT: OTHER_SHA }, encoding: "utf8",
    });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /differs from the workflow pin/);
  });

  it("rejects direct writes by the wrong account before loading provider credentials", () => {
    const cwd = product();
    for (const [mode, target, id, error] of [
      ["cleanup", "branch:topic", "12", /distinct Preview operator/],
      ["prepare", "standing-preview", "13", /configured Preview requester/],
      ["execute", "standing-preview", "13", /configured Preview requester/],
    ]) {
      const run = spawnSync(process.execPath, [join(HERE, "provision.mjs"), mode, target], {
        cwd, env: { ...dispatch, PATH: process.env.PATH, GITHUB_ACTOR_ID: id }, encoding: "utf8",
      });
      assert.equal(run.status, 1);
      assert.match(run.stderr, error);
    }
  });

  it("requires the running commit to match all three pins and refuses missing references", () => {
    const root = product();
    assert.deepEqual(assertTrustedSources(root, ACTION_COMMIT), twoVariables);
    assert.throws(() => assertTrustedSources(root, OTHER_SHA), /differs from the workflow pin/);
    const path = join(root, SOURCES.workflow);
    const workflow = readFileSync(path, "utf8");
    for (const ref of ["driver@", "preview-provision@"]) {
      writeFileSync(path, workflow.replace(ref + ACTION_COMMIT, ref + "main"));
      assert.throws(() => assertTrustedSources(root), /pins differ or are missing/);
    }
    writeFileSync(path, workflow.replaceAll(ACTION_COMMIT, "0".repeat(40)));
    assert.throws(() => assertTrustedSources(root), /workflow pin/);
  });

  it("requires the driver and provisioner to use the same action commit", () => {
    const root = product();
    const path = join(root, SOURCES.workflow);
    writeFileSync(path, readFileSync(path, "utf8").replace(/driver@c{40}/, "driver@" + SHA));
    assert.throws(() => assertTrustedSources(root), /action pins differ/);
  });

  it("loads only the provider driver, even when the product supplies pg", () => {
    const root = product();
    const temp = mkdtempSync(join(tmpdir(), "preview-driver-"));
    roots.push(temp);
    for (const [dir, label] of [[root, "product"], [join(temp, "preview-driver"), "provider"]]) {
      mkdirSync(join(dir, "node_modules/pg"), { recursive: true });
      writeFileSync(join(dir, "node_modules/pg/index.js"), `console.log("${label}"); throw Error();`);
    }
    const run = () => spawnSync(process.execPath, [join(HERE, "provision.mjs"), "prepare", "standing-preview"], {
      cwd: root,
      encoding: "utf8",
      env: {
        ...dispatch, RUNNER_TEMP: temp, GITHUB_TOKEN: "fixture",
        VERCEL_PREVIEW_TOKEN: "fixture", NEON_PREVIEW_API_KEY: "fixture",
      },
    });
    const loaded = run();
    assert.equal(loaded.status, 1);
    assert.equal(loaded.stdout, "provider\n");
    const failure = JSON.parse(readFileSync(join(temp, "preview-result.json")));
    assert.equal(failure.action_commit, ACTION_COMMIT);
    assert.equal(failure.failed_step, "prepare");
    rmSync(join(temp, "preview-driver"), { recursive: true });
    rmSync(join(temp, "preview-result.json"));
    const absent = run();
    assert.equal(absent.status, 1);
    assert.equal(absent.stdout, "");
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
      text.replace("ref: ${{ github.sha }}", "ref: ${{ github.event.pull_request.head.sha }}"),
      text.replace("mode: execute", "mode: apply\n          root: pr"),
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
      writeFileSync(join(root, SOURCES.vercel), JSON.stringify({ git: { deploymentEnabled: enabled } }));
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

  // Replace only the provider call and the final provisioner process.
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
    symlinkSync(join(HERE, "authorize.mjs"), join(root, "authorize.mjs"));
    writeFileSync(join(root, "run.sh"), text);
    return spawnSync("bash", [join(root, "run.sh")], {
      encoding: "utf8",
      env: {
        PATH: `${join(root, "bin")}:${dirname(process.execPath)}:${COREUTILS}:${GIT}:/usr/bin:/bin`,
        ...dispatch,
        GITHUB_REPOSITORY: "example-org/demo",
        GITHUB_WORKFLOW_REF: "example-org/demo/.github/workflows/preview-provision.yml@refs/heads/main",
        GITHUB_OUTPUT: join(root, "output"),
        MODE: "prepare",
        TARGET: "standing-preview",
        ROOT: root,
        ...env,
      },
    });
  }

  it("reports the running action version even if a later setup step fails", () => {
    const { driver, prepare, execute } = readWorkflow().jobs;
    const root = mkdtempSync(join(tmpdir(), "preview-version-"));
    roots.push(root);
    const driverAction = readWorkflow("driver/action.yml");
    const provision = readWorkflow("action.yml");
    const [version] = driverAction.runs.steps;
    const [step] = provision.runs.steps;
    for (const [action, first, jobs] of [[driverAction, version, [driver]], [provision, step, [prepare, execute]]]) {
      assert.equal(first.env.ACTION_COMMIT, "${{ github.action_ref }}");
      assert.equal(action.outputs.action_commit.value, "${{ steps." + first.id + ".outputs.action_commit }}");
      for (const job of jobs) {
        const shared = job.steps.find((item) => item.uses?.includes("digio-nz/.github/"));
        assert.equal(job.outputs.action_commit, "${{ steps." + shared.id + ".outputs.action_commit }}");
      }
    }
    const output = join(root, "output");
    const run = spawnSync("bash", ["-ec", version.run], {
      env: { ACTION_COMMIT, GITHUB_OUTPUT: output }, encoding: "utf8",
    });
    assert.equal(run.status, 0, run.stderr);
    assert.equal(readFileSync(output, "utf8"), "action_commit=" + ACTION_COMMIT + "\n");
    const failed = entry(null, { GITHUB_OUTPUT: output, OP_SERVICE_ACCOUNT_TOKEN: "fixture" });
    assert.equal(failed.status, 2);
    assert.equal(readFileSync(output, "utf8"), ("action_commit=" + ACTION_COMMIT + "\n").repeat(2));
  });

  it("rejects an unpinned write before looking up credentials", () => {
    for (const ACTION_COMMIT of ["", "main", "0".repeat(40)]) {
      const run = entry(null, { ACTION_COMMIT, OP_SERVICE_ACCOUNT_TOKEN: "fixture" });
      assert.equal(run.status, 2);
      assert.match(run.stderr, /full commit pin/);
    }
  });

  it("checks each write before reading the 1Password Environment", () => {
    const map = { environments: { "demo-ci-preview": "env-preview" } };
    for (const [MODE, TARGET, GITHUB_ACTOR_ID, allowed] of [
      ["prepare", "standing-preview", "13", false],
      ["execute", "standing-preview", "13", false],
      ["execute", "standing-preview", "12", true],
      ["cleanup", "branch:topic", "12", false],
      ["cleanup", "branch:topic", "13", true],
      ["prepare", "branch:topic", "12", false],
      ["cleanup", "standing-preview", "13", false],
      ["Cleanup", "branch:topic", "12", false],
      ["recover", "standing-preview", "12", false],
    ]) {
      const run = entry(map, { MODE, TARGET, GITHUB_ACTOR_ID, OP_SERVICE_ACCOUNT_TOKEN: "fixture" });
      if (allowed) {
        assert.equal(run.status, 0, run.stderr);
        assert.match(run.stdout, /environment=env-preview/);
      } else {
        assert.notEqual(run.status, 0, MODE + " " + TARGET);
        assert.equal(run.stdout, "");
        assert.match(run.stderr, /Preview request refused|Invalid Preview mode/);
      }
    }
  });

  it("reads the credentials from the product's ci-preview Environment and drops the 1Password token", () => {
    const run = entry(
      { environments: { "demo-ci-preview": "env-preview", "demo-ci-release": "env-release" } },
      { OP_SERVICE_ACCOUNT_TOKEN: "fixture" },
    );
    assert.equal(run.status, 0, run.stderr);
    assert.match(
      run.stdout,
      /^environment=env-preview\ntoken=none\nargs=prepare standing-preview --root /,
    );
  });

  it("stops before any read when the map names no ci-preview Environment", () => {
    const run = entry(
      { environments: { "demo-ci-release": "env-release" } },
      { OP_SERVICE_ACCOUNT_TOKEN: "fixture" },
    );
    assert.equal(run.status, 2);
    assert.match(run.stderr, /names no Environment demo-ci-preview/);
    assert.equal(run.stdout, "");
  });

  it("runs the provisioner directly with no 1Password token", () => {
    const run = entry(null, {});
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stdout, /^token=none\nargs=prepare standing-preview --root /);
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

it("persists only bounded Preview evidence and refuses an existing artifact", () => {
  const dir = mkdtempSync(join(tmpdir(), "preview-evidence-"));
  try {
    const file = join(dir, "proof.json");
    for (const invalid of [
      { token: "secret" }, { deploymentId: "dpl_abc/other" }, { deployment_id: {} },
      { ledger: [{ hash: "a".repeat(64), createdAt: "123", connection: "unsafe" }] },
    ]) assert.throws(() => writeEvidence(file, invalid), /Invalid/);
    for (const action_commit of [undefined, null, OTHER_SHA, "0".repeat(40)]) {
      assert.throws(() => writeEvidence(file, { failed_step: null, action_commit }, ACTION_COMMIT), /action commit/);
    }
    const result = { failed_step: null, action_commit: ACTION_COMMIT, decision: "created", deployment_id: "dpl_1" };
    const resultFile = join(dir, "preview-result.json");
    writeEvidence(resultFile, result, ACTION_COMMIT);
    assert.deepEqual(JSON.parse(readFileSync(resultFile)), result);
    const value = { candidate: SHA, endpointId: "ep-test", serving: null,
      ledger: [{ hash: "a".repeat(64), createdAt: "123" }] };
    writeEvidence(file, value);
    assert.deepEqual(JSON.parse(readFileSync(file)), value);
    assert.throws(() => writeEvidence(file, value), /EEXIST/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("trusted dispatch", () => {
  const env = dispatch;
  it("binds the request to the selected commit and run attempt", () => {
    assert.deepEqual(validateDispatch(twoVariables, env, "prepare", "standing-preview"), {
      product: "he-mobility",
      action_commit: ACTION_COMMIT,
      commit: SHA,
      request_id: env.REQUEST_ID,
      run_id: "901",
      run_attempt: "2",
    });
  });
  for (const [key, value] of [
    ["PREVIEW_REQUESTER_ID", ""],
    ["GITHUB_ACTOR_ID", "13"],
    ["GITHUB_TRIGGERING_ACTOR", "other"],
    ["GITHUB_EVENT_NAME", "pull_request_target"],
    ["GITHUB_EVENT_NAME", "workflow_run"],
    ["GITHUB_EVENT_NAME", "push"],
    ["GITHUB_EVENT_NAME", "merge_group"],
    ["GITHUB_REF", "refs/heads/untrusted"],
    ["GITHUB_WORKFLOW_REF", "unrelated"],
    ["GITHUB_REPOSITORY", "outside/repository"],
    ["EXPECTED_COMMIT", OTHER_SHA],
    ["ACTION_COMMIT", ""],
    ["ACTION_COMMIT", "main"],
    ["ACTION_COMMIT", "0".repeat(40)],
    ["REQUEST_ID", "malformed"],
    ["GITHUB_RUN_ATTEMPT", "0"],
  ])
    it(`rejects ${key}=${value}`, () =>
      assert.throws(() => validateDispatch(twoVariables, { ...env, [key]: value }, "prepare", "standing-preview")));

  const operator = { ...env, GITHUB_ACTOR: "operator", GITHUB_TRIGGERING_ACTOR: "operator", GITHUB_ACTOR_ID: "13" };
  const standing = "standing-preview";
  const branch = "branch:" + FEATURE;
  const invalidIds = ["", "0", "012", "-1", "12.0", "1e2", " 12", "12\n", "abc"];
  const authorize = (actor, mode, target) => validateDispatch(twoVariables, actor, mode, target);

  it("allows only the requester to prepare and execute even when cleanup is disabled", () => {
    for (const mode of ["prepare", "execute"]) {
      for (const PREVIEW_OPERATOR_ID of [...invalidIds, env.PREVIEW_REQUESTER_ID, undefined]) {
        authorize({ ...env, PREVIEW_OPERATOR_ID }, mode, standing);
      }
      assert.throws(() => authorize(operator, mode, standing));
      for (const id of invalidIds) {
        assert.throws(() => authorize({ ...env, PREVIEW_REQUESTER_ID: id, GITHUB_ACTOR_ID: id }, mode, standing));
      }
    }
  });

  it("allows only a distinct operator to clean up an eligible branch", () => {
    authorize(operator, "cleanup", branch);
    assert.throws(() => authorize(env, "cleanup", branch));
    assert.throws(() => authorize({ ...env, PREVIEW_OPERATOR_ID: "12" }, "cleanup", branch));
    assert.throws(() => authorize({ ...operator, GITHUB_TRIGGERING_ACTOR: "requester" }, "cleanup", branch));
    for (const id of invalidIds) {
      assert.throws(() => authorize({ ...operator, PREVIEW_OPERATOR_ID: id, GITHUB_ACTOR_ID: id }, "cleanup", branch));
      assert.throws(() => authorize({ ...operator, PREVIEW_REQUESTER_ID: id }, "cleanup", branch));
    }
  });

  it("rejects unrecognized and mismatched write modes and targets for either account", () => {
    for (const [mode, target] of [
      ["cleanup", standing], ["prepare", branch], ["execute", branch], ["cleanup", "Branch:topic"],
      ["cleanup", "branch:"], ["cleanup", "branch:MaIn"], ["cleanup", "branch:STANDING-preview"],
      ["cleanup", "branch:refs/heads/topic"], ["cleanup", "branch:bad..branch"], ["cleanup", "branch:one:two"],
      ["prepare", "Standing-Preview"], ["prepare", "production"], ["prepare", "pr:42"],
      ["recover", standing], ["apply", standing], ["Execute", standing], ["CLEANUP", branch],
    ]) {
      assert.throws(() => parseArgs([mode, target]), mode + " " + target);
      for (const actor of [env, operator]) {
        assert.throws(() => authorize(actor, mode, target), mode + " " + target);
      }
    }
  });

  it("removes all direct builds and PR targets", () => {
    for (const mode of ["prepare", "execute", "check", "export", "cleanup", "apply"]) {
      assert.throws(() => parseArgs([mode, "pr:42"]));
    }
    assert.throws(() => parseArgs(["apply", "standing-preview"]));
    assert.throws(() => parseArgs(["execute", "standing-preview", "--cli-auth"]));
    assert.throws(() => parseArgs(["cleanup", "standing-preview"]));
    assert.equal(parseArgs(["prepare", "standing-preview"]).selector, "standing-preview");
  });
  it("requires authorization in the driver for this attempt before either provider job", (t) => {
    const { driver, prepare, rehearse, execute } = readWorkflow().jobs;
    const action = readWorkflow("driver/action.yml");
    const shared = (job) => job.steps.find((s) => s.uses?.startsWith("digio-nz/.github/"));
    const step = action.runs.steps.find((s) => s.run?.includes("authorize.mjs"));
    for (const name of ["mode", "attempt"]) {
      assert.equal(action.outputs[name].value, "${{ steps." + step.id + ".outputs." + name + " }}");
      assert.equal(driver.outputs[name], "${{ steps." + shared(driver).id + ".outputs." + name + " }}");
    }
    for (const job of [driver, prepare, execute]) {
      assert.equal(shared(job).env.PREVIEW_REQUESTER_ID, "${{ vars.PREVIEW_REQUESTER_ID }}");
      assert.equal(shared(job).env.PREVIEW_OPERATOR_ID, job === execute ? undefined : "${{ vars.PREVIEW_OPERATOR_ID }}");
    }
    assert.equal(shared(driver).env.TARGET, "${{ inputs.target }}");
    assert.equal(shared(driver).env.EXPECTED_COMMIT, "${{ inputs.expected_commit }}");
    assert.equal(shared(driver).env.REQUEST_ID, "${{ inputs.request_id }}");
    assert.equal(shared(prepare).with.mode, "${{ needs.driver.outputs.mode }}");
    assert.equal(shared(execute).with.mode, "execute");
    const dir = mkdtempSync(join(tmpdir(), "preview-authorization-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const output = join(dir, "output");
    for (const [actor, target, allowed] of [
      [env, standing, "prepare"], [{ ...env, PREVIEW_OPERATOR_ID: "" }, standing, "prepare"],
      [{ ...env, PREVIEW_OPERATOR_ID: "bad" }, standing, "prepare"],
      [{ ...env, PREVIEW_OPERATOR_ID: "12" }, standing, "prepare"],
      [operator, branch, "cleanup"], [operator, standing], [env, branch],
      [{ ...env, PREVIEW_OPERATOR_ID: "12" }, branch], [{ ...operator, PREVIEW_OPERATOR_ID: "" }, branch],
      [{ ...env, PREVIEW_REQUESTER_ID: "" }, standing], [{ ...env, GITHUB_TRIGGERING_ACTOR: "other" }, standing],
      [{ ...env, GITHUB_REF: "refs/heads/Main" }, standing], [{ ...env, GITHUB_EVENT_NAME: "push" }, standing],
      [{ ...env, GITHUB_ACTOR_ID: "0", PREVIEW_REQUESTER_ID: "0" }, standing],
      [{ ...operator, GITHUB_ACTOR_ID: "013", PREVIEW_OPERATOR_ID: "013" }, branch],
      [env, "Standing-preview"], [operator, "BRANCH:topic"], [operator, "branch:main"],
      [env, "pr:1"], [env, "recovery"], [env, "production"],
    ]) {
      const github = {
        actor_id: actor.GITHUB_ACTOR_ID, actor: actor.GITHUB_ACTOR, triggering_actor: actor.GITHUB_TRIGGERING_ACTOR,
        ref: actor.GITHUB_REF.toLowerCase(), event_name: actor.GITHUB_EVENT_NAME, run_attempt: actor.GITHUB_RUN_ATTEMPT,
      };
      const needs = {
        driver: { result: "success", outputs: {} },
        prepare: { result: "success", outputs: { rehearse: "true" } },
        rehearse: { result: "success" },
      };
      // Actions compares strings without regard to case. The driver receives the original target.
      const runs = (job) => runInNewContext(job.if, {
        needs, github, vars: actor, inputs: { target: target.toLowerCase() },
        startsWith: (value, prefix) => value.startsWith(prefix), cancelled: () => false,
      });
      if (runs(driver)) {
        writeFileSync(output, "");
        const run = spawnSync("bash", ["-ec", step.run], {
          env: { ...actor, PATH: process.env.PATH, TARGET: target, GITHUB_OUTPUT: output,
            GITHUB_ACTION_PATH: join(HERE, "driver") }, encoding: "utf8",
        });
        if (!allowed) {
          assert.equal(run.status, 1, target);
          assert.match(run.stderr, /Preview request refused/);
          assert.equal(readFileSync(output, "utf8"), "");
        } else {
          assert.equal(run.status, 0, run.stderr);
          const lines = readFileSync(output, "utf8").trim().split("\n");
          needs.driver.outputs = Object.fromEntries(lines.map((line) => line.split("=")));
          assert.deepEqual(needs.driver.outputs, { mode: allowed, attempt: github.run_attempt });
        }
      }
      assert.equal(runs(prepare), Boolean(allowed), target);
      assert.equal(runs(rehearse), allowed === "prepare", target);
      assert.equal(runs(execute), allowed === "prepare", target);
      if (allowed) {
        needs.prepare.outputs.rehearse = "false";
        needs.rehearse.result = "skipped";
        assert.equal(runs(execute), allowed === "prepare", target);
        needs.prepare.outputs.rehearse = "true";
        needs.rehearse.result = "success";
        github.run_attempt = "3";
        for (const job of [prepare, rehearse, execute]) assert.equal(runs(job), false, target);
      }
    }
  });

  it("refuses a skipped authorization without mistaking driver failure or cancellation for refusal", () => {
    const { reject } = readWorkflow().jobs;
    assert.deepEqual(reject.permissions, {});
    assert.equal(reject.environment, undefined);
    assert.doesNotMatch(JSON.stringify(reject), /secrets\./);
    assert.deepEqual(new Set(reject.needs), new Set(["driver", "prepare"]));
    const refused = (driver, prepare) => {
      const results = { driver, prepare };
      return reject.if.split(/\s*&&\s*/).every((term) => {
        if (term === "always()") return true;
        const match = /^needs\.(driver|prepare)\.result\s*(==|!=)\s*'([^']+)'$/.exec(term);
        assert.ok(match, "Unsupported refusal condition: " + term);
        return (results[match[1]] === match[3]) === (match[2] === "==");
      });
    };
    assert.ok(reject.if.includes("always()"));
    assert.equal(refused("skipped", "skipped"), true);
    for (const result of ["failure", "cancelled"]) assert.equal(refused(result, "skipped"), false);
    assert.equal(refused("success", "success"), false);
    assert.equal(refused("success", "skipped"), true);
    assert.ok(reject.steps.every((step) => !step.uses && step.run));
    const result = spawnSync("bash", ["-ec", reject.steps.map((step) => step.run).join("\n")], { env: {}, encoding: "utf8" });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /::error::Preview request refused/);
  });

  it("reports the failed stage when no execution result was uploaded", (t) => {
    const { execute, "report-failure": report } = readWorkflow().jobs;
    const upload = execute.steps.find((step) => step.id === "upload");
    assert.equal(execute.outputs.result_upload, "${{ steps.upload.outcome }}");
    assert.match(upload.uses, /^actions\/upload-artifact@/);
    assert.match(upload.if, /always\(\)/);
    assert.match(report.if, /inputs.target == 'standing-preview'/);
    assert.match(report.if, /needs.execute.outputs.result_upload != 'success'/);
    assert.deepEqual(report.permissions, {});
    assert.equal(report.environment, undefined);
    assert.doesNotMatch(JSON.stringify(report), /secrets\./);
    const dir = mkdtempSync(join(tmpdir(), "preview-report-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const step = report.steps.find((step) => step.run?.includes("preview-result.json"));
    for (const [driver, prepare, execute, expected, version, rehearse] of [
      ["skipped", "skipped", "skipped", "driver"],
      ["cancelled", "skipped", "skipped", "driver"],
      ["failure", "skipped", "skipped", "driver", ACTION_COMMIT],
      ["success", "failure", "skipped", "prepare", ACTION_COMMIT],
      ["success", "success", "skipped", "rehearse", OTHER_SHA, "failure"],
      ["success", "success", "skipped", "rehearse", OTHER_SHA, "cancelled"],
      ["success", "success", "skipped", "execute", OTHER_SHA, "success"],
      ["success", "success", "skipped", "execute", OTHER_SHA, "skipped"],
      ["success", "success", "failure", "execute", SHA],
    ]) {
      const values = {
        "needs.driver.outputs.action_commit": version ? ACTION_COMMIT : "",
        "needs.prepare.outputs.action_commit": prepare === "success" ? OTHER_SHA : "",
        "needs.execute.outputs.action_commit": execute === "failure" ? SHA : "",
        "needs.driver.result": driver, "needs.prepare.result": prepare, "needs.rehearse.result": rehearse ?? "skipped",
        "inputs.request_id": "request", "inputs.expected_commit": "a".repeat(40),
      };
      const env = { PATH: process.env.PATH, RUNNER_TEMP: dir, GITHUB_REPOSITORY: "org/product",
        GITHUB_SHA: "b".repeat(40), GITHUB_RUN_ID: "42", GITHUB_RUN_ATTEMPT: "2" };
      for (const [key, input] of Object.entries(step.env)) {
        const field = input.match(/^\$\{\{\s*([\w.]+)\s*}}$/)?.[1];
        assert.ok(Object.hasOwn(values, field), "Unexpected report input: " + input);
        env[key] = values[field];
      }
      const run = spawnSync("bash", ["-ec", step.run], { env, encoding: "utf8" });
      assert.equal(run.status, 0, run.stderr);
      assert.deepEqual(JSON.parse(readFileSync(join(dir, "preview-result.json"), "utf8")), {
        request_id: "request", product: "product", commit: "a".repeat(40), run_id: "42",
        run_attempt: "2", action_commit: version ?? null, deployment_id: null, decision: null, failed_step: expected,
      });
    }
  });

  it("uses the checked out Node version for each product job", () => {
    const { prepare, rehearse, execute } = readWorkflow().jobs;
    for (const job of [prepare, rehearse, execute]) {
      const setup = job.steps.find((step) => step.uses?.startsWith("actions/setup-node@"));
      assert.equal(setup.with["node-version-file"], ".nvmrc");
      assert.equal(setup.with["node-version"], undefined);
    }
  });

  it("keeps dependency installs and package permissions outside the provider jobs", () => {
    const workflow = readWorkflow();
    const { driver, prepare, execute, rehearse } = workflow.jobs;
    const permissions = (job) => job.permissions ?? workflow.permissions;
    const actions = (job, kind) => job.steps.filter((step) => step.uses?.startsWith(kind + "@"));
    assert.deepEqual(permissions(driver), {});
    assert.equal(driver.environment, undefined);
    assert.doesNotMatch(JSON.stringify(driver), /checkout|secrets\.|github\.token/);
    const [upload] = actions(driver, "actions/upload-artifact");
    assert.equal(driver.outputs.artifact, "${{ steps." + upload.id + ".outputs.artifact-id }}");
    for (const job of [prepare, execute]) {
      assert.deepEqual(permissions(job), { actions: "read", contents: "read", "pull-requests": "read" });
      assert.doesNotMatch(JSON.stringify(job.steps), /\bnpm\b|\bnpx\b|registry-url|NODE_AUTH_TOKEN/);
      const downloads = actions(job, "actions/download-artifact");
      const driverDownload = downloads.find(({ with: inputs }) => inputs.path === "${{ runner.temp }}/preview-driver/node_modules");
      assert.ok(driverDownload);
      assert.match(driverDownload.with["artifact-ids"], /^\$\{\{\s*needs\.driver\.outputs\.artifact(\s*\|\|\s*'invalid')?\s*}}$/);
      assert.equal(driverDownload.with["merge-multiple"], true);
    }
    assert.equal(permissions(rehearse).packages, "read");
    const dependencies = actions(rehearse, "actions/upload-artifact").find((step) => step.with.name.startsWith("migration-deps-"));
    const download = actions(execute, "actions/download-artifact").find((step) => step.with.name === dependencies.with.name);
    assert.equal(download.with.path, "${{ runner.temp }}/dependencies");
    assert.equal(download.if, "needs.prepare.outputs.rehearse == 'true'");
    const install = rehearse.steps.find((step) => /\bnpm\s+ci\b/.test(step.run));
    assert.match(install.run, /--ignore-scripts\b/);
    assert.ok(rehearse.steps.indexOf(install) < rehearse.steps.indexOf(dependencies));
  });

  it("only permits a dispatch, requires a saved intent, and separates product rehearsal from credentials", () => {
    const workflow = readWorkflow();
    assert.deepEqual(Object.keys(workflow.on), ["workflow_dispatch"]);
    assert.deepEqual(Object.keys(workflow.on.workflow_dispatch.inputs).sort(), ["expected_commit", "request_id", "target"]);
    const { prepare, rehearse, execute } = workflow.jobs;
    assert.equal(rehearse.environment, undefined);
    assert.doesNotMatch(JSON.stringify(rehearse), /secrets\.|OP_SERVICE/);
    assert.match(execute.if, /needs\.prepare\.result == 'success'/);
    assert.equal(workflow.concurrency["cancel-in-progress"], false);
    assert.ok(prepare.steps.some((step) => step.with?.name?.startsWith("preview-intent-")));
    assert.ok(execute.steps.some((step) => step.with?.name?.startsWith("preview-result-")));
  });
});
