import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DurableWriter } from '../web/durable-writer.js';
import { ReaderPool } from '../web/reader-pool.js';
const records = (n) =>
  Array.from({ length: n }, (_, i) => ({ key: `session/data/${i}`, bytes: new Uint8Array(100) }));
test('delayed storage does not block enqueue, bounds include in-flight bytes, and flush waits for commit', async () => {
  let release;
  const gate = new Promise((r) => (release = r));
  let started = false;
  const writer = new DurableWriter(
    async () => {
      started = true;
      await gate;
    },
    () => {},
    { limit: 4000 }
  );
  writer.enqueue(records(32));
  await Promise.resolve();
  assert.equal(started, true);
  assert.equal(writer.snapshot().pending_bytes, 3200);
  writer.enqueue(records(4));
  assert.throws(() => writer.enqueue(records(5)), /STORAGE_BACKPRESSURE/);
  let done = false;
  const flushed = writer.flush().then(() => (done = true));
  await Promise.resolve();
  assert.equal(done, false);
  assert.equal(writer.snapshot().persisted_symbols, 0);
  release();
  await flushed;
  assert.equal(done, true);
  assert.equal(writer.snapshot().pending_bytes, 0);
  assert.equal(writer.snapshot().persisted_symbols, 36);
});
test('observer exceptions cannot poison a successful storage chain', async () => {
  const writer = new DurableWriter(
    async () => {},
    () => {
      throw Error('UI observer');
    }
  );
  writer.enqueue(records(32));
  await writer.flush();
  assert.equal(writer.bytes, 0);
  writer.enqueue(records(1));
  await writer.flush();
  assert.equal(writer.persistedSymbols, 33);
});
test('reader pool has no frame queue and discards late results across a generation change', async () => {
  const Original = globalThis.Worker;
  const instances = [];
  class FakeWorker {
    constructor() {
      instances.push(this);
      this.sent = [];
    }
    postMessage(message) {
      this.sent.push(message);
      if (message.type === 'reset')
        queueMicrotask(() => this.onmessage({ data: { id: message.id, result: true } }));
    }
    terminate() {}
    reply(id, result) {
      this.onmessage({ data: { id, result } });
    }
  }
  globalThis.Worker = FakeWorker;
  try {
    const pool = new ReaderPool(1),
      task = pool.tryRead({});
    assert.equal(pool.tryRead({}), null);
    const id = instances[0].sent[0].id;
    pool.invalidate();
    instances[0].reply(id, { payloads: ['old'] });
    assert.equal(await task, null);
    assert.equal(pool.readers[0].busy, false);
    const next = pool.tryRead({});
    const last = instances[0].sent.at(-1).id;
    instances[0].reply(last, { payloads: ['current'] });
    assert.deepEqual(await next, { payloads: ['current'], reader_index: 0 });
    pool.close();
    await assert.rejects(pool.readers[0].rpc.call('scan'), /Worker closed/);
  } finally {
    globalThis.Worker = Original;
  }
});
test('storage failure retains records, rejects flush, clears active state and refuses more writes', async () => {
  const writer = new DurableWriter(async () => {
    throw Error('quota');
  });
  writer.enqueue(records(32));
  await assert.rejects(writer.flush(), /STORAGE_FAILED: quota/);
  assert.equal(writer.active, null);
  assert.equal(writer.bytes, 3200);
  assert.equal(writer.queue.length, 32);
  assert.throws(() => writer.enqueue(records(1)), /STORAGE_FAILED/);
  await assert.rejects(writer.flush(), /STORAGE_FAILED/);
});
