// Migrate the Production database from the released commit's checkout, under a session advisory lock.
// It uses the checkout's own `pg` and migration script. README.md owns the contract.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { ReleaseError, requireThat, runMain } from "../release-lib/common.mjs";

const BIGINT = /^-?\d{1,19}$/;
const SCRIPT = /^[\w:.-]+$/;
// The migration script reads DATABASE_URL; another URL variable could override it.
const OTHER_URLS = ["PRODUCTION_DATABASE_URL_UNPOOLED", "DATABASE_URL_UNPOOLED", "DATABASE_URL_DIRECT"];

export function parseEnv(env) {
  const config = {
    url: env.PRODUCTION_DATABASE_URL_UNPOOLED ?? "",
    lockKey: env.LOCK_KEY ?? "",
    script: env.NPM_SCRIPT || "db:migrate",
    folder: env.MIGRATIONS_FOLDER || "drizzle",
  };
  let parsed;
  try {
    parsed = new URL(config.url);
  } catch {
    throw new ReleaseError("PRODUCTION_DATABASE_URL_UNPOOLED must be a postgres:// URL", 2);
  }
  requireThat(["postgres:", "postgresql:"].includes(parsed.protocol), "PRODUCTION_DATABASE_URL_UNPOOLED must be a postgres:// URL", 2);
  config.host = parsed.hostname;
  // A transaction-mode pooler does not hold a session between statements, so the lock would not hold.
  requireThat(
    !config.host.includes("-pooler"),
    `PRODUCTION_DATABASE_URL_UNPOOLED names the pooler host ${config.host}; a session lock needs the direct host`,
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

const groupAlive = (pid) => {
  try {
    process.kill(-pid, 0);
    return true;
  } catch {
    return false;
  }
};

// The script runs in its own process group. An abort signals the whole group, so no child keeps migrating
// without the lock, and the promise settles only when every process of the group has exited.
export function runScript(cwd, script, env, signal, graceMs = 10000) {
  return new Promise((done, fail) => {
    const child = spawn("npm", ["run", script], { cwd, stdio: "inherit", env, detached: true });
    let exitCode;
    const kill = (sig) => {
      try {
        process.kill(-child.pid, sig);
      } catch {}
    };
    const settleWhenGone = async () => {
      const deadline = Date.now() + graceMs;
      while (groupAlive(child.pid)) {
        if (Date.now() >= deadline) kill("SIGKILL");
        await delay(100);
      }
      done(signal?.aborted ? 1 : exitCode);
    };
    const onAbort = () => kill("SIGTERM");
    signal?.addEventListener("abort", onAbort, { once: true });
    child.on("error", fail);
    child.on("exit", (code, exitSignal) => {
      signal?.removeEventListener("abort", onAbort);
      exitCode = code ?? (exitSignal ? 1 : 0);
      if (signal?.aborted) kill("SIGTERM");
      settleWhenGone();
    });
  });
}

export async function migrateLocked({ env, cwd, Client, run = runScript, log = console.log }) {
  const config = parseEnv(env);
  requireThat(existsSync(join(cwd, config.folder, "meta", "_journal.json")), `${config.folder}/meta/_journal.json is not in ${cwd}`, 2);
  const tags = migrationTags(cwd, config.folder);
  const client = new Client({ connectionString: config.url, keepAlive: true });
  // A dropped or closed session releases the lock, so the script stops at once and the release stops.
  let lost;
  let closing = false;
  const stop = new AbortController();
  const onLost = (error) => {
    if (closing) return;
    lost = error ?? new Error("the session closed");
    stop.abort();
  };
  client.on?.("error", onLost);
  client.on?.("end", () => onLost());
  await client.connect();
  try {
    log(`database host: ${config.host}`);
    log(`waiting for advisory lock ${config.lockKey}`);
    await client.query("SELECT pg_advisory_lock($1::bigint)", [config.lockKey]);
    log(`lock held; running npm run ${config.script}`);
    const before = new Set(await appliedHashes(client));
    const code = await run(cwd, config.script, childEnv(env, config.url), stop.signal);
    requireThat(!lost, `the database session that held the lock was lost, so npm run ${config.script} was stopped; the deployment is not promoted`);
    requireThat(code === 0, `npm run ${config.script} exited ${code}; the deployment is not promoted`);
    const applied = (await appliedHashes(client)).filter((hash) => !before.has(hash));
    if (applied.length === 0) log("nothing to apply");
    for (const hash of applied) log(`applied ${tags.get(hash) ?? hash}`);
    await client.query("SELECT pg_advisory_unlock($1::bigint)", [config.lockKey]);
    log("lock released");
    return applied.map((hash) => tags.get(hash) ?? hash);
  } finally {
    closing = true;
    await client.end().catch(() => {});
  }
}

export function loadClient(cwd) {
  try {
    return createRequire(join(resolve(cwd), "package.json"))("pg").Client;
  } catch {
    throw new ReleaseError(`the checkout in ${cwd} has no installed pg; install the released commit's dependencies first`, 2);
  }
}

runMain(import.meta.url, "migrate-locked", async (argv) => {
  requireThat(argv.length === 0, "Usage: migrate-locked.mjs, from the released commit's checkout", 2);
  const cwd = process.cwd();
  await migrateLocked({
    env: process.env,
    cwd,
    Client: loadClient(cwd),
    log: (line) => console.log(`[migrate-locked] ${line}`),
  });
});
