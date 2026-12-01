// Offline fixtures only: a fake pg client and a fake migration script.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { childEnv, loadClient, migrateLocked, parseEnv, runScript } from "./migrate-locked.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const URL = "postgresql://owner:pw@ep-direct-1.example.neon.tech/app?sslmode=require";
const ENV = { PRODUCTION_DATABASE_URL_UNPOOLED: URL, LOCK_KEY: "4242000000000000042", PATH: "/usr/bin" };
const SQL = { "0001_first": "CREATE TABLE a (id int);", "0002_second": "CREATE TABLE b (id int);" };
const hash = (sql) => createHash("sha256").update(sql).digest("hex");

function checkout() {
  const dir = mkdtempSync(join(tmpdir(), "migrate-locked-"));
  mkdirSync(join(dir, "drizzle", "meta"), { recursive: true });
  writeFileSync(join(dir, "drizzle", "meta", "_journal.json"), JSON.stringify({ entries: Object.keys(SQL).map((tag) => ({ tag })) }));
  for (const [tag, sql] of Object.entries(SQL)) writeFileSync(join(dir, "drizzle", `${tag}.sql`), sql);
  return dir;
}

function fakeDatabase(applied = []) {
  const db = { ledger: [...applied], queries: [], ended: 0 };
  db.Client = class {
    constructor({ connectionString }) {
      assert.equal(connectionString, URL);
      db.client = this;
    }
    on(event, handler) {
      if (event === "error") db.onError = handler;
      if (event === "end") db.onEnd = handler;
    }
    async connect() {}
    async end() {
      db.ended += 1;
    }
    async query(sql, params) {
      db.queries.push(params ? `${sql} ${params}` : sql);
      if (sql.includes("to_regclass")) return { rows: [{ ledger: db.ledger.length ? "drizzle.__drizzle_migrations" : null }] };
      if (sql.startsWith("SELECT hash")) return { rows: db.ledger.map((h) => ({ hash: h })) };
      return { rows: [] };
    }
  };
  return db;
}


// A checkout whose migration script starts a grandchild, writes its pid, and waits. `trap` makes the grandchild ignore SIGTERM.
function hangingCheckout({ trap = false } = {}) {
  const dir = checkout();
  const pidFile = join(dir, "grandchild.pid");
  writeFileSync(join(dir, "package.json"), JSON.stringify({ scripts: { "db:migrate": "node grandchild.mjs" } }));
  writeFileSync(
    join(dir, "grandchild.mjs"),
    `import { spawn } from "node:child_process"; import { writeFileSync } from "node:fs";
const code = ${JSON.stringify(trap ? "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);" : "setInterval(() => {}, 1000);")};
const grandchild = spawn(process.execPath, ["-e", code], { stdio: "ignore" });
setTimeout(() => writeFileSync(${JSON.stringify(pidFile)}, String(grandchild.pid)), 200);
setInterval(() => {}, 1000);`,
  );
  return { dir, pidFile };
}

async function pidFrom(pidFile) {
  while (!existsSync(pidFile)) await new Promise((r) => setTimeout(r, 50));
  return Number(readFileSync(pidFile, "utf8"));
}

const gone = (pid) => assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });

describe("migrate locked", () => {
  it("runs the script under the lock, names what it applied and releases the lock", async () => {
    const db = fakeDatabase([hash(SQL["0001_first"])]);
    const lines = [];
    let scriptEnv;
    const applied = await migrateLocked({
      env: { ...ENV, DATABASE_URL_DIRECT: "postgres://stale", DATABASE_URL_UNPOOLED: "postgres://stale" },
      cwd: checkout(),
      Client: db.Client,
      log: (line) => lines.push(line),
      run: async (cwd, script, env) => {
        assert.equal(script, "db:migrate");
        assert.ok(db.queries.at(-1).startsWith("SELECT hash"), "the script runs after the lock and the ledger read");
        scriptEnv = env;
        db.ledger.push(hash(SQL["0002_second"]));
        return 0;
      },
    });
    assert.deepEqual(applied, ["0002_second"]);
    assert.equal(scriptEnv.DATABASE_URL, URL);
    for (const name of ["PRODUCTION_DATABASE_URL_UNPOOLED", "DATABASE_URL_DIRECT", "DATABASE_URL_UNPOOLED"]) assert.equal(scriptEnv[name], undefined);
    assert.ok(db.queries.includes("SELECT pg_advisory_lock($1::bigint) 4242000000000000042"));
    assert.equal(db.queries.at(-1), "SELECT pg_advisory_unlock($1::bigint) 4242000000000000042");
    assert.equal(db.ended, 1);
    assert.ok(lines.includes("database host: ep-direct-1.example.neon.tech"));
    assert.ok(!lines.join("\n").includes("pw"), "no credential in the log");
  });

  it("fails on a failed script and still closes the session, which releases the lock", async () => {
    const db = fakeDatabase();
    await assert.rejects(
      migrateLocked({ env: ENV, cwd: checkout(), Client: db.Client, log: () => {}, run: async () => 3 }),
      /npm run db:migrate exited 3/,
    );
    assert.equal(db.ended, 1);
  });

  it("stops the script at once when the session that holds the lock drops", async () => {
    const db = fakeDatabase();
    let signalSeen;
    await assert.rejects(
      migrateLocked({
        env: ENV,
        cwd: checkout(),
        Client: db.Client,
        log: () => {},
        run: async (cwd, script, env, signal) => {
          db.onError(new Error("Connection terminated unexpectedly"));
          signalSeen = signal.aborted;
          return 1;
        },
      }),
      /session that held the lock was lost, so npm run db:migrate was stopped/,
    );
    assert.equal(signalSeen, true);
    assert.equal(db.ended, 1);
  });

  it("treats a clean close of the session as a lost lock", async () => {
    const db = fakeDatabase();
    await assert.rejects(
      migrateLocked({ env: ENV, cwd: checkout(), Client: db.Client, log: () => {}, run: async (cwd, script, env, signal) => (db.onEnd(), signal.aborted ? 1 : 0) }),
      /session that held the lock was lost/,
    );
  });

  it("stops every process of the script's group on abort, and settles only when they have exited", async () => {
    const { dir, pidFile } = hangingCheckout();
    const stop = new AbortController();
    const running = runScript(dir, "db:migrate", { PATH: process.env.PATH, HOME: process.env.HOME }, stop.signal, 3000);
    const grandchild = await pidFrom(pidFile);
    stop.abort();
    assert.equal(await running, 1);
    gone(grandchild);
  });

  it("sends SIGKILL to a process that ignores SIGTERM, after the grace period", async () => {
    const { dir, pidFile } = hangingCheckout({ trap: true });
    const stop = new AbortController();
    const running = runScript(dir, "db:migrate", { PATH: process.env.PATH, HOME: process.env.HOME }, stop.signal, 500);
    const grandchild = await pidFrom(pidFile);
    stop.abort();
    assert.equal(await running, 1);
    gone(grandchild);
  });

  it("does not start the script after an abort", async () => {
    const { dir, pidFile } = hangingCheckout();
    const stop = new AbortController();
    stop.abort();
    assert.equal(await runScript(dir, "db:migrate", { PATH: process.env.PATH }, stop.signal), 1);
    await new Promise((r) => setTimeout(r, 400));
    assert.equal(existsSync(pidFile), false);
  });

  it("refuses to start the script when the session drops before it", async () => {
    const db = fakeDatabase();
    let started = false;
    const query = db.Client.prototype.query;
    db.Client.prototype.query = async function (sql, params) {
      if (sql.startsWith("SELECT to_regclass")) db.onEnd();
      return query.call(this, sql, params);
    };
    await assert.rejects(
      migrateLocked({ env: ENV, cwd: checkout(), Client: db.Client, log: () => {}, run: async () => ((started = true), 0) }),
      /session that held the lock was lost, so npm run db:migrate did not start/,
    );
    assert.equal(started, false);
  });

  it("stops the script's group when the action's own process gets SIGTERM", async () => {
    const { dir, pidFile } = hangingCheckout();
    mkdirSync(join(dir, "node_modules", "pg"), { recursive: true });
    writeFileSync(
      join(dir, "node_modules", "pg", "index.js"),
      `exports.Client = class { on() {} async connect() {} async end() {} async query(sql) { return { rows: sql.includes("to_regclass") ? [{ ledger: null }] : [] }; } };`,
    );
    const action = spawn(process.execPath, [join(HERE, "migrate-locked.mjs")], {
      cwd: dir,
      env: { PATH: process.env.PATH, HOME: process.env.HOME, PRODUCTION_DATABASE_URL_UNPOOLED: URL, LOCK_KEY: "4242000000000000042" },
      stdio: ["ignore", "ignore", "pipe"],
    });
    let stderr = "";
    action.stderr.on("data", (chunk) => (stderr += chunk));
    const grandchild = await pidFrom(pidFile);
    action.kill("SIGTERM");
    const code = await new Promise((r) => action.on("exit", r));
    assert.equal(code, 1, stderr);
    assert.match(stderr, /stopped by a signal, so npm run db:migrate was stopped/);
    gone(grandchild);
  });

  it("refuses the pooler host, a bad URL, a bad lock key or a bad script name before connecting", () => {
    for (const env of [
      { PRODUCTION_DATABASE_URL_UNPOOLED: "postgresql://o:p@ep-x-pooler.example.neon.tech/app" },
      { PRODUCTION_DATABASE_URL_UNPOOLED: "https://example.nz" },
      { PRODUCTION_DATABASE_URL_UNPOOLED: "" },
      { LOCK_KEY: "" },
      { LOCK_KEY: "9223372036854775808" },
      { NPM_SCRIPT: "db:migrate; rm -rf /" },
      { PRODUCTION_DATABASE_URL_UNPOOLED: "postgresql://o:p@ep-direct.example.neon.tech/app?host=ep-direct-pooler.example.neon.tech" },
    ])
      assert.throws(() => parseEnv({ ...ENV, ...env }), (error) => error.exitCode === 2 && !error.message.includes(":p@"));
  });

  it("names a checkout with no installed pg", () => {
    assert.throws(() => loadClient(mkdtempSync(join(tmpdir(), "no-pg-"))), /no installed pg/);
  });

  it("gives the script DATABASE_URL and no other database URL", () => {
    const env = childEnv({ PRODUCTION_DATABASE_URL_UNPOOLED: URL, DATABASE_URL: "x", KEEP: "1" }, URL);
    assert.deepEqual(env, { DATABASE_URL: URL, KEEP: "1" });
  });
});
