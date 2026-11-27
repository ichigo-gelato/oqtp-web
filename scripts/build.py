#!/usr/bin/env python3
"""Build WASM and assign an atomic, content-addressed offline cache version."""
import hashlib
import pathlib
import re
import subprocess

ROOT = pathlib.Path(__file__).resolve().parent.parent
subprocess.run(['wasm-pack', 'build', '--target', 'web', '--out-dir', 'web/pkg', '--release', '--locked'], cwd=ROOT, check=True)
(ROOT / 'web' / 'pkg' / '.gitignore').write_text('# Generated WASM assets are intentionally included for no-build local use.\n')
assets = ['index.html', 'style.css', 'app.js', 'worker.js', 'storage.js', 'icon.svg',
          'manifest.webmanifest', 'pkg/oqtp_web.js', 'pkg/oqtp_web_bg.wasm']
digest = hashlib.sha256()
for asset in assets:
    digest.update(asset.encode())
    digest.update((ROOT / 'web' / asset).read_bytes())
sw = ROOT / 'web' / 'sw.js'
sw.write_text(re.sub(r"const CACHE = '[^']+';", f"const CACHE = 'oqtp-preview-{digest.hexdigest()[:16]}';", sw.read_text()))
checksums = [f"{hashlib.sha256((ROOT / 'web' / asset).read_bytes()).hexdigest()}  {asset}" for asset in [*assets, 'sw.js']]
(ROOT / 'SHA256SUMS').write_text('\n'.join(checksums) + '\n')
print(f'Web assets ready: {ROOT / "web"}')
