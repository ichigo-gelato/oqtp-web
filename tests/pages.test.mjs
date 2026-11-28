import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { resolve, extname } from 'node:path';
import { chromium, webkit } from 'playwright';

test('Pages subpath: WASM, source/license links, scoped cache, and offline restart', { timeout: 90_000 }, async () => {
  let server, browser, context;
  try {
    const root = resolve('web');
    const base = '/oqtp-web/';
    const types = { '.html': 'text/html', '.js': 'text/javascript', '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.wasm': 'application/wasm', '.css': 'text/css', '.svg': 'image/svg+xml', '.txt': 'text/plain', '.md': 'text/plain' };
    // Match Pages: a repository subpath, static files, and no custom HTTP headers.
    if (!process.env.PAGES_URL) {
      server = createServer(async (req, res) => {
        try {
          const pathname = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);
          if (!pathname.startsWith(base)) { res.writeHead(404).end(); return; }
          const path = resolve(root, pathname.slice(base.length) || 'index.html');
          if (!path.startsWith(`${root}/`)) { res.writeHead(403).end(); return; }
          const content = await readFile(path);
          res.writeHead(200, { 'Content-Type': types[extname(path)] || 'application/octet-stream' }); res.end(content);
        } catch { res.writeHead(404).end(); }
      });
      await new Promise(r => server.listen(0, '127.0.0.1', r));
    }
    const url = process.env.PAGES_URL || `http://127.0.0.1:${server.address().port}${base}`;
    const engine = process.env.BROWSER_ENGINE === 'webkit' ? webkit : chromium;
    browser = await engine.launch({ headless: true, ...(process.env.BROWSER_CHANNEL ? { channel: process.env.BROWSER_CHANNEL } : {}) });
    context = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true });
    const page = await context.newPage(); const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    await page.goto(url);
    await page.waitForFunction(() => document.querySelector('#runtime').textContent.includes('ready'));
    assert.equal(await page.evaluate(() => isSecureContext && !!navigator.mediaDevices?.getUserMedia), true);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    assert.equal(await page.locator('#security-mode').inputValue(), 'clear');
    // iPhone may expose no usable element Fullscreen API: CSS expansion must work independently.
    await page.evaluate(() => Object.defineProperty(document, 'fullscreenEnabled', { configurable: true, value: false }));
    await page.click('#fullscreen');
    assert.equal(await page.locator('#stage').evaluate(el => el.classList.contains('expanded')), true);
    const bounds = await page.locator('#stage').boundingBox();
    assert.equal(Math.round(bounds.width), 390); assert.equal(Math.round(bounds.height), 844);
    await page.click('#exit-fullscreen');
    assert.equal(await page.locator('#stage').evaluate(el => el.classList.contains('expanded')), false);
    const metadata = await page.evaluate(() => fetch('./source.json').then(r => r.json()));
    assert.equal(metadata.license, 'AGPL-3.0-or-later');
    assert.equal(await page.locator('#source-link').getAttribute('href'), metadata.url);
    const license = await page.evaluate(() => fetch('./LICENSE.txt').then(r => r.text()));
    assert.match(license, /GNU AFFERO GENERAL PUBLIC LICENSE/);
    assert.match(license, /13\. Remote Network Interaction/);
    const mime = await page.evaluate(() => fetch('./pkg/oqtp_web_bg.wasm').then(r => r.headers.get('content-type')));
    assert.match(mime, /application\/wasm/);
    await page.click('#self-test');
    await page.waitForFunction(() => document.querySelector('#status').textContent.startsWith('PASS:'));
    await page.evaluate(() => navigator.serviceWorker.ready);
    await page.waitForFunction(() => !!navigator.serviceWorker.controller);
    const scope = await page.evaluate(async () => (await navigator.serviceWorker.ready).scope);
    assert.equal(scope, url);
    assert.equal(await page.evaluate(async scope => (await caches.keys()).some(k => k.startsWith(`oqtp-preview:${scope}:`)), scope), true);
    await context.setOffline(true); await page.reload();
    await page.waitForFunction(() => document.querySelector('#runtime').textContent.includes('ready'));
    await page.click('#self-test');
    await page.waitForFunction(() => document.querySelector('#status').textContent.startsWith('PASS:'));
    const offlineReader=await page.evaluate(async()=>{
      const{ReaderPool}=await import('./reader-pool.js');const pool=new ReaderPool(1);
      try{const rgba=new Uint8Array(64*64*4).fill(255).buffer;const result=await pool.tryRead({rgba,width:64,height:64,now:performance.now(),full:true},[rgba]);return result.detected;}
      finally{pool.close();}
    });
    assert.equal(offlineReader,0);
    assert.deepEqual(errors, []);
    console.log(`PASS ${process.env.BROWSER_ENGINE || 'chromium'}: ${url}`);
  } finally {
    await context?.close(); await browser?.close();
    if (server) await new Promise(r => server.close(r));
  }
});
