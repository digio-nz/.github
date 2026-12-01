// Point the Production domain at a READY Production deployment, without a rebuild. README.md owns the contract.
import { setTimeout as delay } from "node:timers/promises";

import {
  DEPLOYMENT_ID,
  ReleaseError,
  requireThat,
  runMain,
  vercelApi,
  vercelConfig,
} from "../release-lib/common.mjs";

const PROMOTE_DEADLINE_MS = 300000;
const POLL_MS = 5000;

const refuse = (condition, message) => new ReleaseError(`[${condition}] ${message}`);

async function productionState(api, config) {
  const { data: project } = await api(`/v9/projects/${config.project}?teamId=${config.team}`);
  const alias = await api(`/v4/aliases/${config.domain}?teamId=${config.team}`, { accept: [404] });
  return {
    target: project?.targets?.production?.id ?? "<absent>",
    alias: alias.data?.deploymentId ?? "<absent>",
  };
}

async function promote(api, config, id, wait, now) {
  const { data: deployment } = await api(`/v13/deployments/${id}?teamId=${config.team}`);
  if (
    deployment?.id !== id ||
    deployment.projectId !== config.project ||
    deployment.target !== "production" ||
    deployment.readyState !== "READY" ||
    !["STAGED", "PROMOTED"].includes(deployment.readySubstate)
  )
    throw refuse(
      "deployment",
      `${id} is not a READY Production deployment of ${config.project}: project '${deployment?.projectId}', target '${deployment?.target}', state '${deployment?.readyState}/${deployment?.readySubstate}'`,
    );
  // A conflict can mean that the deployment is already current; the read-back decides.
  await api(`/v10/projects/${config.project}/promote/${id}?teamId=${config.team}`, {
    method: "POST",
    body: {},
    accept: [409],
  });
  const deadline = now() + PROMOTE_DEADLINE_MS;
  for (;;) {
    const state = await productionState(api, config);
    if (state.target === id && state.alias === id) return;
    if (now() >= deadline)
      throw refuse(
        "promotion",
        `the Production target and ${config.domain} did not name ${id} within 300 s; target ${state.target}, alias ${state.alias}`,
      );
    await wait(POLL_MS);
  }
}

export async function promoteProduction({ api, env, id, wait = delay, now = Date.now }) {
  const config = vercelConfig(env, { domain: true });
  requireThat(DEPLOYMENT_ID.test(id ?? ""), "[input] the deployment must be a Vercel deployment id, dpl_...", 2);
  let failure;
  try {
    await promote(api, config, id, wait, now);
  } catch (error) {
    failure = error;
  }
  // Whatever the outcome, a merge to main must not take the domain.
  await api(`/v9/projects/${config.project}?teamId=${config.team}`, {
    method: "PATCH",
    body: { autoAssignCustomDomains: false },
  });
  const { data: project } = await api(`/v9/projects/${config.project}?teamId=${config.team}`);
  if (project?.autoAssignCustomDomains !== false)
    throw refuse(
      "auto-assign",
      `autoAssignCustomDomains reads '${project?.autoAssignCustomDomains}', so a merge to main would take ${config.domain}`,
    );
  if (failure) throw failure;
  return { id, domain: config.domain };
}

runMain(import.meta.url, "promote-production", async ([id, ...rest]) => {
  requireThat(rest.length === 0, "Usage: promote-production.mjs <dpl_...>", 2);
  const result = await promoteProduction({ api: vercelApi(process.env.VERCEL_TOKEN), env: process.env, id });
  console.log(`[promote-production] ${result.domain} names ${result.id}; autoAssignCustomDomains is false`);
});
