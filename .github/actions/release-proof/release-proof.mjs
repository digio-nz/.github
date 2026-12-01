// Prove that a commit of main may go to Production. It reads no deployment. README.md owns the contract.
import {
  ReleaseError,
  SHA,
  githubApi,
  repository,
  requireThat,
  runMain,
  vercelApi,
  vercelConfig,
} from "../release-lib/common.mjs";

const FULL_SUITE_PROOF = "Full suite proof";
const FILE = /^[\w.-]+\.ya?ml$/;

const refuse = (condition, message) => new ReleaseError(`[${condition}] ${message}`);
const lines = (text) =>
  (text ?? "")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);

export function parseEnv(env) {
  const config = {
    ...vercelConfig(env),
    repo: repository(env),
    sha: (env.INPUT_SHA ?? "").trim(),
    ciWorkflow: env.CI_WORKFLOW || "ci.yml",
    fullSuiteWorkflow: env.FULL_SUITE_WORKFLOW ?? "",
    requiredJobs: lines(env.REQUIRED_JOBS),
    dispatchJobs: lines(env.DISPATCH_JOBS),
  };
  requireThat(config.sha === "" || SHA.test(config.sha), "[input] the SHA must be 40 lowercase hex characters or empty", 2);
  requireThat(FILE.test(config.ciWorkflow), "CI_WORKFLOW must be a workflow file name", 2);
  requireThat(FILE.test(config.fullSuiteWorkflow), "FULL_SUITE_WORKFLOW must be a workflow file name", 2);
  requireThat(config.requiredJobs.length > 0, "REQUIRED_JOBS must name at least one job", 2);
  return config;
}

async function pages(github, path, key) {
  const items = [];
  for (let page = 1; ; page++) {
    const { data } = await github(`${path}${path.includes("?") ? "&" : "?"}per_page=100&page=${page}`);
    requireThat(Array.isArray(data?.[key]), `GitHub returned no ${key} for ${path.split("?")[0]}`, 3);
    items.push(...data[key]);
    if (data[key].length < 100) return items;
  }
}

const fromThisRepo = (run, config, file) =>
  run.path === `.github/workflows/${file}` && run.head_repository?.full_name === config.repo;

function fullSuiteCandidates(runs, config, sha) {
  return runs
    .filter(
      (run) =>
        fromThisRepo(run, config, config.fullSuiteWorkflow) &&
        ["schedule", "workflow_dispatch"].includes(run.event) &&
        run.head_branch === "main" &&
        run.status === "completed" &&
        run.conclusion === "success" &&
        (sha === undefined || run.head_sha === sha),
    )
    .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at));
}

// The first required job that did not succeed, or null. A job name with no job counts as absent.
async function failedJob(github, config, run) {
  const required = [...config.requiredJobs];
  if (run.event === "workflow_dispatch") required.push(FULL_SUITE_PROOF, ...config.dispatchJobs);
  const jobs = await pages(github, `/repos/${config.repo}/actions/runs/${run.id}/jobs?filter=latest`, "jobs");
  for (const name of required) {
    const named = jobs.filter((job) => job.name === name);
    if (named.length === 0) return `job '${name}' of run ${run.id} is absent`;
    const failed = named.find((job) => job.status !== "completed" || job.conclusion !== "success");
    if (failed) return `job '${name}' of run ${run.id} is ${failed.status} with conclusion '${failed.conclusion}'`;
  }
  return null;
}

async function historyFailure(github, config, sha) {
  // GitHub answers 404 for a commit that a rewrite of history removed.
  const { status, data: compare } = await github(`/repos/${config.repo}/compare/${sha}...main`, { accept: [404] });
  if (status === 404) return `${sha} is not in the history of main (HTTP 404)`;
  return ["ahead", "identical"].includes(compare?.status)
    ? null
    : `${sha} is not in the history of main (compare status '${compare?.status}')`;
}

// The newest CI run of the commit, from a push to main or a merge group, or a refusal message.
async function ciFailure(github, config, sha) {
  const runs = (await pages(github, `/repos/${config.repo}/actions/workflows/${config.ciWorkflow}/runs?head_sha=${sha}`, "workflow_runs"))
    .filter(
      (run) =>
        fromThisRepo(run, config, config.ciWorkflow) &&
        run.head_sha === sha &&
        ((run.event === "push" && run.head_branch === "main") || run.event === "merge_group"),
    )
    .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at));
  const ci = runs[0];
  if (!ci) return { message: `no ${config.ciWorkflow} run of ${sha} on a push to main or a merge group` };
  if (ci.status !== "completed" || ci.conclusion !== "success")
    return { message: `the newest ${config.ciWorkflow} run of ${sha}, ${ci.id}, is ${ci.status} with conclusion '${ci.conclusion}'` };
  return { run: ci };
}

// The newest full-suite run of main whose commit has every proof, read one page at a time.
async function selectNewest(github, config, log) {
  for (let page = 1; ; page++) {
    const { data } = await github(
      `/repos/${config.repo}/actions/workflows/${config.fullSuiteWorkflow}/runs?branch=main&status=success&per_page=100&page=${page}`,
    );
    requireThat(Array.isArray(data?.workflow_runs), "GitHub returned no workflow_runs", 3);
    for (const run of fullSuiteCandidates(data.workflow_runs, config)) {
      const failure =
        (await failedJob(github, config, run)) ??
        (await historyFailure(github, config, run.head_sha)) ??
        (await ciFailure(github, config, run.head_sha)).message;
      if (!failure) return run;
      log(`not proven by run ${run.id} of ${run.head_sha}: ${failure}`);
    }
    if (data.workflow_runs.length < 100) return undefined;
  }
}

export async function releaseProof({ github, vercel, env, log = () => {} }) {
  const config = parseEnv(env);
  let sha = config.sha;
  let proof;

  if (sha === "") {
    proof = await selectNewest(github, config, log);
    if (!proof) throw refuse("full-suite", `no ${config.fullSuiteWorkflow} run of main proves a commit with green CI`);
    sha = proof.head_sha;
    requireThat(SHA.test(sha), "[full-suite] the newest proven run reports no commit");
    log(`the newest proven commit of main is ${sha}`);
  }

  const history = await historyFailure(github, config, sha);
  if (history) throw refuse("main-history", history);
  log(`${sha} is in the history of main`);

  const ci = await ciFailure(github, config, sha);
  if (ci.message) throw refuse("ci-green", ci.message);
  log(`${config.ciWorkflow} run ${ci.run.id} of ${sha} succeeded`);

  if (!proof) {
    const runs = fullSuiteCandidates(
      await pages(github, `/repos/${config.repo}/actions/workflows/${config.fullSuiteWorkflow}/runs?head_sha=${sha}&branch=main`, "workflow_runs"),
      config,
      sha,
    );
    for (const run of runs) {
      const failure = await failedJob(github, config, run);
      if (!failure) {
        proof = run;
        break;
      }
      log(`not proven by run ${run.id} of ${sha}: ${failure}`);
    }
    if (!proof)
      throw refuse("full-suite", `no qualifying ${config.fullSuiteWorkflow} run of ${sha} has every required job green`);
  }
  log(`${config.fullSuiteWorkflow} run ${proof.id} (${proof.event}) proved ${sha}`);

  const { data: envs } = await vercel(`/v10/projects/${config.project}/env?teamId=${config.team}`);
  requireThat(Array.isArray(envs?.envs), "[production-env] Vercel returned no environment variables", 3);
  requireThat(!envs.pagination?.next, "[production-env] Vercel returned the environment variables in more than one page; none was checked", 3);
  const linked = envs.envs.filter(
    (entry) =>
      String(entry.key).startsWith("DATABASE_") &&
      entry.configurationId != null &&
      [entry.target].flat().includes("production"),
  );
  if (linked.length)
    throw refuse(
      "production-env",
      `Production variables written by an integration: ${linked.map((e) => `${e.key} from ${e.configurationId}`).join(", ")}; Production's database variables are set by hand`,
    );
  log("no Production DATABASE_* variable comes from an integration");

  return { sha, runId: proof.id };
}

runMain(import.meta.url, "release-proof", async () => {
  const result = await releaseProof({
    github: githubApi(process.env.GITHUB_TOKEN),
    vercel: vercelApi(process.env.VERCEL_TOKEN),
    env: process.env,
    log: (line) => console.error(`[release-proof] ${line}`),
  });
  console.log(`sha=${result.sha}\nrun_id=${result.runId}`);
});
