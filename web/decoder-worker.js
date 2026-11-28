import init, { Engine } from './pkg/oqtp_web.js';
const ready = init();
let decoder;
self.onmessage = async ({ data: { id, type, args = {} } }) => {
  try {
    const wasm = await ready;
    if (type === 'reset') {
      decoder?.free();
      decoder = null;
      self.postMessage({ id, result: true });
      return;
    }
    decoder ||= new Engine('', true);
    const started = performance.now(),
      pointer = decoder.reserve_camera_buffer(args.width, args.height);
    const pixels = new Uint8Array(args.rgba);
    if (pixels.length !== args.width * args.height * 4) throw new Error('BAD_FRAME: pixels');
    new Uint8Array(wasm.memory.buffer, pointer, pixels.length).set(pixels);
    const copied = performance.now();
    const result = decoder.scan_region_buffer(
      args.width,
      args.height,
      args.x || 0,
      args.y || 0,
      args.full_width || args.width,
      args.full_height || args.height,
      args.now,
      args.full !== false
    );
    const done = performance.now();
    result.payloads = result.payloads.map((p) => new Uint8Array(p));
    result.timings = {
      copy_ms: copied - started,
      scan_ms: done - copied,
      worker_ms: done - started,
      wasm_bytes: wasm.memory.buffer.byteLength
    };
    self.postMessage(
      { id, result },
      result.payloads.map((p) => p.buffer)
    );
  } catch (error) {
    self.postMessage({ id, error: String(error.message || error) });
  }
};
