// Offline fixtures only: a fake Vercel API, no network and no credential.
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { jsonClient } from "../release-lib/common.mjs";
import { promoteProduction } from "./promote-production.mjs";

const ENV = { VERCEL_ORG_ID: "team_shared", VERCEL_PROJECT_ID: "prj_full", PRODUCTION_DOMAIN: "full.example.nz" };
const ID = "dpl_new";

function fakeVercel(world = {}) {
  const calls = [];
  const state = {
    deployment: { id: ID, projectId: "prj_full", target: "production", readyState: "READY", readySubstate: "STAGED" },
    target: "dpl_old",
    alias: "dpl_old",
    autoAssign: true,
    promoteStatus: 201,
    movesAfterPolls: 1,
    ...world,
  };
  let polls = 0;
  const api = async (path, { method = "GET", body, accept = [] } = {}) => {
    calls.push(`${method} ${path.split("?")[0]}`);
    const route = path.split("?")[0];
    if (route === `/v13/deployments/${ID}`) return { status: 200, data: state.deployment };
    if (route === `/v10/projects/prj_full/promote/${ID}`) {
      if (state.promoteStatus >= 400 && !accept.includes(state.promoteStatus)) throw Object.assign(new Error("HTTP"), { exitCode: 3 });
      return { status: state.promoteStatus, data: null };
    }
    if (route === "/v9/projects/prj_full" && method === "PATCH") {
      state.autoAssign = state.patchSticks === false ? true : body.autoAssignCustomDomains;
      return { status: 200, data: {} };
    }
    if (route === "/v9/projects/prj_full") {
      if (state.promoteStatus !== 409 && polls++ >= state.movesAfterPolls && state.movesAfterPolls >= 0) {
        state.target = ID;
        state.alias = ID;
      }
      return { status: 200, data: { targets: { production: { id: state.target } }, autoAssignCustomDomains: state.autoAssign } };
    }
    if (route === "/v4/aliases/full.example.nz") {
      assert.deepEqual(accept, [404]);
      return state.alias === null ? { status: 404, data: null } : { status: 200, data: { deploymentId: state.alias } };
    }
    throw new Error(`unexpected ${method} ${path}`);
  };
  return { api, calls, state };
}

let clock = 0;
const run = (vercel, id = ID) =>
  promoteProduction({ api: vercel.api, env: ENV, id, wait: async (ms) => (clock += ms), now: () => clock });

describe("promote production", () => {
  it("promotes, waits for the target and the alias, and sets the domain switch back to false", async () => {
    const vercel = fakeVercel();
    assert.deepEqual(await run(vercel), { id: ID, domain: "full.example.nz" });
    assert.equal(vercel.state.autoAssign, false);
    assert.ok(vercel.calls.includes(`POST /v10/projects/prj_full/promote/${ID}`));
    assert.equal(vercel.calls.at(-2), "PATCH /v9/projects/prj_full");
  });

  it("waits through a missing alias, as on a first promotion", async () => {
    const vercel = fakeVercel({ alias: null, movesAfterPolls: 2 });
    await run(vercel);
    assert.equal(vercel.state.alias, ID);
  });

  it("accepts a conflict only when the read-back shows the deployment current", async () => {
    await run(fakeVercel({ promoteStatus: 409, target: ID, alias: ID }));
    clock = 0;
    const stale = fakeVercel({ promoteStatus: 409 });
    await assert.rejects(run(stale), /\[promotion\] .*within 300 s; target dpl_old, alias dpl_old/);
    assert.equal(stale.state.autoAssign, false);
  });

  it("refuses a deployment of another project, a Preview, a failed build or a rolling release, and writes nothing", async () => {
    for (const change of [{ projectId: "prj_other" }, { target: null }, { readyState: "ERROR" }, { readySubstate: "ROLLING" }]) {
      const vercel = fakeVercel();
      vercel.state.deployment = { ...vercel.state.deployment, ...change };
      await assert.rejects(run(vercel), /\[deployment\]/);
      assert.ok(!vercel.calls.some((c) => c.startsWith("POST") || c.startsWith("PATCH")));
    }
  });

  it("promotes a READY deployment that reports no substate, as production-build reuses it", async () => {
    const vercel = fakeVercel();
    delete vercel.state.deployment.readySubstate;
    await run(vercel);
  });

  it("names the promotion failure and the domain-switch failure together", async () => {
    clock = 0;
    await assert.rejects(run(fakeVercel({ promoteStatus: 409, patchSticks: false })), /\[promotion\].*; also \[auto-assign\]/);
  });

  it("fails on a refused promotion that is not a conflict, and still sets the domain switch back to false", async () => {
    const vercel = fakeVercel({ promoteStatus: 500 });
    await assert.rejects(run(vercel), (error) => error.exitCode === 3);
    assert.equal(vercel.state.target, "dpl_old");
    assert.equal(vercel.state.autoAssign, false);
  });

  it("fails loudly when the domain switch does not read back false, after a successful move", async () => {
    await assert.rejects(run(fakeVercel({ patchSticks: false })), /\[auto-assign\] .*full.example.nz/);
  });

  it("refuses a malformed deployment id before any request", async () => {
    const vercel = fakeVercel();
    await assert.rejects(run(vercel, "https://x.vercel.app"), (error) => error.exitCode === 2);
    assert.deepEqual(vercel.calls, []);
  });

  it("withholds the body of a failed API response", async () => {
    const api = jsonClient("https://api.example", "Vercel", {}, async () => new Response("secret-ish body", { status: 403 }));
    await assert.rejects(api("/v9/projects/x?teamId=t"), (error) => error.exitCode === 3 && !/secret-ish/.test(error.message));
  });
});
