// Offline fixtures only: a stub `op` that reads fake Environments from files.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), "with-secrets.sh");
// Built at run time, so that the source holds no literal that a secret scanner reads as a connection string.
const dbUrl = (user, password, rest) => `postgresql://${user}:${password}@${rest}`;
const DB = dbUrl("owner", "pw", "ep-direct.example.neon.tech/app");
const PCT = dbUrl("o", "a%25b", "h.example/db");

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "with-secrets-"));
  writeFileSync(
    join(dir, "op"),
`#!/usr/bin/env bash
[ "$1 $2 $3" = "run --no-masking --environment" ] && [ "$5" = "--" ] || exit 9
mapfile -t vars < "${dir}/$4.env"
shift 5
exec env "\${vars[@]}" "$@"
`,
  );
  chmodSync(join(dir, "op"), 0o755);
  writeFileSync(join(dir, "prev.env"), "VERCEL_PREVIEW_TOKEN=preview-value\n");
  writeFileSync(join(dir, "rel.env"), `VERCEL_PROMOTE_TOKEN=promote-value\nPRODUCTION_DATABASE_URL_UNPOOLED=${DB}\n`);
  writeFileSync(join(dir, "maint.env"), `MAINTENANCE_VALUE=maintenance-value\nRELEASE_SLACK_TOKEN=slack-value\nPCT=${PCT}\nEMPTY=\nodd-name=odd-leak\nWITH_SECRETS_V_X=v-leak\nBASH_ENV=/nonexistent-leak\nBASH_FUNC_printf%%=() { echo hijack-leak; }\nPATH=/nonexistent-leak\n`);
  writeFileSync(
    join(dir, "environments.json"),
    JSON.stringify({ environments: { "full-ci-release": "rel", "full-ci-maintenance": "maint", "full-ci-preview": "prev" } }),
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
      "ci-maintenance:MAINTENANCE_VALUE",
      "--",
      "env",
    ]);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.env.VERCEL_TOKEN, "promote-value");
    assert.equal(result.env.MAINTENANCE_VALUE, "maintenance-value");
    assert.equal(result.env.STEP_VALUE, "kept");
    assert.doesNotMatch(result.stdout, /leak/);
    assert.match(result.env.PATH, /^\//);
    for (const absent of ["VERCEL_PROMOTE_TOKEN", "PRODUCTION_DATABASE_URL_UNPOOLED", "RELEASE_SLACK_TOKEN", "OP_SERVICE_ACCOUNT_TOKEN", "WITH_SECRETS_KEEP"])
      assert.equal(result.env[absent], undefined, absent);
  });

  it("does not take a named value from the step's environment", () => {
    const result = run(["ci-maintenance:RELEASE_SLACK_CHANNEL", "--", "env"], { RELEASE_SLACK_CHANNEL: "from-step" });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /RELEASE_SLACK_CHANNEL is empty or absent in 1Password Environment/);
    assert.doesNotMatch(result.stdout, /from-step/);
  });

  it("keeps the step's own value of a name that 1Password also holds but the step did not ask for", () => {
    const result = run(["ci-release:VERCEL_TOKEN=VERCEL_PROMOTE_TOKEN", "ci-maintenance:MAINTENANCE_VALUE", "--", "env"], {
      PRODUCTION_DATABASE_URL_UNPOOLED: "",
      RELEASE_SLACK_TOKEN: "step-value",
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.env.PRODUCTION_DATABASE_URL_UNPOOLED, "");
    assert.equal(result.env.RELEASE_SLACK_TOKEN, "step-value");
    assert.ok(!result.stdout.includes("ep-direct") && !result.stdout.includes("slack-value"));
  });

  it("takes each value only from its own Environment", () => {
    const result = run(["ci-maintenance:VERCEL_PROMOTE_TOKEN", "ci-release:MAINTENANCE_VALUE", "--", "env"]);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /is empty or absent in 1Password Environment/);
  });

  it("reads a value from the Preview Environment, and from no other", () => {
    const ok = run(["ci-preview:VERCEL_TOKEN=VERCEL_PREVIEW_TOKEN", "--", "env"]);
    assert.equal(ok.status, 0, ok.stderr);
    assert.equal(ok.env.VERCEL_TOKEN, "preview-value");
    assert.equal(run(["ci-preview:VERCEL_PROMOTE_TOKEN", "--", "env"]).status, 1);
  });

  it("refuses an empty value", () => {
    const result = run(["ci-maintenance:EMPTY", "--", "env"]);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /EMPTY is empty or absent in 1Password Environment full-ci-maintenance/);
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

  it("in GitHub Actions, refuses to run without a 1Password token", () => {
    const result = run(["ci-release:VERCEL_TOKEN=VERCEL_PROMOTE_TOKEN", "--", "env"], { OP_SERVICE_ACCOUNT_TOKEN: "", GITHUB_ACTIONS: "true", VERCEL_TOKEN: "from-a-github-secret" });
    assert.equal(result.status, 2);
    assert.match(result.stderr, /must come from 1Password/);
    assert.equal(result.stdout, "");
  });

  it("in GitHub Actions, masks each value and the password of a URL on stderr, not on stdout", () => {
    const result = run(["ci-release:VERCEL_TOKEN=VERCEL_PROMOTE_TOKEN", "ci-release:DB=PRODUCTION_DATABASE_URL_UNPOOLED", "--", "true"], { GITHUB_ACTIONS: "true" });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, "");
    const masks = result.stderr.split("\n").filter((line) => line.startsWith("::add-mask::"));
    assert.deepEqual(masks.sort(), [`::add-mask::${DB}`, "::add-mask::promote-value", "::add-mask::pw"]);
  });

  it("encodes % in a mask line, as the runner decodes it", () => {
    const result = run(["ci-maintenance:PCT", "--", "true"], { GITHUB_ACTIONS: "true" });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(
      result.stderr.split("\n").filter((line) => line.startsWith("::add-mask::")).sort(),
      ["::add-mask::a%2525b", `::add-mask::${dbUrl("o", "a%2525b", "h.example/db")}`],
    );
  });

  it("refuses an unknown Environment suffix and a missing command", () => {
    const unknown = run(["ci-other:X", "--", "env"]);
    assert.equal(unknown.status, 2);
    assert.match(unknown.stderr, /usage:/);
    assert.equal(run(["ci-release:X", "--"]).status, 2);
  });
});
