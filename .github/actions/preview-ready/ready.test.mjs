// Offline. A fake GitHub answers from a real Git repository, so parents, trees, fast-forwards and races are real.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { run } from "./standing.mjs";

const REPO = "example/product";
const API = `https://api.github.com/repos/${REPO}`;
const CI = ".github/workflows/ci.yml";
const CALLER = ".github/workflows/preview-ready.yml";
const ZERO = "0".repeat(40);
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const START = Date.parse("2026-01-05T00:00:00Z");
const IGNORE = `#!/usr/bin/env bash
[[ $1 == --classify ]] || exit 2
[[ $2 == chore-skip-* ]] && { echo skip; exit 0; }
while IFS= read -r -d '' path; do
  case "$path" in docs/*) ;; *) echo build; exit 1 ;; esac
done
echo skip
`;
const ZIP = "import sys,zipfile\nz=zipfile.ZipFile(sys.stdout.buffer,'w',zipfile.ZIP_DEFLATED)\nz.writestr(sys.argv[1],sys.stdin.read())\nz.close()";

const roots = [];
after(() => roots.forEach((root) => rmSync(root, { recursive: true, force: true })));

class World {
  constructor({ policy = {}, ignore = IGNORE } = {}) {
    this.root = mkdtempSync(join(tmpdir(), "preview-ready-test-"));
    roots.push(this.root);
    this.time = START;
    this.clock = {
      now: () => this.time,
      sleep: async (ms) => {
        this.time += ms;
        this.onSleep?.();
      },
    };
    this.pulls = new Map();
    this.runs = [];
    this.artifacts = [];
    this.statuses = [];
    this.writes = [];
    this.writers = new Set(["writer"]);
    this.viewer = "github-actions[bot]";
    this.build = "deployed";
    this.nextId = 1000;
    this.blobs = new Map();
    this.git(["init", "-q", "--bare"]);
    this.commit("main", {
      ".digio.json": JSON.stringify({
        schemaVersion: 1,
        deploymentPath: "direct",
        requiredChecks: ["check"],
        merge: { agentReview: "optional" },
        ...policy,
      }),
      [CI]: "name: CI\n",
      "scripts/vercel-ignore.sh": ignore,
      "src/app.js": "export const value = 1;\n",
    });
  }

  git(args, options = {}) {
    const env = { PATH: process.env.PATH, HOME: this.root, GIT_DIR: join(this.root, "repo.git"), ...options.env };
    return execFileSync("git", args, { input: options.input, env, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] }).trim();
  }

  tip(branch) {
    try {
      return this.git(["rev-parse", "--verify", "-q", `refs/heads/${branch}`]);
    } catch {
      return null;
    }
  }

  blob(content) {
    if (!this.blobs.has(content)) this.blobs.set(content, this.git(["hash-object", "-w", "--stdin"], { input: content }));
    return this.blobs.get(content);
  }

  /** Commits files to a branch. A null content removes the file. */
  commit(branch, files, { from = "main" } = {}) {
    const parent = this.tip(branch) ?? this.tip(from);
    const identity = { NAME: "Source Author", EMAIL: "author@example.com", DATE: "2026-01-04T00:00:00Z" };
    const env = { GIT_INDEX_FILE: join(this.root, `index-${this.nextId++}`) };
    for (const [key, value] of Object.entries(identity)) env[`GIT_AUTHOR_${key}`] = env[`GIT_COMMITTER_${key}`] = value;
    if (parent) this.git(["read-tree", parent], { env });
    const entries = Object.entries(files).map(([path, content]) =>
      content === null ? `0 ${ZERO}\t${path}\0` : `100644 ${this.blob(content)}\t${path}\0`,
    );
    this.git(["update-index", "-z", "--index-info"], { env, input: entries.join("") });
    const tree = this.git(["write-tree"], { env });
    const sha = this.git(["commit-tree", tree, ...(parent ? ["-p", parent] : []), "-m", "change"], { env });
    this.git(["update-ref", `refs/heads/${branch}`, sha]);
    return sha;
  }

  iso(offset = 0) {
    return new Date(this.time + offset).toISOString();
  }

  addRun(fields) {
    const item = { id: this.nextId++, run_attempt: 1, status: "completed", created_at: this.iso(), run_started_at: this.iso(), ...fields };
    this.runs.push(item);
    return item;
  }

  ci(number, { conclusion = "success", status = "completed", name = "check", ...fields } = {}) {
    const { branch } = this.pulls.get(number);
    return this.addRun({
      path: CI,
      event: "pull_request",
      head_sha: this.tip(branch),
      pull_requests: [{ number, head: {sha: this.tip(branch)}, base: {ref:"main",sha:this.tip("main")} }],
      head_branch: branch,
      head_repository: { full_name: REPO },
      status,
      jobs: [{ name, status, steps:[{name:`Verify source ${this.tip(branch)}`,conclusion:"success"}], conclusion: status === "completed" ? conclusion : null }],
      ...fields,
    });
  }

  pull(number, files = { "src/app.js": `export const value = ${number * 10};\n` }, fields = {}) {
    const branch = fields.branch ?? `task-${number}`;
    this.commit(branch, files);
    this.pulls.set(number, { branch, draft: false, state: "open", base: "main", repo: REPO, timeline: [], comments: [], ...fields });
    if (fields.ci !== false) this.ci(number);
    return this.tip(branch);
  }

  push(number, files = { "src/app.js": `export const value = ${this.nextId++};\n` }) {
    this.commit(this.pulls.get(number).branch, files);
    this.ci(number);
    return this.tip(this.pulls.get(number).branch);
  }

  transition(number, event) {
    this.time += 1000;
    const pull = this.pulls.get(number);
    if (event === "convert_to_draft") pull.draft = true;
    if (event === "ready_for_review") pull.draft = false;
    if (event === "closed") pull.state = "closed";
    if (event === "reopened") pull.state = "open";
    pull.timeline.push({ event, created_at: this.iso() });
    this.time += 1000;
  }

  livePull(number) {
    const { branch, draft, state, base, repo, merged, merge_commit_sha } = this.pulls.get(number);
    return {
      number, merged, merge_commit_sha,
      state,
      draft,
      base: { ref: base, repo: { full_name: REPO } },
      head: { ref: branch, sha: this.tip(branch), repo: { full_name: repo } },
    };
  }

  vercel(sha, results) {
    for (const [offset, state, description] of results) {
      this.statuses.push({
        id: this.nextId++,
        sha,
        context: "Vercel",
        target_url: `https://vercel.com/team/${REPO.split("/")[1]}/deployment1`,
        state,
        description,
        creator: { login: "vercel[bot]" },
        created_at: this.iso(offset),
      });
    }
  }

  moved(sha) {
    const ends = {
      deployed: ["success", "Deployment has completed"],
      skipped: ["success", "Canceled by Ignored Build Step"],
      failed: ["failure", "Deployment has failed"],
    };
    if (this.build === "none") return;
    this.vercel(sha, [[1000, "pending", "Vercel is deploying your app"], [MINUTE, ...ends[this.build]]]);
  }

  moveRef(name, before, after) {
    if (before !== ZERO && spawnSync("git", ["merge-base", "--is-ancestor", before, after], { env: { ...process.env, GIT_DIR: join(this.root, "repo.git") } }).status !== 0) {
      return false;
    }
    try {
      this.git(["update-ref", name, after, before]);
    } catch {
      return false;
    }
    this.moved(after);
    return true;
  }

  fetch = async (url, { method = "GET", headers = {}, body } = {}) => {
    const json = (data, status = 200) => new Response(JSON.stringify(data), { status });
    if (url.startsWith("https://storage.example/")) {
      assert.equal(headers.Authorization, undefined, "the storage host must get no token");
      return new Response(this.artifacts.find((item) => url.endsWith(`/${item.id}`)).archive);
    }
    assert.equal(headers.Authorization, "Bearer job-token");
    const input = body && JSON.parse(body);
    if (url === "https://api.github.com/graphql") {
      if (!input.query.startsWith("mutation")) return json({ data: { viewer: { login: this.viewer } } });
      const [{ name, beforeOid, afterOid, force }] = input.variables.input.refUpdates;
      assert.equal(force, false);
      return this.write({ kind: "update", name, before: beforeOid, after: afterOid }, () =>
        this.moveRef(name, beforeOid, afterOid)
          ? json({ data: { updateRefs: { clientMutationId: null } } })
          : json({ data: null, errors: [{ type: "UNPROCESSABLE", message: "Ref cannot be updated" }] }),
      );
    }
    assert.ok(url.startsWith(API), url);
    const { pathname, searchParams } = new URL(url);
    const path = decodeURIComponent(pathname.slice(new URL(API).pathname.length));
    const page = (items, key) => {
      const start = (Number(searchParams.get("page")) - 1) * 100;
      const batch = items.slice(start, start + 100);
      return json(key ? { [key]: batch } : batch);
    };
    const visible = (items, field) => items.filter((item) => Date.parse(item[field]) <= this.time);
    let match;
    if (method === "POST" && path === "/git/refs") {
      return this.write({ kind: "create", name: input.ref, before: null, after: input.sha }, () =>
        this.moveRef(input.ref, ZERO, input.sha) ? json({}, 201) : json({}, 422),
      );
    }
    if (method === "POST" && path === "/git/commits") {
      const { name, email, date } = input.author;
      const env = { GIT_AUTHOR_NAME: name, GIT_AUTHOR_EMAIL: email, GIT_AUTHOR_DATE: date };
      Object.assign(env, { GIT_COMMITTER_NAME: name, GIT_COMMITTER_EMAIL: email, GIT_COMMITTER_DATE: date });
      const parents = input.parents.flatMap((parent) => ["-p", parent]);
      return json({ sha: this.git(["commit-tree", input.tree, ...parents, "-m", input.message], { env }) }, 201);
    }
    assert.equal(method, "GET", `unexpected ${method} ${path}`);
    if (path === "") return json({ node_id: "R_1" });
    if ((match = path.match(/^\/git\/ref\/heads\/(.+)$/))) {
      const sha = this.tip(match[1]);
      return sha ? json({ object: { type: "commit", sha } }) : json({}, 404);
    }
    if ((match = path.match(/^\/git\/commits\/(\w+)$/))) {
      const [tree, parents, name, email, date] = this.git(["show", "-s", "--format=%T%n%P%n%an%n%ae%n%aI", match[1]]).split("\n");
      const list = parents.split(" ").filter(Boolean).map((sha) => ({ sha }));
      return json({ tree: { sha: tree }, parents: list, author: { name, email, date } });
    }
    if ((match = path.match(/^\/contents\/(.+)$/))) {
      try {
        const blob = this.git(["rev-parse", "--verify", "-q", `${searchParams.get("ref")}:${match[1]}`]);
        const content = Buffer.from(this.git(["cat-file", "blob", blob])).toString("base64");
        return json({ type: "file", encoding: "base64", sha: blob, content });
      } catch {
        return json({}, 404);
      }
    }
    if ((match = path.match(/^\/compare\/(\w+)\.\.\.(\w+)$/))) {
      const mergeBase = this.git(["merge-base", match[1], match[2]]);
      const fields = this.git(["diff", "-M", "--name-status", "-z", mergeBase, match[2]]).split("\0");
      const files = [];
      while (fields.length > 1) {
        const status = fields.shift();
        const first = fields.shift();
        files.push(status.startsWith("R") ? { previous_filename: first, filename: fields.shift() } : { filename: first });
      }
      return json({ merge_base_commit: { sha: mergeBase }, files: files.slice(0, 300) });
    }
    if ((match = path.match(/^\/pulls\/(\d+)$/))) return json(this.livePull(Number(match[1])));
    if ((match = path.match(/^\/issues\/(\d+)\/(timeline|comments)$/))) return page(this.pulls.get(Number(match[1]))[match[2]]);
    if ((match = path.match(/^\/collaborators\/(.+)\/permission$/))) {
      return json({ permission: this.writers.has(match[1]) ? "write" : "read" });
    }
    if (path === "/actions/workflows/preview-ready.yml/runs") return page(this.runs.filter(run => run.path === CALLER && run.id !== this.omittedRun), "workflow_runs");
    if (path === "/actions/workflows/ci.yml/runs") {
      const found = visible(this.runs, "run_started_at").filter((item) => item.head_sha === searchParams.get("head_sha"));
      return page(found, "workflow_runs");
    }
    if ((match = path.match(/^\/actions\/runs\/(\d+)\/attempts\/\d+\/jobs$/))) {
      const found = this.runs.find((item) => item.id === Number(match[1]));
      return page(found.jobs.map((job) => ({ head_sha: found.head_sha, ...job })), "jobs");
    }
    if ((match = path.match(/^\/actions\/runs\/(\d+)$/))) return json(this.runs.find((item) => item.id === Number(match[1])));
    if (path === "/actions/artifacts") return page(this.artifacts.map(({ archive: _, ...item }) => item), "artifacts");
    if ((match = path.match(/^\/actions\/artifacts\/(\d+)\/zip$/))) {
      return new Response(null, { status: 302, headers: { location: `https://storage.example/${match[1]}` } });
    }
    if ((match = path.match(/^\/commits\/(\w+)\/statuses$/))) {
      return page(visible(this.statuses, "created_at").filter((item) => item.sha === match[1]).reverse());
    }
    throw new Error(`The fake GitHub has no ${path}`);
  };

  async write(entry, perform) {
    this.writes.push({ ...entry, intentPublished: this.artifacts.some((item) => item.name === `preview-intent-${this.current.id}-${this.current.run_attempt}`) });
    const fault = this.fault;
    this.fault = null;
    if (fault?.before) fault.before();
    if (fault?.instead) return fault.instead();
    const response = perform();
    if (fault?.loseResponse) throw new Error("socket closed");
    return response;
  }

  upload(name, file, text, runId) {
    this.artifacts.push({
      id: this.nextId++,
      name,
      expired: false,
      created_at: this.iso(),
      workflow_run: { id: runId },
      archive: execFileSync("python3", ["-c", ZIP, file], { input: text }),
    });
  }

  /** Runs the phases in the order of action.yml. `stopAfter` ends the job early, as a lost runner does. */
  async request(number, { action = "synchronize", dispatch = false, failedRunId = "", event, env = {}, between, stopAfter, rerun } = {}) {
    this.time += 5000;
    const live = this.livePull(number);
    const current = rerun ?? this.addRun({
      path: CALLER,
      display_title: `Preview ${env.REQUEST_ID}`,
      event: dispatch ? "workflow_dispatch" : "pull_request_target",
      head_branch: dispatch ? "main" : live.head.ref,
      status: "in_progress",
    });
    if (rerun) Object.assign(rerun, { run_attempt: rerun.run_attempt + 1, status: "in_progress", run_started_at: this.iso() });
    this.current = current;
    const temp = mkdtempSync(join(this.root, "runner-"));
    const eventPath = join(temp, "event.json");
    const outputPath = join(temp, "output");
    writeFileSync(eventPath, JSON.stringify(event ?? (dispatch ? {} : { action, pull_request: live })));
    const variables = {
      GITHUB_TOKEN: "job-token",
      GITHUB_REPOSITORY: REPO,
      GITHUB_WORKFLOW_SHA: this.tip("main"),
      GITHUB_WORKFLOW_REF: `${REPO}/${CALLER}@refs/heads/main`,
      GITHUB_REF: "refs/heads/main",
      GITHUB_EVENT_NAME: current.event,
      GITHUB_EVENT_PATH: eventPath,
      GITHUB_RUN_ID: String(current.id),
      GITHUB_RUN_ATTEMPT: String(current.run_attempt),
      GITHUB_ACTOR: "writer",
      GITHUB_TRIGGERING_ACTOR: "writer",
      GITHUB_OUTPUT: outputPath,
      RUNNER_TEMP: temp,
      PR_NUMBER: String(number),
      FAILED_RUN_ID: String(failedRunId),
      ...env,
    };
    const file = (name) => join(temp, "preview-ready", name);
    const outputs = () => Object.fromEntries((existsSync(outputPath) ? readFileSync(outputPath, "utf8") : "").split("\n").filter(Boolean).map((line) => line.split(/=(.*)/s).slice(0, 2)));
    const publish = (kind) => this.upload(`preview-${kind}-${current.id}-${current.run_attempt}`, `${kind}.json`, readFileSync(file(`${kind}.json`), "utf8"), current.id);
    const phase = (name) => run(name, { env: variables, fetchImpl: this.fetch, clock: this.clock });
    const log = console.log;
    console.log = () => {};
    const before = this.writes.length;
    let error = null;
    let outcome = null;
    try {
      await phase("plan");
      if (outputs().publish === "true") {
        publish("intent");
        if (stopAfter === "intent") {
          await phase("skipped");
          publish("outcome");
        } else {
          between?.();
          let failure = null;
          await phase("commit").catch((caught) => (failure = caught));
          if (!outputs().outcome) await phase("skipped");
          if (outputs().outcome && stopAfter !== "write") {
            publish("outcome");
            outcome = JSON.parse(readFileSync(file("outcome.json"), "utf8"));
          }
          if (failure) throw failure;
          if (outputs().outcome === "written" && !stopAfter) await phase("settle");
        }
      }
    } catch (caught) {
      error = caught;
    } finally {
      console.log = log;
    }
    current.status = "completed";
    const intent = existsSync(file("intent.json")) ? JSON.parse(readFileSync(file("intent.json"), "utf8")) : null;
    let result = null;
    if (!error && !stopAfter && env.REQUEST_ID) {
      publish("result");
      result = JSON.parse(readFileSync(file("result.json"), "utf8"));
    }
    return { run: current, result, error, outputs: outputs(), intent, outcome, writes: this.writes.slice(before) };
  }

  tree(commit) {
    return this.git(["rev-parse", `${commit}^{tree}`]);
  }
}

const ok = (result) => {
  assert.equal(result.error, null, result.error?.stack);
  return result;
};
const stopped = (result, pattern) => {
  assert.match(result.error?.message ?? `no failure: ${JSON.stringify(result.outputs)}`, pattern);
  assert.deepEqual(result.writes, []);
  return result;
};

const requestId = "e81e24ae-9691-4845-bc62-6c35fdbd2f23";
const secondId = "b2586b58-7c39-4c82-9b0d-f34fa40544d8";
const explicit = (head, id = requestId) => ({ dispatch: true, env: { EXPECTED_HEAD: head, REQUEST_ID: id } });

describe("explicit requests", () => {
  it("rejects an automatic event, an invalid pair and a stale head before a write", async () => {
    const world = new World();
    const head = world.pull(7);
    stopped(await world.request(7, { ...explicit(head), dispatch: false }), /workflow_dispatch/);
    stopped(await world.request(7, explicit(head, requestId.toUpperCase())), /request-id/);
    stopped(await world.request(7, explicit(head, "")), /request-id/);
    for (const inputs of [{ "request-id": "" }, { "expected-head": "", "request-id": "" }]) {
      stopped(await world.request(7, { dispatch: true, event: { inputs } }), /request-id/);
    }
    stopped(await world.request(7, explicit("")), /expected-head/);
    stopped(await world.request(7, { dispatch: true, env: { ...explicit(head).env, RESTORE_MAIN: head } }), /expected-head/);
    world.push(7);
    stopped(await world.request(7, explicit(head, secondId)), /moved from/);
    assert.equal(world.artifacts.length, 0);
  });

  it("rechecks the requested commit after publishing the intent", async () => {
    const world = new World();
    const request = explicit(world.pull(7));
    const result = stopped(await world.request(7, { ...request, between: () => world.push(7) }), /moved from/);
    assert.equal(result.outcome.outcome, "not-written");
    assert.equal(result.outcome.requestId, requestId);
  });

  it("returns the original selection without renewing or writing after a lost response", async () => {
    const world = new World();
    const head = world.pull(7);
    const first = ok(await world.request(7, explicit(head)));
    assert.equal(first.intent.requestId, requestId);
    assert.equal(first.outcome.requestId, requestId);
    const reuse = ok(await world.request(7, explicit(head, secondId)));
    assert.equal(reuse.result.decision, "reuse");
    assert.equal(reuse.intent.expiresAt, first.intent.expiresAt);
    const replay = ok(await world.request(7, explicit(head)));
    assert.deepEqual(replay.result, { ...first.result, replay: true, runId: replay.run.id });
    assert.equal(replay.result.selectedRunId, first.run.id);
    assert.equal(replay.intent, null);
    assert.equal(world.writes.length, 1);
    stopped(await world.request(8, explicit(world.pull(8))), /another selection/);
  });

  it("finds an omitted run by its records after another request takes the address", async () => {
    const world = new World();
    const request = explicit(world.pull(7));
    const first = ok(await world.request(7, request));
    world.time += 3 * HOUR;
    const other = ok(await world.request(8, explicit(world.pull(8), secondId)));
    world.time += 3 * HOUR;
    world.omittedRun = first.run.id;
    const replay = ok(await world.request(7, request));
    assert.equal(replay.result.selectedRunId, first.run.id);
    assert.equal(replay.result.tip, first.intent.tip);
    assert.deepEqual(replay.writes, []);
    assert.equal(world.tip("standing-preview"), other.intent.tip);
  });

  it("does not retry a request that lacks its original record", async () => {
    const world = new World();
    const request = explicit(world.pull(7));
    ok(await world.request(7, request));
    world.artifacts = [];
    stopped(await world.request(7, request), /No confirmed selection/);
  });

  it("cannot select a correction for a competing holder", async () => {
    const world = new World();
    ok(await world.request(7, explicit(world.pull(7))));
    world.push(7);
    stopped(await world.request(8, explicit(world.pull(8), secondId)), /#7 holds the address until/);
    assert.equal(world.writes.length, 1);
  });

  it("refuses a new selection after an unconfirmed write", async () => {
    const world = new World();
    const head = world.pull(7);
    ok(await world.request(7, { ...explicit(head), stopAfter: "write" }));
    stopped(await world.request(7, explicit(head)), /No confirmed write/);
    stopped(await world.request(7, explicit(world.push(7), secondId)), /missing outcome/);
  });

  it("retries a failed deployment once with a fresh request and the failed run", async () => {
    const world = new World();
    const head = world.pull(7);
    world.build = "failed";
    const failed = await world.request(7, explicit(head));
    assert.match(failed.error.message, /failed-run-id/);
    assert.equal(failed.result, null);
    world.build = "deployed";
    stopped(await world.request(7, explicit(head)), /failed-run-id/);
    const retry = { ...explicit(head, secondId), failedRunId: failed.run.id };
    const selected = ok(await world.request(7, retry));
    const repeated = ok(await world.request(7, { ...retry, rerun: selected.run }));
    assert.equal(repeated.result.attempt, 2);
    assert.equal(repeated.result.selectedAttempt, 1);
    assert.equal(repeated.result.tip, selected.intent.tip);
    assert.equal(world.writes.length, 2);
  });

  it("reads both record formats across adoption, rollback and a second adoption", async () => {
    const world = new World();
    const head = world.pull(7);
    const original = ok(await world.request(7));
    assert.equal(Object.hasOwn(original.intent, "requestId"), false);
    const adopted = ok(await world.request(7, explicit(head)));
    assert.equal(adopted.result.replay, false);
    assert.equal(adopted.result.tip, original.intent.tip);
    const correction = world.push(7);
    const rollback = ok(await world.request(7));
    assert.equal(rollback.intent.priorTip, original.intent.tip);
    assert.equal(Object.hasOwn(rollback.outcome, "requestId"), false);
    assert.equal(ok(await world.request(7, explicit(correction, secondId))).result.tip, rollback.intent.tip);
    assert.equal(world.writes.length, 2);
  });

  for (const legacy of [true, false]) {
    it(`refuses a mixed outcome for a ${legacy ? "legacy" : "new"} intent`, async () => {
      const world = new World();
      const head = world.pull(7);
      const { outcome, run } = ok(await world.request(7, legacy ? {} : explicit(head)));
      world.artifacts = world.artifacts.filter(item => !item.name.startsWith("preview-outcome-"));
      if (legacy) outcome.requestId = requestId;
      else delete outcome.requestId;
      world.upload(`preview-outcome-${run.id}-1`, "outcome.json", JSON.stringify(outcome), run.id);
      stopped(await world.request(7, legacy ? explicit(head, secondId) : {}), /conflicts with its intent/);
    });
  }

  it("blocks rollback on a missing outcome even with a pin, then accepts a reconciled expired tip", async () => {
    const world = new World();
    const head = world.pull(7);
    const lost = ok(await world.request(7, { ...explicit(head), stopAfter: "write" }));
    const env = { INITIAL_TIP: lost.intent.tip };
    stopped(await world.request(7, { env }), /missing outcome/);
    world.artifacts.forEach(item => (item.expired = true));
    const request = explicit(world.push(7), secondId);
    const recovered = ok(await world.request(7, { ...request, env: { ...request.env, ...env } }));
    assert.equal(recovered.intent.priorTip, lost.intent.tip);
    assert.equal(recovered.writes.length, 1);
  });

  it("returns an omitted exclusion after a competing selection, even on a rerun", async () => {
    const world = new World();
    const request = explicit(world.pull(7, { "docs/note.md": "note" }));
    const first = ok(await world.request(7, request));
    const other = ok(await world.request(8, explicit(world.pull(8), secondId)));
    const rerun = ok(await world.request(7, { ...request, rerun: first.run }));
    assert.deepEqual(rerun.result, { ...first.result, replay: true, attempt: 2 });
    world.omittedRun = first.run.id;
    const repeat = ok(await world.request(7, request));
    assert.equal(repeat.result.decision, "excluded");
    assert.equal(world.tip("standing-preview"), other.intent.tip);
    assert.equal(world.writes.length, 1);
  });

  it("skips a confirmed refusal on rollback but never retries its UUID", async () => {
    const world = new World();
    const request = explicit(world.pull(7));
    const refused = stopped(await world.request(7, { ...request, between: () => world.push(7) }), /moved from/);
    assert.equal(refused.outcome.outcome, "not-written");
    world.pull(8);
    const other = ok(await world.request(8));
    stopped(await world.request(7, request), /No confirmed write/);
    assert.equal(world.tip("standing-preview"), other.intent.tip);
  });

  it("reports an exclusion without a selection", async () => {
    const world = new World();
    const head = world.pull(7, { "docs/note.md": "note" });
    const { result, writes } = ok(await world.request(7, explicit(head)));
    assert.deepEqual([result.decision, result.selectedRunId, result.tip, writes], ["excluded", null, null, []]);
    assert.match(result.reason, /excludes each change/);
    const repeat = ok(await world.request(7, explicit(head)));
    assert.deepEqual(repeat.result, { ...result, replay: true, runId: repeat.run.id });
    const other = world.pull(8, { "docs/note.md": "note" });
    stopped(await world.request(8, explicit(other)), /Invalid exclusion/);
    const correction = world.push(7);
    stopped(await world.request(7, explicit(correction)), /Invalid exclusion/);
    stopped(await world.request(7, explicit(head)), /moved from/);
    assert.deepEqual(world.writes, []);
  });
});

describe("checked main restoration", () => {
  function fixture() {
    const world = new World();
    world.pull(7);
    const main = world.tip("main");
    Object.assign(world.pulls.get(7), {state:"closed", merged:true, merge_commit_sha:main});
    const run = world.addRun({
      path:CI, event:"merge_group", head_sha:main, head_branch:"gh-readonly-queue/main/pr-7",
      head_repository:{full_name:REPO}, conclusion:"success",
      jobs:[{name:"check", status:"completed", conclusion:"success", steps:[{name:"Verify source "+main, conclusion:"success"}]}],
    });
    return {world, main, run, options:{dispatch:true, env:{RESTORE_MAIN:main}}};
  }

  it("binds an explicit restoration to its request without an expected head", async () => {
    const { world, main, options } = fixture();
    stopped(await world.request(7, { ...options, event: { inputs: { "request-id": "" } } }), /request-id/);
    options.env.REQUEST_ID = requestId;
    const first = ok(await world.request(7, options));
    assert.equal(first.outcome.requestId, requestId);
    assert.equal(first.result.head, main);
    const competing = ok(await world.request(8, explicit(world.pull(8), secondId)));
    assert.equal(ok(await world.request(7, options)).result.selectedRunId, first.run.id);
    stopped(await world.request(7, explicit(main)), /closed|open|ready/);
    assert.equal(world.tip("standing-preview"), competing.intent.tip);
    assert.equal(world.writes.length, 2);
  });

  it("restores only checked main, reuses its deployment and leaves no reservation", async () => {
    const {world,main,options} = fixture();
    world.pull(8);
    const prior = ok(await world.request(8)).intent.tip;
    world.transition(8, "closed");
    const {intent} = ok(await world.request(7,options));
    assert.equal(intent.priorTip,prior);
    assert.equal(world.tree(intent.tip),world.tree(main));
    assert.equal(intent.head,main);
    assert.equal(ok(await world.request(7,options)).writes.length,0);
    world.pull(9);
    assert.equal(ok(await world.request(9)).writes.length,1);
  });

  it("requires a writer dispatch for the merged request at the current main", async () => {
    const {world,options} = fixture();
    stopped(await world.request(7,{...options,dispatch:false}),/workflow_dispatch/);
    stopped(await world.request(7,{dispatch:true,env:{...options.env,GITHUB_ACTOR:"reader"}}),/writer/);
    stopped(await world.request(7,{dispatch:true,env:{RESTORE_MAIN:ZERO}}),/current main/);
    world.pulls.get(7).merge_commit_sha=ZERO;
    stopped(await world.request(7,options),/merged/);
    world.pulls.get(7).merge_commit_sha=world.tip("main");
    world.pulls.get(7).merged=false;
    stopped(await world.request(7,options),/merged/);
  });

  it("refuses an active review, including a pending correction", async () => {
    const {world,options} = fixture();
    world.pull(8);
    ok(await world.request(8));
    world.push(8);
    stopped(await world.request(7,options),/holds the address/);
  });

  it("checks queue evidence and main again before moving the branch", async () => {
    for (const fault of ["main","source","failed","event","branch","pending","job"]) {
      const {world,options,run} = fixture();
      options.between=()=>{
        if (fault==="main") world.commit("main",{"new.txt":"new"});
        if (fault==="source") run.jobs[0].steps=[];
        if (fault==="failed") run.conclusion="failure";
        if (fault==="event") run.event="pull_request";
        if (fault==="branch") run.head_branch="main";
        if (fault==="pending") run.status="in_progress";
        if (fault==="job") run.jobs[0].status="in_progress";
      };
      stopped(await world.request(7,options),/current main|queue/);
    }
  });
});

describe("selection and write", () => {
  it("creates the branch with a distinct commit, once, after it published the intent", async () => {
    const world = new World();
    const head = world.pull(7);
    const { writes, intent, outcome, run: current } = ok(await world.request(7, { action: "opened" }));
    assert.deepEqual(writes, [{ kind: "create", name: "refs/heads/standing-preview", before: null, after: intent.tip, intentPublished: true }]);
    const { expiresAt, ...fixed } = intent;
    assert.deepEqual(fixed, { repository: REPO, workflowSha:world.tip("main"), decision:"write", runId: current.id, attempt: 1, pr: 7, base: world.tip("main"), head, tree: world.tree(head), priorTip: null, tip: intent.tip });
    assert.notEqual(intent.tip, head);
    assert.equal(world.git(["rev-parse", intent.tip+"^"]), head);
    assert.equal(Date.parse(expiresAt) - Date.parse(current.run_started_at), 2 * HOUR);
    assert.deepEqual(outcome, { ...intent, outcome: "written" });
  });

  it("gives a correction one successor with the source tree, the prior tip as its only parent and the original expiry", async () => {
    const world = new World();
    const first = ok(await world.request(world.pull(7) && 7));
    world.time += 10 * MINUTE;
    const head = world.push(7);
    const { writes, intent } = ok(await world.request(7));
    const tip = world.tip("standing-preview");
    assert.deepEqual(writes, [{ kind: "update", name: "refs/heads/standing-preview", before: first.intent.tip, after: tip, intentPublished: true }]);
    assert.equal(world.git(["show", "-s", "--format=%P|%an|%ae", tip]), `${first.intent.tip}|Source Author|author@example.com`);
    assert.equal(world.tree(tip), world.tree(head));
    assert.equal(intent.expiresAt, first.intent.expiresAt);
  });

  it("reuses the deployment for a repeat, and starts a new reservation after a draft interval", async () => {
    const world = new World();
    world.pull(7);
    const first = ok(await world.request(7));
    const repeat = ok(await world.request(7, { dispatch: true }));
    assert.deepEqual([repeat.outputs.decision, repeat.writes, repeat.outcome.expiresAt], ["reuse", [], first.intent.expiresAt]);
    world.transition(7, "convert_to_draft");
    world.transition(7, "ready_for_review");
    const again = ok(await world.request(7, { action: "ready_for_review" }));
    assert.deepEqual([again.outputs.decision, again.writes, again.intent.tip], ["reuse", [], first.intent.tip]);
    assert.ok(again.intent.expiresAt > first.intent.expiresAt);
  });

  it("keeps the records of two attempts of one run apart", async () => {
    const world = new World();
    world.pull(7);
    const first = ok(await world.request(7));
    const second = ok(await world.request(7, { rerun: first.run }));
    assert.deepEqual([second.intent.runId, second.intent.attempt, second.writes], [first.intent.runId, 2, []]);
  });
});

describe("requests that select nothing", () => {
  const quiet = {
    "a draft": (world) => world.transition(7, "convert_to_draft"),
    "a closed pull request": (world) => world.transition(7, "closed"),
  };
  for (const [name, arrange] of Object.entries(quiet)) {
    it(`ends an event for ${name} without a failure, and fails a dispatch`, async () => {
      const world = new World();
      world.pull(7);
      arrange(world);
      const event = ok(await world.request(7));
      assert.deepEqual([event.outputs.decision, event.intent, event.writes], ["discarded", null, []]);
      stopped(await world.request(7, { dispatch: true }), /#7 is/);
    });
  }

  it("discards an event for an older head", async () => {
    const world = new World();
    world.pull(7);
    const event = { action: "synchronize", pull_request: world.livePull(7) };
    world.push(7);
    const result = ok(await world.request(7, { event }));
    assert.deepEqual([result.outputs.decision, result.writes], ["discarded", []]);
  });

  const refused = {
    "a fork": [{ repo: "stranger/product" }, {}, /another repository/],
    "another base": [{ base: "release" }, {}, /does not target main/],
    "a queue branch": [{ branch: "gh-readonly-queue/main/pr-7" }, {}, /reserved source branch/],
    "an unsupported action": [{}, { action: "closed" }, /Unsupported pull request action/],
    "another event": [{}, { env: { GITHUB_EVENT_NAME: "merge_group" } }, /Unsupported event/],
    "a caller on another branch": [{}, { dispatch: true, env: { GITHUB_WORKFLOW_REF: `${REPO}/${CALLER}@refs/heads/task-7`, GITHUB_REF: "refs/heads/task-7" } }, /must be .* on main/],
    "another caller": [{}, { env: { GITHUB_WORKFLOW_REF: `${REPO}/${CI}@refs/heads/main` } }, /must be .* on main/],
    "a requester without write access": [{}, { dispatch: true, env: { GITHUB_TRIGGERING_ACTOR: "reader" } }, /repository writer/],
    "a number that differs from the event": [{}, { env: { PR_NUMBER: "8" } }, /differs from the pull request/],
    "a number with a command": [{}, { env: { PR_NUMBER: "7; id" } }, /positive integer/],
  };
  for (const [name, [fields, options, pattern]] of Object.entries(refused)) {
    it(`refuses ${name}`, async () => {
      const world = new World();
      world.pull(7, undefined, fields);
      stopped(await world.request(7, options), pattern);
      assert.equal(world.artifacts.length, 0);
    });
  }

  it("refuses a token other than the built-in token", async () => {
    const world = new World();
    world.pull(7);
    world.viewer = "writer";
    stopped(await world.request(7), /built-in token/);
  });

  for (const [name, policy, pattern] of [
    ["a Gated path", { deploymentPath: "gated" }, /no Direct path/],
    ["an empty list of checks", { requiredChecks: [] }, /requiredChecks/],
    ["no review rule", { merge: {} }, /agentReview/],
  ]) {
    it(`refuses a declaration with ${name}`, async () => {
      const world = new World({ policy });
      world.pull(7);
      stopped(await world.request(7), pattern);
    });
  }

  it("reads the declaration of main, and not the one of the pull request", async () => {
    const world = new World({ policy: { requiredChecks: ["check", "e2e"] } });
    world.pull(7, { ".digio.json": JSON.stringify({ schemaVersion: 1, deploymentPath: "direct", requiredChecks: ["check"], merge: { agentReview: "optional" } }) });
    stopped(await world.request(7), /e2e is missing/);
  });
});

describe("required checks", () => {
  for (const conclusion of ["failure", "cancelled", "skipped"]) {
    it(`stops on a check that ended with ${conclusion}`, async () => {
      const world = new World();
      world.pull(7, undefined, { ci: false });
      world.time += 5000;
      world.ci(7, { conclusion, run_started_at: world.iso(6000) });
      world.time += 2000;
      stopped(await world.request(7), new RegExp(`check ended with ${conclusion}`));
    });
  }

  it("waits for a run in progress, and for the new run that replaces a failure from before Ready", async () => {
    const world = new World();
    world.pull(7, undefined, { ci: false });
    world.ci(7, { conclusion: "failure" });
    const fresh = world.ci(7, { status: "in_progress", run_started_at: world.iso(30_000) });
    world.onSleep = () => {
      if (world.time > START + 3 * MINUTE) fresh.jobs[0] = { ...fresh.jobs[0], name: "check", status: "completed", conclusion: "success" };
    };
    const result = ok(await world.request(7, { action: "ready_for_review" }));
    assert.equal(result.writes.length, 1);
    assert.ok(world.time > START + 3 * MINUTE);
  });

  for (const [name, fields] of Object.entries({
    "another workflow": { path: ".github/workflows/other.yml" },
    "another event": { event: "workflow_dispatch" },
    "a fork": { head_repository: { full_name: "stranger/product" } },
    "another branch": { head_branch: "task-8" },
    "another PR": { pull_requests: [{ number: 9 }] },
    "missing PR identity": { pull_requests: [] },
  })) {
    it(`takes no proof from ${name}, and names the missing evidence on timeout`, async () => {
      const world = new World();
      world.pull(7, undefined, { ci: false });
      world.ci(7, fields);
      stopped(await world.request(7), /Timed out for \w{40}: no run of/);
    });
  }

  it("refuses a pull request that changes the workflow of its own checks", async () => {
    const world = new World();
    world.pull(7, { [CI]: "name: CI without checks\n" });
    stopped(await world.request(7), /its own checks cannot prove/);
  });

  it("rejects a CI base outside main", async () => {
    const world = new World();
    world.pull(7);
    world.runs[0].pull_requests[0].base.sha = world.tip("task-7");
    stopped(await world.request(7), /CI base is outside main/);
  });

  it("resolves a newer main when CI starts after the selection", async () => {
    const world = new World();
    world.pull(7, undefined, {ci:false});
    world.onSleep = () => {
      world.onSleep = null;
      world.commit("main", {"other.js":"new"});
      world.ci(7);
    };
    assert.equal(ok(await world.request(7)).intent.base, world.tip("main"));
  });

  it("checks the tested source in every required job", async () => {
    const world = new World({policy:{requiredChecks:["check","e2e"]}});
    world.pull(7);
    world.runs[0].jobs.push({name:"e2e", status:"completed", conclusion:"success"});
    stopped(await world.request(7), /e2e did not verify/);
  });

  it("refuses incomplete withdrawal history", async () => {
    const world = new World();
    world.pull(7);
    world.pulls.get(7).timeline.push({event:"convert_to_draft"});
    stopped(await world.request(7), /Invalid withdrawal history/);
  });

  it("accepts a PR opened after main advanced beyond the fork", async () => {
    const world = new World();
    world.pull(7,undefined,{ci:false});
    world.commit("main", {"src/other.js":"new"});
    world.ci(7);
    ok(await world.request(7));
  });

  it("rejects a check that tested a different commit", async () => {
    const world = new World();
    world.pull(7);
    world.runs[0].jobs[0].steps = [{name:`Verify source ${world.tip("main")}`,conclusion:"success"}];
    stopped(await world.request(7), /did not verify/);
  });

  it("discards a withdrawal while the job waits in the queue", async () => {
    const world = new World();
    world.pull(7);
    world.transition(7,"convert_to_draft");
    world.transition(7,"ready_for_review");
    const queued = world.addRun({path:CALLER,event:"pull_request_target",created_at:world.pulls.get(7).timeline[0].created_at});
    const result = ok(await world.request(7, {rerun:queued}));
    assert.equal(result.outputs.decision,"discarded");
    assert.equal(result.writes.length,0);
  });

  it("accepts a branch from before a change of the workflow on main", async () => {
    const world = new World();
    world.pull(7);
    world.commit("main", { [CI]: "name: CI 2\n" });
    ok(await world.request(7));
  });
});

describe("required review", () => {
  const comment = (login, body) => ({ user: { login }, body, html_url: "https://example.com/comment" });
  const pass = (head) => `Reviewed.\n\nReviewed-commit: ${head}\r\nVerdict: pass\n`;
  const required = { policy: { merge: { agentReview: "required" } } };
  const other = "b".repeat(40);

  for (const [name, comments, pattern] of [
    ["no comment", () => [], /is missing/],
    ["a reader's comment", (head) => [comment("reader", pass(head))], /is missing/],
    ["a stale review", () => [comment("writer", pass(other))], /is stale/],
    ["a failing verdict", (head) => [comment("writer", pass(head).replace("pass", "fail"))], /verdict "fail"/],
    ["a second writer with a failing verdict", (head) => [comment("writer", pass(head)), comment("second", `Reviewed-commit: ${other}\nVerdict: fail`)], /verdict "fail"/],
    ["two commits in one comment", (head) => [comment("writer", `${pass(head)}Reviewed-commit: ${other}\n`)], /ambiguous/],
    ["one line for both values", (head) => [comment("writer", `Reviewed-commit: ${head} Verdict: pass`)], /ambiguous/],
  ]) {
    it(`stops on ${name}`, async () => {
      const world = new World(required);
      world.writers.add("second");
      const head = world.pull(7);
      world.pulls.get(7).comments = comments(head);
      stopped(await world.request(7), pattern);
    });
  }

  it("accepts the current head, and reads an edited comment again before the write", async () => {
    const world = new World(required);
    const head = world.pull(7);
    world.pulls.get(7).comments = [comment("writer", pass(head))];
    const edit = () => (world.pulls.get(7).comments = [comment("writer", pass(head).replace("pass", "fail"))]);
    const edited = stopped(await world.request(7, { between: edit }), /verdict "fail"/);
    assert.equal(edited.outcome.outcome, "not-written");
    world.pulls.get(7).comments = [comment("writer", pass(head))];
    assert.equal(ok(await world.request(7, { dispatch: true })).writes.length, 1);
  });
});

describe("build exclusions", () => {
  it("records why a documentation change needs no build, before its checks end", async () => {
    const world = new World();
    world.pull(7, { "docs/note.md": "note" }, { ci: false });
    const result = ok(await world.request(7));
    assert.deepEqual([result.outputs.decision, result.writes, world.artifacts.length], ["excluded", [], 0]);
    assert.match(result.outputs.reason, /excludes each change/);
  });

  it("passes the source branch as an argument", async () => {
    const world = new World();
    world.pull(7, undefined, { branch: "chore-skip-$(touch${IFS}pwned)" });
    assert.equal(ok(await world.request(7)).outputs.decision, "excluded");
  });

  for (const [name, files] of [
    ["a runtime file that moves into docs", { "src/app.js": null, "docs/app.js": "export const value = 1;\n" }],
    ["a path with a line break", { "src/a\ndocs/note.md": "x" }],
    ["a comparison at the limit of GitHub", Object.fromEntries(Array.from({ length: 300 }, (_, index) => [`docs/${index}.md`, "note"]))],
  ]) {
    it(`builds ${name}`, async () => {
      const world = new World();
      world.pull(7, files);
      assert.equal(ok(await world.request(7)).writes.length, 1);
    });
  }

  for (const [name, ignore] of [
    ["exit 1 without a decision", "exit 1\n"],
    ["exit 0 without a decision", "exit 0\n"],
    ["a decision that conflicts with the exit code", "echo build\nexit 0\n"],
    ["an error", "echo skip\nexit 2\n"],
  ]) {
    it(`stops on ${name}`, async () => {
      const world = new World({ ignore });
      world.pull(7);
      stopped(await world.request(7), /gave no decision/);
    });
  }

  it("runs the rules of main without the token", async () => {
    const world = new World({ ignore: '[[ -z ${GITHUB_TOKEN+x} && -z ${GITHUB_OUTPUT+x} ]] || exit 3\necho build\nexit 1\n' });
    process.env.GITHUB_TOKEN = "job-token";
    process.env.GITHUB_OUTPUT = "/dev/null";
    try {
      world.pull(7, { "src/app.js": "x", "scripts/vercel-ignore.sh": "echo skip; exit 0\n" });
      assert.equal(ok(await world.request(7)).writes.length, 1);
    } finally {
      delete process.env.GITHUB_TOKEN;
      delete process.env.GITHUB_OUTPUT;
    }
  });
});

describe("inputs that change between the intent and the write", () => {
  it("stops the older event quietly when the head moves", async () => {
    const world = new World();
    world.pull(7);
    const result = ok(await world.request(7, { between: () => world.push(7) }));
    assert.deepEqual([result.outputs.decision, result.outcome.outcome, result.outcome.tip, result.writes], ["discarded", "not-written", null, []]);
    assert.equal(ok(await world.request(7)).writes.length, 1);
  });

  it("withdraws a request that returned to draft, also if it is ready again", async () => {
    const world = new World();
    world.pull(7);
    const between = () => {
      world.transition(7, "convert_to_draft");
      world.transition(7, "ready_for_review");
    };
    assert.equal(ok(await world.request(7, { between })).outputs.decision, "discarded");
    assert.equal(world.writes.length, 0);
  });

  it("stops when main moves", async () => {
    const world = new World();
    world.pull(7);
    stopped(await world.request(7, { between: () => world.commit("main", { "src/other.js": "x" }) }), /base changed/);
  });

  it("retries a failed metadata lookup without marking a write", async () => {
    const world = new World();
    world.pull(7);
    ok(await world.request(7));
    world.push(7);
    const fetch = world.fetch;
    const between = () => {
      world.fetch = (url, options) => String(url) === API ? new Response("", {status:503}) : fetch(url, options);
    };
    const result = await world.request(7, {between});
    assert.equal(result.writes.length, 0);
    assert.equal(result.outcome.outcome,"not-written");
    world.fetch = fetch;
    assert.equal(ok(await world.request(7)).writes.length,1);
  });

  it("records no write even if the GitHub recheck fails", async () => {
    const world = new World();
    world.pull(7);
    const fetch = world.fetch;
    const between = () => { world.fetch = async () => { throw new Error("offline"); }; };
    const failed = await world.request(7, {between});
    assert.equal(failed.outcome.outcome, "not-written");
    assert.equal(failed.writes.length, 0);
    world.fetch = fetch;
    assert.equal(ok(await world.request(7)).writes.length, 1);
  });

  it("stops when a new CI run fails", async () => {
    const world = new World();
    world.pull(7);
    const between = () => world.ci(7, { conclusion: "failure" });
    stopped(await world.request(7, { between }), /check ended with failure/);
  });

  it("stops when another writer moves the branch", async () => {
    const world = new World();
    world.pull(7);
    const between = () => world.git(["update-ref", "refs/heads/standing-preview", world.tip("main")]);
    const { outcome } = stopped(await world.request(7, { between }), /standing-preview changed/);
    assert.deepEqual([outcome.outcome, outcome.tip], ["not-written", null]);
  });
});

describe("reservation", () => {
  const held = async () => {
    const world = new World();
    world.pull(7);
    world.pull(8);
    const holder = ok(await world.request(7));
    return { world, holder };
  };

  it("reports the holder and expiry, and leaves the branch alone", async () => {
    const { world, holder } = await held();
    const result = stopped(await world.request(8), /#7 holds the address until/);
    assert.ok(result.error.message.includes(holder.intent.expiresAt));
    assert.equal(result.intent, null);
  });

  for (const [name, release] of Object.entries({
    expiry: (world) => (world.time += 2 * HOUR),
    "a draft that is ready again": (world) => ["convert_to_draft", "ready_for_review"].forEach((event) => world.transition(7, event)),
    "a closure that is open again": (world) => ["closed", "reopened"].forEach((event) => world.transition(7, event)),
  })) {
    it(`lets a dispatch for the same head take the address after ${name}`, async () => {
      const { world, holder } = await held();
      release(world);
      const { writes, intent } = ok(await world.request(8, { dispatch: true }));
      assert.equal(writes.length, 1);
      assert.deepEqual([intent.pr, intent.priorTip], [8, holder.intent.tip]);
      assert.ok(intent.expiresAt > holder.intent.expiresAt);
    });
  }

  it("selects a displaced correction of the holder first, then reports the contention", async () => {
    const { world, holder } = await held();
    world.push(7);
    const head = world.push(7);
    const result = await world.request(8);
    assert.match(result.error.message, /#7 holds the address until/);
    assert.equal(result.writes.length, 1);
    assert.deepEqual([result.outcome.pr, result.outcome.head, result.outcome.expiresAt, result.outcome.outcome], [7, head, holder.intent.expiresAt, "written"]);
  });

  it("keeps the address for a holder whose correction fails its checks", async () => {
    const { world } = await held();
    world.commit("task-7", { "src/app.js": "broken" });
    world.ci(7, { conclusion: "failure" });
    stopped(await world.request(8), /#7 holds the address.*not eligible: Required checks failed/);
  });
});

describe("interrupted and conflicting writes", () => {
  it("accepts a write whose response was lost", async () => {
    const world = new World();
    world.pull(7);
    world.fault = { loseResponse: true };
    const result = ok(await world.request(7));
    assert.deepEqual([result.writes.length, result.outcome.outcome], [1, "written"]);
  });

  it("an unfinished reuse cannot take the address from the previous review", async () => {
    const world = new World();
    world.pull(7);
    ok(await world.request(7));
    world.transition(7,"closed");
    world.pull(8, {"src/app.js":"export const value = 70;\n"});
    const interrupted = ok(await world.request(8, {stopAfter:"write"}));
    assert.equal(interrupted.intent.decision,"reuse");
    assert.equal(interrupted.outcome,null);
    world.pull(9);
    stopped(await world.request(9), /missing outcome/);
    stopped(await world.request(9, explicit(world.livePull(9).head.sha)), /missing outcome/);
  });

  it("makes no second write after a run that ended before its outcome", async () => {
    const world = new World();
    world.pull(7);
    const lost = ok(await world.request(7, { stopAfter: "write" }));
    assert.deepEqual([lost.writes.length, lost.outcome], [1, null]);
    stopped(await world.request(7, { dispatch: true }), /missing outcome/);
    stopped(await world.request(7, explicit(world.livePull(7).head.sha)), /missing outcome/);
  });

  it("recovers a skipped first create but never repeats an uncertain create", async () => {
    const world = new World();
    world.pull(7);
    ok(await world.request(7, {stopAfter:"intent"}));
    world.fault = {instead: () => new Response("", {status:502})};
    const failed = await world.request(7);
    assert.match(failed.error.message,/Unresolved operation/);
    assert.equal(failed.writes.length,1);
    stopped(await world.request(7),/Unresolved operation/);
  });

  it("writes once after a run that ended before its write", async () => {
    const world = new World();
    world.pull(7);
    ok(await world.request(7));
    world.push(7);
    assert.deepEqual(ok(await world.request(7, { stopAfter: "intent" })).writes, []);
    assert.equal(ok(await world.request(7, { dispatch: true })).writes.length, 1);
  });

  it("stops while the run of an intent is active", async () => {
    const world = new World();
    world.pull(7);
    const lost = await world.request(7, { stopAfter: "intent" });
    lost.run.status = "in_progress";
    stopped(await world.request(7), /Unresolved operation: run \d+ attempt 1 is still active/);
  });

  it("records a refused write, for example of a workflow file, and does not repeat it", async () => {
    const world = new World();
    world.pull(7);
    world.fault = { instead: () => new Response("{}", { status: 403 }) };
    const result = await world.request(7);
    assert.match(result.error.message, /refused POST .* HTTP 403\. Do not add permissions/);
    assert.deepEqual([result.writes.length, result.outcome.outcome, result.outcome.tip], [1, "not-written", null]);
  });

  it("publishes no outcome when GitHub gives no definite answer", async () => {
    const world = new World();
    world.pull(7);
    ok(await world.request(7));
    world.push(7);
    world.fault = { instead: () => new Response(JSON.stringify({ errors: [{ message: "Something went wrong" }] })) };
    const result = await world.request(7);
    assert.match(result.error.message, /Unresolved operation/);
    assert.deepEqual([result.writes.length, result.outcome], [1, null]);
    stopped(await world.request(7), /Unresolved operation/);
  });

  it("refuses a write when the branch moves back to an ancestor at the last moment", async () => {
    const world = new World();
    world.pull(7);
    const first = ok(await world.request(7));
    world.push(7);
    ok(await world.request(7));
    world.push(7);
    world.fault = { before: () => world.git(["update-ref", "refs/heads/standing-preview", first.intent.tip]) };
    const result = await world.request(7);
    assert.match(result.error.message, /Ref cannot be updated/);
    assert.equal(world.tip("standing-preview"), first.intent.tip);
  });

  it("stops on a manual move or deletion of a recorded branch", async () => {
    const world = new World();
    world.pull(7);
    ok(await world.request(7));
    world.commit("standing-preview", { "src/manual.js": "x" });
    stopped(await world.request(7), /Unresolved operation: standing-preview is at \w{40}/);
    world.git(["update-ref", "-d", "refs/heads/standing-preview"]);
    stopped(await world.request(7, { dispatch: true }), /standing-preview is missing/);
  });

  it("advances a confirmed starting tip once, even for the same tree, and then requires records", async () => {
    const world = new World();
    const start = world.pull(7);
    const env = { INITIAL_TIP: start };
    world.git(["update-ref", "refs/heads/standing-preview", start]);
    world.vercel(start, [[0, "success", "Deployment has completed"]]);
    const first = ok(await world.request(7, { env }));
    assert.equal(first.intent.priorTip, start);
    assert.equal(first.intent.decision, "write");
    assert.equal(world.git(["rev-parse", first.intent.tip + "^"]), start);
    const repeat = ok(await world.request(7, { env }));
    assert.equal(repeat.intent.decision, "reuse");
    assert.deepEqual(repeat.writes, []);
    world.artifacts.forEach((artifact) => (artifact.expired = true));
    stopped(await world.request(7, { env }), /does not match initial-tip/);
  });

  it("rejects a missing, moved or failed starting tip", async () => {
    const world = new World();
    const start = world.tip("main");
    const head = world.pull(7);
    const env = { INITIAL_TIP: start };
    stopped(await world.request(7, { env }), /missing.*initial-tip/);
    world.git(["update-ref", "refs/heads/standing-preview", head]);
    stopped(await world.request(7, { env }), /does not match initial-tip/);
    world.git(["update-ref", "refs/heads/standing-preview", start]);
    world.vercel(start, [[0, "failure", "Deployment has failed"]]);
    stopped(await world.request(7, { env }), /starting tip.*deployed/);
  });

  it("stops on a branch without records, and on records that expired", async () => {
    const world = new World();
    world.pull(7);
    ok(await world.request(7));
    world.artifacts.forEach((artifact) => (artifact.expired = true));
    stopped(await world.request(7), /no record explains standing-preview/);
  });

  it("ignores an artifact that candidate code made in another workflow", async () => {
    const world = new World();
    const head = world.pull(7);
    const forged = world.ci(7);
    const record = { repository: REPO, runId: forged.id, attempt: 1, pr: 7, base: head, head, tree: world.tree(head), priorTip: null, tip: head, expiresAt: world.iso(HOUR) };
    world.git(["update-ref", "refs/heads/standing-preview", head]);
    world.upload(`preview-intent-${forged.id}-1`, "intent.json", JSON.stringify(record), forged.id);
    stopped(await world.request(7), /no record explains standing-preview/);
  });

  it("finds the newest record on a later page of artifacts", async () => {
    const world = new World();
    world.pull(7);
    for (let index = 0; index < 120; index++) world.artifacts.push({ id: index, name: "report", expired: false, created_at: world.iso(), workflow_run: { id: 1 } });
    ok(await world.request(7));
    assert.equal(ok(await world.request(7)).outputs.decision, "reuse");
  });
});

describe("builds and retries", () => {
  const failedBuild = async (build = "failed") => {
    const world = new World();
    world.pull(7);
    world.build = build;
    const failed = await world.request(7);
    assert.equal(failed.writes.length, 1);
    world.build = "deployed";
    return { world, failed };
  };

  for (const build of ["failed", "skipped"]) {
    it(`fails a request whose build ended as ${build}, and a repeat starts no build`, async () => {
      const { world, failed } = await failedBuild(build);
      assert.match(failed.error.message, new RegExp(`ended as ${build}.*failed-run-id ${failed.run.id}`));
      stopped(await world.request(7), new RegExp(`failed-run-id ${failed.run.id}`));
    });
  }

  it("allows a new head with the same files after a failed build", async () => {
    const {world} = await failedBuild();
    world.push(7,{});
    assert.equal(ok(await world.request(7)).writes.length,1);
  });

  it("gives two dispatches for one failed run one successor", async () => {
    const { world, failed } = await failedBuild();
    const retry = ok(await world.request(7, { dispatch: true, failedRunId: failed.run.id }));
    assert.deepEqual([retry.writes.length, retry.intent.priorTip, retry.intent.tree], [1, failed.intent.tip, failed.intent.tree]);
    const duplicate = ok(await world.request(7, { dispatch: true, failedRunId: failed.run.id }));
    assert.deepEqual([duplicate.writes, duplicate.intent.tip], [[], retry.intent.tip]);
  });

  it("asks for the newest failed run when the retry also failed", async () => {
    const { world, failed } = await failedBuild();
    world.build = "failed";
    const retry = await world.request(7, { dispatch: true, failedRunId: failed.run.id });
    stopped(await world.request(7, { dispatch: true, failedRunId: failed.run.id }), new RegExp(`failed-run-id ${retry.run.id}`));
  });

  it("refuses a retry after a correction or for an unknown run", async () => {
    const { world, failed } = await failedBuild();
    const unknown = world.ci(7);
    stopped(await world.request(7, { dispatch: true, failedRunId: unknown.id }), /has no selection record/);
    world.push(7);
    stopped(await world.request(7, { dispatch: true, failedRunId: failed.run.id }), /does not own the current selection/);
  });

  it("lets a correction follow a build that failed", async () => {
    const { world } = await failedBuild();
    world.push(7);
    assert.equal(ok(await world.request(7)).writes.length, 1);
  });

  it("stops the next write while a build has no known outcome", async () => {
    const { world, failed } = await failedBuild("none");
    assert.match(failed.error.message, /no known outcome \(unknown\)/);
    world.push(7);
    stopped(await world.request(7), /no known outcome \(unknown\)/);
  });

  it("takes no proof from a build of the source commit even after the write", async () => {
    const world = new World();
    const head = world.pull(7);
    world.vercel(head, [[MINUTE, "success", "Deployment has completed"]]);
    world.build = "none";
    const first = await world.request(7);
    assert.match(first.error.message, /no known outcome/);
    stopped(await world.request(7), /no known outcome/);
  });

  for (const field of ["account", "project"]) it(`takes no proof from another ${field}`, async () => {
    const world = new World();
    world.pull(7);
    world.build = "none";
    world.fault = {before: () => {
      world.vercel(world.writes.at(-1).after, [[MINUTE, "success", "Deployment has completed"]]);
      if (field === "account") world.statuses.at(-1).creator.login = "writer";
      else world.statuses.at(-1).target_url = "https://vercel.com/team/other/deployment1";
    }};
    assert.match((await world.request(7)).error.message, /no known outcome/);
  });
});

describe("action.yml", () => {
  const file = join(dirname(fileURLToPath(import.meta.url)), "action.yml");
  const action = JSON.parse(execFileSync("python3", ["-c", "import json,sys,yaml; print(json.dumps(yaml.safe_load(open(sys.argv[1]))))", file], { encoding: "utf8" }));

  it("publishes the intent before the write and the outcome before the wait", () => {
    const order = action.runs.steps.map((step) => step.with?.name?.match(/^preview-(\w+)-\$\{\{ github.run_id \}\}-\$\{\{ github.run_attempt \}\}$/)?.[1] ?? step.run?.split(" ").at(-1)).filter(Boolean);
    assert.equal(action.runs.steps.find(step=>step.id==="plan").env.RESTORE_MAIN, "${{ inputs.restore-main }}");
    assert.match(action.runs.steps.find(step=>step.id==="commit").run, /^exec node /);
    assert.deepEqual(order, ["plan", "intent", "commit", "skipped", "outcome", "settle", "result"]);
  });

  function enabled(step, values, success) {
    const condition = step.if ?? "success()";
    if (!success && !/always\(\)|success\(\)/.test(condition)) return false;
    return condition.split(/\s*&&\s*/).every(term => {
      if (term === "success()") return success;
      if (term === "always()") return true;
      const match = /^([\w.-]+)\s*(==|!=)\s*'([^']*)'$/.exec(term);
      assert.ok(match && Object.hasOwn(values, match[1]), "Unknown condition: " + term);
      return (values[match[1]] === match[3]) === (match[2] === "==");
    });
  }

  for (const [scenario, publish, tip, id, success, expected] of [
    ["new selection", "true", "commit", requestId, true, ["intent", "commit", "result"]],
    ["replay", "", "commit", requestId, true, ["result"]],
    ["exclusion", "", "", requestId, true, ["result"]],
    ["failed build", "true", "commit", requestId, false, ["intent", "commit"]],
    ["legacy selection", "true", "commit", "", true, ["intent", "commit"]],
  ]) {
    it(`runs the correct write and upload steps for ${scenario}`, () => {
      const values = {
        "inputs.request-id": id,
        "steps.plan.outputs.publish": publish,
        "steps.plan.outputs.tip": tip,
        "steps.commit.outputs.outcome": publish ? "written" : "",
      };
      const executed = [];
      for (const step of action.runs.steps) {
        const kind = step.with?.name?.match(/^preview-(intent|result)-/)?.[1];
        if (!kind && !["commit", "skipped"].includes(step.id)) continue;
        if (!enabled(step, values, kind !== "result" || success)) continue;
        if (kind) {
          assert.match(step.uses, /^actions\/upload-artifact@/);
          assert.equal(step.with.path, "${{ runner.temp }}/preview-ready/" + kind + ".json");
          assert.equal(step.with["if-no-files-found"], "error");
        }
        executed.push(kind ?? step.id);
      }
      assert.deepEqual(executed, expected);
    });
  }

  it("pins each action, checks out nothing and puts no expression in a script", () => {
    for (const { uses, run: script } of action.runs.steps) {
      if (uses) assert.match(uses, /^actions\/(setup-node|upload-artifact)@[0-9a-f]{40}$/);
      else assert.doesNotMatch(script, /\$\{\{/);
    }
  });
});
