#!/usr/bin/env python3
"""Package only runtime source; never include tests, credentials or dependencies."""
import hashlib
import json
import pathlib
import shutil
import zipfile

root = pathlib.Path(__file__).resolve().parents[1]
manifest = json.loads((root / 'manifest.json').read_text())
name = f"Relay-Enterprise-{manifest['version']}-Chrome"
dist = root / 'dist'
folder = dist / name
if folder.exists():
    shutil.rmtree(folder)
folder.mkdir(parents=True)
files = ['manifest.json', 'background.js', 'controller.js', 'latency.js', 'toolbar.js', 'popup.html', 'popup.css', 'popup.js', '安装与测试.txt']
for name_in in files:
    shutil.copyfile(root / name_in, folder / name_in)
archive = dist / f'{name}.zip'
with zipfile.ZipFile(archive, 'w', zipfile.ZIP_DEFLATED, compresslevel=9) as package:
    for path in sorted(folder.iterdir()):
        package.write(path, f'{folder.name}/{path.name}')
checksum = hashlib.sha256(archive.read_bytes()).hexdigest()
(dist / 'SHA256SUMS.txt').write_text(f'{checksum}  {archive.name}\n')
print(json.dumps({'archive': str(archive), 'bytes': archive.stat().st_size, 'sha256': checksum}))
