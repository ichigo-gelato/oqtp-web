# Third-party notices

The application as a whole is licensed under AGPL-3.0-or-later (see LICENSE). Copyright (c) 2026 OQTP Web contributors. It is provided without warranty. No implementation code or visual assets were copied from optical-transfer, Decimen, or RaptorQR. Their README documents and the local OQTP/1 specification informed the design. Dependency license grants and attribution remain under their original terms below.

Runtime dependencies are resolved in `Cargo.lock`. Principal direct dependencies:

| Crate | License expression | Purpose |
|---|---|---|
| raptorq 2.0.2 | Apache-2.0 | RFC 6330 FEC |
| qrcodegen 1.8.0 | MIT | QR generation |
| quircs 0.10.3 | MIT | Pure Rust QR scanning |
| chacha20poly1305 0.11.0 | Apache-2.0 OR MIT | AEAD |
| sha2, hmac, hkdf | MIT OR Apache-2.0 | Hashing and authentication |
| flate2 | MIT OR Apache-2.0 | gzip, Rust backend |
| getrandom | MIT OR Apache-2.0 | Platform randomness / Web Crypto |
| zeroize | Apache-2.0 OR MIT | Key zeroization |
| subtle | BSD-3-Clause | Constant-time comparison |
| wasm-bindgen, js-sys | MIT OR Apache-2.0 | WASM bindings |
| serde, serde-wasm-bindgen | MIT OR Apache-2.0 | Local UI snapshots, not wire encoding |
| hex | MIT OR Apache-2.0 | Hexadecimal input and display |

Development-only dependencies include serde_json (MIT OR Apache-2.0) and Playwright (Apache-2.0, see package-lock.json).

Each dependency remains under its own license. Crate source archives in the Cargo registry contain license texts and copyright notices. This summary is not a complete release license bundle or SBOM; a public release must collect the exact resolved transitive license texts and required attribution as well.
