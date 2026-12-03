// Mint or revoke a share link for one Preview deployment of a Gated product, and keep it in the product's link vault.
// It prints no link, secret or token. README.md owns the contract.
import { spawnSync } from "node:child_process";

import { DEPLOYMENT_ID, ReleaseError, SHA, deploymentCommits, githubMask, requireThat, runMain, vercelApi, vercelConfig } from "../release-lib/common.mjs";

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
  const data = await readDeployment(api, config, "no link was made");
  const commits = deploymentCommits(data);
  const differs = [];
  if (data.id !== config.deploymentId) differs.push(`deployment ${data.id ?? "<none>"}, not ${config.deploymentId}`);
  if (data.projectId !== config.project) differs.push(`project ${data.projectId ?? "<none>"}, not ${config.project}`);
  if (data.customEnvironment) differs.push(`custom environment ${data.customEnvironment.id ?? "<set>"}, not preview`);
  if (data.target === "production") differs.push("target production; a share link is for a Preview only");
  else if (data.target !== null && data.target !== undefined && data.target !== "preview") differs.push(`target ${data.target}, not preview`);
  if (commits.length === 0 || commits.some((sha) => sha !== config.expected))
    differs.push(`commit ${commits.join(", ") || "<none>"}, not ${config.expected}`);
  if (data.readyState !== "READY") differs.push(`state ${data.readyState ?? "<none>"}, not READY`);
  if (!PREVIEW_HOST.test(data.url ?? "")) differs.push(`URL ${data.url ?? "<none>"} is not a *.vercel.app host`);
  requireThat(differs.length === 0, `${config.deploymentId} is not the expected Preview: ${differs.join("; ")}; no link was made`);
  return data;
}

async function readDeployment(api, config, outcome) {
  const { status, data } = await api(`/v13/deployments/${config.deploymentId}?teamId=${config.team}&withGitRepoInfo=true`, {
    accept: [400, 403, 404],
  });
  requireThat(status === 200 && data, `the Vercel API names no deployment ${config.deploymentId} (HTTP ${status}); ${outcome}`);
  return data;
}

/**
 * A runner of the 1Password CLI as the link vault's writer. It gives `op` no other credential.
 * `op` reads a template on stdin only from a pipe, and Node gives a child a socket, so input goes through `cat`.
 */
export function opCli(token, env = process.env) {
  return (args, input) => {
    const [command, argv] = input === undefined ? ["op", args] : ["bash", ["-o", "pipefail", "-c", 'cat | "$@"', "op-pipe", "op", ...args]];
    const result = spawnSync(command, argv, {
      input,
      encoding: "utf8",
      env: { PATH: env.PATH, HOME: env.HOME, OP_SERVICE_ACCOUNT_TOKEN: token },
    });
    if (result.error) throw new ReleaseError(`the 1Password CLI could not start: ${result.error.code ?? "unknown"}`, 3);
    return result;
  };
}

/** The exit code and the first line of op's error output, with each given value and any share secret withheld. */
export function opFailure(result, hidden = []) {
  let line = `${result.stderr ?? ""}`.split("\n").map((l) => l.trim()).find(Boolean) ?? "no message";
  for (const value of hidden) if (value) line = line.split(value).join("<withheld>");
  line = line.replace(/_vercel_share=[^\s&"']*/g, "_vercel_share=<withheld>");
  return `op exit ${result.status}: ${line.slice(0, 200)}`;
}

function opJson(op, args, what) {
  const result = op([...args, "--format", "json"]);
  requireThat(result.status === 0, `1Password could not ${what} (${opFailure(result)})`, 3);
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

const isMap = (value) => typeof value === "object" && value !== null && !Array.isArray(value);

const shareLinks = (data) =>
  isMap(data?.protectionBypass) ? Object.entries(data.protectionBypass).filter(([, bypass]) => bypass?.scope === "shareable-link") : [];

/**
 * Reads the one share link out of the PATCH response. The API page documents no 200 body. The fields are those that
 * Vercel's own Terraform provider reads: `protectionBypass`, a map from each secret to its `scope` and `expires`.
 */
async function readMinted(api, { status, data }, config, now, mask) {
  const links = shareLinks(data);
  requireThat(
    links.length === 1,
    `the Vercel API answered HTTP ${status} with ${links.length} share links, not 1; revoke each link of ${config.deploymentId} by hand`,
    3,
  );
  const [[secret, { expires }]] = links;
  requireThat(secret.length > 0, `the Vercel API answered HTTP ${status} with no share link secret`, 3);
  mask(secret);
  if (!(Number.isFinite(expires) && expires > now && expires <= now + config.ttl + CLOCK_SLACK_S))
    throw new ReleaseError(
      `the Vercel API answered HTTP ${status} with a share link that does not expire within the TTL; ${await revokeOrSay(api, config, secret, "the link")}`,
      3,
    );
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

async function revokeOrSay(api, config, secret, what) {
  try {
    await revokeSecret(api, config, secret);
    return `${what} was revoked`;
  } catch (error) {
    return `the revoke failed too, so revoke ${what} of ${config.deploymentId} by hand: ${error.message}`;
  }
}

async function revokeSecret(api, config, secret) {
  const answer = await protectionBypass(api, config, { revoke: { secret, regenerate: false } });
  requireThat(
    isMap(answer.data?.protectionBypass),
    `the Vercel API answered HTTP ${answer.status} to the revoke with no protectionBypass, so the revoke is not proved`,
    3,
  );
  requireThat(
    !Object.hasOwn(answer.data.protectionBypass, secret),
    `the Vercel API answered HTTP ${answer.status} and still lists the link of ${config.deploymentId}`,
    3,
  );
}

export async function mint({ env, api, op, mask = githubMask(env), now = () => Math.floor(Date.now() / 1000), log = console.error }) {
  const config = parseConfig(env, "mint");
  api ??= vercelApi(config.token);
  op ??= opCli(config.writer, env);
  const deployment = await verifyPreview(api, config);
  requireThat(
    itemsNamed(op, config).length === 0,
    `the vault ${config.vault} already holds ${config.item}; revoke that link first, so that one link at a time exists`,
  );
  let answer;
  try {
    answer = await protectionBypass(api, config, { ttl: config.ttl });
  } catch (error) {
    if (/failed with HTTP 4\d\d/.test(error.message)) throw error;
    throw new ReleaseError(`${error.message}; Vercel may have made a link, which works until its TTL ends: find it in the dashboard and revoke it`, 3);
  }
  const { secret, expires } = await readMinted(api, answer, config, now(), mask);
  const link = linkOf(deployment.url, secret);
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
  let failure;
  try {
    const result = op(["item", "create", "--vault", config.vault, "--format", "json", "-"], JSON.stringify(item));
    if (result.status !== 0) failure = opFailure(result, [link, secret]);
  } catch (error) {
    failure = error.message;
  }
  if (failure !== undefined)
    throw new ReleaseError(
      `1Password could not write ${config.item} to ${config.vault} (${failure}); ${await revokeOrSay(api, config, secret, "the link")}`,
      3,
    );
  log(`ok   share link of ${config.deploymentId} (${deployment.url}) is in ${config.vault}/${config.item} until ${expiresAt}`);
  return { previewHost: deployment.url, expiresAt };
}

export async function revoke({ env, api, op, mask = githubMask(env), now = () => Math.floor(Date.now() / 1000), log = console.error }) {
  const config = parseConfig(env, "revoke");
  api ??= vercelApi(config.token);
  op ??= opCli(config.writer, env);
  const items = itemsNamed(op, config);
  requireThat(items.length === 1, `the vault ${config.vault} holds ${items.length} items named ${config.item}, not 1`);
  const item = opJson(op, ["item", "get", items[0].id, "--vault", config.vault, "--reveal"], `read ${config.item}`);
  const field = (label) => (item?.fields ?? []).find((f) => f?.label === label)?.value;
  if (typeof field(LINK_FIELD) === "string") mask(field(LINK_FIELD));
  requireThat(
    field("deployment-id") === config.deploymentId,
    `${config.vault}/${config.item} is the link of ${field("deployment-id") ?? "<none>"}, not ${config.deploymentId}; nothing was revoked`,
  );
  const secret = secretOf(field(LINK_FIELD), config.deploymentId);
  mask(secret);
  const expired = Date.parse(field("expires-at") ?? "") / 1000 + CLOCK_SLACK_S < now();
  if (!expired) await revokeAtVercel(api, config, secret);
  const deleted = op(["item", "delete", items[0].id, "--vault", config.vault]);
  requireThat(deleted.status === 0, `${expired ? "the link has expired" : "the link is revoked"}, but 1Password could not delete ${config.vault}/${config.item} (${opFailure(deleted, [secret])})`, 3);
  log(`ok   share link of ${config.deploymentId} is ${expired ? "expired, so no Vercel call was made," : "revoked"} and ${config.vault}/${config.item} is deleted`);
}

async function revokeAtVercel(api, config, secret) {
  const deployment = await readDeployment(api, config, "nothing was revoked; check the deployment, then delete the item by hand");
  requireThat(deployment.projectId === config.project, `${config.deploymentId} is of project ${deployment.projectId ?? "<none>"}, not ${config.project}; nothing was revoked`);
  await revokeSecret(api, config, secret);
}

runMain(import.meta.url, "preview-share-link", async ([mode, ...rest]) => {
  requireThat(["mint", "revoke"].includes(mode) && rest.length === 0, "Usage: share-link.mjs <mint|revoke>", 2);
  if (mode === "revoke") return revoke({ env: process.env });
  const { previewHost, expiresAt } = await mint({ env: process.env });
  console.log(`preview_host=${previewHost}\nexpires_at=${expiresAt}`);
});
