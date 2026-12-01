// The init page of the MCP server: opens the share link of TEST_BROWSER_SHARE_LINK once in each browser context, so that
// Vercel lets that context into one Preview. The context's request client opens the link, so no tab and no request log
// of the MCP server holds it. It adds no header. A message names the Preview host and never the link.
// test-browser-start.sh checks the form of the link.
const opened = new WeakMap<object, Promise<void>>();

// Vercel Authentication answers a request that it refuses with 401 or 403, or with a redirect to vercel.com.
function refused(response): boolean {
  if ([401, 403].includes(response.status())) return true;
  const location = response.headers()['location'];
  if (!location) return false;
  const host = new URL(location, 'https://invalid.example').hostname;
  return host === 'vercel.com' || host.endsWith('.vercel.com');
}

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
  const share = await get(link.href);
  if (share.status() >= 400 || refused(share)) throw new Error(fail);
  const clean = await get(`https://${host}/`);
  if (refused(clean)) throw new Error(fail);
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
