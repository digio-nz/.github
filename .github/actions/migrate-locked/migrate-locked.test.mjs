// Offline fixtures only: a fake pg client and a fake migration script.
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { childEnv, liveMembers, loadClient, migrateLocked, parseEnv, runScript } from "./migrate-locked.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const URL = "postgresql://owner@ep-direct-1.example.neon.tech/app?sslmode=require";
const ENV = { MIGRATE_DATABASE_URL: URL, LOCK_KEY: "4242000000000000042", PATH: "/usr/bin" };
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

// Waits for a file that a fixture writes, and fails after 10 s, so a regression cannot keep the test process alive.
async function waitFor(file) {
  const deadline = Date.now() + 10000;
  while (!existsSync(file)) {
    if (Date.now() > deadline) throw new Error(`${file} did not appear within 10 s`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

async function pidFrom(pidFile) {
  await waitFor(pidFile);
  return Number(readFileSync(pidFile, "utf8"));
}

const actionEnv = () => ({ PATH: process.env.PATH, HOME: process.env.HOME, MIGRATE_DATABASE_URL: URL, LOCK_KEY: "4242000000000000042" });

// A pg module for a real process of the action. With lockWaits, the lock query waits until the session ends.
// With connectHangs, connect never settles and holds no handle, as pg does after end() during a handshake.
function fakePg(dir, { lockWaits = false, connectHangs = false } = {}) {
  mkdirSync(join(dir, "node_modules", "pg"), { recursive: true });
  writeFileSync(
    join(dir, "node_modules", "pg", "index.js"),
    `const { writeFileSync } = require("node:fs");
exports.Client = class {
  on() {}
  connect() {
    if (!${connectHangs}) return Promise.resolve();
    writeFileSync(${JSON.stringify(join(dir, "connecting"))}, "");
    this.timer = setInterval(() => {}, 1000);
    return new Promise(() => {});
  }
  async end() { clearInterval(this.timer); this.reject?.(new Error("Connection terminated")); }
  query(sql) {
    if (${lockWaits} && sql.includes("pg_advisory_lock")) {
      writeFileSync(${JSON.stringify(join(dir, "waiting"))}, "");
      return new Promise((resolve, reject) => { this.reject = reject; this.timer = setInterval(() => {}, 1000); });
    }
    return Promise.resolve({ rows: sql.includes("to_regclass") ? [{ ledger: null }] : [] });
  }
};`,
  );
}

function startAction(dir) {
  const child = spawn(process.execPath, [join(HERE, "migrate-locked.mjs")], { cwd: dir, env: actionEnv(), stdio: ["ignore", "ignore", "pipe"] });
  let stderr = "";
  child.stderr.on("data", (chunk) => (stderr += chunk));
  return { process: child, stderr: () => stderr, exit: new Promise((r) => child.on("exit", r)) };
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
    for (const name of ["MIGRATE_DATABASE_URL", "DATABASE_URL_DIRECT", "DATABASE_URL_UNPOOLED"]) assert.equal(scriptEnv[name], undefined);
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

  it("stops every process of the script's group on abort, and settles only when they have exited", { timeout: 20000 }, async () => {
    const { dir, pidFile } = hangingCheckout();
    const stop = new AbortController();
    const running = runScript(dir, "db:migrate", { PATH: process.env.PATH, HOME: process.env.HOME }, stop.signal, 3000);
    const grandchild = await pidFrom(pidFile);
    stop.abort();
    assert.equal(await running, 1);
    gone(grandchild);
  });

  it("sends SIGKILL to a process that ignores SIGTERM, after the grace period", { timeout: 20000 }, async () => {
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

  it("stops the script's group when the action's own process gets SIGTERM", { timeout: 20000 }, async () => {
    const { dir, pidFile } = hangingCheckout();
    fakePg(dir);
    const action = startAction(dir);
    const grandchild = await pidFrom(pidFile);
    action.process.kill("SIGTERM");
    assert.equal(await action.exit, 1, action.stderr());
    assert.match(action.stderr(), /stopped by a signal, so npm run db:migrate was stopped/);
    gone(grandchild);
  });

  it("stops a wait for the lock at once on SIGTERM, and starts no script", { timeout: 20000 }, async () => {
    const { dir, pidFile } = hangingCheckout();
    fakePg(dir, { lockWaits: true });
    const action = startAction(dir);
    await waitFor(join(dir, "waiting"));
    action.process.kill("SIGTERM");
    assert.equal(await action.exit, 1, action.stderr());
    assert.match(action.stderr(), /stopped by a signal, so npm run db:migrate did not start/);
    assert.equal(existsSync(pidFile), false);
  });

  it("stops a connect that never settles on SIGTERM, and fails", { timeout: 20000 }, async () => {
    const { dir, pidFile } = hangingCheckout();
    fakePg(dir, { connectHangs: true });
    const action = startAction(dir);
    await waitFor(join(dir, "connecting"));
    action.process.kill("SIGTERM");
    assert.equal(await action.exit, 1, action.stderr());
    assert.match(action.stderr(), /stopped by a signal, so npm run db:migrate did not start/);
    assert.equal(existsSync(pidFile), false);
  });

  it("fails loudly when the process would end before the action finished", { timeout: 20000 }, async () => {
    const { dir } = hangingCheckout();
    fakePg(dir);
    writeFileSync(join(dir, "node_modules", "pg", "index.js"), "exports.Client = class { on() {} connect() { return new Promise(() => {}); } async end() {} };");
    const action = startAction(dir);
    assert.equal(await action.exit, 1, action.stderr());
    assert.match(action.stderr(), /REFUSED the process ended before migrate-locked finished/);
  });

  it("fails when the script exits but leaves a process running, and stops that process", { timeout: 20000 }, async () => {
    const dir = checkout();
    const pidFile = join(dir, "leftover.pid");
    writeFileSync(join(dir, "package.json"), JSON.stringify({ scripts: { "db:migrate": "node leave.mjs" } }));
    writeFileSync(
      join(dir, "leave.mjs"),
      `import { spawn } from "node:child_process"; import { writeFileSync } from "node:fs";
const left = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
left.unref();
writeFileSync(${JSON.stringify(pidFile)}, String(left.pid));`,
    );
    await assert.rejects(runScript(dir, "db:migrate", { PATH: process.env.PATH, HOME: process.env.HOME }, undefined, 500), /left a process running/);
    gone(Number(readFileSync(pidFile, "utf8")));
  });

  it("passes when the only process left in the group is a zombie that nobody reaps", { timeout: 20000 }, async () => {
    // As in a Vercel build: an orphan of the script exits, and its new parent never reaps it.
    // The driver is a child subreaper, so the orphan becomes its child, and node reaps only the children it spawned.
    const dir = checkout();
    writeFileSync(join(dir, "package.json"), JSON.stringify({ scripts: { "db:migrate": "node orphan.mjs" } }));
    writeFileSync(
      join(dir, "orphan.mjs"),
      `import { execFileSync } from "node:child_process"; import { writeFileSync } from "node:fs";
writeFileSync("zombie.pid", execFileSync("sh", ["-c", "true & echo $!"], { encoding: "utf8" }).trim());
setTimeout(() => {}, 300);`,
    );
    writeFileSync(
      join(dir, "driver.mjs"),
      `import { readFileSync } from "node:fs";
import { runScript } from ${JSON.stringify(join(HERE, "migrate-locked.mjs"))};
const code = await runScript(process.cwd(), "db:migrate", { PATH: process.env.PATH, HOME: process.env.HOME }, undefined, 500).catch((error) => error.message);
const stat = readFileSync("/proc/" + readFileSync("zombie.pid", "utf8") + "/stat", "utf8");
console.log(JSON.stringify({ code, state: stat.slice(stat.lastIndexOf(")") + 2).split(" ")[0] }));`,
    );
    const subreaper = "import ctypes, os, sys; assert ctypes.CDLL(None).prctl(36, 1) == 0; os.execv(sys.argv[1], sys.argv[1:])";
    const result = spawnSync("python3", ["-c", subreaper, process.execPath, "driver.mjs"], { cwd: dir, encoding: "utf8", timeout: 15000 });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout.trim().split("\n").at(-1)), { code: 0, state: "Z" });
  });

  it("fails loudly when it cannot read the processes", () => {
    for (const proc of [join(tmpdir(), "no-such-proc"), mkdtempSync(join(tmpdir(), "empty-proc-"))])
      assert.throws(() => liveMembers(1, proc), /cannot read the processes/);
  });

  it("stops the migration when the runner cancels the composite step", { timeout: 20000 }, async () => {
    const { dir, pidFile } = hangingCheckout();
    fakePg(dir);
    const step = JSON.parse(
      execFileSync("python3", ["-c", "import json,sys,yaml; print(json.dumps(yaml.safe_load(open(sys.argv[1]))['runs']['steps'][0]['run']))", join(HERE, "action.yml")]),
    );
    // The runner runs a step as a script file, and signals the bash that runs it.
    writeFileSync(join(dir, "step.sh"), step);
    const runner = spawn("bash", ["--noprofile", "--norc", "-eo", "pipefail", join(dir, "step.sh")], {
      cwd: dir,
      env: { ...actionEnv(), GITHUB_ACTION_PATH: HERE, GITHUB_REPOSITORY: "digio-nz/full" },
      stdio: ["ignore", "ignore", "pipe"],
    });
    let stderr = "";
    runner.stderr.on("data", (chunk) => (stderr += chunk));
    const grandchild = await pidFrom(pidFile);
    runner.kill("SIGINT");
    const code = await new Promise((r) => runner.on("exit", r));
    assert.notEqual(code, 0, stderr);
    assert.match(stderr, /stopped by a signal/);
    gone(grandchild);
  });

  it("refuses the pooler host, a bad URL, a bad lock key or a bad script name before connecting", () => {
    for (const env of [
      { MIGRATE_DATABASE_URL: "postgresql://o@ep-x-pooler.example.neon.tech/app" },
      { MIGRATE_DATABASE_URL: "https://example.nz" },
      { MIGRATE_DATABASE_URL: "" },
      { LOCK_KEY: "" },
      { LOCK_KEY: "9223372036854775808" },
      { NPM_SCRIPT: "db:migrate; rm -rf /" },
      { MIGRATE_DATABASE_URL: "postgresql://o@ep-direct.example.neon.tech/app?host=ep-direct-pooler.example.neon.tech" },
    ])
      assert.throws(() => parseEnv({ ...ENV, ...env }), (error) => error.exitCode === 2 && !error.message.includes(":p@"));
  });

  it("names a checkout with no installed pg", () => {
    assert.throws(() => loadClient(mkdtempSync(join(tmpdir(), "no-pg-"))), /no installed pg/);
  });

  it("gives the script DATABASE_URL and no other database URL", () => {
    const env = childEnv({ MIGRATE_DATABASE_URL: URL, DATABASE_URL: "x", KEEP: "1" }, URL);
    assert.deepEqual(env, { DATABASE_URL: URL, KEEP: "1" });
  });
});

describe("migrate-locked in a Preview build", () => {
  it("takes the Preview URL and refuses a Vercel Production build", () => {
    assert.equal(parseEnv({ ...ENV, VERCEL_ENV: "preview" }).host, "ep-direct-1.example.neon.tech");
    assert.throws(() => parseEnv({ ...ENV, VERCEL_ENV: "production" }), (error) => error.exitCode === 2 && /never migrates/.test(error.message));
  });

  it("runs from the two fetched files alone", () => {
    const fetched = mkdtempSync(join(tmpdir(), "fetched-"));
    for (const file of ["migrate-locked/migrate-locked.mjs", "release-lib/common.mjs"]) {
      mkdirSync(join(fetched, dirname(file)), { recursive: true });
      copyFileSync(join(HERE, "..", file), join(fetched, file));
    }
    const result = spawnSync(process.execPath, [join(fetched, "migrate-locked", "migrate-locked.mjs")], {
      cwd: mkdtempSync(join(tmpdir(), "no-pg-")),
      encoding: "utf8",
      env: { PATH: process.env.PATH, ...ENV, VERCEL_ENV: "preview" },
    });
    assert.equal(result.status, 2, result.stderr);
    assert.match(result.stderr, /no installed pg/);
  });
});

describe("standing rehearsal", () => {
  it("checks evidence on the locked session before starting the migration", async () => {
    const db = fakeDatabase();
    let started = false;
    await assert.rejects(migrateLocked({
      env: ENV, cwd: checkout(), Client: db.Client, log: () => {},
      beforeMigrate: async (client) => {
        assert.equal(client, db.client);
        assert.ok(db.queries.some(sql => sql.startsWith("SELECT pg_advisory_lock")));
        assert.ok(!db.queries.some(sql => sql.startsWith("SELECT pg_advisory_unlock")));
        throw new Error("changed evidence");
      },
      run: async () => { started = true; return 0; },
    }), /changed evidence/);
    assert.equal(started, false);
    assert.equal(db.ended, 1);
  });
});

it("checks the resulting ledger on the same locked connection before success", async () => {
  const db = fakeDatabase();
  let migrated = false;
  await assert.rejects(migrateLocked({
    env: ENV, cwd: checkout(), Client: db.Client, log: () => {},
    run: async () => { migrated = true; return 0; },
    afterMigrate: async (client) => {
      assert.equal(client, db.client);
      assert.equal(migrated, true);
      assert.ok(db.queries.some(sql => sql.startsWith("SELECT pg_advisory_lock")));
      assert.ok(!db.queries.some(sql => sql.startsWith("SELECT pg_advisory_unlock")));
      throw new Error("final ledger mismatch");
    },
  }), /final ledger mismatch/);
  assert.equal(db.ended, 1);
});
