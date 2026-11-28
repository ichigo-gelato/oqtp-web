import init, { Engine } from './pkg/oqtp_web.js';
import { commit, listSessions, sessionManifest, sessionFrames, deleteSession } from './storage.js';
import { DurableWriter } from './durable-writer.js';

const ready = init();
let engine,
  writer,
  generation = 0,
  restoredSymbols = 0;
const stats = { frames: 0, errors: 0, auth_errors: 0, ignored: 0, validation_fec_ms: 0, qr_ms: 0 };
function snapshot() {
  const s = engine.snapshot(),
    storage = writer?.snapshot() || {};
  if (s.phase === 'VERIFIED' && storage.pending_bytes) {
    s.phase = 'PERSISTING';
    s.collection_percent = 99;
  }
  s.storage = { ...storage, persisted_symbols: restoredSymbols + (storage.persisted_symbols || 0) };
  s.diagnostics = { ...stats };
  return s;
}
async function flush(force = false) {
  if (!engine || !writer) return;
  writer.enqueue(engine.take_writes());
  if (force) await writer.flush();
}
async function execute(type, args) {
  await ready;
  if (type === 'ready') return true;
  if (type === 'key') return Engine.generate_key();
  if (type === 'init') {
    const replacement = new Engine(args.key, args.clear);
    try {
      if (engine) await flush(true);
    } catch (error) {
      replacement.free();
      throw error;
    }
    engine?.free();
    engine = replacement;
    restoredSymbols = 0;
    for (const key of Object.keys(stats)) stats[key] = 0;
    writer = new DurableWriter(commit, (storage) => {
      if (storage.error)
        self.postMessage({ event: 'storage-error', error: storage.error, snapshot: snapshot() });
      else self.postMessage({ event: 'storage-progress', snapshot: snapshot() });
    });
    return snapshot();
  }
  if (type === 'sessions') return listSessions();
  if (type === 'delete') {
    await deleteSession(args.session);
    return listSessions();
  }
  if (type === 'generation') return generation;
  if (!engine) {
    if (type === 'flush') return true;
    throw new Error('転送方法を設定してください。');
  }
  if (type === 'start')
    return engine.start_send(
      new Uint8Array(args.bytes),
      args.name,
      args.mime,
      args.t,
      args.compress
    );
  if (type === 'next') {
    const at = performance.now();
    const matrices = [];
    for (let i = 0; i < args.count; i++) matrices.push(engine.next_qr(args.now));
    stats.qr_ms += performance.now() - at;
    return { matrices, snapshot: snapshot() };
  }
  if (type === 'frames') {
    if (args.generation !== generation) return { stale: true };
    if (writer.error) throw writer.error;
    if (writer.bytes > writer.limit - 65536)
      return { backpressure: true, snapshot: snapshot(), errors: [] };
    if (args.payloads.length > 8) throw new Error('BAD_FRAME: payload batch');
    const errors = [];
    let verified = false;
    for (const p of args.payloads) {
      const at = performance.now();
      try {
        verified = engine.ingest(new Uint8Array(p)) || verified;
        stats.frames++;
      } catch (e) {
        if (String(e).includes('STORAGE_FAILED')) throw e;
        stats.errors++;
        if (String(e).includes('AUTH_FAILED')) stats.auth_errors++;
        errors.push(String(e));
        if (engine.snapshot().phase === 'ERROR') throw e;
      } finally {
        stats.validation_fec_ms += performance.now() - at;
      }
    }
    await flush(verified);
    return { snapshot: snapshot(), errors };
  }
  if (type === 'accept') {
    const sessions = await listSessions();
    if (sessions.length >= 8 && !sessions.includes(engine.snapshot().session))
      throw new Error(
        'RESOURCE_LIMIT: 保存セッションは最大8件です。古いセッションを削除してください。'
      );
    const estimate = await navigator.storage?.estimate?.();
    if (estimate?.quota && estimate.quota - estimate.usage < 512 * 1024 * 1024)
      throw new Error('RESOURCE_LIMIT: 受信開始には512 MiB以上の空き容量が必要です。');
    engine.accept();
    await flush(true);
    return snapshot();
  }
  if (type === 'reject') {
    await flush(true);
    engine.reject();
    return snapshot();
  }
  if (type === 'flush') {
    await flush(true);
    return true;
  }
  if (type === 'result') {
    await flush(true);
    return { bytes: engine.result_bytes(), snapshot: snapshot() };
  }
  if (type === 'resume') {
    const manifest = await sessionManifest(args.session);
    if (!manifest) throw new Error('保存データが見つかりません。');
    engine.inspect(manifest);
    engine.accept();
    engine.take_writes();
    let count = 0;
    for await (const frame of sessionFrames(args.session)) {
      engine.inspect(frame);
      engine.take_writes();
      restoredSymbols = ++count;
      if (count % 32 === 0) self.postMessage({ event: 'progress', snapshot: snapshot() });
    }
    return snapshot();
  }
  if (type === 'self-test') {
    const key = Engine.generate_key();
    const tx = new Engine(key, false);
    const rx = new Engine(key, false);
    const input = new Uint8Array(65_537);
    crypto.getRandomValues(input.subarray(0, 65_536));
    input[65_536] = 127;
    const started = performance.now();
    let sent = 0;
    try {
      tx.start_send(input, 'browser-test.bin', 'application/octet-stream', 512, false);
      for (let tick = 0; tick < 5000; tick++) {
        const frame = tx.next_frame(tick * 34);
        sent++;
        if (frame[5] === 2 && tick % 3 === 0) continue;
        let s = rx.inspect(frame);
        if (s.phase === 'OFFERED') rx.accept();
        rx.take_writes();
        if (s.phase === 'VERIFIED') {
          const output = rx.result_bytes();
          if (output.length !== input.length || output.some((v, i) => v !== input[i]))
            throw new Error('復元結果が一致しません');
          return {
            ok: true,
            bytes: output.length,
            sent,
            sha: s.sha,
            milliseconds: Math.round(performance.now() - started)
          };
        }
      }
      throw new Error('転送テストが制限フレーム数を超えました');
    } finally {
      tx.free();
      rx.free();
    }
  }
  throw new Error('Unknown worker command');
}
// Serialize commands, including IDB commits, to avoid interleaving engine mutations.
let chain = Promise.resolve();
self.onmessage = ({ data: { id, type, args = {} } }) => {
  if (type === 'generation') generation = args.generation;
  chain = chain.then(async () => {
    try {
      self.postMessage({ id, result: await execute(type, args) });
    } catch (error) {
      self.postMessage({ id, error: String(error?.message || error) });
    }
  });
};
