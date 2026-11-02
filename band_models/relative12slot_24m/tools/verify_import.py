"""Check the exact imported source bytes without loading data, models or GPU code."""
import ast
import hashlib
import json
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


def main():
    receipt = json.loads((ROOT / 'reports/import_provenance.json').read_text('utf-8'))
    for item in receipt['files']:
        path = (ROOT / item['path']).resolve()
        if not path.is_relative_to(ROOT) or path.is_symlink():
            raise ValueError('Invalid imported path: ' + item['path'])
        payload = path.read_bytes()
        if len(payload) != item['bytes'] or hashlib.sha256(payload).hexdigest() != item['sha256']:
            raise ValueError('Imported source has changed: ' + item['path'])
    source_paths = [ROOT / item['path'] for item in receipt['files'] if item['path'].endswith('.py')]
    source_paths.extend((ROOT / 'tools').glob('*.py'))
    for path in source_paths:
        ast.parse(path.read_text('utf-8-sig'), filename=str(path))
    print(json.dumps({'status': 'passed', 'imported_files_verified': len(receipt['files']),
                      'gpu_used': False, 'dataset_opened': False}))


if __name__ == '__main__':
    main()
