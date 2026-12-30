import assert from "node:assert/strict";
import { it } from "node:test";
import { authorize, verifyMigration } from "./adoption.mjs";

it("requires the configured requester on trusted main", () => {
  const repo = "digio-nz/he-mobility";
  const env = { GITHUB_REPOSITORY: repo, GITHUB_EVENT_NAME: "workflow_dispatch",
    GITHUB_REF: "refs/heads/main", GITHUB_ACTOR: "a", GITHUB_TRIGGERING_ACTOR: "a",
    GITHUB_ACTOR_ID: "42", REQUESTER_ID: "42", GITHUB_SHA: "a".repeat(40) };
  authorize(env, { repo }, "pr:7");
  for (const key of Object.keys(env)) {
    assert.throws(() => authorize({ ...env, [key]: "" }, { repo }, "pr:7"));
  }
  assert.throws(() => authorize(env, { repo }, "standing-preview"));
});

it("checks both ledgers inside the lock and requires the final proof", async () => {
  const expected = [{ hash: "first", stamp: "1" }, { hash: "second", stamp: "2" }];
  const client = rows => ({ query: async () => ({ rows }) });
  const run = (before, after) => verifyMigration({
    expected, recheck: async () => {},
    migrate: async options => {
      assert.equal(options.env.HEM_MIGRATION_TARGET, "preview");
      await options.beforeMigrate(client(before));
      if (after) await options.afterMigrate(client(after));
    },
  });
  await run(expected.slice(0, 1), expected);
  await assert.rejects(run([], expected), /history/);
  await assert.rejects(run(expected.slice(1), expected), /history/);
  await assert.rejects(run(expected, expected.slice(0, 1)), /history/);
  await assert.rejects(run(expected, null), /proof/);
});
