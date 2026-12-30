import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { migrationTags, loadClient } from "../migrate-locked/migrate-locked.mjs";
import { migratePreview } from "./migration.mjs";

export class AdoptionError extends Error {}

function check(value, message) {
  if (!value) throw new AdoptionError(message);
}

export function authorize(env, config, selector) {
  check(/^pr:[1-9]\d*$/.test(selector) && env.GITHUB_EVENT_NAME === "workflow_dispatch" &&
    env.GITHUB_REF === "refs/heads/main" && config.repo === env.GITHUB_REPOSITORY &&
    config.repo === "digio-nz/he-mobility" && /^[1-9]\d*$/.test(env.REQUESTER_ID) &&
    env.GITHUB_ACTOR_ID === env.REQUESTER_ID && env.GITHUB_ACTOR === env.GITHUB_TRIGGERING_ACTOR &&
    /^[a-f0-9]{40}$/.test(env.GITHUB_SHA), "Unauthorized adoption request");
}

// The migration runs from main. Only delivery files can differ in the candidate.
export async function verifyCandidate(api, repo, { sha, branch, repoId }, base, number) {
  const prefix = "/repos/" + repo;
  const main = await api("github", prefix + "/git/ref/heads/main");
  check(main.object.sha === base, "Main changed before adoption");
  const diff = await api("github", prefix + "/compare/" + base + "..." + sha);
  const allowed = /^(docs\/|\.github\/workflows\/preview-provision\.yml$|scripts\/preview\/provision\.json$|scripts\/release\/(README\.md|vercel-build\.sh)$|tests\/lint\/rules\/no-swallowed-failure\.yml$|(?:scripts|src)\/.+\.test\.ts$)/;
  check(diff.status === "ahead" && diff.merge_base_commit.sha === base &&
    diff.files.length > 0 && diff.files.length < 300 &&
    diff.files.every(f => allowed.test(f.filename) && !f.previous_filename),
    "Adoption requires current main and unchanged migration inputs");
  const runs = await api("github", prefix + "/actions/workflows/ci.yml/runs?event=pull_request&head_sha=" + sha);
  const run = runs.workflow_runs[0];
  check(run?.head_branch === branch && run.pull_requests?.some(pr =>
    pr.number === number && pr.head?.sha === sha && pr.head?.repo?.id === repoId &&
    pr.base?.ref === "main" && pr.base.sha === base && pr.base.repo?.id === repoId),
    "Latest CI does not cover this PR on current main");
  check(run.head_sha === sha && run.status === "completed" && run.conclusion === "success" &&
    run.event === "pull_request" && run.head_repository.full_name === repo &&
    run.path === ".github/workflows/ci.yml", "Latest PR CI must pass");
  const jobs = await api("github", prefix + "/actions/runs/" + run.id + "/jobs");
  check(jobs.total_count === 1 && jobs.jobs.length === 1 && jobs.jobs[0].name === "Check" &&
    jobs.jobs[0].conclusion === "success", "Required Check did not pass");
}

export function history(root) {
  const tags = migrationTags(root, "drizzle");
  const { entries } = JSON.parse(readFileSync(join(root, "drizzle/meta/_journal.json")));
  check(tags.size && tags.size === entries.length, "Missing or duplicate migration");
  return [...tags.keys()].map((hash, i) => ({ hash, stamp: String(entries[i].when) }));
}

export async function verifyMigration({ direct, key, expected, recheck, Client, cwd, signal, migrate = migratePreview }) {
  let verified = false;
  async function compare(client, final) {
    const { rows } = await client.query(
      "SELECT hash, created_at::text AS stamp FROM drizzle.__drizzle_migrations ORDER BY created_at, id",
    );
    check(rows.length > 0 && rows.length <= expected.length && (!final || rows.length === expected.length) &&
      rows.every(({ hash, stamp }, i) => hash === expected[i].hash && stamp === expected[i].stamp),
      "Unexpected migration history");
  }
  await migrate({
    cwd, Client, signal,
    env: { GITHUB_ACTIONS: "true", MIGRATE_DATABASE_URL: direct, LOCK_KEY: key, HEM_MIGRATION_TARGET: "preview" },
    beforeMigrate: async client => { await recheck(); await compare(client, false); },
    afterMigrate: async client => { await compare(client, true); verified = true; },
  });
  check(verified, "Missing locked migration proof");
}

export async function migrateCandidate(direct, recheck, signal) {
  const cwd = process.cwd();
  const temp = process.env.RUNNER_TEMP;
  const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trim();
  check(git("rev-parse", "HEAD") === process.env.GITHUB_SHA, "Trusted checkout moved");
  git("archive", "--output", join(temp, "candidate.tar"), process.env.GITHUB_SHA);
  const release = readFileSync(".github/workflows/release-manual.yml", "utf8");
  const keys = [...release.matchAll(/^ +lock-key: "(\d+)"$/gm)];
  check(keys.length === 1, "Missing or ambiguous release lock");
  await verifyMigration({ direct, key: keys[0][1], expected: history(cwd), recheck, cwd, signal,
    Client: loadClient(join(temp, "preview-driver")) });
}
