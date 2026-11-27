import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chromium, webkit } from 'playwright';

const url = 'http://127.0.0.1:18080';
let server, browser;
before(async () => {
  server = spawn('python3', ['scripts/serve.py', '--port', '18080'], { stdio: 'ignore' });
  for (let i = 0; i < 100; i++) {
    try { if ((await fetch(url)).ok) break; } catch { /* Wait for the local server. */ }
    await new Promise(r => setTimeout(r, 50));
  }
  browser = process.env.BROWSER_ENGINE === 'webkit' ? await webkit.launch({ headless: true }) : await chromium.launch({ channel: 'chrome', headless: true });
});
after(async () => { await browser?.close(); server?.kill(); });

test('WASM end-to-end with encryption and 33% frame loss', async () => {
  const context = await browser.newContext(); const page = await context.newPage();
  const errors = []; page.on('pageerror', e => errors.push(e.message));
  await page.goto(url); await page.waitForFunction(() => document.querySelector('#runtime').textContent.includes('ready'));
  await page.click('#self-test');
  await page.waitForFunction(() => document.querySelector('#status').textContent.startsWith('PASS:'), { timeout: 30_000 });
  assert.match(await page.locator('#status').textContent(), /65,537 bytes/); assert.deepEqual(errors, []);
  await context.close();
});

test('real rendered QR → image → Rust scanner → IDB → download → reload resume', async () => {
  const senderContext = await browser.newContext({ viewport: { width: 1280, height: 1000 } });
  const receiverContext = await browser.newContext({ viewport: { width: 1280, height: 1000 }, acceptDownloads: true });
  const sender = await senderContext.newPage(), receiver = await receiverContext.newPage();
  await Promise.all([sender.goto(url), receiver.goto(url)]);
  for (const page of [sender, receiver]) await page.waitForFunction(() => document.querySelector('#runtime').textContent.includes('ready'));
  const key = '1234567890abcdef'.repeat(4);
  await sender.selectOption('#security-mode', 'psk'); await receiver.selectOption('#security-mode', 'psk');
  await sender.fill('#key', key); await receiver.fill('#key', key);
  await receiver.click('#tab-receive');
  const original = Buffer.from(Array.from({ length: 1537 }, (_, i) => (i * 79) % 256));
  await sender.setInputFiles('#file', { name: 'browser-日本語.bin', mimeType: 'application/octet-stream', buffer: original });
  await sender.selectOption('#preset', '512'); await sender.selectOption('#refreshes', '6'); await sender.uncheck('#compress');
  await sender.click('#start-send'); await sender.waitForSelector('canvas.qr');
  for (let attempt = 0; attempt < 100; attempt++) {
    const png = await sender.locator('canvas.qr').first().screenshot();
    await receiver.setInputFiles('#image', { name: 'frame.png', mimeType: 'image/png', buffer: png });
    await receiver.waitForTimeout(80);
    if (await receiver.locator('#offer').isVisible()) await receiver.click('#accept');
    if (await receiver.locator('#result').isVisible()) break;
  }
  assert.equal(await receiver.locator('#result').isVisible(), true, await receiver.locator('#status').textContent());
  assert.match(await receiver.locator('#result-name').textContent(), /browser-日本語\.bin/);
  const expectedHash = await receiver.evaluate(async data => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new Uint8Array(data))), b => b.toString(16).padStart(2, '0')).join(''), Array.from(original));
  assert.equal(await receiver.locator('#result-sha').textContent(), expectedHash);
  // Use the browser download fallback so the saved bytes can be inspected headlessly.
  await receiver.evaluate(() => { window.showSaveFilePicker = undefined; });
  const downloadPromise = receiver.waitForEvent('download'); await receiver.click('#download'); const download = await downloadPromise;
  assert.equal(download.suggestedFilename(), 'browser-日本語.bin');
  const stream = await download.createReadStream(); const chunks = []; for await (const chunk of stream) chunks.push(chunk);
  assert.deepEqual(Buffer.concat(chunks), original);
  await receiver.reload(); await receiver.waitForFunction(() => document.querySelector('#runtime').textContent.includes('ready'));
  await receiver.click('#tab-receive'); await receiver.selectOption('#security-mode', 'psk'); await receiver.fill('#key', key); await receiver.click('#resume');
  await receiver.waitForSelector('#result:not([hidden])');
  assert.equal(await receiver.locator('#result-sha').textContent(), expectedHash);
  await sender.click('#stop-send'); await senderContext.close(); await receiverContext.close();
});

test('offline restart uses cached JS and WASM', async () => {
  const context = await browser.newContext(); const page = await context.newPage();
  await page.goto(url); await page.evaluate(() => navigator.serviceWorker.ready);
  await page.waitForFunction(() => !!navigator.serviceWorker.controller);
  await context.setOffline(true); await page.reload();
  await page.waitForFunction(() => document.querySelector('#runtime').textContent.includes('ready'));
  await page.click('#self-test');
  await page.waitForFunction(() => document.querySelector('#status').textContent.startsWith('PASS:'));
  await context.close();
});

test('camera pipeline captures synthetic video frames and verifies the file', async () => {
  const senderContext = await browser.newContext({ viewport: { width: 1280, height: 1000 } });
  const receiverContext = await browser.newContext();
  await receiverContext.addInitScript(() => {
    // A deterministic screen-backed video source exercises getUserMedia and capture callbacks.
    const canvas = document.createElement('canvas'); canvas.width = canvas.height = 640;
    const ctx = canvas.getContext('2d'); ctx.fillStyle = 'white'; ctx.fillRect(0, 0, 640, 640);
    window.testVideoCanvas = canvas;
    window.testStreamRequests = 0;
    Object.defineProperty(Object.getPrototypeOf(navigator.mediaDevices), 'getUserMedia', { configurable: true, value: async () => { window.testStreamRequests++; return canvas.captureStream(30); } });
    Object.defineProperty(Object.getPrototypeOf(navigator.mediaDevices), 'enumerateDevices', { configurable: true, value: async () => [] });
  });
  const sender = await senderContext.newPage(), receiver = await receiverContext.newPage();
  await Promise.all([sender.goto(url), receiver.goto(url)]);
  for (const p of [sender, receiver]) {
    await p.waitForFunction(() => document.querySelector('#runtime').textContent.includes('ready'));
  }
  await sender.setInputFiles('#file', { name: 'camera.bin', mimeType: 'application/octet-stream', buffer: Buffer.from('screen to video to camera to Rust') });
  await sender.selectOption('#preset', '512'); await sender.selectOption('#refreshes', '6');
  await receiver.click('#tab-receive'); await receiver.click('#start-camera');
  await receiver.waitForFunction(() => window.testStreamRequests === 1);
  await sender.click('#start-send'); await sender.waitForSelector('canvas.qr');
  for (let i = 0; i < 80; i++) {
    const frame = await sender.evaluate(() => document.querySelector('canvas.qr').toDataURL('image/png'));
    await receiver.evaluate(async png => {
      const ctx = window.testVideoCanvas.getContext('2d');
      const source = new Image(); source.src = png; await source.decode();
      const { width, height } = source;
      ctx.fillStyle = 'white'; ctx.fillRect(0, 0, 640, 640); ctx.imageSmoothingEnabled = false;
      // Keep the source's integer module pitch, centered in the camera view.
      ctx.drawImage(source, Math.floor((640 - width) / 2), Math.floor((640 - height) / 2));
    }, frame);
    await receiver.waitForTimeout(60);
    if (await receiver.locator('#offer').isVisible()) await receiver.click('#accept');
    if (await receiver.locator('#result').isVisible()) break;
  }
  assert.equal(await receiver.locator('#result').isVisible(), true, await receiver.locator('#status').textContent());
  assert.match(await receiver.locator('#result-name').textContent(), /camera.bin/);
  assert.equal(await receiver.evaluate(() => document.querySelector('#video').srcObject), null);
  await sender.click('#stop-send'); await senderContext.close(); await receiverContext.close();
});

test('mobile keyless default, truthful send feedback, and optional encryption', async () => {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 3 });
  const page = await context.newPage(); await page.goto(url);
  await page.waitForFunction(() => document.querySelector('#runtime').textContent.includes('ready'));
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  assert.equal(await page.locator('#security-mode').inputValue(), 'clear');
  assert.equal(await page.locator('#key-settings').isVisible(), false);
  await page.setInputFiles('#file', { name: 'empty.bin', mimeType: 'application/octet-stream', buffer: Buffer.alloc(0) });
  await page.click('#start-send'); await page.waitForSelector('canvas.qr');
  await page.waitForFunction(() => document.querySelector('#feedback-title').textContent.includes('QRを表示中'));
  assert.match(await page.locator('#feedback-help').textContent(), /未確認/);
  await page.click('#pause-send'); assert.match(await page.locator('#feedback-title').textContent(), /一時停止/);
  await page.click('#stop-send');
  await page.selectOption('#security-mode', 'psk');
  await page.click('#start-send'); await page.waitForFunction(() => document.querySelector('#status').classList.contains('error'));
  assert.match(await page.locator('#status').textContent(), /64桁/);
  await context.close();
});
