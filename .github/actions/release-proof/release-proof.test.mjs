// Offline fixtures only: fake GitHub and Vercel APIs, no network and no credential.
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { releaseProof } from "./release-proof.mjs";

const SHA = "a".repeat(40);
const OLD = "c".repeat(40);
const ENV = {
  GITHUB_REPOSITORY: "digio-nz/full",
  VERCEL_ORG_ID: "team_shared",
  VERCEL_PROJECT_ID: "prj_full",
  INPUT_SHA: SHA,
  FULL_SUITE_WORKFLOW: "nightly.yml",
  REQUIRED_JOBS: "Full suite / Check\nFull suite / E2E",
  DISPATCH_JOBS: "Gate",
};

const run = (id, overrides = {}) => ({
  id,
  path: ".github/workflows/nightly.yml",
  head_repository: { full_name: "digio-nz/full" },
  head_branch: "main",
  head_sha: SHA,
  event: "schedule",
  status: "completed",
  conclusion: "success",
  created_at: `2026-11-${String(10 + (id % 20)).padStart(2, "0")}T00:00:00Z`,
  ...overrides,
});
const ciRun = (overrides = {}) =>
  run(900, { path: ".github/workflows/ci.yml", event: "merge_group", head_branch: "gh-readonly-queue/main/pr-1", ...overrides });
const job = (name, conclusion = "success") => ({ name, status: "completed", conclusion });
const green = [job("Full suite / Check"), job("Full suite / E2E")];

function fake(world = {}) {
  const calls = [];
  const state = {
    compare: "ahead",
    ci: [ciRun()],
    nightly: [run(1)],
    jobs: { 1: green },
    envs: [{ key: "DATABASE_URL", target: ["production"], configurationId: null }],
    ...world,
  };
  const github = async (path) => {
    calls.push(path);
    const [route, query] = path.split("?");
    if (route.startsWith("/repos/digio-nz/full/compare/")) {
      const sha = route.split("/").at(-1).split("...")[0];
      const status = state.compareBySha?.[sha] ?? state.compare;
      return status === 404 ? { status: 404, data: null } : { data: { status } };
    }
    if (route === "/repos/digio-nz/full/actions/workflows/ci.yml/runs") {
      const sha = new URLSearchParams(query).get("head_sha");
      return { data: { workflow_runs: (state.ciBySha?.[sha] ?? state.ci).map((r) => ({ ...r, head_sha: sha })) } };
    }
    if (route === "/repos/digio-nz/full/actions/workflows/nightly.yml/runs") {
      const sha = new URLSearchParams(query).get("head_sha");
      return { data: { workflow_runs: state.nightly.filter((r) => !sha || r.head_sha === sha) } };
    }
    const jobs = route.match(/\/actions\/runs\/(\d+)\/jobs$/);
    if (jobs) return { data: { jobs: state.jobs[jobs[1]] ?? [] } };
    throw new Error(`unexpected GitHub path ${path}`);
  };
  const vercel = async (path) => {
    calls.push(path);
    assert.equal(path, "/v10/projects/prj_full/env?teamId=team_shared");
    return { data: { envs: state.envs, pagination: state.pagination } };
  };
  return { github, vercel, calls };
}

const prove = (world, env = {}) => {
  const api = fake(world);
  return releaseProof({ github: api.github, vercel: api.vercel, env: { ...ENV, ...env } });
};

describe("release proof", () => {
  it("proves a main commit with green CI, a qualifying full-suite run and no integration variable", async () => {
    assert.deepEqual(await prove(), { sha: SHA, runId: 1 });
  });

  it("accepts CI on a push to main", async () => {
    assert.deepEqual(await prove({ ci: [ciRun({ event: "push", head_branch: "main" })] }), { sha: SHA, runId: 1 });
  });

  it("refuses a commit outside main history", async () => {
    await assert.rejects(prove({ compare: "diverged" }), /\[main-history\].*diverged/);
  });

  it("refuses when the newest CI run failed, even after an older success", async () => {
    const ci = [ciRun({ id: 5 }), ciRun({ id: 6, conclusion: "failure", created_at: "2026-12-01T00:00:00Z" })];
    await assert.rejects(prove({ ci }), /\[ci-green\].*6.*failure/);
  });

  it("refuses when the newest CI run is still in progress, even after an older success, and names the run", async () => {
    const ci = [ciRun({ id: 5 }), ciRun({ id: 6, status: "in_progress", conclusion: null, created_at: "2026-12-01T00:00:00Z" })];
    await assert.rejects(prove({ ci }), /\[ci-green\].* 6, is in_progress/);
  });

  it("refuses a full-suite run with a required job still in progress, and names the run", async () => {
    const api = fake({ jobs: { 1: [job("Full suite / Check"), { ...job("Full suite / E2E", null), status: "in_progress" }] } });
    const log = [];
    await assert.rejects(releaseProof({ github: api.github, vercel: api.vercel, env: ENV, log: (line) => log.push(line) }), /\[full-suite\]/);
    assert.ok(log.some((line) => /'Full suite \/ E2E' of run 1 is in_progress/.test(line)), log.join("\n"));
  });

  it("refuses CI from a pull request, a push to another branch, a fork or another workflow file", async () => {
    for (const ci of [
      [ciRun({ event: "pull_request" })],
      [ciRun({ event: "push", head_branch: "feature" })],
      [ciRun({ head_repository: { full_name: "someone/full" } })],
      [ciRun({ path: ".github/workflows/other.yml" })],
    ])
      await assert.rejects(prove({ ci }), /\[ci-green\] no ci.yml run/);
  });

  it("refuses a full-suite run with a required job that did not succeed or is absent", async () => {
    await assert.rejects(prove({ jobs: { 1: [job("Full suite / Check"), job("Full suite / E2E", "skipped")] } }), /\[full-suite\]/);
    await assert.rejects(prove({ jobs: { 1: [job("Full suite / Check")] } }), /\[full-suite\]/);
  });

  it("refuses a full-suite run from a push, a failure, another branch or a fork", async () => {
    for (const nightly of [
      [run(1, { event: "push" })],
      [run(1, { conclusion: "failure" })],
      [run(1, { head_branch: "feature" })],
      [run(1, { head_repository: { full_name: "someone/full" } })],
    ])
      await assert.rejects(prove({ nightly }), /\[full-suite\]/);
  });

  it("requires Full suite proof and the dispatch jobs of a manual run", async () => {
    const nightly = [run(2, { event: "workflow_dispatch" })];
    await assert.rejects(prove({ nightly, jobs: { 2: green } }), /\[full-suite\]/);
    await assert.rejects(prove({ nightly, jobs: { 2: [...green, job("Full suite proof")] } }), /\[full-suite\]/);
    assert.deepEqual(await prove({ nightly, jobs: { 2: [...green, job("Full suite proof"), job("Gate")] } }), {
      sha: SHA,
      runId: 2,
    });
  });

  it("refuses a Production database variable that an integration writes", async () => {
    const envs = [{ key: "DATABASE_URL", target: "production", configurationId: "icfg_neon" }];
    await assert.rejects(prove({ envs }), /\[production-env\] .*DATABASE_URL from icfg_neon/);
  });

  it("with no SHA, selects the newest proven commit of main and proves it", async () => {
    const nightly = [
      run(3, { head_sha: OLD, created_at: "2026-11-01T00:00:00Z" }),
      run(4, { created_at: "2026-11-20T00:00:00Z" }),
      run(5, { head_sha: "d".repeat(40), created_at: "2026-11-30T00:00:00Z" }),
    ];
    const jobs = { 3: green, 4: green, 5: [job("Full suite / Check", "failure")] };
    assert.deepEqual(await prove({ nightly, jobs }, { INPUT_SHA: "" }), { sha: SHA, runId: 4 });
  });

  it("with no SHA, skips a proven commit whose CI is red", async () => {
    const red = "d".repeat(40);
    const nightly = [run(4, { created_at: "2026-11-20T00:00:00Z" }), run(5, { head_sha: red, created_at: "2026-11-30T00:00:00Z" })];
    const ciBySha = { [red]: [ciRun({ conclusion: "failure" })] };
    assert.deepEqual(await prove({ nightly, jobs: { 4: green, 5: green }, ciBySha }, { INPUT_SHA: "" }), { sha: SHA, runId: 4 });
  });

  it("with no SHA, skips a proven commit that is no longer in main", async () => {
    const gone = "e".repeat(40);
    const nightly = [run(4, { created_at: "2026-11-20T00:00:00Z" }), run(6, { head_sha: gone, created_at: "2026-11-30T00:00:00Z" })];
    assert.deepEqual(await prove({ nightly, jobs: { 4: green, 6: green }, compareBySha: { [gone]: "diverged" } }, { INPUT_SHA: "" }), { sha: SHA, runId: 4 });
  });

  it("refuses a commit that GitHub no longer has, and skips it when selecting", async () => {
    await assert.rejects(prove({ compare: 404 }), /\[main-history\].*HTTP 404/);
    const gone = "f".repeat(40);
    const nightly = [run(4, { created_at: "2026-11-20T00:00:00Z" }), run(7, { head_sha: gone, created_at: "2026-11-30T00:00:00Z" })];
    assert.deepEqual(await prove({ nightly, jobs: { 4: green, 7: green }, compareBySha: { [gone]: 404 } }, { INPUT_SHA: "" }), { sha: SHA, runId: 4 });
  });

  it("refuses when Vercel pages the environment variables", async () => {
    await assert.rejects(prove({ pagination: { next: 123 } }), /more than one page/);
  });

  it("refuses a malformed SHA and missing configuration before any request", async () => {
    const api = fake();
    for (const env of [{ INPUT_SHA: "main" }, { REQUIRED_JOBS: "" }, { FULL_SUITE_WORKFLOW: "../x" }, { VERCEL_PROJECT_ID: "" }])
      await assert.rejects(
        releaseProof({ github: api.github, vercel: api.vercel, env: { ...ENV, ...env } }),
        (error) => error.exitCode === 2,
      );
    assert.deepEqual(api.calls, []);
  });
});
