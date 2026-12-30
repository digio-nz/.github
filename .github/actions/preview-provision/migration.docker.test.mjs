import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, readFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { migratePreview } from "./migration.mjs";

function fixture(t, command) {
  const cwd = mkdtempSync(join(tmpdir(), "provider-"));
  const marker = join(cwd, "provider-only");
  const direct = "postgresql://owner:fixture@db.example.invalid/preview";
  const saved = process.env;
  process.env = {
    PATH: saved.PATH,
    RUNNER_TEMP: cwd,
    GITHUB_TOKEN: "fixture",
    OP_SERVICE_ACCOUNT_TOKEN: "fixture",
    VERCEL_PREVIEW_TOKEN: "fixture",
    NEON_PREVIEW_API_KEY: "fixture",
  };
  t.after(() => {
    process.env = saved;
    rmSync(cwd, { recursive: true, force: true });
  });
  writeFileSync(marker, "fixture");
  mkdirSync(join(cwd, "drizzle/meta"), { recursive: true });
  writeFileSync(join(cwd, "drizzle/meta/_journal.json"), '{"entries":[]}');
  writeFileSync(
    join(cwd, "package.json"),
    JSON.stringify({ scripts: { "db:migrate": command } }),
  );
  execFileSync("tar", ["-cf", "candidate.tar", "package.json", "drizzle"], { cwd });
  mkdirSync(join(cwd, "dependencies"));
  mkdirSync(join(cwd, "node_modules/pg"), { recursive: true });
  writeFileSync(
    join(cwd, "node_modules/pg/index.js"),
    `
    const fs = require("node:fs");
    const assert = require("node:assert/strict");
    assert.notEqual(process.getuid(), 0);
    assert.equal(process.env.DATABASE_URL, "${direct}");
    assert.equal(fs.existsSync("${marker}"), false);
    assert.equal(fs.existsSync("/var/run/docker.sock"), false);
    assert.match(fs.readFileSync("/proc/1/comm", "utf8"), /^sleep/);
    assert.doesNotMatch(JSON.stringify(process.env), /TOKEN|API_KEY|RUNNER_TEMP/);
    process.exit(23);
  `,
  );
  execFileSync("tar", ["-cf", "dependencies/migration-deps.tar", "node_modules"], { cwd });
  class Client {
    async connect() {}
    async end() {}
    async query() {
      return { rows: [{ ledger: null }] };
    }
  }
  return {
    Client, cwd,
    env: {
      MIGRATE_DATABASE_URL: direct,
      LOCK_KEY: "42",
      GITHUB_ACTIONS: "true",
      FCD_MIGRATION_TARGET: "preview",
    },
  };
}

it("denies the product driver access to the provider runner", async (t) => {
  const options = fixture(t, "node -e 'require(\"pg\")'");
  await assert.rejects(migratePreview(options), { code: 23 });
});

it("removes a running migration on cancellation", async (t) => {
  const controller = new AbortController();
  const options = fixture(t, "touch /tmp/started && sleep 60");
  const container = () => {
    const ids = execFileSync("docker", ["ps", "-aq", "--filter", "name=^/preview-"], { encoding: "utf8" });
    for (const id of ids.trim().split(/\s+/).filter(Boolean)) {
      const mounts = execFileSync("docker", ["inspect", "--format", "{{json .Mounts}}", id], { encoding: "utf8" });
      if (JSON.parse(mounts).some((mount) => mount.Source === join(options.cwd, "candidate.tar"))) return id;
    }
    return "";
  };
  const result = assert.rejects(migratePreview({ ...options, signal: controller.signal }), { name: "AbortError" });
  const deadline = Date.now() + 30000;
  try {
    for (;;) {
      const id = container();
      if (id && spawnSync("docker", ["exec", id, "test", "-f", "/tmp/started"]).status === 0) break;
      assert.ok(Date.now() < deadline, "Migration did not start");
      await delay(200);
    }
  } finally {
    controller.abort();
    await result;
  }
  assert.equal(container(), "");
});
