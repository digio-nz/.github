// The init page of the MCP server: opens the share link of TEST_BROWSER_SHARE_LINK once in each browser context, so that
// Vercel lets that context into one Preview. It adds no header. A message names the Preview host and never the link.
// test-browser-start.sh checks the form of the link.
const opened = new WeakMap<object, Promise<void>>();

async function open(page, link: URL) {
  const host = link.hostname;
  const refused = `test-browser-share: the share link of ${host} did not land on ${host} without its secret; the link is wrong, revoked or expired`;
  try {
    await page.goto(link.href, { waitUntil: 'domcontentloaded' });
  } catch {
    throw new Error(`test-browser-share: the browser could not open the share link of ${host}`);
  }
  const landed = new URL(page.url());
  if (landed.hostname !== host || landed.searchParams.has('_vercel_share')) {
    await page.goto('about:blank').catch(() => undefined);
    throw new Error(refused);
  }
}

export default async ({ page }) => {
  let link: URL;
  try {
    link = new URL(process.env.TEST_BROWSER_SHARE_LINK ?? '');
  } catch {
    throw new Error('test-browser-share: TEST_BROWSER_SHARE_LINK is not a URL');
  }
  const context = page.context();
  if (!opened.has(context)) {
    const once = open(page, link);
    opened.set(context, once);
    once.catch(() => opened.delete(context));
  }
  await opened.get(context);
};
