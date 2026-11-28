// Deterministic synthetic pixels / codec measurements, not an iPhone camera benchmark.
import { chromium, webkit } from 'playwright';
import { spawn } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
const output = process.argv[2];
const server = spawn('python3', ['scripts/serve.py', '--port', '18181'], { stdio: 'ignore' });
let browser;
try {
  for (let i = 0; i < 100; i++) {
    try {
      if ((await fetch('http://127.0.0.1:18181')).ok) break;
    } catch {}
    await new Promise((r) => setTimeout(r, 50));
  }
  const engine = process.env.BROWSER_ENGINE === 'webkit' ? webkit : chromium;
  browser = await engine.launch(engine === chromium ? { channel: 'chrome' } : {});
  const page = await browser.newPage();
  await page.goto('http://127.0.0.1:18181');
  const runs = [];
  for (let run = 0; run < Number(process.env.BENCH_RUNS || 1); run++) {
    const result = await page.evaluate(async (stable) => {
      const { default: init, Engine } = await import('./pkg/oqtp_web.js');
      const wasm = await init();
      const { commit } = await import('./storage.js');
      const renderer = await import('./render.js').catch(() => null);
      const cases = [];
      for (const t of [512, 1024, 2048]) {
        const tx = new Engine('', true),
          rx = new Engine('', true);
        const file = Uint8Array.from({ length: 600013 }, (_, i) => (i * 79 + (i >>> 8) * 37) % 256);
        tx.start_send(file, 'bench.bin', 'application/octet-stream', t, false);
        const scene = document.createElement('canvas');
        scene.width = 1280;
        scene.height = 720;
        const ctx = scene.getContext('2d', { willReadFrequently: true });
        let qr_ms = 0,
          draw_ms = 0,
          read_ms = 0,
          copy_ms = 0,
          scan_ms = 0,
          verify_fec_ms = 0,
          storage_ms = 0,
          transferred_bytes = 0,
          plan = null;
        let detected = 0,
          decoded = 0,
          metrics;
        for (let i = 0; i < 40; i++) {
          let at = performance.now();
          let matrix = tx.next_qr(i * 34);
          if (stable) while (matrix.size === 77) matrix = tx.next_qr(i * 34);
          qr_ms += performance.now() - at;
          at = performance.now();
          ctx.fillStyle = '#fff';
          ctx.fillRect(0, 0, 1280, 720);
          const scale = matrix.size > 150 ? 3 : 4,
            ox = 350,
            oy = 80;
          if (renderer) renderer.drawMatrix(ctx, matrix, ox, oy, scale);
          else {
            ctx.fillStyle = '#000';
            for (let y = 0; y < matrix.size; y++)
              for (let x = 0; x < matrix.size; x++)
                if (matrix.modules[y * matrix.size + x])
                  ctx.fillRect(ox + (x + 4) * scale, oy + (y + 4) * scale, scale, scale);
          }
          draw_ms += performance.now() - at;
          // New builds can request a bounded crop before readback; old builds always read the full scene.
          const r = plan?.regions?.[0] || { x: 0, y: 0, w: 1280, h: 720 };
          at = performance.now();
          const image = ctx.getImageData(r.x, r.y, r.w, r.h);
          read_ms += performance.now() - at;
          at = performance.now();
          const ptr = rx.reserve_camera_buffer(r.w, r.h);
          new Uint8Array(wasm.memory.buffer, ptr, image.data.length).set(image.data);
          copy_ms += performance.now() - at;
          transferred_bytes += image.data.length;
          at = performance.now();
          const scan = rx.scan_region_buffer
            ? rx.scan_region_buffer(r.w, r.h, r.x, r.y, 1280, 720, i * 34, !plan || plan.full)
            : rx.scan_camera_buffer(1280, 720, i * 34);
          scan_ms += performance.now() - at;
          if (scan.plan) plan = scan.plan;
          detected += scan.detected;
          decoded += scan.payloads.length;
          metrics = scan.metrics;
          at = performance.now();
          for (const p of scan.payloads) {
            const s = rx.inspect(p);
            if (s.phase === 'OFFERED') rx.accept();
          }
          verify_fec_ms += performance.now() - at;
          const writes = rx.take_writes();
          at = performance.now();
          await commit(writes);
          storage_ms += performance.now() - at;
        }
        cases.push({
          t,
          frames: 40,
          qr_ms,
          draw_ms,
          read_ms,
          copy_ms,
          scan_ms,
          verify_fec_ms,
          storage_ms,
          transferred_bytes,
          detected,
          decoded,
          unique: rx.snapshot().unique,
          metrics
        });
        tx.free();
        rx.free();
      }
      const codec = [];
      for (const length of [0, 16384, 600013])
        for (const compressed of [false, true]) {
          const tx = new Engine('', true),
            rx = new Engine('', true);
          let seed = 0x12345678;
          const input = Uint8Array.from({ length }, () => {
            if (compressed) return 65;
            seed ^= seed << 13;
            seed ^= seed >>> 17;
            seed ^= seed << 5;
            return seed & 255;
          });
          const at = performance.now();
          const prepared = tx.start_send(
            input,
            '日本語.bin',
            'application/octet-stream',
            512,
            compressed
          );
          let frames = 0;
          for (; frames < 15000; frames++) {
            const f = tx.next_frame(frames * 34);
            if (f[5] === 2 && frames % 5 === 0) continue;
            const s = rx.inspect(f);
            if (s.phase === 'OFFERED') rx.accept();
            rx.take_writes();
            if (s.phase === 'VERIFIED') break;
          }
          const restored = rx.result_bytes();
          if (restored.length !== input.length || restored.some((v, i) => v !== input[i]))
            throw Error('codec mismatch');
          codec.push({
            length,
            compressed,
            pattern: compressed ? 'repeated-A' : 'xorshift32/0x12345678',
            wire: prepared.sender_wire,
            frames: frames + 1,
            milliseconds: performance.now() - at,
            sha: rx.snapshot().sha
          });
          tx.free();
          rx.free();
        }
      return {
        schema: 1,
        kind: 'synthetic-browser-not-camera',
        scene: stable ? 'data-only' : 'size-transition',
        user_agent: navigator.userAgent,
        cases,
        codec
      };
    }, process.env.BENCH_SCENE === 'stable');
    runs.push(result);
  }
  const report = {
    runs,
    browser: process.env.BROWSER_ENGINE || 'chromium',
    recorded: new Date().toISOString()
  };
  if (output) {
    await writeFile(output, JSON.stringify(report, null, 2) + '\n');
    console.log(`Recorded ${runs.length} run(s): ${output}`);
  } else console.log(JSON.stringify(report, null, 2));
} finally {
  await browser?.close();
  server.kill();
}
