// Runs the step of each release action.yml with stub `op` and `node`, and checks what each script would get.
// Offline. It needs python3 with PyYAML, as the discipline gate tests do.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const ACTIONS = join(dirname(fileURLToPath(import.meta.url)), "..");
const SHA = "a".repeat(40);
const RELEASE = { VERCEL_PROMOTE_TOKEN: "promote-value", PRODUCTION_DATABASE_URL_UNPOOLED: "db-value", OTHER_RELEASE: "x" };
const MAINTENANCE = { VERCEL_AUTOMATION_BYPASS_SECRET: "bypass-value", RELEASE_SLACK_TOKEN: "slack-value", RELEASE_SLACK_CHANNEL: "C1" };
const PREVIEW = { VERCEL_PREVIEW_TOKEN: "preview-value", NEON_PREVIEW_API_KEY: "neon-value", TESTBENCH_LINK_WRITER_TOKEN: "writer-value" };
const VALUES = new Set([...Object.values(RELEASE), ...Object.values(MAINTENANCE), ...Object.values(PREVIEW)]);
const OIDC = { ACTIONS_ID_TOKEN_REQUEST_URL: "https://token.actions.example/request", ACTIONS_ID_TOKEN_REQUEST_TOKEN: "request-bearer" };

function readAction(name) {
  const json = execFileSync("python3", ["-c", "import json,sys,yaml; print(json.dumps(yaml.safe_load(open(sys.argv[1]))))", join(ACTIONS, name, "action.yml")]);
  return JSON.parse(json);
}

function workspace() {
  const dir = mkdtempSync(join(tmpdir(), "wiring-"));
  const bin = join(dir, "bin");
  mkdirSync(bin);
  mkdirSync(join(dir, "scripts", "secrets"), { recursive: true });
  mkdirSync(join(dir, "promoted"));
  const envFile = (values) => Object.entries(values).map(([k, v]) => `${k}=${v}`).join("\n");
  writeFileSync(join(dir, "rel.env"), envFile(RELEASE));
  writeFileSync(join(dir, "maint.env"), envFile(MAINTENANCE));
  writeFileSync(join(dir, "prev.env"), envFile(PREVIEW));
  writeFileSync(join(dir, "scripts", "secrets", "environments.json"), JSON.stringify({ environments: { "full-ci-release": "rel", "full-ci-maintenance": "maint", "full-ci-preview": "prev" } }));
  writeFileSync(join(bin, "op"), `#!/usr/bin/env bash\nmapfile -t vars < "${dir}/$4.env"; shift 5; exec env "\${vars[@]}" "$@"\n`);
  writeFileSync(join(bin, "node"), `#!/usr/bin/env bash\nprintf '%s\\n' "$@" > "${dir}/args"; env > "${dir}/env"; pwd > "${dir}/cwd"; echo out=1; echo deployment_url=https://full-abc-digio.vercel.app\n`);
  for (const stub of ["op", "node"]) chmodSync(join(bin, stub), 0o755);
  return dir;
}

function runStep(name, inputs, env = {}) {
  const action = readAction(name);
  const values = { ...Object.fromEntries(Object.entries(action.inputs).map(([k, v]) => [k, v.default ?? ""])), ...inputs };
  const dir = workspace();
  const expand = (text) =>
    String(text)
      .replace(/\$\{\{ inputs\.([\w-]+) \|\| github\.token \}\}/g, (_, key) => values[key] || "github-token")
      .replace(/\$\{\{ inputs\.([\w-]+) \}\}/g, (_, key) => values[key])
      .replace(/\$\{\{ github\.workspace \}\}/g, dir);
  const [step] = action.runs.steps;
  const stepEnv = Object.fromEntries(Object.entries(step.env ?? {}).map(([k, v]) => [k, expand(v)]));
  const result = spawnSync("bash", ["--noprofile", "--norc", "-eo", "pipefail", "-c", step.run], {
    cwd: join(dir, expand(step["working-directory"] ?? ".")),
    encoding: "utf8",
    env: {
      PATH: `${join(dir, "bin")}:/usr/bin:/bin`,
      GITHUB_ACTION_PATH: join(ACTIONS, name),
      GITHUB_REPOSITORY: "digio-nz/full",
      GITHUB_WORKSPACE: dir,
      RUNNER_TEMP: dir,
      GITHUB_OUTPUT: join(dir, "output"),
      OP_SERVICE_ACCOUNT_TOKEN: "op-token",
      ...stepEnv,
      ...env,
    },
  });
  assert.equal(result.status, 0, result.stderr);
  const scriptEnv = Object.fromEntries(readFileSync(join(dir, "env"), "utf8").split("\n").filter(Boolean).map((l) => l.split(/=(.*)/s).slice(0, 2)));
  return {
    args: readFileSync(join(dir, "args"), "utf8").trim().split("\n"),
    env: scriptEnv,
    secrets: Object.keys(scriptEnv).filter((k) => VALUES.has(scriptEnv[k])).sort(),
    cwd: readFileSync(join(dir, "cwd"), "utf8").trim(),
    output: existsSync(join(dir, "output")) ? readFileSync(join(dir, "output"), "utf8") : "",
    dir,
  };
}

const VERCEL = { "vercel-org-id": "team_shared", "vercel-project-id": "prj_full" };

describe("action wiring", () => {
  it("release-proof gets its inputs and only the promote token", () => {
    const run = runStep("release-proof", { ...VERCEL, sha: SHA, "full-suite-workflow": "nightly.yml", "required-jobs": "A\nB" });
    assert.match(run.args[0], /release-proof\.mjs$/);
    assert.deepEqual(run.secrets, ["VERCEL_TOKEN"]);
    assert.equal(run.env.INPUT_SHA, SHA);
    assert.equal(run.env.GITHUB_TOKEN, "github-token");
    assert.equal(run.env.OP_SERVICE_ACCOUNT_TOKEN, undefined);
    assert.match(run.output, /out=1/);
  });

  it("production-build gets the promote token and writes its outputs", () => {
    const run = runStep("production-build", { ...VERCEL, sha: SHA, "production-domain": "full.example.nz" });
    assert.deepEqual(run.args.slice(1), ["apply", SHA]);
    assert.deepEqual(run.secrets, ["VERCEL_TOKEN"]);
    assert.equal(run.env.PRODUCTION_DOMAIN, "full.example.nz");
    assert.match(run.output, /^deployment_host=full-abc-digio\.vercel\.app$/m);
  });

  it("migrate-locked runs in the released checkout with only the Production URL, as MIGRATE_DATABASE_URL", () => {
    const run = runStep("migrate-locked", { "working-directory": "promoted", "lock-key": "4242000000000000042" });
    assert.equal(run.cwd, join(run.dir, "promoted"));
    assert.deepEqual(run.secrets, ["MIGRATE_DATABASE_URL"]);
    assert.equal(run.env.MIGRATE_DATABASE_URL, RELEASE.PRODUCTION_DATABASE_URL_UNPOOLED);
    assert.equal(run.env.LOCK_KEY, "4242000000000000042");
  });

  it("promote-production gets the deployment and the promote token", () => {
    const run = runStep("promote-production", { ...VERCEL, "deployment-id": "dpl_abc", "production-domain": "full.example.nz" });
    assert.equal(run.args[1], "dpl_abc");
    assert.deepEqual(run.secrets, ["VERCEL_TOKEN"]);
  });

  it("deploy-check gives a deployment host the promote token, the audience and the id-token request, and does not read the bypass secret", () => {
    const run = runStep(
      "deploy-check",
      { ...VERCEL, host: "full-abc-digio.vercel.app", "deployment-id": "dpl_abc", "expected-commit": SHA, "oidc-audience": "aud-full", "product-check": "check.sh", attempts: "5" },
      OIDC,
    );
    assert.deepEqual(run.args.slice(1), ["check", "full-abc-digio.vercel.app"]);
    assert.deepEqual(run.secrets, ["VERCEL_TOKEN"]);
    assert.equal(run.env.VERCEL_TOKEN, RELEASE.VERCEL_PROMOTE_TOKEN);
    assert.equal(run.env.OIDC_AUDIENCE, "aud-full");
    assert.equal(run.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN, OIDC.ACTIONS_ID_TOKEN_REQUEST_TOKEN);
    assert.equal(run.env.PRODUCT_CHECK, join(run.dir, "check.sh"));
    assert.equal(run.env.DEPLOYMENT_ID, "dpl_abc");
    assert.equal(run.env.OP_SERVICE_ACCOUNT_TOKEN, undefined);
  });

  it("deploy-check gives a custom domain no secret and no way to mint a token", () => {
    const run = runStep("deploy-check", { ...VERCEL, host: "full.example.nz", "expected-commit": SHA }, { ...OIDC, VERCEL_TOKEN: "promote-value" });
    assert.deepEqual(run.args.slice(1), ["check", "full.example.nz"]);
    assert.deepEqual(run.secrets, []);
    for (const name of ["OP_SERVICE_ACCOUNT_TOKEN", "ACTIONS_ID_TOKEN_REQUEST_TOKEN", "ACTIONS_ID_TOKEN_REQUEST_URL"]) assert.equal(run.env[name], undefined);
  });

  it("preview-share-link gets only the Preview's Vercel token and the writer token from 1Password, and writes its outputs", () => {
    const run = runStep(
      "preview-share-link",
      { ...VERCEL, mode: "mint", "deployment-id": "dpl_prev", "expected-commit": SHA, ttl: "3600", "link-vault": "full-preview-links", "link-item": "bench" },
      { OP_LINK_WRITER_TOKEN: "step-value" },
    );
    assert.match(run.args[0], /share-link\.mjs$/);
    assert.deepEqual(run.args.slice(1), ["mint"]);
    assert.deepEqual(run.secrets, ["OP_LINK_WRITER_TOKEN", "VERCEL_TOKEN"]);
    assert.equal(run.env.VERCEL_TOKEN, PREVIEW.VERCEL_PREVIEW_TOKEN);
    assert.equal(run.env.OP_LINK_WRITER_TOKEN, PREVIEW.TESTBENCH_LINK_WRITER_TOKEN);
    assert.equal(run.env.OP_SERVICE_ACCOUNT_TOKEN, undefined);
    assert.equal(run.env.TTL, "3600");
    assert.equal(run.env.LINK_VAULT, "full-preview-links");
    assert.match(run.output, /out=1/);
  });

  it("slack-report gets only the Slack values", () => {
    const run = runStep("slack-report", { tag: `production-1-${SHA}`, sha: SHA, "github-token": "gh" });
    assert.deepEqual(run.secrets, ["RELEASE_SLACK_CHANNEL", "RELEASE_SLACK_TOKEN"]);
    assert.equal(run.env.RELEASE_TAG, `production-1-${SHA}`);
  });
});
