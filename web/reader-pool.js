import { WorkerRpc } from './rpc.js';
export class ReaderPool {
  constructor(count = 1, onError = () => {}) {
    this.generation = 0;
    this.readers = Array.from({ length: count }, () => ({
      rpc: new WorkerRpc('./decoder-worker.js', onError),
      busy: false
    }));
  }
  tryRead(args, transfer = []) {
    const slot = this.readers.find((r) => !r.busy);
    if (!slot) return null;
    const generation = this.generation;
    slot.busy = true;
    return slot.rpc
      .call('scan', args, transfer)
      .then((result) =>
        generation === this.generation
          ? { ...result, reader_index: this.readers.indexOf(slot) }
          : null
      )
      .finally(() => {
        slot.busy = false;
      });
  }
  invalidate() {
    this.generation++;
    for (const r of this.readers) r.rpc.call('reset').catch(() => {});
  }
  close() {
    this.generation++;
    for (const r of this.readers) r.rpc.close();
  }
}
