// Strict commits run independently of frame validation. Both queued and in-flight bytes are bounded.
export class DurableWriter {
  constructor(commit, onChange = () => {}, { limit = 4 * 1024 * 1024, interval = 100 } = {}) {
    this.commit = commit;
    this.onChange = onChange;
    this.limit = limit;
    this.interval = interval;
    this.queue = [];
    this.bytes = 0;
    this.persisted = 0;
    this.persistedSymbols = 0;
    this.error = null;
    this.active = null;
    this.timer = null;
    this.waiters = [];
    this.commitMs = 0;
    this.commits = 0;
  }
  enqueue(writes) {
    if (this.error) throw this.error;
    const size = writes.reduce((n, w) => n + w.bytes.length, 0);
    if (size + this.bytes > this.limit)
      throw new Error('STORAGE_BACKPRESSURE: 保存待ち容量の上限です');
    this.queue.push(...writes);
    this.bytes += size;
    if (this.queue.length >= 32) this.pump();
    else if (this.queue.length && !this.timer)
      this.timer = setTimeout(() => {
        this.timer = null;
        this.pump();
      }, this.interval);
  }
  pump() {
    if (this.active || this.error || !this.queue.length) return;
    clearTimeout(this.timer);
    this.timer = null;
    const batch = this.queue.splice(0, 32);
    const size = batch.reduce((n, w) => n + w.bytes.length, 0);
    const at = performance.now();
    this.active = Promise.resolve()
      .then(() => this.commit(batch))
      .then(() => {
        this.bytes -= size;
        this.persisted += size;
        this.persistedSymbols += batch.filter((w) => w.key.includes('/data/')).length;
        this.commits++;
        this.commitMs += performance.now() - at;
      })
      .catch((error) => {
        this.queue.unshift(...batch);
        this.error = new Error(`STORAGE_FAILED: ${error.message || error}`);
      })
      .finally(() => {
        this.active = null;
        // Observers must not leave the writer permanently busy even if UI notification fails.
        try {
          this.onChange(this.snapshot());
        } catch {
          /* Notification cannot poison durability or its waiters. */
        }
        if (this.error || this.bytes === 0) {
          for (const w of this.waiters.splice(0)) this.error ? w.reject(this.error) : w.resolve();
        } else this.pump();
      });
  }
  flush() {
    clearTimeout(this.timer);
    this.timer = null;
    if (this.error) return Promise.reject(this.error);
    if (!this.bytes) return Promise.resolve();
    const promise = new Promise((resolve, reject) => this.waiters.push({ resolve, reject }));
    this.pump();
    return promise;
  }
  snapshot() {
    return {
      pending_bytes: this.bytes,
      queued_records: this.queue.length,
      persisted_bytes: this.persisted,
      persisted_symbols: this.persistedSymbols,
      commit_ms: this.commitMs,
      commits: this.commits,
      error: this.error?.message || null
    };
  }
}
