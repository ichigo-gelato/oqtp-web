# Synthetic benchmark artifacts

These are desktop browser / native-code investigation results, **not iPhone camera throughput or thermal measurements**. See [../REFACTOR_REPORT.md](../REFACTOR_REPORT.md) for conditions, interpretation, medians, limits and design decisions.

- `baseline-stable-*.json`: 5 runs on commit 68fb448; fixed-density DATA-only image processing.
- `after-stable-*.json`: 5 runs with the refactor, same image dimensions/density/byte generator. `unique=0` is intentional in this decoder-only scene because manifests are omitted.
- `baseline-*.json` / `after-*.json`: one exploratory run including control/DATA size transitions. The baseline records use the initial schema; the summarizer accepts both schemas. The baseline exploratory codec uses a structured byte pattern, while the final codec measurements use seeded xorshift32; use the stable files for comparable codec numbers.
- `reader-pool-*.json`: 5 runs each with 1 and 2 readers, full-image input, same 24 payloads. WASM bytes are committed linear memory capacity, not total process memory.

Run from the repository root after building:

```sh
BENCH_RUNS=5 BENCH_SCENE=stable node scripts/bench-receive.mjs benchmarks/local-chromium.json
BENCH_RUNS=5 BENCH_SCENE=stable BROWSER_ENGINE=webkit node scripts/bench-receive.mjs benchmarks/local-webkit.json
node scripts/bench-reader-pool.mjs benchmarks/local-pool-chromium.json
BROWSER_ENGINE=webkit node scripts/bench-reader-pool.mjs benchmarks/local-pool-webkit.json
node scripts/summarize-bench.mjs benchmarks/baseline-stable-webkit.json benchmarks/after-stable-webkit.json
```

To reproduce the baseline, create a detached Git worktree at 68fb448 and run the current benchmark script by absolute path with that worktree as the working directory. It serves the worktree's `web/`, so the baseline WASM, JS and missing/new APIs are preserved. Do not rebuild the old worktree with new Rust sources. The benchmark needs no application runtime files from outside the tested tree.

The codec section verifies all bytes for 0/16,384/600,013-byte files, with deterministic 20% DATA loss. In the stable artifacts the uncompressed input uses xorshift32 seed 0x12345678; the compressed case is repeated `A`. The QR image section uses `(i*79+(i>>>8)*37)%256` with compression disabled. Fresh session IDs mean QR patterns can differ between runs; raw runs and dispersion are retained.
