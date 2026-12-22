// Migrate a database from a product checkout, under a session advisory lock.
// It uses the checkout's own `pg` and migration script. README.md owns the contract.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { ReleaseError, requireThat, runMain } from "../release-lib/common.mjs";

const BIGINT = /^-?\d{1,19}$/;
const SCRIPT = /^[\w:.-]+$/;
// The migration script reads DATABASE_URL; another URL variable could override it.
const OTHER_URLS = ["MIGRATE_DATABASE_URL", "DATABASE_URL_UNPOOLED", "DATABASE_URL_DIRECT"];

export function parseEnv(env) {
  requireThat(env.VERCEL_ENV !== "production", "a Vercel Production build never migrates; the release workflow does", 2);
  const config = {
    url: env.MIGRATE_DATABASE_URL ?? "",
    lockKey: env.LOCK_KEY ?? "",
    script: env.NPM_SCRIPT || "db:migrate",
    folder: env.MIGRATIONS_FOLDER || "drizzle",
  };
  let parsed;
  try {
    parsed = new URL(config.url);
  } catch {
    throw new ReleaseError("MIGRATE_DATABASE_URL must be a postgres:// URL", 2);
  }
  requireThat(["postgres:", "postgresql:"].includes(parsed.protocol), "MIGRATE_DATABASE_URL must be a postgres:// URL", 2);
  // pg connects to a host or hostaddr query parameter in place of the URL's host.
  requireThat(
    !parsed.searchParams.has("host") && !parsed.searchParams.has("hostaddr"),
    "MIGRATE_DATABASE_URL must not name its host in a query parameter",
    2,
  );
  config.host = parsed.hostname;
  // A transaction-mode pooler does not hold a session between statements, so the lock would not hold.
  requireThat(
    !config.host.includes("-pooler"),
    `MIGRATE_DATABASE_URL names the pooler host ${config.host}; a session lock needs the direct host`,
    2,
  );
  requireThat(
    BIGINT.test(config.lockKey) && BigInt(config.lockKey) <= 2n ** 63n - 1n && BigInt(config.lockKey) >= -(2n ** 63n),
    "LOCK_KEY must be the product's advisory lock key, a 64-bit integer",
    2,
  );
  requireThat(SCRIPT.test(config.script), "NPM_SCRIPT must be an npm script name", 2);
  return config;
}

// The tag of each migration by its ledger hash: the SHA-256 of its SQL file, as drizzle-orm records it.
export function migrationTags(cwd, folder) {
  const journal = JSON.parse(readFileSync(join(cwd, folder, "meta", "_journal.json"), "utf8"));
  return new Map(
    journal.entries.map(({ tag }) => [
      createHash("sha256").update(readFileSync(join(cwd, folder, `${tag}.sql`), "utf8")).digest("hex"),
      tag,
    ]),
  );
}

async function appliedHashes(client) {
  const exists = await client.query("SELECT to_regclass('drizzle.__drizzle_migrations') AS ledger");
  if (exists.rows[0].ledger === null) return [];
  const rows = await client.query("SELECT hash FROM drizzle.__drizzle_migrations ORDER BY created_at");
  return rows.rows.map((row) => row.hash);
}

export function childEnv(env, url) {
  const child = { ...env, DATABASE_URL: url };
  for (const name of OTHER_URLS) delete child[name];
  return child;
}

// The processes of a group that still run. A zombie has exited, but stays in its group until its parent reaps it,
// and a PID 1 that does not reap, as in a Vercel build container, never does. kill(-pgid, 0) counts zombies, so /proc is read.
export function liveMembers(pgid, proc = "/proc") {
  let entries;
  try {
    entries = readdirSync(proc);
  } catch {
    entries = [];
  }
  requireThat(entries.includes(String(process.pid)), `cannot read the processes in ${proc}, so it is not known whether group ${pgid} has stopped`);
  const live = [];
  for (const name of entries.filter((entry) => /^\d+$/.test(entry))) {
    let stat;
    try {
      stat = readFileSync(join(proc, name, "stat"), "utf8");
    } catch (error) {
      if (error.code === "ENOENT" || error.code === "ESRCH") continue;
      throw new ReleaseError(`cannot read ${proc}/${name}/stat, so it is not known whether group ${pgid} has stopped`);
    }
    const [state, , pgrp] = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    if (Number(pgrp) === pgid && state !== "Z" && state !== "X") live.push(Number(name));
  }
  return live;
}

const groupAlive = (pid) => liveMembers(pid).length > 0;

// The script runs in its own process group, so that no process of it keeps migrating without the lock.
// An abort sends SIGTERM to the group, then SIGKILL after graceMs, inside the runner's 7.5 s before its own SIGTERM. The promise settles only when the group is gone,
// and fails loudly if any process outlives the SIGKILL.
export function runScript(cwd, script, env, signal, graceMs = 5000, stdio = "inherit") {
  if (signal?.aborted) return Promise.resolve(1);
  return new Promise((done, fail) => {
    const child = spawn("npm", ["run", script], { cwd, stdio, env, detached: true });
    let killTimer;
    const kill = (sig) => {
      try {
        process.kill(-child.pid, sig);
      } catch {}
    };
    const stopGroup = () => {
      kill("SIGTERM");
      killTimer ??= setTimeout(() => kill("SIGKILL"), graceMs);
    };
    signal?.addEventListener("abort", stopGroup, { once: true });
    const settle = (finish) => {
      clearTimeout(killTimer);
      signal?.removeEventListener("abort", stopGroup);
      finish();
    };
    child.on("error", (error) => settle(() => fail(error)));
    child.on("exit", async (code, exitSignal) => {
      try {
        const deadline = Date.now() + 2 * graceMs;
        // A process that npm leaves behind would run after the lock is released, so it is stopped, and the step fails.
        const leftover = !signal?.aborted && groupAlive(child.pid);
        if (groupAlive(child.pid)) stopGroup();
        while (groupAlive(child.pid)) {
          if (Date.now() >= deadline)
            return settle(() =>
              fail(new ReleaseError(`a process of npm run ${script} (group ${child.pid}) is still alive after SIGKILL; stop it before any release`)),
            );
          await delay(100);
        }
        if (leftover)
          return settle(() =>
            fail(new ReleaseError(`npm run ${script} exited but left a process running; it was stopped, and the migration failed`)),
          );
        settle(() => done(signal?.aborted ? 1 : (code ?? (exitSignal ? 1 : 0))));
      } catch (error) {
        settle(() => fail(error));
      }
    });
  });
}

export async function migrateLocked({ env, cwd, Client, run = runScript, log = console.log, signal, beforeMigrate, afterMigrate }) {
  const config = parseEnv(env);
  requireThat(existsSync(join(cwd, config.folder, "meta", "_journal.json")), `${config.folder}/meta/_journal.json is not in ${cwd}`, 2);
  const tags = migrationTags(cwd, config.folder);
  const client = new Client({ connectionString: config.url, keepAlive: true, keepAliveInitialDelayMillis: 10000 });
  // A dropped or closed session releases the lock, and a signal to this process stops the run.
  // Either stops the script at once, and the release stops.
  let stopped;
  let closing = false;
  let started = false;
  let ending;
  // pg's end() can wait for a connection that never completes, so the wait has a limit.
  const endClient = () =>
    (ending ??= Promise.race([
      client.end().catch(() => {}),
      new Promise((r) =>
        setTimeout(() => {
          client.connection?.stream?.destroy?.();
          r();
        }, 5000).unref(),
      ),
    ]));
  const stop = new AbortController();
  const notStarted = () =>
    new ReleaseError(`${stopped}, so npm run ${config.script} did not start`);
  // Each wait before the script settles when a stop comes, even a pg connect that never settles.
  const halted = new Promise((_, reject) => stop.signal.addEventListener("abort", () => reject(notStarted()), { once: true }));
  halted.catch(() => {});
  const onStop = (reason) => {
    if (closing) return;
    stopped ??= reason;
    stop.abort();
    // Before the script starts, the session ends at once, so the server drops a waiting lock request.
    if (!started) {
      client.connection?.stream?.destroy?.();
      endClient();
    }
  };
  client.on?.("error", () => onStop("the database session that held the lock was lost"));
  client.on?.("end", () => onStop("the database session that held the lock was lost"));
  if (signal?.aborted) onStop("the run was stopped by a signal");
  signal?.addEventListener("abort", () => onStop("the run was stopped by a signal"), { once: true });
  try {
    let before;
    try {
      if (stopped) throw notStarted();
      await Promise.race([
        (async () => {
          await client.connect();
          log(`database host: ${config.host}`);
          log(`waiting for advisory lock ${config.lockKey}`);
          await client.query("SELECT pg_advisory_lock($1::bigint)", [config.lockKey]);
          log(`lock held; running npm run ${config.script}`);
          before = new Set(await appliedHashes(client));
          if (beforeMigrate) await beforeMigrate(client);
        })(),
        halted,
      ]);
    } catch (error) {
      if (stopped) throw notStarted();
      throw error;
    }
    if (stopped) throw notStarted();
    started = true;
    const code = await run(cwd, config.script, childEnv(env, config.url), stop.signal);
    requireThat(!stopped, `${stopped}, so npm run ${config.script} was stopped`);
    requireThat(code === 0, `npm run ${config.script} exited ${code}`);
    if (afterMigrate) await afterMigrate(client);
    requireThat(!stopped, "Lost the migration lock during verification");
    const applied = (await appliedHashes(client)).filter((hash) => !before.has(hash));
    if (applied.length === 0) log("nothing to apply");
    for (const hash of applied) log(`applied ${tags.get(hash) ?? hash}`);
    await client.query("SELECT pg_advisory_unlock($1::bigint)", [config.lockKey]);
    log("lock released");
    return applied.map((hash) => tags.get(hash) ?? hash);
  } finally {
    closing = true;
    await endClient();
  }
}

export function loadClient(cwd) {
  try {
    return createRequire(join(resolve(cwd), "package.json"))("pg").Client;
  } catch {
    throw new ReleaseError(`the checkout in ${cwd} has no installed pg; install its dependencies first`, 2);
  }
}

runMain(import.meta.url, "migrate-locked", async (argv) => {
  requireThat(argv.length === 0, "Usage: migrate-locked.mjs, from the product checkout", 2);
  const cwd = process.cwd();
  // The script's process group does not get this process's signals, so they stop it through the abort.
  const interrupted = new AbortController();
  for (const name of ["SIGINT", "SIGTERM"]) process.on(name, () => interrupted.abort());
  await migrateLocked({
    env: process.env,
    cwd,
    Client: loadClient(cwd),
    log: (line) => console.log(`[migrate-locked] ${line}`),
    signal: interrupted.signal,
  });
});
