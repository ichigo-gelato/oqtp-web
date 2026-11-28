import { chromium, webkit } from 'playwright';
import { spawn } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
const server = spawn('python3', ['scripts/serve.py', '--port', '18183'], { stdio: 'ignore' });
let browser;
try {
  for (let i = 0; i < 100; i++) {
    try {
      if ((await fetch('http://127.0.0.1:18183')).ok) break;
    } catch {}
    await new Promise((r) => setTimeout(r, 50));
  }
  const engine = process.env.BROWSER_ENGINE === 'webkit' ? webkit : chromium;
  browser = await engine.launch(engine === chromium ? { channel: 'chrome' } : {});
  const page = await browser.newPage();
  await page.goto('http://127.0.0.1:18183');
  const report = await page.evaluate(async () => {
    const { default: init, Engine } = await import('./pkg/oqtp_web.js');
    await init();
    const { ReaderPool } = await import('./reader-pool.js');
    const { drawMatrix } = await import('./render.js');
    const tx = new Engine('', true);
    tx.start_send(new Uint8Array(100000), 'bench.bin', '', 1024, false);
    const canvas = document.createElement('canvas');
    canvas.width = 1280;
    canvas.height = 720;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    const images = [];
    for (let i = 0; i < 24; i++) {
      let m = tx.next_qr(i * 34);
      while (m.size === 77) m = tx.next_qr(i * 34);
      ctx.fillStyle = '#fff';
      ctx.fillRect(0, 0, 1280, 720);
      drawMatrix(ctx, m, 350, 80, 4);
      images.push(ctx.getImageData(0, 0, 1280, 720).data);
    }
    const runs = [];
    for (let repeat = 0; repeat < 5; repeat++)
      for (const count of [1, 2]) {
        const pool = new ReaderPool(count);
        await Promise.all(pool.readers.map((r) => r.rpc.call('reset')));
        let worker_ms = 0,
          decoded = 0;
        const memory = new Array(count).fill(0),
          tasks = new Set();
        const at = performance.now();
        for (let i = 0; i < images.length; i++) {
          while (tasks.size >= count) await Promise.race(tasks);
          const rgba = images[i].slice().buffer;
          const task = pool
            .tryRead({ rgba, width: 1280, height: 720, full: true, now: i * 34 }, [rgba])
            .then((result) => {
              worker_ms += result.timings.worker_ms;
              decoded += result.payloads.length;
              memory[result.reader_index] = result.timings.wasm_bytes;
            })
            .finally(() => tasks.delete(task));
          tasks.add(task);
        }
        await Promise.all(tasks);
        runs.push({
          repeat,
          count,
          frames: images.length,
          decoded,
          milliseconds: performance.now() - at,
          worker_ms,
          wasm_bytes: memory.reduce((a, b) => a + b, 0)
        });
        pool.close();
      }
    tx.free();
    return { kind: 'synthetic-full-image-pool-not-camera', user_agent: navigator.userAgent, runs };
  });
  console.log(JSON.stringify(report, null, 2));
  if (process.argv[2]) await writeFile(process.argv[2], JSON.stringify(report, null, 2) + '\n');
} finally {
  await browser?.close();
  server.kill();
}
