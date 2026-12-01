// Tell the release channel of a published Production release, once. README.md owns the contract.
import { ReleaseError, SHA, githubApi, jsonClient, repository, requireThat, runMain } from "../release-lib/common.mjs";

const EVENT = "digio_release";
const TAG = /^[A-Za-z0-9][\w.-]*$/;

export function parseEnv(env) {
  const config = {
    repo: repository(env),
    tag: env.RELEASE_TAG ?? "",
    sha: env.RELEASE_SHA ?? "",
    headline: env.HEADLINE || "Production release",
    summary: (env.SUMMARY ?? "").trim(),
  };
  requireThat(TAG.test(config.tag), "RELEASE_TAG must name the published release's tag", 2);
  requireThat(SHA.test(config.sha), "RELEASE_SHA must be the promoted commit, 40 hex characters", 2);
  return config;
}

export function slackApi(token, fetchImpl) {
  const call = jsonClient("https://slack.com/api", "Slack", { Authorization: `Bearer ${token}` }, fetchImpl);
  return async (method, params) => {
    const { data } = method.startsWith("conversations.")
      ? await call(`/${method}?${new URLSearchParams(params)}`)
      : await call(`/${method}`, { method: "POST", body: params });
    requireThat(data?.ok === true, `Slack ${method} answered '${data?.error ?? "no ok"}'`, 3);
    return data;
  };
}

export async function slackReport({ github, slack, env, token, channel }) {
  const config = parseEnv(env);
  const { status, data: release } = await github(`/repos/${config.repo}/releases/tags/${config.tag}`, { accept: [404] });
  requireThat(status === 200 && release?.draft === false, `no published release ${config.tag} to report`);
  requireThat(!Number.isNaN(Date.parse(release.published_at || release.created_at)), `release ${config.tag} reports no publication time`, 3);
  const where = `${release.html_url}; production stays promoted`;
  requireThat(Boolean(token && channel), `RELEASE_SLACK_TOKEN and RELEASE_SLACK_CHANNEL must both be set, so Slack was not told of ${where}`, 2);
  const identity = `${config.repo}:${config.tag}`;
  try {
    let cursor = "";
    do {
      const history = await slack("conversations.history", {
        channel,
        oldest: String(Math.floor(Date.parse(release.published_at || release.created_at) / 1000) - 60),
        limit: "100",
        include_all_metadata: "true",
        ...(cursor ? { cursor } : {}),
      });
      if (history.messages?.some((m) => m.metadata?.event_type === EVENT && m.metadata.event_payload?.identity === identity))
        return { posted: false, url: release.html_url };
      cursor = history.response_metadata?.next_cursor ?? "";
    } while (cursor);
    await slack("chat.postMessage", {
      channel,
      text: [`${config.headline}: ${release.html_url}`, `Promoted SHA: ${config.sha}`, config.summary].filter(Boolean).join("\n"),
      metadata: { event_type: EVENT, event_payload: { identity } },
      unfurl_links: false,
    });
  } catch (error) {
    throw new ReleaseError(`Slack was not told of ${where}: ${error.message}`, error.exitCode ?? 1);
  }
  return { posted: true, url: release.html_url };
}

runMain(import.meta.url, "slack-report", async (argv) => {
  requireThat(argv.length === 0, "Usage: slack-report.mjs, configured by its environment", 2);
  const token = process.env.RELEASE_SLACK_TOKEN ?? "";
  const result = await slackReport({
    github: githubApi(process.env.GITHUB_TOKEN),
    slack: slackApi(token),
    env: process.env,
    token,
    channel: process.env.RELEASE_SLACK_CHANNEL ?? "",
  });
  console.log(`[slack-report] ${result.posted ? "Slack told of" : "Slack already knew of"} ${result.url}`);
});
