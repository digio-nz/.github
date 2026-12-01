// Needs a disposable Postgres in MIGRATE_LOCKED_TEST_URL and a folder with node_modules/pg in MIGRATE_LOCKED_PG.
// check-migrate-locked.yml provides both. The test drops its own tables first.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { before, describe, it } from "node:test";

import { loadClient, migrateLocked } from "./migrate-locked.mjs";

const url = process.env.MIGRATE_LOCKED_TEST_URL;
const pg = process.env.MIGRATE_LOCKED_PG;

const MIGRATE = `
import { appendFileSync, readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import pg from "pg";
const log = (line) => appendFileSync(process.env.MIGRATE_LOG, line + "\\n");
log("start");
const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
await client.connect();
await client.query("CREATE SCHEMA IF NOT EXISTS drizzle");
await client.query("CREATE TABLE IF NOT EXISTS drizzle.__drizzle_migrations (id serial PRIMARY KEY, hash text NOT NULL, created_at bigint)");
const done = new Set((await client.query("SELECT hash FROM drizzle.__drizzle_migrations")).rows.map((r) => r.hash));
const journal = JSON.parse(readFileSync("drizzle/meta/_journal.json", "utf8"));
for (const { tag } of journal.entries) {
  const sql = readFileSync("drizzle/" + tag + ".sql", "utf8");
  const hash = createHash("sha256").update(sql).digest("hex");
  if (done.has(hash)) continue;
  await new Promise((r) => setTimeout(r, 1000));
  await client.query(sql);
  await client.query("INSERT INTO drizzle.__drizzle_migrations (hash, created_at) VALUES ($1, $2)", [hash, Date.now()]);
  log("applied " + tag);
}
await client.end();
log("end");
`;

function checkout() {
  const dir = mkdtempSync(join(tmpdir(), "migrate-locked-db-"));
  mkdirSync(join(dir, "drizzle", "meta"), { recursive: true });
  symlinkSync(join(pg, "node_modules"), join(dir, "node_modules"));
  writeFileSync(join(dir, "package.json"), JSON.stringify({ type: "module", scripts: { "db:migrate": "node migrate.mjs" } }));
  writeFileSync(join(dir, "migrate.mjs"), MIGRATE);
  writeFileSync(join(dir, "drizzle", "meta", "_journal.json"), JSON.stringify({ entries: [{ tag: "0001_widgets" }] }));
  writeFileSync(join(dir, "drizzle", "0001_widgets.sql"), "CREATE TABLE migrate_locked_widgets (id int);");
  return dir;
}

describe("migrate locked against Postgres", () => {
  before(async () => {
    assert.ok(url && pg, "set MIGRATE_LOCKED_TEST_URL and MIGRATE_LOCKED_PG; check-migrate-locked.yml shows how");
    const Client = loadClient(pg);
    const client = new Client({ connectionString: url });
    await client.connect();
    await client.query("DROP SCHEMA IF EXISTS drizzle CASCADE; DROP TABLE IF EXISTS migrate_locked_widgets");
    await client.end();
  });

  it("serializes two migrations of one database, and the second finds nothing to apply", async () => {
    const dir = checkout();
    const migrateLog = join(dir, "migrate.log");
    const env = { ...process.env, PRODUCTION_DATABASE_URL_UNPOOLED: url, LOCK_KEY: "4242000000000000042", MIGRATE_LOG: migrateLog };
    const Client = loadClient(dir);
    const results = await Promise.all([1, 2].map(() => migrateLocked({ env, cwd: dir, Client, log: () => {} })));
    assert.deepEqual(results.map((applied) => applied.length).sort(), [0, 1]);
    assert.deepEqual(readFileSync(migrateLog, "utf8").trim().split("\n"), ["start", "applied 0001_widgets", "end", "start", "end"]);
  });
});
