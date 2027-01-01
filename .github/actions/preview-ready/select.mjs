// Decides whether a pull request may take the standing Preview. README.md owns the contract.
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { githubApi, ReleaseError, repository, requireThat, SHA } from "../release-lib/common.mjs";

export const REQUEST_ID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
export const STANDING = "standing-preview";
export const WORKFLOW = ".github/workflows/preview-ready.yml";
const CI = ".github/workflows/ci.yml";
const IGNORE_SCRIPT = "scripts/vercel-ignore.sh";
const EVENT_ACTIONS = ["opened", "ready_for_review", "synchronize"];
const MINUTE = 60_000;
const CHECKS_TIMEOUT = 30 * MINUTE;
const NEW_RUN_GRACE = 2 * MINUTE;
const COMPARE_FILE_LIMIT = 300;

export const realClock = {
  now: () => Date.now(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

/** The request no longer applies. A newer event owns the work, so an event run ends without a failure. */
export class Discarded extends Error {}

/** GitHub answered that it did not perform a write. */
export class Refused extends ReleaseError {}

export function github(env, { fetchImpl, clock = realClock } = {}) {
  const raw = githubApi(env.GITHUB_TOKEN, fetchImpl);
  const get = async (path, options) => {
    for (let attempt = 1; ; attempt++) {
      try {
        return (await raw(path, options)).data;
      } catch (error) {
        if (attempt === 3) throw error;
        await clock.sleep(2000);
      }
    }
  };
  const list = async (path, key) => {
    const items = [];
    for (let page = 1; ; page++) {
      const data = await get(`${path}${path.includes("?") ? "&" : "?"}per_page=100&page=${page}`);
      const batch = key ? data?.[key] : data;
      requireThat(Array.isArray(batch), `GitHub returned no list for ${path.split("?")[0]}`, 3);
      items.push(...batch);
      if (batch.length < 100) return items;
    }
  };
  const post = async (path, body) => {
    const { status, data } = await raw(path, { method: "POST", body, accept: [401, 403, 404, 409, 422] });
    if (data === null) throw new Refused(`GitHub refused POST ${path} with HTTP ${status}`, 3);
    return data;
  };
  const graphql = async (query, variables = {}) => {
    const { data, errors } = await post("/graphql", { query, variables });
    if (errors?.length) {
      const message = `GitHub GraphQL failed: ${errors.map((error) => error.message).join("; ")}`;
      // A timeout has no type, and GitHub may still have performed the write.
      throw errors.every((error) => error.type) ? new Refused(message, 3) : new ReleaseError(message, 3);
    }
    return data;
  };
  return { get, list, post, graphql };
}

export function positiveInteger(value, name) {
  requireThat(/^[1-9]\d{0,15}$/.test(String(value ?? "")), `${name} must be a positive integer`, 2);
  return Number(value);
}

async function writes(gh, repo, login) {
  const data = await gh.get(`/repos/${repo}/collaborators/${encodeURIComponent(login)}/permission`, { accept: [404] });
  return ["admin", "write"].includes(data?.permission);
}

/** Proves that the trusted caller runs with the built-in token, and reads the request. */
export async function readRequest(env, event, gh) {
  const repo = repository(env);
  requireThat(
    env.GITHUB_WORKFLOW_REF === `${repo}/${WORKFLOW}@refs/heads/main` && env.GITHUB_REF === "refs/heads/main",
    `The caller must be ${WORKFLOW} on main`,
    2,
  );
  requireThat(SHA.test(env.GITHUB_WORKFLOW_SHA ?? ""), "Missing workflow commit", 2);
  const request = {
    repo,
    workflowSha: env.GITHUB_WORKFLOW_SHA,
    runId: positiveInteger(env.GITHUB_RUN_ID, "GITHUB_RUN_ID"),
    attempt: positiveInteger(env.GITHUB_RUN_ATTEMPT, "GITHUB_RUN_ATTEMPT"),
    pr: positiveInteger(env.PR_NUMBER, "pr-number"),
    failedRunId: env.FAILED_RUN_ID ? positiveInteger(env.FAILED_RUN_ID, "failed-run-id") : null,
    isEvent: env.GITHUB_EVENT_NAME === "pull_request_target",
    head: null,
  };
  if (env.EXPECTED_HEAD || env.REQUEST_ID || Object.hasOwn(event.inputs ?? {}, "request-id") ||
      Object.hasOwn(event.inputs ?? {}, "expected-head")) {
    requireThat(env.GITHUB_EVENT_NAME === "workflow_dispatch", "Explicit requests require workflow_dispatch", 2);
    requireThat(REQUEST_ID.test(env.REQUEST_ID ?? ""), "request-id must be a lowercase UUID", 2);
    requireThat(env.RESTORE_MAIN ? !env.EXPECTED_HEAD : SHA.test(env.EXPECTED_HEAD ?? ""),
      "Specify expected-head for a pull request and leave it empty for restore-main", 2);
    request.requestId = env.REQUEST_ID;
    request.head = env.EXPECTED_HEAD || null;
  }
  if (env.RESTORE_MAIN) {
    requireThat(env.GITHUB_EVENT_NAME === "workflow_dispatch", "Restoration requires workflow_dispatch", 2);
    requireThat(SHA.test(env.RESTORE_MAIN) && env.RESTORE_MAIN === request.workflowSha, "Restoration requires the current main commit", 2);
    request.restoreMain = env.RESTORE_MAIN;
  }
  if (request.isEvent) {
    requireThat(EVENT_ACTIONS.includes(event.action), `Unsupported pull request action ${event.action}`, 2);
    requireThat(event.pull_request?.number === request.pr, "pr-number differs from the pull request of the event", 2);
    requireThat(request.failedRunId === null, "failed-run-id needs a workflow_dispatch", 2);
    request.head = event.pull_request.head?.sha;
    requireThat(SHA.test(request.head ?? ""), "The event has no head commit", 2);
  } else {
    requireThat(env.GITHUB_EVENT_NAME === "workflow_dispatch", `Unsupported event ${env.GITHUB_EVENT_NAME}`, 2);
  }
  const { viewer } = await gh.graphql("{ viewer { login } }");
  requireThat(viewer?.login === "github-actions[bot]", "github-token must be the built-in token of the job", 2);
  if (!request.isEvent) {
    for (const login of new Set([env.GITHUB_ACTOR, env.GITHUB_TRIGGERING_ACTOR])) {
      requireThat(login && (await writes(gh, repo, login)), "A retry needs a repository writer", 2);
    }
  }
  const run = await gh.get(`/repos/${repo}/actions/runs/${request.runId}`);
  requireThat(run.path === WORKFLOW, `Run ${request.runId} is not a run of ${WORKFLOW}`, 2);
  if (request.requestId) {
    requireThat(run.display_title === `Preview ${request.requestId}`, "Run name differs from request-id", 2);
  }
  request.since = run.created_at;
  requireThat(Number.isFinite(Date.parse(request.since)), `Run ${request.runId} has no creation time`, 3);
  return request;
}

/** Tells whether the pull request returned to draft or closed after a time, also if it is open and ready again. */
export async function leftReady(gh, repo, pr, since) {
  const timeline = await gh.list(`/repos/${repo}/issues/${pr}/timeline`);
  return timeline.some(({ event, created_at }) => {
    if (!["convert_to_draft", "converted_to_draft", "closed"].includes(event)) return false;
    requireThat(Number.isFinite(Date.parse(created_at)), `Invalid withdrawal history for #${pr}`);
    return Date.parse(created_at) >= Date.parse(since);
  });
}

/** Reads the live pull request, and stops unless it may hold the address. */
export async function readyPull(gh, repo, { pr, head, since }) {
  const pull = await gh.get(`/repos/${repo}/pulls/${pr}`);
  if (pull.state !== "open") throw new Discarded(`Pull request #${pr} is closed`);
  if (pull.draft !== false) throw new Discarded(`Pull request #${pr} is a draft`);
  requireThat(pull.base.ref === "main" && pull.base.repo?.full_name === repo, `#${pr} does not target main`);
  requireThat(pull.head.repo?.full_name === repo, `#${pr} comes from another repository`);
  const branch = pull.head.ref;
  requireThat(
    branch !== "main" && branch !== STANDING && !branch.startsWith("gh-readonly-queue/"),
    `#${pr} uses the reserved source branch ${branch}`,
  );
  requireThat(SHA.test(pull.head.sha), `#${pr} has no full head commit`, 3);
  if (head && pull.head.sha !== head) throw new Discarded(`#${pr} moved from ${head} to ${pull.head.sha}`);
  if (await leftReady(gh, repo, pr, since)) throw new Discarded(`#${pr} left the ready state after the request`);
  return { head: pull.head.sha, branch };
}

/** The current commit of a branch, or null if the branch is absent. */
export async function branchTip(gh, repo, branch) {
  const ref = await gh.get(`/repos/${repo}/git/ref/heads/${branch}`, { accept: [404] });
  if (ref === null) return null;
  requireThat(ref.object?.type === "commit" && SHA.test(ref.object.sha), `${branch} is not a commit`, 3);
  return ref.object.sha;
}

async function fileAt(gh, repo, path, commit) {
  const file = await gh.get(`/repos/${repo}/contents/${path}?ref=${commit}`, { accept: [404] });
  if (file === null) return null;
  requireThat(file.type === "file" && file.encoding === "base64", `${path} at ${commit} is not a readable file`, 3);
  return { blob: file.sha, text: Buffer.from(file.content, "base64").toString("utf8") };
}

async function readPolicy(gh, repo, base) {
  let policy;
  try {
    policy = JSON.parse((await fileAt(gh, repo, ".digio.json", base)).text);
  } catch (error) {
    if (error instanceof ReleaseError) throw error;
    throw new ReleaseError(`.digio.json at ${base} is missing or invalid`);
  }
  const { requiredChecks: checks } = policy ?? {};
  requireThat(policy?.schemaVersion === 1 && policy.deploymentPath === "direct", ".digio.json declares no Direct path");
  requireThat(
    Array.isArray(checks) &&
      checks.length > 0 &&
      checks.every((name) => typeof name === "string" && name.trim() !== "") &&
      new Set(checks).size === checks.length,
    ".digio.json must declare distinct, nonempty requiredChecks",
  );
  const agentReview = policy.merge?.agentReview;
  requireThat(["optional", "required"].includes(agentReview), ".digio.json declares no valid agentReview");
  return { checks, reviewRequired: agentReview === "required" };
}

/** Runs the exclusion rules of the trusted base over the changed paths. The process gets no token. */
export function classify(script, branch, paths) {
  const directory = mkdtempSync(join(tmpdir(), "preview-ready-classify-"));
  try {
    const file = join(directory, "vercel-ignore.sh");
    writeFileSync(file, script);
    const result = spawnSync("bash", [file, "--classify", branch], {
      cwd: directory,
      env: { PATH: process.env.PATH },
      input: paths.map((path) => `${path}\0`).join(""),
      encoding: "utf8",
      timeout: MINUTE,
    });
    const answer = result.stdout?.trim();
    if (result.status === 0 && answer === "skip") return "skip";
    if (result.status === 1 && answer === "build") return "build";
    throw new ReleaseError(`${IGNORE_SCRIPT} --classify gave no decision (exit ${result.status}): ${result.stderr?.trim()}`);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

async function exclusion(gh, repo, { base, head, branch }) {
  const comparison = await gh.get(`/repos/${repo}/compare/${base}...${head}`);
  const mergeBase = comparison.merge_base_commit?.sha;
  requireThat(SHA.test(mergeBase ?? "") && Array.isArray(comparison.files), `GitHub cannot compare ${base} with ${head}`, 3);
  const { files } = comparison;
  if (files.length === 0) return { mergeBase, reason: "The pull request changes no file" };
  if (files.length >= COMPARE_FILE_LIMIT) return { mergeBase, reason: null };
  const script = await fileAt(gh, repo, IGNORE_SCRIPT, base);
  requireThat(script, `${IGNORE_SCRIPT} is missing at ${base}`);
  const paths = files.flatMap((file) => [file.filename, file.previous_filename].filter(Boolean));
  const skip = classify(script.text, branch, paths) === "skip";
  return { mergeBase, reason: skip ? `${IGNORE_SCRIPT} at ${base} excludes each change of ${branch}` : null };
}

async function awaitChecks(gh, repo, { pr, head, branch, mergeBase, base, checks, since }, clock) {
  const [trusted, candidate] = [await fileAt(gh, repo, CI, mergeBase), await fileAt(gh, repo, CI, head)];
  requireThat(
    trusted && trusted.blob === candidate?.blob,
    `The pull request changes ${CI}, so its own checks cannot prove ${head}`,
  );
  const deadline = clock.now() + CHECKS_TIMEOUT;
  for (;;) {
    const runs = await gh.list(
      `/repos/${repo}/actions/workflows/ci.yml/runs?event=pull_request&head_sha=${head}`,
      "workflow_runs",
    );
    const run = runs
      .filter(
        (item) =>
          item.path === CI &&
          item.event === "pull_request" &&
          item.head_sha === head &&
          item.head_branch === branch &&
          item.pull_requests?.some(link => link.number === pr && link.head?.sha === head &&
            link.base?.ref === "main" && SHA.test(link.base.sha ?? "")) &&
          item.head_repository?.full_name === repo,
      )
      .sort((a, b) => Date.parse(b.run_started_at) - Date.parse(a.run_started_at) || b.id - a.id)[0];
    const waiting = [];
    const failed = [];
    if (!run) waiting.push(`no run of ${CI}`);
    else {
      const recordedBase = run.pull_requests.find(link => link.number === pr).base.sha;
      if (recordedBase !== base) {
        const comparison = await gh.get(`/repos/${repo}/compare/${recordedBase}...${base}`);
        if (comparison.merge_base_commit?.sha !== recordedBase) {
          if ((await branchTip(gh, repo, "main")) !== base) return false;
          throw new ReleaseError("CI base is outside main");
        }
      }
      const jobs = await gh.list(`/repos/${repo}/actions/runs/${run.id}/attempts/${run.run_attempt}/jobs`, "jobs");
      for (const name of checks) {
        const matches = jobs.filter((job) => job.name === name && job.head_sha === head);
        if (matches.length === 0) (run.status === "completed" ? failed : waiting).push(`${name} is missing`);
        for (const job of matches) {
          if (job.status !== "completed") waiting.push(`${name} is ${job.status}`);
          else if (job.conclusion !== "success") failed.push(`${name} ended with ${job.conclusion}`);
          else if (!job.steps?.some(step => step.name === `Verify source ${head}` && step.conclusion === "success")) {
            failed.push(`${name} did not verify the selected source commit`);
          }
        }
      }
    }
    // The CI run of the same event can appear after this run starts. A failure from before the request can be out of date.
    const newerRunMayAppear =
      run && Date.parse(run.run_started_at) < Date.parse(since) && clock.now() - Date.parse(since) < NEW_RUN_GRACE;
    if (failed.length > 0 && !newerRunMayAppear) {
      throw new ReleaseError(`Required checks failed for ${head} in run ${run.id}: ${failed.join(", ")}`);
    }
    if (failed.length === 0 && waiting.length === 0) return true;
    requireThat(clock.now() < deadline, `Timed out for ${head}: ${[...failed, ...waiting].join(", ")}`);
    await clock.sleep(10_000);
  }
}

async function requireReview(gh, repo, pr, head) {
  const comments = await gh.list(`/repos/${repo}/issues/${pr}/comments`);
  const writers = new Map();
  let passed = false;
  let stale = false;
  for (const { body, user, html_url: url } of comments) {
    const lines = (body ?? "").split(/\r?\n/);
    const values = (label) => lines.filter((line) => line.startsWith(label)).map((line) => line.slice(label.length).trim());
    const commits = values("Reviewed-commit:");
    const verdicts = values("Verdict:");
    if (commits.length + verdicts.length === 0 || !user?.login) continue;
    if (!writers.has(user.login)) writers.set(user.login, await writes(gh, repo, user.login));
    if (!writers.get(user.login)) continue;
    requireThat(commits.length === 1 && verdicts.length === 1, `The review evidence is ambiguous: ${url}`);
    requireThat(verdicts[0] === "pass", `A review has the verdict "${verdicts[0]}": ${url}`);
    if (commits[0] === head) passed = true;
    else stale = true;
  }
  requireThat(passed, `The required review of ${head} is ${stale ? "stale" : "missing"}`);
}

export async function selectMain(gh, repo, pr, main) {
  const pull = await gh.get(`/repos/${repo}/pulls/${pr}`);
  requireThat(pull.merged === true && pull.state === "closed" && pull.base?.ref === "main" &&
    pull.base.repo?.full_name === repo && pull.merge_commit_sha === main, `#${pr} must have merged as ${main}`);
  const { checks } = await readPolicy(gh, repo, main);
  const runs = await gh.list(`/repos/${repo}/actions/workflows/ci.yml/runs?event=merge_group&head_sha=${main}`, "workflow_runs");
  const run = runs.filter(item => item.path === CI && item.event === "merge_group" &&
    item.head_sha === main && item.head_repository?.full_name === repo &&
    item.head_branch?.startsWith("gh-readonly-queue/main/")).sort((a,b) => b.id - a.id)[0];
  requireThat(run?.status === "completed" && run.conclusion === "success", `Missing successful queue run for ${main}`);
  const jobs = await gh.list(`/repos/${repo}/actions/runs/${run.id}/attempts/${run.run_attempt}/jobs`, "jobs");
  for (const name of checks) {
    const matches = jobs.filter(job => job.name === name);
    requireThat(matches.length === 1 && matches[0].status === "completed" &&
      matches[0].head_sha === main && matches[0].conclusion === "success" &&
      matches[0].steps?.some(step => step.name === `Verify source ${main}` && step.conclusion === "success"),
      `Missing queue check ${name} for ${main}`);
  }
  const commit = await gh.get(`/repos/${repo}/git/commits/${main}`);
  requireThat(SHA.test(commit.tree?.sha ?? ""), `${main} has no tree`, 3);
  requireThat(await branchTip(gh, repo, "main") === main, `${main} is not current main`);
  return {pr, base:main, head:main, tree:commit.tree.sha, author:commit.author};
}

/**
 * Waits for the evidence and returns the selection, all read against one commit of main.
 * `head` is null for a request that names no commit.
 */
export async function select(gh, repo, { pr, head: expected, since }, clock = realClock) {
  let head = expected;
  for (;;) {
    const pull = await readyPull(gh, repo, { pr, head, since });
    head = pull.head;
    const base = await branchTip(gh, repo, "main");
    requireThat(base, "main is missing", 3);
    const policy = await readPolicy(gh, repo, base);
    const { mergeBase, reason } = await exclusion(gh, repo, { base, ...pull });
    if (!reason) {
      if (!await awaitChecks(gh, repo, { pr, ...pull, mergeBase, base, checks: policy.checks, since }, clock)) continue;
      if (policy.reviewRequired) await requireReview(gh, repo, pr, head);
    }
    await readyPull(gh, repo, { pr, head, since });
    if ((await branchTip(gh, repo, "main")) !== base) continue;
    const commit = await gh.get(`/repos/${repo}/git/commits/${head}`);
    requireThat(SHA.test(commit.tree?.sha ?? ""), `${head} has no tree`, 3);
    return { pr, base, head, tree: commit.tree.sha, author: commit.author, excluded: reason };
  }
}
