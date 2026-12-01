// Runs the share-link init page against a fake Playwright page. No value here is a real link or secret.
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import initPage from "./test-browser-share.ts";

const HOST = "full-git-feature-digio.vercel.app";
const LINK = `https://${HOST}/?_vercel_share=dummy-share-secret`;

function fakePage(context, landing) {
  const visits = [];
  let current = "about:blank";
  return {
    visits,
    context: () => context,
    url: () => current,
    async goto(url) {
      visits.push(url);
      if (landing instanceof Error && url !== "about:blank") throw landing;
      current = url === "about:blank" ? url : landing;
    },
  };
}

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
  it("opens the link once for each browser context and lands on the clean Preview address", () =>
    withLink(LINK, async () => {
      const context = {};
      const first = fakePage(context, `https://${HOST}/`);
      const second = fakePage(context, `https://${HOST}/`);
      await initPage({ page: first });
      await initPage({ page: second });
      assert.deepEqual(first.visits, [LINK]);
      assert.deepEqual(second.visits, []);
      const other = fakePage({}, `https://${HOST}/`);
      await initPage({ page: other });
      assert.deepEqual(other.visits, [LINK]);
    }));

  for (const [what, landing] of [
    ["another host", "https://vercel.com/login?next=%2Fsso-api%3F_vercel_share%3Ddummy-share-secret"],
    ["the Preview with the secret still in the address", LINK],
    ["a failed navigation", new Error(`net::ERR_FAILED at ${LINK}`)],
  ])
    it(`fails on ${what}, names only the host, and tries again in a later page`, () =>
      withLink(LINK, async () => {
        const context = {};
        const page = fakePage(context, landing);
        await assert.rejects(initPage({ page }), (error) => error.message.includes(HOST) && !error.message.includes("dummy-share-secret"));
        if (!(landing instanceof Error)) assert.equal(page.url(), "about:blank");
        const later = fakePage(context, `https://${HOST}/`);
        await initPage({ page: later });
        assert.deepEqual(later.visits, [LINK]);
      }));
});
