"""Transfer complete material batches with one contiguous buffer per tensor dtype."""
from collections import defaultdict
import torch


def move_material_batch(samples, device):
    """Copy CPU material tensors to ``device``, preserving dictionaries and values.

    CUDA copies are asynchronous from pinned buffers. ``cat(out=...)`` writes
    directly into pinned storage, avoiding an extra cat-then-pin copy. Returned
    tensors are nonoverlapping views of one destination buffer per dtype. Input
    dictionaries, tensors, and mmap storage are never modified. Non-tensor values
    retain their original objects, matching ``move_sample`` behavior.

    Dataset tensors are dense CPU tensors without gradients. Dense noncontiguous
    tensors and tensors requiring gradients also work; the latter use autograd's
    normal cat operation instead of an out buffer.
    """
    device = torch.device(device)
    result = [dict(sample) for sample in samples]
    groups = defaultdict(list)
    for sample_index, sample in enumerate(samples):
        for key, value in sample.items():
            if isinstance(value, torch.Tensor):
                if value.device.type != 'cpu' or value.layout != torch.strided:
                    raise ValueError('move_material_batch expects dense CPU input tensors')
                groups[value.dtype].append((sample_index, key, value))
    for dtype, entries in groups.items():
        flattened = [value if value.ndim == 1 else value.reshape(-1) for _, _, value in entries]
        sizes = [value.numel() for value in flattened]
        total = sum(sizes)
        if any(value.requires_grad for value in flattened):
            packed = torch.cat(flattened)
            if device.type == 'cuda':
                packed = packed.pin_memory()
        else:
            packed = torch.empty(total, dtype=dtype, device='cpu',
                                 pin_memory=device.type == 'cuda')
            torch.cat(flattened, out=packed)
        moved = packed.to(device, non_blocking=True)
        chunks = moved.split(sizes)
        for (sample_index, key, original), chunk in zip(entries, chunks):
            result[sample_index][key] = chunk if original.ndim == 1 else chunk.view(original.shape)
    return result
