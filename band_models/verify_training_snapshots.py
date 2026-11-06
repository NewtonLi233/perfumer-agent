"""Check the recorded Git source snapshots with the Python standard library."""
import ast
import hashlib
import json
from pathlib import Path


def verify_component(path):
    manifest = json.loads((path / 'source_manifest.json').read_text(encoding='utf-8'))
    for name, expected in manifest['files'].items():
        source = path / name
        if source.is_symlink() or not source.resolve().is_relative_to(path.resolve()):
            raise ValueError(f'Invalid source path {name}')
        payload = source.read_bytes()
        if hashlib.sha256(payload).hexdigest() != expected['sha256'] or len(payload) != expected['bytes']:
            raise ValueError(f'Source integrity check failed for {path.name}/{name}')
        if name.endswith('.py'):
            ast.parse(payload.decode('utf-8-sig'), filename=name)
        if name.endswith('.json'):
            json.loads(payload)
    example = manifest.get('example')
    if example:
        payload = (path / example['file']).read_bytes()
        if len(payload.splitlines()) != 1 or hashlib.sha256(payload).hexdigest() != example['source_line_sha256']:
            raise ValueError('Expected one byte-identical TRAIN record')
        row = json.loads(payload)
        if set(row) != {'instruction', 'input', 'output'} or not all(isinstance(x, str) for x in row.values()):
            raise ValueError('Expected the original instruction/input/output JSONL envelope')
        inputs = json.loads(row['input'])
        outputs = json.loads(row['output'])
        if inputs['target_kind'] != 'metal_fermi_window' or outputs['energy_reference'] != 'fermi_zero':
            raise ValueError('Expected a metal with the EF reference convention')
        spectra = outputs['eigenvalues_ev']
        if (len(spectra) != example['channels'] or any(len(spin) != example['kpoints'] for spin in spectra)
                or any(len(energies) != 12 for spin in spectra for energies in spin)):
            raise ValueError('Unexpected reference spectrum dimensions')
    return {'component': path.name, 'files': len(manifest['files']), 'parameters': manifest['parameters']['total']}


if __name__ == '__main__':
    components = sorted(Path(__file__).resolve().parent.glob('relative12slot_*/source_manifest.json'))
    if not components:
        raise RuntimeError('No training snapshots found')
    print(json.dumps([verify_component(m.parent) for m in components], indent=2))
