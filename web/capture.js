// Capture I/O only. Plans originate in Rust; this adapter never interprets transfer frames.
export class CameraCapture {
  constructor(video, pool, { onResult, onError, onSample, canSubmit = () => true, profile }) {
    Object.assign(this, { video, pool, onResult, onError, onSample, canSubmit, profile });
    this.canvas = document.createElement('canvas');
    this.context = this.canvas.getContext('2d', { willReadFrequently: true });
    this.generation = 0;
    this.active = false;
    this.plan = null;
    this.rotation = 0;
    this.lastFull = -1000;
    this.lastAt = 0;
    this.callback = null;
    this.delay = 0;
  }
  start() {
    this.stop();
    this.active = true;
    this.lastAt = 0;
    this.lastFull = -1000;
    this.plan = null;
    this.schedule(this.generation);
  }
  stop() {
    this.active = false;
    this.generation++;
    if (this.callback !== null) {
      if (this.video.cancelVideoFrameCallback) this.video.cancelVideoFrameCallback(this.callback);
      else cancelAnimationFrame(this.callback);
    }
    this.callback = null;
    this.pool?.invalidate();
  }
  schedule(generation) {
    if (!this.active || generation !== this.generation) return;
    const fn = () => this.frame(generation);
    this.callback = this.video.requestVideoFrameCallback
      ? this.video.requestVideoFrameCallback(fn)
      : requestAnimationFrame(fn);
  }
  frame(generation) {
    if (!this.active || generation !== this.generation) return;
    this.schedule(generation);
    const now = performance.now(),
      profile = this.profile();
    this.onSample('camera_frame', 1);
    if (
      document.hidden ||
      !this.video.videoWidth ||
      now - this.lastAt < Math.max(1000 / profile.fps - 2, this.delay)
    )
      return;
    if (!this.canSubmit()) {
      this.onSample('control_backpressure', 1);
      return;
    }
    // Do not draw or read pixels if every decoder is busy.
    if (this.pool.readers.every((r) => r.busy)) {
      this.onSample('busy_drop', 1);
      return;
    }
    this.lastAt = now;
    const ratio = Math.min(
      1,
      profile.edge / Math.max(this.video.videoWidth, this.video.videoHeight)
    );
    const fw = Math.floor(this.video.videoWidth * ratio),
      fh = Math.floor(this.video.videoHeight * ratio);
    const full =
      !this.plan ||
      this.plan.full ||
      now - this.lastFull >= 500 ||
      this.plan.width !== fw ||
      this.plan.height !== fh ||
      now - this.plan.at > 1000;
    const region = full
      ? { x: 0, y: 0, w: fw, h: fh }
      : this.plan.regions[this.rotation++ % this.plan.regions.length];
    if (!region) return;
    if (full) this.lastFull = now;
    const { x, y, w, h } = region;
    try {
      if (this.canvas.width !== w || this.canvas.height !== h) {
        this.canvas.width = w;
        this.canvas.height = h;
      }
      let at = performance.now();
      this.context.drawImage(this.video, x / ratio, y / ratio, w / ratio, h / ratio, 0, 0, w, h);
      this.onSample('draw_ms', performance.now() - at);
      at = performance.now();
      const pixels = this.context.getImageData(0, 0, w, h);
      this.onSample('read_ms', performance.now() - at);
      this.onSample('image_bytes', pixels.data.byteLength);
      const submitted = performance.now();
      const task = this.pool.tryRead(
        {
          rgba: pixels.data.buffer,
          width: w,
          height: h,
          x,
          y,
          full_width: fw,
          full_height: fh,
          now,
          full
        },
        [pixels.data.buffer]
      );
      task
        ?.then((result) => {
          if (!result || !this.active || generation !== this.generation) return;
          // Older parallel results may contain valid data but must not roll back the capture plan.
          if (!this.plan || now >= this.plan.at) {
            this.plan = { ...result.plan, at: now, width: fw, height: fh };
            this.delay = result.next_scan_ms || 0;
          }
          this.onSample('reader_roundtrip_ms', performance.now() - submitted);
          this.onResult(result, generation);
        })
        .catch((error) => {
          if (this.active && generation === this.generation) this.onError(error);
        });
    } catch (error) {
      this.onError(error);
    }
  }
}
