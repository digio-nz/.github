import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { promisify } from "node:util";
import { ReleaseError } from "../release-lib/common.mjs";
import { migrateLocked } from "../migrate-locked/migrate-locked.mjs";

const exec = promisify(execFile);

export async function migratePreview(options) {
  const name = `preview-${randomUUID()}`;
  const mount = (source, destination) => `type=bind,src=${source},dst=${destination},readonly`;
  const docker = (args, signal, env = {}) => {
    signal?.throwIfAborted();
    return exec("docker", args, { env: { PATH: process.env.PATH, ...env }, signal, killSignal: "SIGKILL" })
      .catch(error => {
        if (args[0] === "rm") throw error;
        if (signal?.aborted) {
          const reason = options.signal?.aborted ? "Preview migration cancelled" : "Preview migration lost its lock";
          throw Object.assign(new ReleaseError(reason), { name: "AbortError" });
        }
        const step = args[0] === "run" ? "start" : args.includes("node") ? "migrate" : "unpack";
        const status = Number.isInteger(error.code) ? " with exit status " + error.code : "";
        throw Object.assign(new ReleaseError("Preview migration container failed at " + step + status), { code: error.code });
      });
  };
  options.signal?.throwIfAborted();
  let started = false;
  let removalAttempted = false;
  async function remove() {
    if (removalAttempted) return;
    removalAttempted = true;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        await docker(["rm", "--force", name]);
        return;
      } catch (error) {
        if (!started && /no such container/i.test(error.stderr ?? "")) return;
      }
    }
    console.error(`::error::Could not remove migration container ${name}. Check it before retrying.`);
    if (started) throw new ReleaseError("Migration container removal failed");
  }

  try {
    await docker(
      [
        "run", "--detach", "--name", name, "--user", "node",
        "--cap-drop=ALL", "--security-opt=no-new-privileges", "--workdir", "/home/node",
        "--mount", mount(join(process.env.RUNNER_TEMP, "candidate.tar"), "/candidate.tar"),
        "--mount", mount(join(process.env.RUNNER_TEMP, "dependencies/migration-deps.tar"), "/deps.tar"),
        "--mount", mount(join(import.meta.dirname, ".."), "/actions"),
        "node:26-bookworm-slim@sha256:91800df00693b328158b9ed5ed77eb28d63afdba500fed37789eed57dc17e214", "sleep", "infinity",
      ],
      options.signal,
    );
    started = true;
    await docker(
      ["exec", name, "sh", "-ec", "mkdir app && cd app && tar -xf /candidate.tar && tar -xf /deps.tar"],
      options.signal,
    );
    return await migrateLocked({
      ...options,
      env: { ...options.env, NPM_SCRIPT: "db:migrate" },
      async run(_cwd, _script, env, signal) {
        try {
          const child = { DATABASE_URL: env.DATABASE_URL, GITHUB_ACTIONS: env.GITHUB_ACTIONS };
          if (env.FCD_MIGRATION_TARGET === "preview") child.FCD_MIGRATION_TARGET = "preview";
          if (env.HEM_MIGRATION_TARGET === "preview") child.HEM_MIGRATION_TARGET = "preview";
          await docker(
            [
              "exec", "--workdir", "/home/node/app",
              ...Object.keys(child).flatMap((key) => ["--env", key]),
              name, "node", "/actions/preview-provision/run-migration.mjs",
            ],
            signal,
            child,
          );
          return 0;
        } finally {
          // Stopping the Docker client alone leaves the migration running without its lock.
          await remove();
        }
      },
    });
  } finally {
    await remove();
  }
}
