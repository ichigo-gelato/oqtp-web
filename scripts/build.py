#!/usr/bin/env python3
"""Build WASM and assign an atomic, content-addressed offline cache version."""
import hashlib
import json
import os
import pathlib
import re
import subprocess

ROOT = pathlib.Path(__file__).resolve().parent.parent
subprocess.run(['wasm-pack', 'build', '--target', 'web', '--out-dir', 'web/pkg', '--release', '--locked'], cwd=ROOT, check=True)
(ROOT / 'web' / 'pkg' / '.gitignore').write_text('# Generated WASM assets are intentionally included for no-build local use.\n')
for source, destination in [('LICENSE', 'LICENSE.txt'), ('THIRD_PARTY_NOTICES.md', 'THIRD_PARTY_NOTICES.md')]:
    (ROOT / 'web' / destination).write_bytes((ROOT / source).read_bytes())
repository = os.environ.get('SOURCE_REPOSITORY', 'ichigo-gelato/oqtp-web')
revision = os.environ.get('SOURCE_REVISION')
working_tree = False
if not revision:
    try:
        revision = subprocess.check_output(['git','rev-parse','HEAD'],cwd=ROOT,text=True,stderr=subprocess.DEVNULL).strip()
        working_tree = bool(subprocess.check_output(['git','status','--porcelain','--untracked-files=no'],cwd=ROOT,text=True))
    except (OSError, subprocess.CalledProcessError):
        revision = 'main'
        working_tree = True
if not re.fullmatch(r'[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+', repository) or not re.fullmatch(r'[A-Za-z0-9_.-]+', revision):
    raise ValueError('Invalid source repository or revision')
(ROOT / 'web' / 'source.json').write_text(json.dumps({
    'repository': repository, 'revision': revision,
    'url': f'https://github.com/{repository}/tree/{revision}',
    'license': 'AGPL-3.0-or-later',
    'working_tree':working_tree,
    'wasm_sha256':hashlib.sha256((ROOT/'web/pkg/oqtp_web_bg.wasm').read_bytes()).hexdigest(),
}) + '\n')
(ROOT / 'web' / '.nojekyll').write_text('')
assets = ['index.html', 'style.css', 'interface.css', 'app.js', 'worker.js', 'storage.js', 'rpc.js', 'capture.js','reader-pool.js','decoder-worker.js','durable-writer.js','render.js','icon.svg',
          'manifest.webmanifest', 'pkg/oqtp_web.js', 'pkg/oqtp_web_bg.wasm',
          'LICENSE.txt', 'THIRD_PARTY_NOTICES.md', 'source.json']
digest = hashlib.sha256()
for asset in assets:
    digest.update(asset.encode())
    digest.update((ROOT / 'web' / asset).read_bytes())
sw = ROOT / 'web' / 'sw.js'
sw.write_text(re.sub(r"const VERSION = '[^']+';", f"const VERSION = '{digest.hexdigest()[:16]}';", sw.read_text()))
checksums = [f"{hashlib.sha256((ROOT / 'web' / asset).read_bytes()).hexdigest()}  {asset}" for asset in [*assets, 'sw.js']]
(ROOT / 'SHA256SUMS').write_text('\n'.join(checksums) + '\n')
print(f'Web assets ready: {ROOT / "web"}')
