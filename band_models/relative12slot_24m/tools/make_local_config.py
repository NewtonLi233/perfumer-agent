"""Bind the frozen 24M settings to an independently prepared dataset and a new run."""
import argparse
import hashlib
import json
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--prepared', type=Path, required=True)
    parser.add_argument('--run-dir', type=Path, required=True)
    parser.add_argument('--output', type=Path, required=True)
    parser.add_argument('--device', choices=['cpu', 'cuda'], default='cuda')
    args = parser.parse_args()
    prepared, run, output = args.prepared.resolve(), args.run_dir.resolve(), args.output.resolve()
    if output.exists() or run.exists():
        raise FileExistsError('Use a new configuration path and a new run directory')
    reference = json.loads((ROOT / 'reference_metadata/manifest.json').read_text('utf-8'))
    manifest = json.loads((prepared / 'manifest.json').read_text('utf-8'))
    for key in ('status', 'contract', 'source_sha256', 'source_bytes', 'records', 'split_counts', 'seed', 'cutoff_angstrom'):
        if manifest.get(key) != reference[key]:
            raise ValueError('Prepared dataset differs from this release: ' + key)
    if manifest.get('source_subset_limit') or manifest.get('excluded_records') != 0:
        raise ValueError('A full, unfiltered preparation is required')
    for name in ('records.jsonl', 'feature_schema.json', 'normalization.json'):
        with (prepared / name).open('rb') as handle:
            digest = hashlib.file_digest(handle, 'sha256').hexdigest()
        if digest != manifest['metadata_sha256'][name]:
            raise ValueError('Prepared metadata checksum mismatch: ' + name)
    source = Path(manifest['source_path'])
    if not source.is_file() or source.stat().st_size != manifest['source_bytes']:
        raise ValueError('Prepared source is missing or has a different size')
    config = json.loads((ROOT / 'configs/train_24m.json').read_text('utf-8'))
    config.update(prepared_dir=str(prepared), run_dir=str(run), source_jsonl=str(source), device=args.device)
    output.parent.mkdir(parents=True, exist_ok=True)
    with output.open('x', encoding='utf-8', newline='\n') as handle:
        json.dump(config, handle, ensure_ascii=False, indent=2)
        handle.write('\n')
    print(json.dumps({'config': str(output), 'prepared_fingerprint': manifest['fingerprint'],
                      'matches_original_fingerprint': manifest['fingerprint'] == reference['fingerprint'],
                      'training_started': False}))


if __name__ == '__main__':
    main()
