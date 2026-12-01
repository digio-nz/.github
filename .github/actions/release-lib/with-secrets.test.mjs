// Offline fixtures only: a stub `op` that reads fake Environments from files.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), "with-secrets.sh");

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "with-secrets-"));
  writeFileSync(
    join(dir, "op"),
    `#!/usr/bin/env bash
[ "$1 $2" = "run --environment" ] && [ "$4" = "--" ] || exit 9
set -a; . "${dir}/$3.env"; set +a
shift 4
exec "$@"
`,
  );
  chmodSync(join(dir, "op"), 0o755);
  writeFileSync(join(dir, "rel.env"), "VERCEL_PROMOTE_TOKEN=promote-value\nPRODUCTION_DATABASE_URL_UNPOOLED=db-value\n");
  writeFileSync(join(dir, "maint.env"), "VERCEL_AUTOMATION_BYPASS_SECRET=bypass-value\nRELEASE_SLACK_TOKEN=slack-value\nEMPTY=\n");
  writeFileSync(
    join(dir, "environments.json"),
    JSON.stringify({ environments: { "full-ci-release": "rel", "full-ci-maintenance": "maint" } }),
  );
  return dir;
}

function run(args, env = {}) {
  const dir = fixture();
  const result = spawnSync("bash", [SCRIPT, ...args], {
    encoding: "utf8",
    env: {
      PATH: `${dir}:${process.env.PATH}`,
      GITHUB_REPOSITORY: "digio-nz/full",
      ENVIRONMENTS_FILE: join(dir, "environments.json"),
      OP_SERVICE_ACCOUNT_TOKEN: "op-token",
      STEP_VALUE: "kept",
      ...env,
    },
  });
  return { ...result, env: Object.fromEntries(result.stdout.split("\n").filter(Boolean).map((l) => l.split(/=(.*)/s).slice(0, 2))) };
}

describe("with-secrets", () => {
  it("gives the command only the named values, under their names", () => {
    const result = run([
      "ci-release:VERCEL_TOKEN=VERCEL_PROMOTE_TOKEN",
      "ci-maintenance:VERCEL_AUTOMATION_BYPASS_SECRET",
      "--",
      "env",
    ]);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.env.VERCEL_TOKEN, "promote-value");
    assert.equal(result.env.VERCEL_AUTOMATION_BYPASS_SECRET, "bypass-value");
    assert.equal(result.env.STEP_VALUE, "kept");
    for (const absent of ["VERCEL_PROMOTE_TOKEN", "PRODUCTION_DATABASE_URL_UNPOOLED", "RELEASE_SLACK_TOKEN", "OP_SERVICE_ACCOUNT_TOKEN", "WITH_SECRETS_KEEP"])
      assert.equal(result.env[absent], undefined, absent);
  });

  it("does not take a named value from the step's environment", () => {
    const result = run(["ci-maintenance:RELEASE_SLACK_CHANNEL", "--", "env"], { RELEASE_SLACK_CHANNEL: "from-step" });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /RELEASE_SLACK_CHANNEL is empty or absent in 1Password/);
    assert.doesNotMatch(result.stdout, /from-step/);
  });

  it("refuses an empty value", () => {
    const result = run(["ci-maintenance:EMPTY", "--", "env"]);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /EMPTY is empty or absent/);
  });

  it("refuses an Environment that the map does not name", () => {
    const result = run(["ci-release:VERCEL_TOKEN=VERCEL_PROMOTE_TOKEN", "--", "env"], { GITHUB_REPOSITORY: "digio-nz/other" });
    assert.equal(result.status, 2);
    assert.match(result.stderr, /names no Environment other-ci-release/);
  });

  it("without a 1Password token, reads the names from the step and requires each", () => {
    const ok = run(["ci-release:VERCEL_TOKEN=VERCEL_PROMOTE_TOKEN", "--", "env"], { OP_SERVICE_ACCOUNT_TOKEN: "", VERCEL_TOKEN: "local" });
    assert.equal(ok.status, 0, ok.stderr);
    assert.equal(ok.env.VERCEL_TOKEN, "local");
    const missing = run(["ci-release:VERCEL_TOKEN=VERCEL_PROMOTE_TOKEN", "--", "env"], { OP_SERVICE_ACCOUNT_TOKEN: "" });
    assert.equal(missing.status, 2);
    assert.match(missing.stderr, /VERCEL_TOKEN is not set/);
  });

  it("refuses an unknown Environment suffix and a missing command", () => {
    assert.equal(run(["ci-preview:X", "--", "env"]).status, 2);
    assert.equal(run(["ci-release:X", "--"]).status, 2);
  });
});
