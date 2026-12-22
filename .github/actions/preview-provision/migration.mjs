import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { promisify } from "node:util";
import { migrateLocked } from "../migrate-locked/migrate-locked.mjs";

const exec = promisify(execFile);

export async function migratePreview(options) {
  const name = `preview-${randomUUID()}`;
  const mount = (source, destination) => `type=bind,src=${source},dst=${destination},readonly`;
  const docker = (args, signal, env = {}) => {
    signal?.throwIfAborted();
    return exec("docker", args, { env: { PATH: process.env.PATH, ...env }, signal, killSignal: "SIGKILL" });
  };
  let removing;
  function remove() {
    return (removing ??= docker(["rm", "--force", name]));
  }

  try {
    await docker(
      [
        "run", "--detach", "--name", name, "--user", "node",
        "--cap-drop=ALL", "--security-opt=no-new-privileges", "--workdir", "/home/node",
        "--mount", mount(join(process.env.RUNNER_TEMP, "candidate.tar"), "/candidate.tar"),
        "--mount", mount(join(process.env.RUNNER_TEMP, "dependencies/migration-deps.tar"), "/deps.tar"),
        "--mount", mount(join(import.meta.dirname, ".."), "/actions"),
        "node:26-bookworm-slim", "sleep", "infinity",
      ],
      options.signal,
    );
    await docker(
      ["exec", name, "sh", "-ec", "mkdir app && cd app && tar -xf /candidate.tar && tar -xf /deps.tar"],
      options.signal,
    );
    return await migrateLocked({
      ...options,
      async run(_cwd, script, env, signal) {
        try {
          const { DATABASE_URL, GITHUB_ACTIONS, FCD_MIGRATION_TARGET } = env;
          await docker(
            [
              "exec", "--workdir", "/home/node/app",
              "--env", "DATABASE_URL", "--env", "GITHUB_ACTIONS", "--env", "FCD_MIGRATION_TARGET",
              name, "node", "/actions/preview-provision/run-migration.mjs", script,
            ],
            signal,
            { DATABASE_URL, GITHUB_ACTIONS, FCD_MIGRATION_TARGET },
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
