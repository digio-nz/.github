// Offline fixtures only: fake GitHub and Slack APIs, no network and no credential.
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { slackApi, slackReport } from "./slack-report.mjs";

const SHA = "a".repeat(40);
const TAG = `production-77-${SHA}`;
const ENV = { GITHUB_REPOSITORY: "digio-nz/full", RELEASE_TAG: TAG, RELEASE_SHA: SHA };
const RELEASE = { draft: false, html_url: `https://github.com/digio-nz/full/releases/tag/${TAG}`, published_at: "2026-12-01T00:00:00Z" };

function fakes({ release = RELEASE, history = [[]], postError } = {}) {
  const posts = [];
  const github = async (path, { accept = [] } = {}) => {
    assert.equal(path, `/repos/digio-nz/full/releases/tags/${TAG}`);
    return release ? { status: 200, data: release } : (assert.deepEqual(accept, [404]), { status: 404, data: null });
  };
  let page = 0;
  const slack = async (method, params) => {
    if (method === "conversations.history") {
      assert.equal(params.channel, "C123");
      const messages = history[page] ?? [];
      page += 1;
      return { ok: true, messages, response_metadata: { next_cursor: page < history.length ? `c${page}` : "" } };
    }
    if (postError) throw new Error(postError);
    posts.push(params);
    return { ok: true };
  };
  return { github, slack, posts };
}

const report = (world, env = {}, values = { token: "xoxb", channel: "C123" }) => {
  const api = fakes(world);
  return { api, result: slackReport({ github: api.github, slack: api.slack, env: { ...ENV, ...env }, ...values }) };
};

const mine = { metadata: { event_type: "digio_release", event_payload: { identity: `digio-nz/full:${TAG}` } } };

describe("slack report", () => {
  it("posts the published release once, with the commit, the summary and its identity", async () => {
    const { api, result } = report({}, { SUMMARY: "3 changes\n1 unfinished" });
    assert.deepEqual(await result, { posted: true, url: RELEASE.html_url });
    assert.equal(api.posts.length, 1);
    assert.equal(api.posts[0].text, `Production release: ${RELEASE.html_url}\nPromoted SHA: ${SHA}\n3 changes\n1 unfinished`);
    assert.deepEqual(api.posts[0].metadata, mine.metadata);
  });

  it("does not post again when a page of the channel already holds the report", async () => {
    const { api, result } = report({ history: [[{ text: "other" }], [mine]] });
    assert.deepEqual(await result, { posted: false, url: RELEASE.html_url });
    assert.equal(api.posts.length, 0);
  });

  it("takes the headline of a rollback", async () => {
    const { api, result } = report({}, { HEADLINE: "Rollback" });
    await result;
    assert.match(api.posts[0].text, /^Rollback: /);
  });

  it("refuses when no published release has the tag", async () => {
    await assert.rejects(report({ release: null }).result, /no published release/);
    await assert.rejects(report({ release: { ...RELEASE, draft: true } }).result, /no published release/);
  });

  it("names the published release when a Slack value is missing or the post fails", async () => {
    await assert.rejects(report({}, {}, { token: "xoxb", channel: "" }).result, (e) => e.exitCode === 2 && e.message.includes(RELEASE.html_url));
    await assert.rejects(report({ postError: "channel_not_found" }).result, new RegExp(`not told of ${RELEASE.html_url}.*promoted: channel_not_found`));
  });

  it("refuses a malformed tag or commit before any request", async () => {
    await assert.rejects(report({}, { RELEASE_TAG: "../x" }).result, (e) => e.exitCode === 2);
    await assert.rejects(report({}, { RELEASE_SHA: "main" }).result, (e) => e.exitCode === 2);
  });

  it("reads history with GET and posts with POST, and fails on a Slack error", async () => {
    const calls = [];
    const api = slackApi("xoxb", async (url, init) => {
      calls.push(`${init.method} ${url.split("?")[0]}`);
      return new Response(JSON.stringify(url.includes("history") ? { ok: true, messages: [] } : { ok: false, error: "not_in_channel" }));
    });
    await api("conversations.history", { channel: "C1" });
    await assert.rejects(api("chat.postMessage", { channel: "C1" }), /not_in_channel/);
    assert.deepEqual(calls, ["GET https://slack.com/api/conversations.history", "POST https://slack.com/api/chat.postMessage"]);
  });
});
