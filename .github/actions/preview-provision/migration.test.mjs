import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { migratePreview } from "./migration.mjs";

const direct = "postgresql://owner:fixture@db.example.invalid/preview";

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
echo "$*" >> calls
case "$1 $2" in
  "exec --workdir")
    touch started
    if [ -e wait ]; then exec sleep 15; fi
    exec node "${join(import.meta.dirname, "run-migration.mjs")}" "\${!#}" ;;
  "rm --force") touch removed ;;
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
  const run = () =>
    migratePreview({
      Client,
      cwd,
      log: () => {},
      env: {
        MIGRATE_DATABASE_URL: direct,
        LOCK_KEY: "42",
        FCD_MIGRATION_TARGET: "preview",
        GITHUB_ACTIONS: "true",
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
  assert.match(calls, /--user node --cap-drop=ALL --security-opt=no-new-privileges/);
  assert.match(calls, /--env DATABASE_URL --env GITHUB_ACTIONS --env FCD_MIGRATION_TARGET/);
});

it("removes a failed migration before closing the session without verifying success", async (t) => {
  const { events, run } = fixture(t, "exit 19");
  await assert.rejects(run(), { code: 19 });
  assert.deepEqual(events, ["locked", "checked", "ended"]);
});

it("removes the container on lock loss while the Docker client is waiting", { timeout: 10000 }, async (t) => {
  const { cwd, events, run, session } = fixture(t, "exit 0");
  writeFileSync(join(cwd, "wait"), "");
  const failed = assert.rejects(run(), { name: "AbortError" });
  const deadline = Date.now() + 5000;
  while (!existsSync(join(cwd, "started"))) {
    assert.ok(Date.now() < deadline, "Docker client did not start the migration");
    await delay(20);
  }
  session.emit("end");
  await failed;
  assert.deepEqual(events, ["locked", "checked", "ended"]);
});
