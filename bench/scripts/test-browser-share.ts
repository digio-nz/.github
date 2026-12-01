// The init page of the MCP server: opens the share link of TEST_BROWSER_SHARE_LINK once in each browser context, so that
// Vercel lets that context into one Preview. The context's request client opens the link, so no tab and no request log
// of the MCP server holds it. It adds no header. A message names the Preview host and never the link.
// test-browser-start.sh checks the form of the link.
const opened = new WeakMap<object, Promise<void>>();

// The host that a redirect names, or undefined for an address that is not a URL.
function redirectHost(response): string | undefined {
  const location = response.headers()['location'];
  if (!location) return undefined;
  try {
    const url = new URL(location, 'https://invalid.example');
    return url.searchParams.has('_vercel_share') ? '' : `${url.protocol}//${url.hostname}`;
  } catch {
    return '';
  }
}

const isVercel = (origin: string) => /^https:\/\/(.+\.)?vercel\.com$/.test(origin);

async function open(context, link: URL) {
  const host = link.hostname;
  const fail = `test-browser-share: the share link of ${host} did not open ${host}; the link is wrong, revoked or expired`;
  const get = async (url: string) => {
    try {
      return await context.request.get(url, { maxRedirects: 0, failOnStatusCode: false });
    } catch {
      throw new Error(`test-browser-share: the browser could not reach ${host}`);
    }
  };
  // The link must answer 2xx, or redirect to the Preview itself without the secret.
  const share = await get(link.href);
  const shareStatus = share.status();
  const shareTarget = redirectHost(share);
  const shareOk = shareStatus >= 200 && shareStatus < 300 ? true : shareStatus >= 300 && shareStatus < 400 && shareTarget === `https://${host}`;
  if (!shareOk) throw new Error(fail);
  // The clean address must answer below 400. The app can redirect to its own sign-in, but not to the Vercel login.
  const clean = await get(`https://${host}/`);
  const cleanTarget = redirectHost(clean);
  if (clean.status() >= 400 || cleanTarget === '' || (cleanTarget !== undefined && isVercel(cleanTarget))) throw new Error(fail);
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
    const once = open(context, link);
    opened.set(context, once);
    once.catch(() => opened.delete(context));
  }
  await opened.get(context);
};
