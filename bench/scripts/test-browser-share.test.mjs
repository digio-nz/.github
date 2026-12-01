// Runs the share-link init page against a fake Playwright context. No value here is a real link or secret.
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import initPage from "./test-browser-share.ts";

const HOST = "full-git-feature-digio.vercel.app";
const LINK = `https://${HOST}/?_vercel_share=dummy-share-secret`;
const CLEAN = `https://${HOST}/`;

const answer = (status, location) => ({ status: () => status, headers: () => (location ? { location } : {}) });
const LET_IN = { [LINK]: answer(307, CLEAN), [CLEAN]: answer(307, "https://digio.nz/login?returnTo=%2F") };

function fakeContext(answers = LET_IN) {
  const requests = [];
  const context = {
    requests,
    request: {
      async get(url, options) {
        requests.push({ url, options });
        const reply = answers[url];
        if (reply instanceof Error) throw reply;
        return reply;
      },
    },
  };
  return context;
}

const fakePage = (context) => {
  const page = { visits: [], context: () => context, goto: async (url) => page.visits.push(url) };
  return page;
};

async function withLink(link, run) {
  const before = process.env.TEST_BROWSER_SHARE_LINK;
  process.env.TEST_BROWSER_SHARE_LINK = link;
  try {
    await run();
  } finally {
    if (before === undefined) delete process.env.TEST_BROWSER_SHARE_LINK;
    else process.env.TEST_BROWSER_SHARE_LINK = before;
  }
}

describe("share-link init page", () => {
  it("accepts a link that answers 200 or redirects to a relative address, and a Preview that redirects to its own sign-in", () =>
    withLink(LINK, async () => {
      for (const answers of [{ [LINK]: answer(200), [CLEAN]: answer(200) }, { [LINK]: answer(307, "/"), [CLEAN]: answer(307, "/login") }]) {
        const context = fakeContext(answers);
        await initPage({ page: fakePage(context) });
        assert.equal(context.requests.length, 2);
      }
    }));

  it("opens the link once for each context through the request client, and never in a tab", () =>
    withLink(LINK, async () => {
      const context = fakeContext();
      const first = fakePage(context);
      const second = fakePage(context);
      await initPage({ page: first });
      await initPage({ page: second });
      assert.deepEqual(context.requests.map((r) => r.url), [LINK, CLEAN]);
      assert.ok(context.requests.every((r) => r.options.maxRedirects === 0));
      assert.deepEqual([...first.visits, ...second.visits], []);
      const other = fakeContext();
      await initPage({ page: fakePage(other) });
      assert.deepEqual(other.requests.map((r) => r.url), [LINK, CLEAN]);
    }));

  for (const [what, answers] of [
    ["a link that Vercel refuses", { ...LET_IN, [LINK]: answer(401) }],
    ["a link that sends the browser to the Vercel login", { ...LET_IN, [LINK]: answer(307, "https://vercel.com/sso-api?url=x") }],
    ["a Preview that still asks for the Vercel login", { ...LET_IN, [CLEAN]: answer(302, "https://vercel.com/login?next=%2F") }],
    ["a Preview that still refuses", { ...LET_IN, [CLEAN]: answer(403) }],
    ["a failed request", { ...LET_IN, [LINK]: new Error(`net::ERR_FAILED at ${LINK}`) }],
    ["a link that redirects to another host", { ...LET_IN, [LINK]: answer(307, "https://elsewhere.example/") }],
    ["a link that redirects to another port", { ...LET_IN, [LINK]: answer(307, `https://${HOST}:8443/`) }],
    ["a link that redirects to a relative address with the secret", { ...LET_IN, [LINK]: answer(307, "/?_vercel_share=dummy-share-secret") }],
    ["a Preview that redirects to the Vercel login over http", { ...LET_IN, [CLEAN]: answer(302, "http://vercel.com/login") }],
    ["a link that redirects with the secret still in the address", { ...LET_IN, [LINK]: answer(307, LINK) }],
    ["a link with a redirect that is not a URL", { ...LET_IN, [LINK]: answer(307, "http://[::1") }],
    ["a Preview that answers with a server error", { ...LET_IN, [CLEAN]: answer(503) }],
  ])
    it(`fails on ${what}, names only the host, and tries again in a later page`, () =>
      withLink(LINK, async () => {
        const context = fakeContext(answers);
        await assert.rejects(initPage({ page: fakePage(context) }), (error) => error.message.includes(HOST) && !error.message.includes("dummy-share-secret"));
        Object.assign(answers, LET_IN);
        context.requests.length = 0;
        await initPage({ page: fakePage(context) });
        assert.deepEqual(context.requests.map((r) => r.url), [LINK, CLEAN]);
      }));
});
