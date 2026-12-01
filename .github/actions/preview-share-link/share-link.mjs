// Mint or revoke a share link for one Preview deployment of a Gated product, and keep it in the product's link vault.
// It prints no link, secret or token. README.md owns the contract.
import { spawnSync } from "node:child_process";

import { DEPLOYMENT_ID, ReleaseError, SHA, deploymentCommits, requireThat, runMain, vercelApi, vercelConfig } from "../release-lib/common.mjs";

const PREVIEW_HOST = /^[a-z0-9-]+\.vercel\.app$/;
const NAME = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,99}$/;
const MAX_TTL = 86400;
const MIN_TTL = 60;
const CLOCK_SLACK_S = 300;
const LINK_FIELD = "credential";

export function parseConfig(env, mode) {
  const config = {
    ...vercelConfig(env),
    deploymentId: env.DEPLOYMENT_ID ?? "",
    expected: env.EXPECTED_COMMIT ?? "",
    ttl: env.TTL ?? "",
    vault: env.LINK_VAULT ?? "",
    item: env.LINK_ITEM ?? "",
    token: env.VERCEL_TOKEN ?? "",
    writer: env.OP_LINK_WRITER_TOKEN ?? "",
  };
  requireThat(DEPLOYMENT_ID.test(config.deploymentId), "DEPLOYMENT_ID must be the Preview deployment, dpl_...", 2);
  requireThat(NAME.test(config.vault), "LINK_VAULT must name the product's link vault", 2);
  requireThat(NAME.test(config.item), "LINK_ITEM must name the item of the link", 2);
  requireThat(Boolean(config.token), "VERCEL_TOKEN must hold a Vercel token of the product's project", 2);
  requireThat(Boolean(config.writer), "OP_LINK_WRITER_TOKEN must hold the token of the link vault's writer service account", 2);
  if (mode === "mint") {
    requireThat(SHA.test(config.expected), "EXPECTED_COMMIT must be the 40-character commit of the Preview", 2);
    requireThat(config.ttl !== "", "TTL is required; without one, Vercel makes a link that never expires", 2);
    config.ttl = Number(config.ttl);
    requireThat(
      Number.isInteger(config.ttl) && config.ttl >= MIN_TTL && config.ttl <= MAX_TTL,
      `TTL must be a whole number of seconds from ${MIN_TTL} to ${MAX_TTL}`,
      2,
    );
  }
  return config;
}

/** The deployment, after a check that it is a ready Preview of the project at the expected commit. A refusal names each field that differs. */
export async function verifyPreview(api, config) {
  const { status, data } = await api(`/v13/deployments/${config.deploymentId}?teamId=${config.team}`, { accept: [400, 403, 404] });
  requireThat(status === 200 && data, `the Vercel API names no deployment ${config.deploymentId} (HTTP ${status}); no link was made`);
  const commits = deploymentCommits(data);
  const differs = [];
  if (data.id !== config.deploymentId) differs.push(`deployment ${data.id ?? "<none>"}, not ${config.deploymentId}`);
  if (data.projectId !== config.project) differs.push(`project ${data.projectId ?? "<none>"}, not ${config.project}`);
  if (data.target === "production") differs.push("target production; a share link is for a Preview only");
  else if (data.target !== null && data.target !== undefined && data.target !== "preview") differs.push(`target ${data.target}, not preview`);
  if (commits.length === 0 || commits.some((sha) => sha !== config.expected))
    differs.push(`commit ${commits.join(", ") || "<none>"}, not ${config.expected}`);
  if (data.readyState !== "READY") differs.push(`state ${data.readyState ?? "<none>"}, not READY`);
  if (!PREVIEW_HOST.test(data.url ?? "")) differs.push(`URL ${data.url ?? "<none>"} is not a *.vercel.app host`);
  requireThat(differs.length === 0, `${config.deploymentId} is not the expected Preview: ${differs.join("; ")}; no link was made`);
  return data;
}

/** A runner of the 1Password CLI as the link vault's writer. It gives `op` no other credential. */
export function opCli(token, env = process.env) {
  return (args, input) => {
    const result = spawnSync("op", args, {
      input,
      encoding: "utf8",
      env: { PATH: env.PATH, HOME: env.HOME, OP_SERVICE_ACCOUNT_TOKEN: token },
    });
    if (result.error) throw new ReleaseError(`the 1Password CLI could not start: ${result.error.code ?? "unknown"}`, 3);
    return result;
  };
}

function opJson(op, args, what) {
  const result = op([...args, "--format", "json"]);
  requireThat(result.status === 0, `1Password could not ${what} (op exit ${result.status}); output withheld`, 3);
  try {
    return JSON.parse(result.stdout);
  } catch {
    throw new ReleaseError(`1Password returned invalid JSON when it tried to ${what}`, 3);
  }
}

function itemsNamed(op, config) {
  const items = opJson(op, ["item", "list", "--vault", config.vault], `list the vault ${config.vault}`);
  requireThat(Array.isArray(items), `1Password did not list the vault ${config.vault}`, 3);
  return items.filter((item) => item?.title === config.item);
}

async function protectionBypass(api, config, body) {
  return api(`/aliases/${config.deploymentId}/protection-bypass?teamId=${config.team}`, { method: "PATCH", body });
}

const shareLinks = (data) =>
  Object.entries(data?.protectionBypass ?? {}).filter(([, bypass]) => bypass?.scope === "shareable-link");

/**
 * Reads the one share link out of the PATCH response. The API page documents no 200 body. The fields are those that
 * Vercel's own Terraform provider reads: `protectionBypass`, a map from each secret to its `scope` and `expires`.
 */
export function readMinted({ status, data }, config, now) {
  const links = shareLinks(data);
  requireThat(
    links.length === 1,
    `the Vercel API answered HTTP ${status} with ${links.length} share links, not 1; revoke each link of ${config.deploymentId} by hand`,
    3,
  );
  const [[secret, { expires }]] = links;
  requireThat(
    Number.isFinite(expires) && expires > now && expires <= now + config.ttl + CLOCK_SLACK_S,
    `the Vercel API answered HTTP ${status} with a share link that does not expire within the TTL; revoke the link of ${config.deploymentId} by hand`,
    3,
  );
  requireThat(typeof secret === "string" && secret.length > 0, `the Vercel API answered HTTP ${status} with no share link secret`, 3);
  return { secret, expires };
}

function linkOf(host, secret) {
  return `https://${host}/?_vercel_share=${encodeURIComponent(secret)}`;
}

function secretOf(link, deploymentId) {
  let url;
  try {
    url = new URL(link);
  } catch {
    url = undefined;
  }
  const secret = url?.searchParams.get("_vercel_share");
  requireThat(
    url?.protocol === "https:" && PREVIEW_HOST.test(url.hostname) && Boolean(secret),
    `the vault item of ${deploymentId} holds no share link`,
  );
  return secret;
}

async function revokeSecret(api, config, secret) {
  const answer = await protectionBypass(api, config, { revoke: { secret, regenerate: false } });
  requireThat(
    typeof answer.data?.protectionBypass === "object" && answer.data.protectionBypass !== null,
    `the Vercel API answered HTTP ${answer.status} to the revoke with no protectionBypass, so the revoke is not proved`,
    3,
  );
  requireThat(
    !Object.hasOwn(answer.data.protectionBypass, secret),
    `the Vercel API answered HTTP ${answer.status} and still lists the link of ${config.deploymentId}`,
    3,
  );
}

const githubMask = (env) => (value) => {
  if (env.GITHUB_ACTIONS === "true") process.stderr.write(`::add-mask::${value}\n`);
};

export async function mint({ env, api, op, mask = githubMask(env), now = () => Math.floor(Date.now() / 1000), log = console.error }) {
  const config = parseConfig(env, "mint");
  api ??= vercelApi(config.token);
  op ??= opCli(config.writer, env);
  const deployment = await verifyPreview(api, config);
  requireThat(
    itemsNamed(op, config).length === 0,
    `the vault ${config.vault} already holds ${config.item}; revoke that link first, so that one link at a time exists`,
  );
  const answer = await protectionBypass(api, config, { ttl: config.ttl });
  const { secret, expires } = readMinted(answer, config, now());
  const link = linkOf(deployment.url, secret);
  mask(secret);
  mask(link);
  const expiresAt = new Date(expires * 1000).toISOString();
  const item = {
    title: config.item,
    category: "API_CREDENTIAL",
    fields: [
      { id: LINK_FIELD, type: "CONCEALED", label: LINK_FIELD, value: link },
      { id: "deployment-id", type: "STRING", label: "deployment-id", value: config.deploymentId },
      { id: "expires-at", type: "STRING", label: "expires-at", value: expiresAt },
    ],
  };
  const created = op(["item", "create", "--vault", config.vault, "--format", "json", "-"], JSON.stringify(item));
  if (created.status !== 0) {
    let revoked = "the link was revoked";
    try {
      await revokeSecret(api, config, secret);
    } catch (error) {
      revoked = `the revoke failed too, so the link works until ${expiresAt}: ${error.message}`;
    }
    throw new ReleaseError(`1Password could not write ${config.item} to ${config.vault} (op exit ${created.status}); ${revoked}`, 3);
  }
  log(`ok   share link of ${config.deploymentId} (${deployment.url}) is in ${config.vault}/${config.item} until ${expiresAt}`);
  return { previewHost: deployment.url, expiresAt };
}

export async function revoke({ env, api, op, log = console.error }) {
  const config = parseConfig(env, "revoke");
  api ??= vercelApi(config.token);
  op ??= opCli(config.writer, env);
  const items = itemsNamed(op, config);
  requireThat(items.length === 1, `the vault ${config.vault} holds ${items.length} items named ${config.item}, not 1`);
  const item = opJson(op, ["item", "get", items[0].id, "--vault", config.vault, "--reveal"], `read ${config.item}`);
  const field = (label) => (item?.fields ?? []).find((f) => f?.label === label)?.value;
  requireThat(
    field("deployment-id") === config.deploymentId,
    `${config.vault}/${config.item} is the link of ${field("deployment-id") ?? "<none>"}, not ${config.deploymentId}; nothing was revoked`,
  );
  await revokeSecret(api, config, secretOf(field(LINK_FIELD), config.deploymentId));
  const deleted = op(["item", "delete", items[0].id, "--vault", config.vault]);
  requireThat(deleted.status === 0, `the link is revoked, but 1Password could not delete ${config.vault}/${config.item} (op exit ${deleted.status})`, 3);
  log(`ok   share link of ${config.deploymentId} is revoked and ${config.vault}/${config.item} is deleted`);
}

runMain(import.meta.url, "preview-share-link", async ([mode, ...rest]) => {
  requireThat(["mint", "revoke"].includes(mode) && rest.length === 0, "Usage: share-link.mjs <mint|revoke>", 2);
  if (mode === "revoke") return revoke({ env: process.env });
  const { previewHost, expiresAt } = await mint({ env: process.env });
  console.log(`preview_host=${previewHost}\nexpires_at=${expiresAt}`);
});
