// Offline fixtures only: a fake Vercel API and a fake 1Password vault. No value here is a real link or secret.
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import { githubMask } from "../release-lib/common.mjs";
import { mint, opCli, revoke } from "./share-link.mjs";

const SHA = "c".repeat(40);
const NOW = 1_900_000_000;
const HOST = "full-git-feature-digio.vercel.app";
const SECRET = "dummy-share-secret";
const LINK = `https://${HOST}/?_vercel_share=${SECRET}`;
const ENV = {
  VERCEL_ORG_ID: "team_shared",
  VERCEL_PROJECT_ID: "prj_full",
  DEPLOYMENT_ID: "dpl_prev",
  EXPECTED_COMMIT: SHA,
  TTL: "7200",
  LINK_VAULT: "full-preview-links",
  LINK_ITEM: "bench",
  VERCEL_TOKEN: "vercel-token",
  OP_LINK_WRITER_TOKEN: "writer-token",
};
const PREVIEW = { id: "dpl_prev", projectId: "prj_full", target: null, readyState: "READY", url: HOST, gitSource: { sha: SHA } };

function fakeVercel({ deployment = PREVIEW, minted, revoked } = {}) {
  const calls = [];
  const api = async (path, { method = "GET", body } = {}) => {
    calls.push({ path, method, body });
    if (method === "GET") {
      const data = structuredClone(deployment);
      if (new URLSearchParams(path.split("?")[1]).get("withGitRepoInfo") !== "true") delete data.gitSource;
      return { status: 200, data };
    }
    if (body.ttl !== undefined)
      return minted ?? { status: 200, data: { protectionBypass: { [SECRET]: { scope: "shareable-link", createdAt: NOW * 1000, expires: NOW + body.ttl } } } };
    return revoked ?? { status: 200, data: { protectionBypass: {} } };
  };
  return { api, calls, patches: () => calls.filter((call) => call.method === "PATCH") };
}

function fakeVault({ items = [], create = 0, del = 0 } = {}) {
  const calls = [];
  const op = (args, input) => {
    calls.push({ args, input });
    const [noun, verb] = args;
    if (noun !== "item") return { status: 9, stdout: "", stderr: "" };
    if (verb === "list") return { status: 0, stdout: JSON.stringify(items.map(({ id, title }) => ({ id, title }))) };
    if (verb === "get") return { status: 0, stdout: JSON.stringify(items.find((item) => item.id === args[2])) };
    if (verb === "create") {
      if (create === 0) items.push({ id: "new", ...JSON.parse(input) });
      return { status: create, stdout: "{}" };
    }
    if (verb === "delete") return { status: del, stdout: "" };
    return { status: 9, stdout: "" };
  };
  return { op, calls, items };
}

const stored = (deploymentId = "dpl_prev", link = LINK) => ({
  id: "it1",
  title: "bench",
  fields: [
    { label: "credential", value: link },
    { label: "deployment-id", value: deploymentId },
  ],
});

async function runMint(env = {}, { vercel = fakeVercel(), vault = fakeVault() } = {}) {
  const out = { lines: [], masked: [] };
  const run = mint({ env: { ...ENV, ...env }, api: vercel.api, op: vault.op, now: () => NOW, log: (l) => out.lines.push(l), mask: (v) => out.masked.push(v) });
  return { run, out, vercel, vault };
}

describe("mint", () => {
  it("mints a link with the TTL for the expected Preview, writes it to the vault and prints no secret", async () => {
    const { run, out, vercel, vault } = await runMint();
    assert.deepEqual(await run, { previewHost: HOST, expiresAt: new Date((NOW + 7200) * 1000).toISOString() });
    assert.deepEqual(vercel.patches(), [{ path: "/aliases/dpl_prev/protection-bypass?teamId=team_shared", method: "PATCH", body: { ttl: 7200 } }]);
    const create = vault.calls.find((call) => call.args[1] === "create");
    assert.deepEqual(create.args, ["item", "create", "--vault", "full-preview-links", "--format", "json", "-"]);
    assert.ok(vault.calls.every((call) => !call.args.join(" ").includes(SECRET)));
    const fields = Object.fromEntries(JSON.parse(create.input).fields.map((f) => [f.label, f]));
    assert.equal(fields.credential.value, LINK);
    assert.equal(fields.credential.type, "CONCEALED");
    assert.equal(fields["deployment-id"].value, "dpl_prev");
    assert.deepEqual(out.masked, [SECRET, LINK]);
    assert.ok(!out.lines.join("\n").includes(SECRET));
  });

  for (const [what, deployment, named] of [
    ["a Production deployment", { ...PREVIEW, target: "production" }, /target production; a share link is for a Preview only/],
    ["another project", { ...PREVIEW, projectId: "prj_other" }, /project prj_other, not prj_full/],
    ["another commit", { ...PREVIEW, gitSource: { sha: "d".repeat(40) } }, /commit d{40}, not c{40}/],
    ["a deployment that is not ready", { ...PREVIEW, readyState: "BUILDING" }, /state BUILDING, not READY/],
    ["a custom environment", { ...PREVIEW, target: "staging" }, /target staging, not preview/],
    ["a custom environment with no target", { ...PREVIEW, target: null, customEnvironment: { id: "env_1" } }, /custom environment env_1, not preview/],
  ])
    it(`refuses ${what} and makes no link`, async () => {
      const { run, vercel, vault } = await runMint({}, { vercel: fakeVercel({ deployment }) });
      await assert.rejects(run, (error) => error.exitCode === 1 && named.test(error.message) && /no link was made/.test(error.message));
      assert.deepEqual(vercel.patches(), []);
      assert.deepEqual(vault.calls, []);
    });

  for (const [ttl, named] of [
    [undefined, /TTL is required; without one, Vercel makes a link that never expires/],
    ["0", /TTL must be/],
    ["86401", /TTL must be/],
    ["1.5", /TTL must be/],
  ])
    it(`refuses a TTL of ${ttl ?? "<missing>"} before any call`, async () => {
      const { run, vercel, vault } = await runMint({ TTL: ttl });
      await assert.rejects(run, (error) => error.exitCode === 2 && named.test(error.message));
      assert.deepEqual(vercel.calls, []);
      assert.deepEqual(vault.calls, []);
    });

  it("refuses when the vault already holds the item, so one link at a time exists", async () => {
    const { run, vercel } = await runMint({}, { vault: fakeVault({ items: [stored()] }) });
    await assert.rejects(run, /already holds bench; revoke that link first/);
    assert.deepEqual(vercel.patches(), []);
  });

  for (const [what, minted, named] of [
    ["no protectionBypass", { status: 200, data: {} }, /HTTP 200 with 0 share links, not 1/],
    ["a list in place of a map", { status: 200, data: { protectionBypass: [{ scope: "shareable-link", expires: NOW + 60 }] } }, /with 0 share links/],
    ["two share links", { status: 200, data: { protectionBypass: { a: { scope: "shareable-link", expires: NOW + 60 }, b: { scope: "shareable-link", expires: NOW + 60 } } } }, /with 2 share links/],
  ])
    it(`fails loudly with the HTTP status on a response with ${what}, and writes nothing`, async () => {
      const { run, out, vault } = await runMint({}, { vercel: fakeVercel({ minted }) });
      await assert.rejects(run, (error) => error.exitCode === 3 && named.test(error.message) && !error.message.includes(SECRET));
      assert.ok(!vault.calls.some((call) => call.args[1] === "create"));
      assert.deepEqual(out.masked, []);
    });

  for (const [what, links] of [
    ["no expiry", { [SECRET]: { scope: "shareable-link" } }],
    ["an expiry after the TTL", { [SECRET]: { scope: "shareable-link", expires: NOW + 7200 + 3600 } }],
  ])
    it(`revokes a new link with ${what}, fails with the HTTP status, and writes nothing`, async () => {
      const vercel = fakeVercel({ minted: { status: 200, data: { protectionBypass: links } } });
      const { run, out, vault } = await runMint({}, { vercel });
      await assert.rejects(run, (error) => error.exitCode === 3 && /HTTP 200 .*does not expire within the TTL; the link was revoked/.test(error.message) && !error.message.includes(SECRET));
      assert.deepEqual(vercel.patches().map((call) => call.body), [{ ttl: 7200 }, { revoke: { secret: SECRET, regenerate: false } }]);
      assert.ok(!vault.calls.some((call) => call.args[1] === "create"));
      assert.deepEqual(out.masked, [SECRET]);
    });

  it("asks for a manual revoke when the mint outcome is unknown, and not after a refusal", async () => {
    const vercel = fakeVercel();
    const api = async (path, init = {}) => {
      if (init.method === "PATCH") throw new Error("Vercel PATCH request failed; transport details withheld");
      return vercel.api(path, init);
    };
    const { run, vault } = await runMint({}, { vercel: { ...vercel, api } });
    await assert.rejects(run, (error) => error.exitCode === 3 && /Vercel may have made a link.*revoke it/.test(error.message));
    assert.ok(!vault.calls.some((call) => call.args[1] === "create"));
    const refusing = async (path, init = {}) => {
      if (init.method === "PATCH") throw new Error("Vercel PATCH /aliases/dpl_prev/protection-bypass failed with HTTP 403; response withheld");
      return vercel.api(path, init);
    };
    const refused = await runMint({}, { vercel: { ...vercel, api: refusing } });
    await assert.rejects(refused.run, (error) => /HTTP 403/.test(error.message) && !/may have made a link/.test(error.message));
  });

  it("names op's reason for a failed write, with the link and the secret withheld", async () => {
    const vault = fakeVault();
    const op = (args, input) => {
      if (args[1] !== "create") return vault.op(args, input);
      return { status: 1, stdout: "", stderr: `[ERROR] 2026/12/03 validation failed for ${LINK} (${SECRET})\nsecond line` };
    };
    const { run } = await runMint({}, { vault: { op, calls: vault.calls } });
    await assert.rejects(run, (error) => {
      assert.match(error.message, /could not write bench to full-preview-links \(op exit 1: \[ERROR\] 2026\/12\/03 validation failed for <withheld> \(<withheld>\)\)/);
      assert.ok(!error.message.includes(SECRET));
      assert.ok(!error.message.includes("second line"));
      return true;
    });
  });

  it("revokes the new link when the vault write fails or op cannot start", async () => {
    const broken = fakeVault();
    const op = (args, input) => {
      if (args[1] === "create") throw new Error("the 1Password CLI could not start: ENOENT");
      return broken.op(args, input);
    };
    for (const vault of [fakeVault({ create: 1 }), { op, calls: broken.calls }]) {
      const vercel = fakeVercel();
      const { run } = await runMint({}, { vercel, vault });
      await assert.rejects(run, /could not write bench .*; the link was revoked/);
      assert.deepEqual(vercel.patches().map((call) => call.body), [{ ttl: 7200 }, { revoke: { secret: SECRET, regenerate: false } }]);
    }
  });
});

describe("revoke", () => {
  const runRevoke = (env = {}, { vercel = fakeVercel(), vault = fakeVault({ items: [stored()] }) } = {}) => {
    const masked = [];
    const run = revoke({ env: { ...ENV, TTL: "", EXPECTED_COMMIT: "", ...env }, api: vercel.api, op: vault.op, mask: (v) => masked.push(v), log: () => {} });
    return { run, vercel, vault, masked };
  };

  it("mints and revokes only the requested item in a shared link vault", async () => {
    const env = { LINK_VAULT: "shared-links", LINK_ITEM: "first.bench" };
    const other = { ...stored("dpl_other"), title: "second.bench" };
    const vault = fakeVault({ items: [other] });
    await (await runMint(env, { vault })).run;
    assert.deepEqual(vault.items.map((item) => item.title), ["second.bench", "first.bench"]);
    await runRevoke(env, { vault }).run;
    const reads = vault.calls.filter(({ args }) => args[1] === "get" || args[1] === "delete");
    assert.deepEqual(reads.map(({ args }) => args.slice(1, 5)), [
      ["get", "new", "--vault", "shared-links"],
      ["delete", "new", "--vault", "shared-links"],
    ]);
  });

  it("reads the item, masks it, revokes the link with regenerate false, and deletes the item", async () => {
    const { run, vercel, vault, masked } = runRevoke();
    await run;
    assert.deepEqual(vercel.patches(), [{ path: "/aliases/dpl_prev/protection-bypass?teamId=team_shared", method: "PATCH", body: { revoke: { secret: SECRET, regenerate: false } } }]);
    assert.deepEqual(masked, [LINK, SECRET]);
    assert.deepEqual(vault.calls.map((call) => call.args.slice(0, 2).join(" ")), ["item list", "item get", "item delete"]);
    assert.ok(vault.calls.every((call) => !call.args.join(" ").includes(SECRET)));
  });

  it("deletes the item of an expired link with no Vercel call", async () => {
    const item = stored();
    item.fields.push({ label: "expires-at", value: new Date((NOW - 3600) * 1000).toISOString() });
    const vault = fakeVault({ items: [item] });
    const vercel = fakeVercel();
    await revoke({ env: { ...ENV, TTL: "" }, api: vercel.api, op: vault.op, now: () => NOW, mask: () => {}, log: () => {} });
    assert.deepEqual(vercel.calls, []);
    assert.ok(vault.calls.some((call) => call.args[1] === "delete"));
    const live = stored();
    live.fields.push({ label: "expires-at", value: new Date((NOW + 3600) * 1000).toISOString() });
    const later = fakeVercel();
    await revoke({ env: { ...ENV, TTL: "" }, api: later.api, op: fakeVault({ items: [live] }).op, now: () => NOW, mask: () => {}, log: () => {} });
    assert.equal(later.patches().length, 1);
  });

  it("refuses an item of another deployment and revokes nothing", async () => {
    const { run, vercel } = runRevoke({}, { vault: fakeVault({ items: [stored("dpl_other")] }) });
    await assert.rejects(run, /link of dpl_other, not dpl_prev; nothing was revoked/);
    assert.deepEqual(vercel.calls, []);
  });

  it("refuses a deployment of another project and revokes nothing", async () => {
    const { run, vercel, vault } = runRevoke({}, { vercel: fakeVercel({ deployment: { ...PREVIEW, projectId: "prj_other" } }) });
    await assert.rejects(run, /project prj_other, not prj_full; nothing was revoked/);
    assert.deepEqual(vercel.patches(), []);
    assert.ok(!vault.calls.some((call) => call.args[1] === "delete"));
  });

  it("keeps the item when the revoke is not proved", async () => {
    for (const revoked of [{ status: 200, data: null }, { status: 200, data: { protectionBypass: [] } }, { status: 200, data: { protectionBypass: { [SECRET]: { scope: "shareable-link" } } } }]) {
      const { run, vault } = runRevoke({}, { vercel: fakeVercel({ revoked }) });
      await assert.rejects(run, (error) => error.exitCode === 3 && /HTTP 200/.test(error.message) && !error.message.includes(SECRET));
      assert.ok(!vault.calls.some((call) => call.args[1] === "delete"));
    }
  });

  it("refuses when the vault holds no item, or two", async () => {
    await assert.rejects(runRevoke({}, { vault: fakeVault() }).run, /holds 0 items named bench, not 1/);
    await assert.rejects(runRevoke({}, { vault: fakeVault({ items: [stored(), { ...stored(), id: "it2" }] }) }).run, /holds 2 items/);
  });
});

describe("1Password CLI", () => {
  it("gives op the writer token and no other credential, and the template on stdin", () => {
    const dir = mkdtempSync(join(tmpdir(), "share-link-"));
    writeFileSync(join(dir, "op"), '#!/bin/sh\nenv | sort\necho "args=$*"\n[ -p /dev/stdin ] && echo "stdin-kind=fifo"\necho "stdin=$(cat)"\n');
    chmodSync(join(dir, "op"), 0o755);
    const op = opCli("writer-token", { PATH: `${dir}:/usr/bin:/bin`, HOME: dir, VERCEL_TOKEN: "vercel-token", OP_SERVICE_ACCOUNT_TOKEN: "preview-reader" });
    const { status, stdout } = op(["item", "create", "-"], "template");
    assert.equal(status, 0);
    assert.match(stdout, /^OP_SERVICE_ACCOUNT_TOKEN=writer-token$/m);
    assert.match(stdout, /^args=item create -$/m);
    assert.match(stdout, /^stdin=template$/m);
    assert.match(stdout, /^stdin-kind=fifo$/m);
    assert.doesNotMatch(stdout, /vercel-token|preview-reader/);
  });

  it("round-trips a template through a pipe, keeps op's exit code, and calls op directly with no input", () => {
    const dir = mkdtempSync(join(tmpdir(), "share-link-"));
    writeFileSync(join(dir, "op"), '#!/bin/sh\n[ -p /dev/stdin ] && kind=fifo || kind=other\nbody="$(cat)"\necho "kind=$kind body=$body args=$*"\nexit ${OP_EXIT:-0}\n');
    chmodSync(join(dir, "op"), 0o755);
    const env = { PATH: `${dir}:/usr/bin:/bin`, HOME: dir };
    const template = JSON.stringify({ title: "bench", category: "API_CREDENTIAL", fields: [{ id: "credential", type: "CONCEALED", value: "dummy" }] });
    const piped = opCli("writer-token", env)(["item", "create", "-"], template);
    assert.equal(piped.status, 0);
    assert.equal(piped.stdout.trim(), `kind=fifo body=${template} args=item create -`);
    assert.doesNotMatch(piped.stdout.split("args=")[1], /dummy/);
    writeFileSync(join(dir, "op"), '#!/bin/sh\nexit 7\n');
    assert.equal(opCli("writer-token", env)(["item", "create", "-"], template).status, 7);
    writeFileSync(join(dir, "op"), '#!/bin/sh\n[ -p /dev/stdin ] && echo piped || echo direct\n');
    assert.equal(opCli("writer-token", env)(["item", "list"]).stdout.trim(), "direct");
  });
});

describe("log mask", () => {
  it("encodes the characters that the runner decodes, and masks only in GitHub Actions", () => {
    const lines = [];
    githubMask({ GITHUB_ACTIONS: "true" }, (line) => lines.push(line))("a%25b\nc");
    githubMask({}, (line) => lines.push(line))("x");
    githubMask({ GITHUB_ACTIONS: "true" }, (line) => lines.push(line))("");
    assert.deepEqual(lines, ["::add-mask::a%2525b%0Ac\n"]);
  });
});
