// Moves the standing branch to an eligible selection, and records each write. README.md owns the contract.
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { inflateRawSync } from "node:zlib";
import { ReleaseError, requireThat, runMain, SHA } from "../release-lib/common.mjs";
import {
  branchTip,
  Discarded,
  github,
  leftReady,
  positiveInteger,
  readRequest,
  readyPull,
  realClock,
  Refused,
  REQUEST_ID,
  select,
  selectMain,
  STANDING,
  WORKFLOW,
} from "./select.mjs";

const RESERVATION = 2 * 60 * 60_000;
const BUILD_TIMEOUT = 20 * 60_000;
const BUILD_START_TIMEOUT = 5 * 60_000;
const RECORD_LIMIT = 65_536;
const RECORD_KEYS = ["repository", "workflowSha", "decision", "runId", "attempt", "pr", "base", "head", "tree", "priorTip", "tip", "expiresAt"];
const ENDED_WITHOUT_DEPLOYMENT = ["failed", "skipped"];

/** Reads one small file of a ZIP archive through its central directory. */
export function unzipFile(archive, name) {
  const end = archive.lastIndexOf(Buffer.from("PK\x05\x06"));
  requireThat(end >= 0, "The artifact is not a ZIP archive", 3);
  let offset = archive.readUInt32LE(end + 16);
  for (let entry = 0; entry < archive.readUInt16LE(end + 10); entry++) {
    const nameLength = archive.readUInt16LE(offset + 28);
    if (archive.toString("utf8", offset + 46, offset + 46 + nameLength) === name) {
      const method = archive.readUInt16LE(offset + 10);
      const local = archive.readUInt32LE(offset + 42);
      const start = local + 30 + archive.readUInt16LE(local + 26) + archive.readUInt16LE(local + 28);
      const data = archive.subarray(start, start + archive.readUInt32LE(offset + 20));
      requireThat(method === 0 || method === 8, `${name} uses an unknown compression`, 3);
      return (method === 0 ? data : inflateRawSync(data, { maxOutputLength: RECORD_LIMIT })).toString("utf8");
    }
    offset += 46 + nameLength + archive.readUInt16LE(offset + 30) + archive.readUInt16LE(offset + 32);
  }
  throw new ReleaseError(`The artifact holds no ${name}`, 3);
}

function validRecord(record, { repo, runId, attempt }, keys) {
  const sha = (value) => typeof value === "string" && SHA.test(value);
  return (
    record !== null &&
    typeof record === "object" &&
    Object.keys(record).sort().join() === [...keys].sort().join() &&
    record.repository === repo &&
    record.runId === runId &&
    record.attempt === attempt &&
    Number.isSafeInteger(record.pr) &&
    ["write", "reuse"].includes(record.decision) &&
    [record.workflowSha, record.base, record.head, record.tree].every(sha) &&
    (record.priorTip === null || sha(record.priorTip)) &&
    Number.isFinite(Date.parse(record.expiresAt))
  );
}

const reservationStart = (record) => new Date(Date.parse(record.expiresAt) - RESERVATION).toISOString();
const operation = ({ runId, attempt }) => `run ${runId} attempt ${attempt}`;

export function createStanding({ gh, repo, token, initialTip = null, fetchImpl = fetch, clock = realClock }) {
  async function download(artifact, file) {
    const url = `https://api.github.com/repos/${repo}/actions/artifacts/${artifact.id}/zip`;
    let archive;
    try {
      const signal = AbortSignal.timeout(60_000);
      const redirect = await fetchImpl(url, { headers: { Authorization: `Bearer ${token}` }, redirect: "manual", signal });
      // The storage host gets no token.
      const response = redirect.status === 302 ? await fetchImpl(redirect.headers.get("location"), { signal }) : redirect;
      requireThat(response.ok, `HTTP ${response.status}`, 3);
      archive = Buffer.from(await response.arrayBuffer());
    } catch {
      throw new ReleaseError(`Cannot download the record ${artifact.name}`, 3);
    }
    try {
      return JSON.parse(unzipFile(archive, file));
    } catch {
      throw new ReleaseError(`The record ${artifact.name} is not valid`);
    }
  }

  async function commitObject(sha) {
    const commit = await gh.get(`/repos/${repo}/git/commits/${sha}`);
    return { tree: commit.tree.sha, parents: commit.parents.map((parent) => parent.sha) };
  }

  /** GitHub documents no order for the list. Sort the intents by publication time. */
  async function recordedRuns() {
    const runs = new Map();
    for (const artifact of await gh.list(`/repos/${repo}/actions/artifacts`, "artifacts")) {
      const [, kind, id, number] = artifact.name.match(/^preview-(intent|outcome|result)-(\d+)-(\d+)$/) ?? [];
      if (!kind || artifact.expired || artifact.workflow_run?.id !== Number(id)) continue;
      const key = `${id}-${number}`;
      if (!runs.has(key)) runs.set(key, { repo, runId: Number(id), attempt: Number(number) });
      runs.get(key)[kind] = artifact;
    }
    const attempts = [...runs.values()];
    const intents = attempts
      .filter((run) => run.intent)
      .sort((a, b) => Date.parse(b.intent.created_at) - Date.parse(a.intent.created_at) || b.intent.id - a.intent.id);
    return { intents, attempts };
  }

  /** Reads the record of a run, or null if another workflow or branch made the artifact. */
  async function readRecord(recorded) {
    const run = await gh.get(`/repos/${repo}/actions/runs/${recorded.runId}`);
    const trusted =
      run.path === WORKFLOW &&
      (run.event === "pull_request_target" || (run.event === "workflow_dispatch" && run.head_branch === "main"));
    if (!trusted) return null;
    const name = operation(recorded);
    requireThat(
      run.run_attempt > recorded.attempt || run.status === "completed",
      `Unresolved operation: ${name} is still active`,
    );
    const intent = await download(recorded.intent, "intent.json");
    const keys = intent?.requestId === undefined ? RECORD_KEYS : [...RECORD_KEYS, "requestId"];
    if (intent?.requestId !== undefined) {
      requireThat(run.event === "workflow_dispatch" && REQUEST_ID.test(intent.requestId) &&
        run.display_title === `Preview ${intent.requestId}`, `Invalid request-id for ${name}`);
    }
    requireThat(validRecord(intent, recorded, keys) && SHA.test(intent.tip), `The intent of ${name} is not valid`);
    let outcome = null;
    if (recorded.outcome) {
      const result = await download(recorded.outcome, "outcome.json");
      outcome = result?.outcome;
      const same = keys.every((key) => key === "tip" || result?.[key] === intent[key]);
      requireThat(
        validRecord(result, recorded, [...keys, "outcome"]) &&
          same &&
          (outcome === "not-written" || (outcome === "written" && result.tip === intent.tip)),
        `The outcome of ${name} conflicts with its intent`,
      );
    }
    return { ...intent, outcome, createdAt: recorded.intent.created_at };
  }

  /** Only the confirmed starting tip can predate the selection records. */
  async function currentRecord(tip, runs, explicit) {
    for (const recorded of runs) {
      const record = await readRecord(recorded);
      if (!record) continue;
      requireThat(!explicit || record.outcome, `Unresolved operation: missing outcome for ${operation(record)}`);
      if (record.outcome === "not-written" || (record.decision === "reuse" && !record.outcome)) continue;
      requireThat(tip !== null, `Unresolved operation: ${STANDING} is missing after ${operation(record)}`);
      if (record.tip === tip) {
        const commit = await commitObject(tip);
        requireThat(
          commit.tree === record.tree && (record.priorTip === null || commit.parents.join() === record.priorTip),
          `Unresolved operation: ${tip} differs from the record of ${operation(record)}`,
        );
        return record;
      }
      throw new ReleaseError(
        `Unresolved operation: ${STANDING} is at ${tip}, but ${operation(record)} recorded ${record.tip}. Read Recovery in the README`,
      );
    }
    requireThat(
      tip === initialTip,
      initialTip
        ? `Unresolved operation: ${STANDING} is ${tip ?? "missing"} and does not match initial-tip. Read Recovery in the README`
        : `Unresolved operation: no record explains ${STANDING} at ${tip}. Read Recovery in the README`,
    );
    return null;
  }

  async function buildState(tip) {
    const statuses = await gh.list(`/repos/${repo}/commits/${tip}/statuses`);
    const latest = new Map(
      statuses
        .filter(({ creator, context }) => creator?.login === "vercel[bot]" && /^Vercel( – .+)?$/.test(context))
        .filter(({ target_url }) => {
          const target = /^https:\/\/vercel\.com\/[\w-]+\/([\w.-]+)\/[a-zA-Z0-9]+$/.exec(target_url);
          return target && target[1] === repo.split("/")[1];
        })
        .sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at) || a.id - b.id)
        .map((status) => [status.context, status]),
    );
    const states = [...latest.values()].map(({ state, description }) => {
      if (state === "pending") return "pending";
      if (state === "failure" || state === "error") return "failed";
      // Vercel reports a skipped build as a success.
      if (description === "Canceled by Ignored Build Step") return "skipped";
      return description === "Deployment has completed" ? "deployed" : "unknown";
    });
    return ["unknown", "pending", "failed", "skipped", "deployed"].find((state) => states.includes(state)) ?? "unknown";
  }

  /** Waits for the build of a tip to end. Only a definite end returns. */
  async function awaitBuild(tip) {
    const start = clock.now();
    for (;;) {
      const state = await buildState(tip);
      if (state !== "pending" && state !== "unknown") return state;
      const limit = state === "pending" ? BUILD_TIMEOUT : BUILD_START_TIMEOUT;
      requireThat(clock.now() - start < limit, `The build of ${tip} has no known outcome (${state})`);
      await clock.sleep(10_000);
    }
  }

  async function activeHolder(record) {
    if (!record || clock.now() >= Date.parse(record.expiresAt)) return null;
    const pull = await gh.get(`/repos/${repo}/pulls/${record.pr}`);
    if (pull.state !== "open" || pull.draft || (await leftReady(gh, repo, record.pr, reservationStart(record)))) return null;
    return { pr: record.pr, head: pull.head.sha, expiresAt: record.expiresAt };
  }

  /** The tip that a failed run left, for a retry. */
  async function failedTip(runId) {
    const recorded = (await recordedRuns()).intents.filter((run) => run.runId === runId);
    for (const run of recorded) {
      const record = await readRecord(run);
      if (record && record.outcome !== "not-written") return record.tip;
    }
    throw new ReleaseError(`Run ${runId} has no selection record to retry`);
  }

  /** Reuses the current tip or prepares its successor. The new commit stays unreachable until the write. */
  async function chooseTip(selection, record, priorTip, build, request) {
    const { runId, attempt, failedRunId } = request;
    const failed = failedRunId === null ? null : await failedTip(failedRunId);
    if (failed) {
      requireThat(
        record?.pr === selection.pr && record.head === selection.head && [record.tip, record.priorTip].includes(failed),
        `Run ${failedRunId} does not own the current selection of ${selection.head}`,
      );
    }
    if (record && record.tree === selection.tree) {
      if (build === "deployed") return { tip: record.tip, priorTip: record.priorTip };
      requireThat(
        failed === record.tip || record.pr !== selection.pr || record.head !== selection.head,
        `The build of ${record.tip} ended as ${build}. Dispatch a retry with failed-run-id ${record.runId}`,
      );
    }
    // A source commit can already have an ordinary branch build status.
    const { name, email, date } = selection.author;
    const commit = await gh.post(`/repos/${repo}/git/commits`, {
      message: `Preview #${selection.pr} at ${selection.head}\n\nPreview-run: ${runId}-${attempt}`,
      tree: selection.tree,
      parents: [priorTip ?? selection.head],
      author: { name, email, date },
    });
    return { tip: commit.sha, priorTip };
  }

  async function previousSelection(request, { intents, attempts }) {
    const { requestId, runId, attempt, pr, head, restoreMain } = request;
    const history = await gh.list(`/repos/${repo}/actions/workflows/preview-ready.yml/runs`, "workflow_runs");
    const indexed = new Map(history.map(run => [run.id, run]));
    // A retained record can outlive its entry in the workflow list.
    for (const record of attempts) {
      if (!indexed.has(record.runId)) {
        const run = await gh.get(`/repos/${repo}/actions/runs/${record.runId}`);
        requireThat(run?.id === record.runId, `Cannot verify ${operation(record)}`);
        indexed.set(run.id, run);
      }
    }
    const matches = [...indexed.values()].filter((run) => run.path === WORKFLOW && run.event === "workflow_dispatch" &&
      run.head_branch === "main" && run.display_title === `Preview ${requestId}`);
    requireThat(matches.some((run) => run.id === runId), "Cannot confirm the request in the workflow history");
    const belongs = record => matches.some(run => run.id === record.runId);
    const prior = intents.find(belongs);
    if (!prior) {
      const excluded = attempts.find(record => record.result && belongs(record));
      if (excluded) {
        const result = await download(excluded.result, "result.json");
        requireThat(!restoreMain && result?.repository === repo && result.requestId === requestId &&
          result.runId === excluded.runId && result.attempt === excluded.attempt &&
          result.pr === pr && result.head === head && result.decision === "excluded" &&
          result.tip === null && result.selectedRunId === null && result.selectedAttempt === null &&
          typeof result.reason === "string" && result.reason, `Invalid exclusion for request-id ${requestId}`);
        await readyPull(gh, repo, request);
        return { decision: "excluded", reason: result.reason, selection: { pr, head } };
      }
      requireThat(attempt === 1 && !matches.some((run) => run.id < runId),
        `No confirmed selection for request-id ${requestId}. Check the original run`);
      return null;
    }
    const selection = await readRecord(prior);
    requireThat(selection?.requestId === requestId && selection.pr === pr && selection.head === (restoreMain || head),
      `Request-id ${requestId} belongs to another selection`);
    requireThat(selection.outcome === "written", `No confirmed write for ${operation(selection)}`);
    if (restoreMain) await selectMain(gh, repo, pr, restoreMain);
    else await readyPull(gh, repo, request);
    requireThat(await awaitBuild(selection.tip) === "deployed",
      `The build of ${selection.tip} failed. Use a new request-id and failed-run-id ${selection.runId}`);
    return { decision: selection.decision, intent: selection, replay: true };
  }

  async function plan(request) {
    const { pr, head, since } = request;
    for (let round = 0; round < 5; round++) {
      const tip = await branchTip(gh, repo, STANDING);
      const runs = await recordedRuns();
      if (request.requestId) {
        const previous = await previousSelection(request, runs);
        if (previous) return previous;
      }
      const record = await currentRecord(tip, runs.intents, request.requestId);
      const holder = await activeHolder(record);
      if (request.restoreMain && holder) throw new ReleaseError(`#${holder.pr} holds the address until ${holder.expiresAt}`);
      const competing = holder && holder.pr !== pr;
      const contention = competing
        ? `#${holder.pr} holds the address until ${holder.expiresAt}. Retry #${pr} after that time, or after #${holder.pr} returns to draft`
        : null;
      if (competing && (request.requestId || holder.head === record.head)) {
        await readyPull(gh, repo, request);
        throw new ReleaseError(contention);
      }
      const target = competing
        ? { pr: holder.pr, head: holder.head, since: reservationStart(record) }
        : { pr, head, since };
      let selection;
      try {
        selection = request.restoreMain
          ? await selectMain(gh, repo, pr, request.restoreMain)
          : await select(gh, repo, target, clock);
      } catch (error) {
        if (!competing) throw error;
        if (error instanceof Discarded) continue;
        throw new ReleaseError(`${contention}. The newer commit of #${holder.pr} is not eligible: ${error.message}`);
      }
      if (selection.excluded) {
        if (competing) throw new ReleaseError(`${contention}. ${selection.excluded}`);
        return { decision: "excluded", reason: selection.excluded, selection };
      }
      const build = tip === null ? null : await awaitBuild(tip);
      if (!record && tip) requireThat(build === "deployed", "The starting tip must be deployed before selection");
      const stillHeld = await activeHolder(record);
      if (competing && !stillHeld) continue;
      if ((await branchTip(gh, repo, STANDING)) !== tip) continue;
      const chosen = await chooseTip(selection, record, tip, build, competing ? { ...request, failedRunId: null } : request);
      const { author: _, excluded: __, ...inputs } = selection;
      const intent = {
        repository: repo,
        ...(request.requestId && { requestId: request.requestId }),
        workflowSha: request.workflowSha,
        decision: chosen.tip === tip ? "reuse" : "write",
        runId: request.runId,
        attempt: request.attempt,
        ...inputs,
        ...chosen,
        expiresAt: stillHeld?.expiresAt ?? new Date(clock.now() + RESERVATION).toISOString(),
      };
      return {
        decision: intent.decision,
        intent,
        currentTip: tip,
        since: target.since,
        restoreMain: request.restoreMain,
        displaced: contention && { contention, request: { pr, head, since } },
      };
    }
    throw new ReleaseError("The selection kept changing");
  }

  async function moveBranch({ priorTip, tip }, repositoryId) {
    if (priorTip === null) {
      await gh.post(`/repos/${repo}/git/refs`, { ref: `refs/heads/${STANDING}`, sha: tip });
      return;
    }
    // updateRefs compares the tip before the write. The REST endpoint checks only for a fast-forward.
    await gh.graphql(
      `mutation($input: UpdateRefsInput!) { updateRefs(input: $input) { clientMutationId } }`,
      {
        input: {
          repositoryId,
          refUpdates: [{ name: `refs/heads/${STANDING}`, beforeOid: priorTip, afterOid: tip, force: false }],
        },
      },
    );
  }

  /** Reports a request that waited for the correction of another review. */
  async function reportDisplaced(displaced) {
    if (!displaced) return;
    await readyPull(gh, repo, displaced.request);
    throw new ReleaseError(displaced.contention);
  }

  /** Checks each input again, then writes once. `record` receives the outcome when it is known. */
  async function commit({ decision, intent, currentTip, since, displaced, restoreMain }, record, markAttempt) {
    let repositoryId;
    try {
      if (decision === "write" && currentTip !== null) {
        repositoryId = (await gh.get(`/repos/${repo}`)).node_id;
        requireThat(repositoryId, "Missing repository identity");
      }
      const { pr, head } = intent;
      const again = restoreMain
        ? await selectMain(gh, repo, pr, restoreMain)
        : await select(gh, repo, { pr, head, since }, clock);
      requireThat(!again.excluded, `#${pr} became excluded`);
      for (const key of ["base", "head", "tree"]) {
        requireThat(again[key] === intent[key], `The ${key} changed from ${intent[key]} to ${again[key]}. Dispatch the request again`);
      }
      const tip = await branchTip(gh, repo, STANDING);
      requireThat(tip === currentTip, `${STANDING} changed from ${currentTip} to ${tip}`);
    } catch (error) {
      record({ ...intent, tip: currentTip, outcome: "not-written" });
      if (error instanceof Discarded) await reportDisplaced(displaced);
      throw error;
    }
    if (decision === "reuse") {
      record({ ...intent, outcome: "written" });
      return;
    }
    markAttempt();
    let failure = null;
    try {
      await moveBranch(intent, repositoryId);
    } catch (error) {
      failure = error;
    }
    let observed = await branchTip(gh, repo, STANDING);
    for (let read = 1; observed === currentTip && !(failure instanceof Refused) && read < 6; read++) {
      await clock.sleep(3000);
      observed = await branchTip(gh, repo, STANDING);
    }
    if (observed === intent.tip && (await commitObject(observed)).tree === intent.tree) {
      record({ ...intent, outcome: "written" });
      return;
    }
    if (failure instanceof Refused) {
      record({ ...intent, tip: observed, outcome: "not-written" });
      throw new ReleaseError(`${failure.message}. Do not add permissions. ${STANDING} is at ${observed}`, 3);
    }
    throw new ReleaseError(
      `Unresolved operation: ${operation(intent)} asked for ${intent.tip}, and ${STANDING} is at ${observed}. ${failure?.message ?? ""}`.trim(),
      3,
    );
  }

  /** Holds the write slot until the build ends. */
  async function settle({ decision, intent, displaced }) {
    if (decision === "write") {
      const build = await awaitBuild(intent.tip);
      requireThat(
        !ENDED_WITHOUT_DEPLOYMENT.includes(build),
        `The build of ${intent.tip} ended as ${build}. Dispatch a retry with pr-number ${intent.pr} and failed-run-id ${intent.runId}`,
      );
    }
    requireThat((await branchTip(gh, repo, STANDING)) === intent.tip, `${STANDING} moved away from ${intent.tip}`);
    await reportDisplaced(displaced);
  }

  return { plan, commit, settle };
}

const annotate = (level, message) =>
  console.log(
    `::${level} title=Preview Ready::${message.replaceAll("%", "%25").replaceAll("\r", "%0D").replaceAll("\n", "%0A")}`,
  );

export async function run(phase, { env = process.env, fetchImpl, clock = realClock } = {}) {
  requireThat(["plan", "commit", "skipped", "settle"].includes(phase), "Use plan, commit, skipped or settle", 2);
  const directory = join(env.RUNNER_TEMP, "preview-ready");
  const file = (name) => join(directory, name);
  const write = (name, value) => writeFileSync(file(name), `${JSON.stringify(value, null, 2)}\n`);
  const read = (name) => JSON.parse(readFileSync(file(name), "utf8"));
  const output = (values) =>
    appendFileSync(
      env.GITHUB_OUTPUT,
      Object.entries(values)
        .map(([key, value]) => `${key}=${String(value ?? "").replaceAll(/[\r\n]+/g, " ")}\n`)
        .join(""),
    );
  if (phase === "skipped") {
    if (existsSync(file("attempted"))) return;
    const { intent, currentTip } = read("state.json");
    write("outcome.json", { ...intent, tip: currentTip, outcome: "not-written" });
    output({ outcome: "not-written" });
    return;
  }
  const repo = env.GITHUB_REPOSITORY;
  const gh = github(env, { fetchImpl, clock });
  const standing = createStanding({ gh, repo, token: env.GITHUB_TOKEN, initialTip: env.INITIAL_TIP || null, fetchImpl, clock });
  const isEvent = env.GITHUB_EVENT_NAME === "pull_request_target";
  try {
    if (phase === "plan") {
      rmSync(directory, { recursive: true, force: true });
      mkdirSync(directory, { recursive: true });
      positiveInteger(env.PR_NUMBER, "pr-number");
      const request = await readRequest(env, JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, "utf8")), gh);
      const result = await standing.plan(request);
      if (request.requestId) {
        const { pr, head } = result.intent ?? result.selection;
        write("result.json", {
          repository: repo, runId: request.runId, attempt: request.attempt, requestId: request.requestId,
          pr, head, decision: result.decision, reason: result.reason ?? null, tip: result.intent?.tip ?? null,
          selectedRunId: result.intent?.runId ?? null, selectedAttempt: result.intent?.attempt ?? null,
        });
      }
      if (result.decision === "excluded") {
        const { pr, head } = result.selection;
        output({ decision: "excluded", reason: result.reason, pr, head });
        annotate("notice", result.reason);
        return;
      }
      if (!result.replay) {
        write("intent.json", result.intent);
        write("state.json", result);
        output({ publish: true });
      }
      const { pr, head, tip, expiresAt } = result.intent;
      output({ decision: result.decision, pr, head, tip, "expires-at": expiresAt });
    } else if (phase === "commit") {
      const state = read("state.json");
      await standing.commit(state, (outcome) => {
        write("outcome.json", outcome);
        output({ outcome: outcome.outcome });
      }, () => write("attempted", true));
    } else {
      await standing.settle(read("state.json"));
    }
  } catch (error) {
    if (error instanceof Discarded && isEvent) {
      output({ decision: "discarded", reason: error.message });
      annotate("notice", error.message);
      return;
    }
    annotate("error", `${repo} #${env.PR_NUMBER}, ${phase}: ${error.message}`);
    throw error instanceof Discarded ? new ReleaseError(error.message) : error;
  }
}

runMain(import.meta.url, "preview-ready", ([phase]) => run(phase));
