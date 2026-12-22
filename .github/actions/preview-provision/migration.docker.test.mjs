import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";

import { migratePreview } from "./migration.mjs";

it("denies the product driver access to the provider runner", async (t) => {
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
    JSON.stringify({ scripts: { "db:migrate": "node -e 'require(\"pg\")'" } }),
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
  await assert.rejects(
    migratePreview({
      Client,
      cwd,
      env: {
        MIGRATE_DATABASE_URL: direct,
        LOCK_KEY: "42",
        GITHUB_ACTIONS: "true",
        FCD_MIGRATION_TARGET: "preview",
      },
    }),
    { code: 23 },
  );
});
