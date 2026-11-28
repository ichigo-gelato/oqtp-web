export class WorkerRpc {
  constructor(url, onEvent = () => {}) {
    this.worker = new Worker(url, { type: 'module' });
    this.calls = new Map();
    this.serial = 0;
    this.worker.onmessage = ({ data }) => {
      if (data.event) {
        onEvent(data);
        return;
      }
      const call = this.calls.get(data.id);
      if (!call) return;
      this.calls.delete(data.id);
      data.error ? call.reject(new Error(data.error)) : call.resolve(data.result);
    };
    this.worker.onerror = (event) => {
      const error = new Error(`INTERNAL: ${event.message || 'worker failed'}`);
      this.fail(error);
      onEvent({ event: 'worker-error', error: error.message });
    };
  }
  call(type, args = {}, transfer = []) {
    if (this.failed) return Promise.reject(this.failed);
    return new Promise((resolve, reject) => {
      const id = ++this.serial;
      this.calls.set(id, { resolve, reject });
      try {
        this.worker.postMessage({ id, type, args }, transfer);
      } catch (error) {
        this.calls.delete(id);
        reject(error);
      }
    });
  }
  fail(error) {
    this.failed = error;
    for (const c of this.calls.values()) c.reject(error);
    this.calls.clear();
  }
  close() {
    this.fail(new Error('Worker closed'));
    this.worker.terminate();
  }
}
