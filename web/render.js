// One pixel per module, followed by integer nearest-neighbor scaling; no thousands of fillRect calls.
const buffers = new Map();
export function drawMatrix(ctx, matrix, x, y, scale) {
  const size = matrix.size + 8;
  let buffer = buffers.get(size);
  if (!buffer) {
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = size;
    const context = canvas.getContext('2d');
    const image = context.createImageData(size, size);
    image.data.fill(255);
    buffer = { canvas, context, image };
    buffers.set(size, buffer);
  }
  const { canvas, context, image } = buffer;
  for (let row = 0; row < matrix.size; row++)
    for (let column = 0; column < matrix.size; column++) {
      const offset = ((row + 4) * size + column + 4) * 4,
        value = matrix.modules[row * matrix.size + column] ? 0 : 255;
      image.data[offset] = image.data[offset + 1] = image.data[offset + 2] = value;
    }
  context.putImageData(image, 0, 0);
  ctx.imageSmoothingEnabled = false;
  ctx.drawImage(canvas, x, y, size * scale, size * scale);
}
export class QrRenderer {
  constructor(grid) {
    this.grid = grid;
    this.rect = null;
    this.observer = new ResizeObserver((entries) => {
      this.rect = entries[0].contentRect;
    });
    this.observer.observe(grid);
  }
  draw(matrices) {
    const grid = this.grid;
    grid.dataset.count = String(matrices.length);
    while (grid.childElementCount > matrices.length) grid.lastChild.remove();
    const rect = this.rect?.width ? this.rect : grid.getBoundingClientRect();
    for (let i = 0; i < matrices.length; i++) {
      const m = matrices[i];
      let canvas = grid.children[i];
      if (!canvas) {
        canvas = document.createElement('canvas');
        canvas.className = 'qr';
        canvas.setAttribute('aria-label', `転送QR ${i + 1}`);
        grid.append(canvas);
      }
      const columns = matrices.length === 1 ? 1 : 2,
        rows = matrices.length === 4 ? 2 : 1;
      const scale = Math.max(
          1,
          Math.floor(
            Math.min(
              (rect.width * devicePixelRatio) / columns,
              (rect.height * devicePixelRatio) / rows
            ) /
              (m.size + 8)
          )
        ),
        size = (m.size + 8) * scale;
      if (canvas.width !== size) {
        canvas.width = canvas.height = size;
        canvas.style.width = `${size / devicePixelRatio}px`;
        canvas.style.height = `${size / devicePixelRatio}px`;
      }
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#fff';
      ctx.fillRect(0, 0, size, size);
      drawMatrix(ctx, m, 0, 0, scale);
    }
  }
}
