import init, { Engine } from './pkg/oqtp_web.js';
import { commit, listSessions, sessionManifest, sessionFrames, deleteSession } from './storage.js';

const ready = init();
let engine, pending = [], lastCommit = 0, storageFailed = false;
async function flush(force = false) {
  if (storageFailed) throw new Error('STORAGE_FAILED: 受信データを保持して停止しました。空き容量を確認してください。');
  pending.push(...engine.take_writes());
  if (!force && pending.length < 32 && performance.now() - lastCommit < 100) return;
  if (pending.length) {
    try { await commit(pending); pending = []; lastCommit = performance.now(); }
    catch (e) { storageFailed = true; throw new Error(`STORAGE_FAILED: ${e.message}`); }
  }
}
async function inspect(bytes) {
  const snapshot = engine.inspect(new Uint8Array(bytes));
  await flush(snapshot.phase === 'VERIFIED');
  return snapshot;
}
async function execute(type, args) {
  const wasm = await ready;
  if (type === 'ready') return true;
  if (type === 'key') return Engine.generate_key();
  if (type === 'init') {
    if (engine) { await flush(true); engine.free(); }
    engine = new Engine(args.key, args.clear); pending = []; storageFailed = false;
    return engine.snapshot();
  }
  if (type === 'sessions') return listSessions();
  if (type === 'delete') { await deleteSession(args.session); return listSessions(); }
  if (!engine) throw new Error('共有キーを設定してください。');
  if (type === 'start') return engine.start_send(new Uint8Array(args.bytes), args.name, args.mime, args.t, args.compress);
  if (type === 'next') {
    const matrices = [];
    for (let i = 0; i < args.count; i++) matrices.push(engine.next_qr(args.now));
    return { matrices, snapshot: engine.snapshot() };
  }
  if (type === 'scan') {
    if (storageFailed) throw new Error('STORAGE_FAILED');
    const pointer = engine.reserve_camera_buffer(args.width, args.height);
    const rgba = new Uint8Array(args.rgba);
    if (rgba.length !== args.width * args.height * 4) throw new Error('BAD_FRAME: image dimensions');
    // Reuse the WASM allocation instead of allocating/freeing an RGBA buffer per frame.
    new Uint8Array(wasm.memory.buffer, pointer, rgba.length).set(rgba);
    const scan = engine.scan_camera_buffer(args.width, args.height, performance.now());
    const payloads = scan.payloads;
    let snapshot = engine.snapshot(); const errors = [];
    for (const p of payloads) {
      try { snapshot = await inspect(p); }
      catch (e) {
        if (String(e).includes('STORAGE_FAILED')) throw e;
        errors.push(String(e));
        if (engine.snapshot().phase === 'ERROR') throw e;
      }
    }
    return { snapshot, decoded: scan.detected, errors, metrics: scan.metrics, next_scan_ms: scan.next_scan_ms };
  }
  if (type === 'accept') {
    const sessions = await listSessions();
    if (sessions.length >= 8 && !sessions.includes(engine.snapshot().session)) throw new Error('RESOURCE_LIMIT: 保存セッションは最大8件です。古いセッションを削除してください。');
    const estimate = await navigator.storage?.estimate?.();
    if (estimate?.quota && estimate.quota - estimate.usage < 512 * 1024 * 1024) throw new Error('RESOURCE_LIMIT: 受信開始には512 MiB以上の空き容量が必要です。');
    const s = engine.accept(); await flush(true); return s;
  }
  if (type === 'reject') { engine.reject(); return engine.snapshot(); }
  if (type === 'flush') { await flush(true); return true; }
  if (type === 'result') { await flush(true); return { bytes: engine.result_bytes(), snapshot: engine.snapshot() }; }
  if (type === 'resume') {
    const manifest = await sessionManifest(args.session);
    if (!manifest) throw new Error('保存データが見つかりません。');
    engine.inspect(manifest); engine.accept(); engine.take_writes();
    let count = 0;
    for await (const frame of sessionFrames(args.session)) {
      engine.inspect(frame); engine.take_writes();
      if (++count % 32 === 0) self.postMessage({ event: 'progress', snapshot: engine.snapshot() });
    }
    return engine.snapshot();
  }
  if (type === 'self-test') {
    const key = Engine.generate_key();
    const tx = new Engine(key, false); const rx = new Engine(key, false);
    const input = new Uint8Array(65_537); crypto.getRandomValues(input.subarray(0, 65_536)); input[65_536] = 127;
    const started = performance.now(); let sent = 0;
    try {
      tx.start_send(input, 'browser-test.bin', 'application/octet-stream', 512, false);
      for (let tick = 0; tick < 5000; tick++) {
        const frame = tx.next_frame(tick * 34); sent++;
        if (frame[5] === 2 && tick % 3 === 0) continue;
        let s = rx.inspect(frame);
        if (s.phase === 'OFFERED') rx.accept();
        rx.take_writes();
        if (s.phase === 'VERIFIED') {
          const output = rx.result_bytes();
          if (output.length !== input.length || output.some((v, i) => v !== input[i])) throw new Error('復元結果が一致しません');
          return { ok: true, bytes: output.length, sent, sha: s.sha, milliseconds: Math.round(performance.now() - started) };
        }
      }
      throw new Error('転送テストが制限フレーム数を超えました');
    } finally { tx.free(); rx.free(); }
  }
  throw new Error('Unknown worker command');
}
// Serialize commands, including IDB commits, to avoid interleaving engine mutations.
let chain = Promise.resolve();
setInterval(() => {
  if (!engine || !pending.length || storageFailed) return;
  chain = chain.then(async () => {
    try { await flush(true); }
    catch (error) { self.postMessage({ event: 'storage-error', error: String(error.message || error) }); }
  });
}, 100);
self.onmessage = ({ data: { id, type, args = {} } }) => {
  chain = chain.then(async () => {
    try { self.postMessage({ id, result: await execute(type, args) }); }
    catch (error) { self.postMessage({ id, error: String(error?.message || error) }); }
  });
};
