"""Write the inference-only form of a Perfumer-band training checkpoint.

python scripts/export-band-checkpoint.py --source best.pt --out Perfumer-band-model.pt

A training checkpoint also holds the optimizer moments, random-number state and
auxiliary heads: two thirds of its bytes, none of which inference reads. The
exported file keeps the network weights unchanged (same tensors, same dtype) with
the fields the application verifies before inference: the task, the model
configuration, the training source and data fingerprints and the training state.
It records the SHA256 of the source file and of the weights, so the exported file
can be traced back to the training archive.
"""
import argparse
import hashlib
import json
from pathlib import Path

import numpy as np
import torch

KEPT = ('config', 'fingerprints', 'model_kwargs', 'model_state', 'source_task', 'training_state')
# Run directories, job paths and scheduler settings of the training site are not inference inputs.
CONFIG = ('experiment', 'seed', 'task', 'model', 'split_policy', 'split_seed', 'precision', 'tf32',
          'numerical_precision_policy', 'dataset_counts', 'data_fingerprint', 'checkpoint_selection',
          'portable_data_contract_sha256', 'data_acceptance_sha256')


def file_sha256(path):
    with Path(path).open('rb') as stream:
        return hashlib.file_digest(stream, 'sha256').hexdigest()


def state_sha256(state):
    """Name, dtype, shape and bytes of every tensor, in name order."""
    digest = hashlib.sha256()
    for name, value in sorted(state.items()):
        array = value.detach().cpu().contiguous().numpy()
        for part in (name.encode(), str(array.dtype).encode(), str(array.shape).encode(), array.tobytes()):
            digest.update(part)
    return digest.hexdigest()


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('--source', required=True, help='Training checkpoint (best.pt)')
    parser.add_argument('--out', required=True, help='Inference checkpoint to write; an existing file is kept')
    args = parser.parse_args()
    source, out = Path(args.source).resolve(), Path(args.out).resolve()
    from numpy._core.multiarray import _reconstruct
    with torch.serialization.safe_globals([_reconstruct, np.ndarray, np.dtype, np.dtypes.UInt32DType]):
        checkpoint = torch.load(source, map_location='cpu', weights_only=True, mmap=True)
    missing = [key for key in KEPT if key not in checkpoint]
    if missing:
        raise SystemExit('Not a Perfumer-band training checkpoint: missing ' + ', '.join(missing))
    if checkpoint['model_kwargs'] != checkpoint['config']['model']:
        raise SystemExit('The checkpoint was built with model arguments that differ from its configuration.')
    state = {name: value.clone() for name, value in checkpoint['model_state'].items()}
    if any(not torch.isfinite(value).all() for value in state.values() if value.is_floating_point()):
        raise SystemExit('The checkpoint contains non-finite weights.')
    exported = {key: checkpoint[key] for key in KEPT}
    exported['model_state'] = state
    exported['config'] = {key: checkpoint['config'][key] for key in CONFIG if key in checkpoint['config']}
    exported['export'] = {
        'format': 'perfumer-band-inference-checkpoint-v1',
        'source_checkpoint_sha256': file_sha256(source), 'source_checkpoint_bytes': source.stat().st_size,
        'model_state_sha256': state_sha256(state),
        'parameter_elements': sum(value.numel() for value in state.values()),
        'omitted': sorted(set(checkpoint) - set(KEPT)),
        'omitted_config': sorted(set(checkpoint['config']) - set(CONFIG))}
    with out.open('xb') as stream:
        torch.save(exported, stream)
    with torch.serialization.safe_globals([]):
        written = torch.load(out, map_location='cpu', weights_only=True)
    if state_sha256(written['model_state']) != exported['export']['model_state_sha256']:
        raise SystemExit('The written file does not reproduce the source weights.')
    print(json.dumps({**exported['export'], 'out': str(out), 'bytes': out.stat().st_size, 'sha256': file_sha256(out),
                      'training_step': exported['training_state']['successful_updates'],
                      'epoch': exported['training_state']['epoch']}, indent=2))


if __name__ == '__main__':
    main()
