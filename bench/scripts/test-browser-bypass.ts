// The init page of the MCP server: adds Vercel's protection bypass header to each request for a host of a rule of
// TEST_BROWSER_BYPASS, with the secret of that rule, and to no other request. test-browser-start.sh checks the rules.
// Playwright's route handler sees only the first request of a redirect chain and keeps its headers for each later hop,
// so a redirect would take one project's secret to the next host. Chromium's Fetch domain stops each hop on its own.
export default async ({ page }) => {
  const rules = (process.env.TEST_BROWSER_BYPASS ?? '').split(/[\s,]+/).filter(Boolean).map((rule) => {
    const at = rule.indexOf('=');
    const pattern = rule.slice(0, at).toLowerCase();
    const secret = rule.slice(at + 1);
    if (at < 1 || !secret) throw new Error('test-browser-bypass: a rule of TEST_BROWSER_BYPASS is not <host pattern>=<secret>');
    return { host: new RegExp(`^${pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[a-z0-9-]*')}$`), secret };
  });
  if (rules.length === 0) throw new Error('test-browser-bypass: TEST_BROWSER_BYPASS is empty');
  // The MCP server runs this page for each tab.
  const cdp = await page.context().newCDPSession(page);
  cdp.on('Fetch.requestPaused', ({ requestId, request }) => {
    const { hostname } = new URL(request.url);
    const rule = rules.find((r) => r.host.test(hostname));
    const headers = rule
      ? Object.entries({ ...request.headers, 'x-vercel-protection-bypass': rule.secret }).map(([name, value]) => ({ name, value }))
      : undefined;
    // A request that the page cancels while it waits has nothing left to continue.
    cdp.send('Fetch.continueRequest', { requestId, headers }).catch(() => {});
  });
  await cdp.send('Fetch.enable', { patterns: [{ urlPattern: 'https://*', requestStage: 'Request' }] });
};
