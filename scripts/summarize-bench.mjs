import { readFile } from 'node:fs/promises';
const median = (a) => a.toSorted((x, y) => x - y)[Math.floor(a.length / 2)];
for (const path of process.argv.slice(2)) {
  const report = JSON.parse(await readFile(path, 'utf8')),
    runs = report.runs || [report];
  console.log(path);
  console.table(
    [512, 1024, 2048].map((t) => {
      const cases = runs.map((r) => r.cases.find((c) => c.t === t));
      return {
        t,
        runs: runs.length,
        qr_ms: median(cases.map((c) => c.qr_ms)).toFixed(1),
        draw_ms: median(cases.map((c) => c.draw_ms)).toFixed(1),
        read_ms: median(cases.map((c) => c.read_ms)).toFixed(1),
        copy_ms: median(cases.map((c) => c.copy_ms)).toFixed(1),
        scan_ms: median(cases.map((c) => c.scan_ms)).toFixed(1),
        bytes: median(cases.map((c) => c.transferred_bytes)),
        unique: median(cases.map((c) => c.unique)),
        decoded: median(cases.map((c) => c.decoded))
      };
    })
  );
  console.table(
    runs[0].codec.map((c, i) => ({
      length: c.length,
      compressed: c.compressed,
      wire: c.wire,
      frames: c.frames,
      ms: median(runs.map((r) => r.codec[i].milliseconds)).toFixed(1),
      range: runs
        .map((r) => r.codec[i].milliseconds)
        .toSorted((a, b) => a - b)
        .filter((_, i, a) => i === 0 || i === a.length - 1)
        .map((v) => v.toFixed(1))
        .join('–')
    }))
  );
}
