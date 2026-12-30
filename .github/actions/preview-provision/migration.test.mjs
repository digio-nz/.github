import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { migratePreview } from "./migration.mjs";

const direct = "postgresql://owner:fixture@db.example.invalid/preview";

function options(args, name) {
  return args.flatMap((arg, i) =>
    arg === name ? [args[i + 1]] : arg.startsWith(name + "=") ? [arg.slice(name.length + 1)] : [],
  );
}

function fixture(t, command) {
  const cwd = mkdtempSync(join(tmpdir(), "migration-"));
  const saved = process.env;
  process.env = {
    PATH: cwd + ":" + saved.PATH,
    RUNNER_TEMP: cwd,
    OP_SERVICE_ACCOUNT_TOKEN: "fixture",
    VERCEL_PREVIEW_TOKEN: "fixture",
    NEON_PREVIEW_API_KEY: "fixture",
    GITHUB_TOKEN: "fixture",
    NODE_AUTH_TOKEN: "fixture",
  };
  t.after(() => {
    process.env = saved;
    rmSync(cwd, { recursive: true, force: true });
  });
  mkdirSync(join(cwd, "drizzle/meta"), { recursive: true });
  writeFileSync(join(cwd, "drizzle/meta/_journal.json"), '{"entries":[]}');
  writeFileSync(join(cwd, "package.json"), JSON.stringify({ scripts: { "db:migrate": command } }));
  writeFileSync(
    join(cwd, "docker"),
    `#!/bin/bash
set -eu
cd "$(dirname "$0")"
export HOME="$PWD" npm_config_offline=true
node -e 'console.log(JSON.stringify(process.argv.slice(1)))' -- "$@" >> calls
case "$*" in
  "run "*)
    if [ -e fail-start ]; then exit 125; fi ;;
  *run-migration.mjs*)
    touch started
    if [ -e wait ]; then exec sleep 15; fi
    exec node "${join(import.meta.dirname, "run-migration.mjs")}" different-script ;;
  "rm --force "*)
    if [ -e fail-start ]; then echo "No such container" >&2; exit 1; fi
    if [ -e fail-remove ]; then exit 1; fi
    if [ -e fail-once ]; then rm fail-once; exit 1; fi
    touch removed ;;
esac
`,
    { mode: 0o755 },
  );
  const removed = () => existsSync(join(cwd, "removed"));
  const session = new EventEmitter();
  const events = [];
  class Client {
    on(...args) {
      session.on(...args);
    }
    async connect() {}
    async end() {
      events.push(removed() ? "ended" : "ended too early");
    }
    async query(sql) {
      if (sql.includes("pg_advisory_lock")) events.push("locked");
      if (sql.includes("pg_advisory_unlock")) events.push("unlocked");
      return { rows: [{ ledger: null }] };
    }
  }
  const run = (signal, overrides = {}) =>
    migratePreview({
      signal,
      Client,
      cwd,
      log: () => {},
      env: {
        MIGRATE_DATABASE_URL: direct,
        LOCK_KEY: "42",
        FCD_MIGRATION_TARGET: "preview",
        GITHUB_ACTIONS: "true",
        ...overrides,
      },
      beforeMigrate() {
        events.push("checked");
      },
      afterMigrate() {
        events.push(removed() ? "verified" : "verified too early");
      },
    });
  return { cwd, events, run, session };
}

it("runs the product dependency with only the direct URL and closes the container under lock", async (t) => {
  const { cwd, events, run } = fixture(t, "node -e 'require(\"pg\")'");
  mkdirSync(join(cwd, "node_modules/pg"), { recursive: true });
  writeFileSync(
    join(cwd, "node_modules/pg/index.js"),
    `
    const env = process.env;
    if (env.DATABASE_URL !== "${direct}" || env.FCD_MIGRATION_TARGET !== "preview" ||
        env.GITHUB_ACTIONS !== "true" || Object.keys(env).some(k => /TOKEN|API_KEY|RUNNER_TEMP|LOCK_KEY|MIGRATE_DATABASE_URL/.test(k))) process.exit(2);
    require("node:fs").writeFileSync("ran", "");
  `,
  );
  await run();
  assert.ok(existsSync(join(cwd, "ran")));
  assert.deepEqual(events, ["locked", "checked", "verified", "unlocked", "ended"]);
  const calls = readFileSync(join(cwd, "calls"), "utf8");
  assert.ok(!calls.includes(direct));
  const commands = calls.trim().split("\n").map((line) => JSON.parse(line));
  const start = commands.find(([command]) => command === "run");
  assert.deepEqual(options(start, "--user"), ["node"]);
  assert.ok(options(start, "--cap-drop").includes("ALL"));
  assert.ok(options(start, "--security-opt").includes("no-new-privileges"));
  const migration = commands.find((args) => args.includes("/actions/preview-provision/run-migration.mjs"));
  assert.deepEqual(options(migration, "--env").sort(), ["DATABASE_URL", "FCD_MIGRATION_TARGET", "GITHUB_ACTIONS"]);
});

it("passes only the Preview target for HE Mobility", async (t) => {
  const { cwd, run } = fixture(t, 'test "$HEM_MIGRATION_TARGET" = preview && test -z "${FCD_MIGRATION_TARGET+x}" && touch ran');
  await run(undefined, { FCD_MIGRATION_TARGET: undefined, HEM_MIGRATION_TARGET: "preview" });
  assert.ok(existsSync(join(cwd, "ran")));
  const commands = readFileSync(join(cwd, "calls"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
  const migration = commands.find((args) => args.includes("/actions/preview-provision/run-migration.mjs"));
  assert.deepEqual(options(migration, "--env").sort(), ["DATABASE_URL", "GITHUB_ACTIONS", "HEM_MIGRATION_TARGET"]);
});

it("keeps db:migrate fixed and omits non-Preview targets", async (t) => {
  const { cwd, run } = fixture(t, 'test -z "${FCD_MIGRATION_TARGET+x}" && test -z "${HEM_MIGRATION_TARGET+x}" && touch ran');
  await run(undefined, { FCD_MIGRATION_TARGET: "production", HEM_MIGRATION_TARGET: "production", NPM_SCRIPT: "different-script" });
  assert.ok(existsSync(join(cwd, "ran")));
  const calls = readFileSync(join(cwd, "calls"), "utf8");
  assert.doesNotMatch(calls, /FCD_MIGRATION_TARGET|HEM_MIGRATION_TARGET|different-script/);
  const commands = calls.trim().split("\n").map((line) => JSON.parse(line));
  const migration = commands.find((args) => args.includes("/actions/preview-provision/run-migration.mjs"));
  assert.equal(migration.at(-1), "/actions/preview-provision/run-migration.mjs");
});

it("removes a failed migration before closing the session without verifying success", async (t) => {
  const { events, run } = fixture(t, "exit 19");
  await assert.rejects(run(), { code: 19, message: /failed at migrate with exit status 19$/ });
  assert.deepEqual(events, ["locked", "checked", "ended"]);
});

it("removes the container on lock loss while the Docker client is waiting", { timeout: 10000 }, async (t) => {
  const { cwd, events, run, session } = fixture(t, "exit 0");
  writeFileSync(join(cwd, "wait"), "");
  const failed = assert.rejects(run(), { name: "AbortError", message: /lost its lock/ });
  const deadline = Date.now() + 5000;
  while (!existsSync(join(cwd, "started"))) {
    assert.ok(Date.now() < deadline, "Docker client did not start the migration");
    await delay(20);
  }
  session.emit("end");
  await failed;
  assert.deepEqual(events, ["locked", "checked", "ended"]);
});

it("preserves a Docker startup failure when there is no container to remove", async (t) => {
  const { cwd, events, run } = fixture(t, "exit 0");
  writeFileSync(join(cwd, "fail-start"), "");
  await assert.rejects(run(), { code: 125, message: /failed at start with exit status 125$/ });
  assert.deepEqual(events, []);
  assert.ok(!existsSync(join(cwd, "started")));
});

it("does not start Docker for an already cancelled migration", async (t) => {
  const { cwd, events, run } = fixture(t, "exit 0");
  await assert.rejects(run(AbortSignal.abort()), { name: "AbortError" });
  assert.deepEqual(events, []);
  assert.ok(!existsSync(join(cwd, "calls")));
});

it("retries a transient removal failure before releasing the lock", async (t) => {
  const { cwd, events, run } = fixture(t, "exit 0");
  writeFileSync(join(cwd, "fail-once"), "");
  await run();
  assert.ok(!existsSync(join(cwd, "fail-once")));
  assert.deepEqual(events, ["locked", "checked", "verified", "unlocked", "ended"]);
});

it("names a container it cannot remove and refuses to verify the migration", async (t) => {
  const { cwd, events, run } = fixture(t, "exit 0");
  writeFileSync(join(cwd, "fail-remove"), "");
  const errors = t.mock.method(console, "error", () => {});
  await assert.rejects(run(), /container removal failed/i);
  const calls = readFileSync(join(cwd, "calls"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
  const removals = calls.filter(([command]) => command === "rm");
  assert.ok(removals.length > 1, "Docker removal was never retried");
  const [name] = options(calls.find(([command]) => command === "run"), "--name");
  assert.match(name, /^preview-[0-9a-f-]+$/);
  assert.ok(removals.every((args) => args.includes(name)));
  assert.ok(errors.mock.calls.some(({ arguments: args }) => args.join(" ").includes(name)));
  assert.ok(events.includes("checked"));
  assert.ok(!events.some((event) => event.startsWith("verified") || event === "unlocked"));
});
