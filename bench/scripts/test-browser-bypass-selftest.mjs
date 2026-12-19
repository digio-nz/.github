// Checks the init page test-browser-bypass.ts in the image of test-browser: a redirect chain across hosts gives each
// host the secret of its own rule, and no secret to a host with no rule or to an http request.
// Usage, in the image: node test-browser-bypass-selftest.mjs <key.pem> <cert.pem>. The certificate names *.test.
import { readFileSync } from 'node:fs';
import https from 'node:https';
import http from 'node:http';
import { createRequire } from 'node:module';

const [keyFile, certFile] = process.argv.slice(2);
if (!keyFile || !certFile) {
  console.error('FAIL: give the key and the certificate of *.test');
  process.exit(1);
}
const home = process.env.TEST_BROWSER_HOME ?? '/opt/test-browser';
const { chromium } = createRequire(`${home}/`)('playwright');
process.env.TEST_BROWSER_BYPASS = 'a-*-one.test=selftest-secret-a b-*-two.test=selftest-secret-b';
const { default: initPage } = await import(`${home}/test-browser-bypass.ts`);

const seen = [];
const hops = {
  'a-x-one.test:9441/': 'https://b-x-two.test:9442/authorize',
  'b-x-two.test:9442/authorize': 'https://other.test:9443/next',
  'other.test:9443/next': 'https://a-x-one.test:9441/callback',
};
const handler = (req, res) => {
  const at = `${req.headers.host}${req.url}`;
  if (req.url === '/favicon.ico') return res.end();
  seen.push(`${at} ${req.headers['x-vercel-protection-bypass'] ?? 'none'}`);
  if (hops[at]) res.writeHead(302, { location: hops[at] });
  res.end('ok');
};
const tls = { key: readFileSync(keyFile), cert: readFileSync(certFile) };
const servers = [9441, 9442, 9443].map((port) => https.createServer(tls, handler).listen(port));
servers.push(http.createServer(handler).listen(9444));

const browser = await chromium.launch({ args: ['--host-resolver-rules=MAP *.test 127.0.0.1'] });
let failed = false;
try {
  const context = await browser.newContext({ ignoreHTTPSErrors: true });
  const page = await context.newPage();
  await initPage({ page });
  await page.goto('https://a-x-one.test:9441/');
  await page.goto('http://a-x-one.test:9444/plain');
  const want = [
    'a-x-one.test:9441/ selftest-secret-a',
    'b-x-two.test:9442/authorize selftest-secret-b',
    'other.test:9443/next none',
    'a-x-one.test:9441/callback selftest-secret-a',
    'a-x-one.test:9444/plain none',
  ];
  for (const line of want) {
    if (seen.includes(line)) console.log(`ok: ${line}`);
    else {
      console.error(`FAIL: no request ${line}`);
      failed = true;
    }
  }
  if (seen.length !== want.length) {
    console.error(`FAIL: the servers saw ${seen.length} requests, not ${want.length}: ${seen.join('; ')}`);
    failed = true;
  }
} finally {
  await browser.close();
  servers.forEach((s) => s.close());
}
if (failed) process.exit(1);
console.log('test-browser-bypass: ok');
