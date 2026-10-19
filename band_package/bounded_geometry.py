"""Bounded periodic neighbour enumeration with the original tie-breaking rule."""
from __future__ import annotations

import itertools
import math
import os
from pathlib import Path
import numpy as np


def check_cancelled():
    marker = os.environ.get('PERFUMER_CANCEL_FILE')
    if marker and Path(marker).exists():
        raise RuntimeError('Calculation cancelled by the user.')


def geometry_plan(lattice, frac, cutoff=6.):
    lattice = np.asarray(lattice, np.float64)
    frac = np.asarray(frac, np.float64) % 1.
    if lattice.shape != (3, 3) or frac.ndim != 2 or frac.shape[1] != 3 or not len(frac) or not np.isfinite(lattice).all() or not np.isfinite(frac).all():
        raise ValueError('Finite nonempty geometry is required.')
    if not 0 < cutoff <= 20 or abs(np.linalg.det(lattice)) < 1e-9:
        raise ValueError('Invalid cutoff or singular cell.')
    reach = np.maximum(np.ceil(cutoff * np.linalg.norm(np.linalg.inv(lattice), axis=0)), 1)
    if not np.isfinite(reach).all() or np.any(reach > 128):
        raise ValueError('RESOURCE_BUDGET: periodic image range is too large; use a better conditioned cell.')
    reach = reach.astype(int)
    nimg = math.prod(int(2*r+1) for r in reach)
    pairs = len(frac)**2 * nimg
    if len(frac) > 4096 or nimg > 100000 or pairs > 500_000_000:
        raise ValueError('RESOURCE_BUDGET: periodic neighbour work exceeds the bounded structure budget.')
    shifts = np.asarray(list(itertools.product(*(range(-r, r+1) for r in reach))), np.float64)
    return lattice, frac @ lattice, shifts, shifts @ lattice, pairs


def _rows(lattice, frac, cutoff):
    lattice, cart, shifts, offsets, pairs = geometry_plan(lattice, frac, cutoff)
    nimg = len(shifts)
    # At most 16,384 candidate vectors per chunk, independent of atom count.
    chunk = 16384
    for i in range(len(cart)):
        for start in range(0, len(cart) * nimg, chunk):
            check_cancelled()
            ids = np.arange(start, min(start + chunk, len(cart)*nimg), dtype=np.int64)
            vec = cart[ids//nimg] + offsets[ids%nimg] - cart[i]
            length = np.linalg.norm(vec, axis=1)
            keep = (length >= 1e-8) & (length < cutoff)
            yield i, ids[keep], vec[keep], length[keep], shifts, nimg


def count_neighbors(lattice, frac, cutoff=6., max_edges=250000):
    count = 0
    for _, ids, *_ in _rows(lattice, frac, cutoff):
        count += len(ids)
        if count > max_edges:
            raise ValueError('RESOURCE_BUDGET: descriptor neighbour graph exceeds the edge budget; use a smaller or less dense cell.')
    return count


def periodic_graph(lattice, frac, cutoff=6., max_neigh=32):
    if type(max_neigh) is not int or not 1 <= max_neigh <= 128:
        raise ValueError('max_neigh must be between 1 and 128.')
    src, dst, shift, vectors = [], [], [], []
    current = None
    best_ids = np.empty(0, np.int64)
    best_vec = np.empty((0, 3), np.float64)
    best_len = np.empty(0, np.float64)
    def flush(i, shifts, nimg):
        if len(best_ids):
            src.append(np.full(len(best_ids), i, np.int64))
            dst.append(best_ids//nimg)
            shift.append(shifts[best_ids%nimg])
            vectors.append(best_vec)
    for i, ids, vec, length, shifts, nimg in _rows(lattice, frac, cutoff):
        if current is not None and current != i:
            flush(current, shifts, nimg)
            best_ids, best_vec, best_len = np.empty(0, np.int64), np.empty((0, 3), np.float64), np.empty(0, np.float64)
        current = i
        if not len(ids):
            continue
        ids, vec, length = np.concatenate([best_ids, ids]), np.concatenate([best_vec, vec]), np.concatenate([best_len, length])
        direction = np.rint(vec / 1e-8).astype(np.int64)
        shell = np.rint(length / 1e-8).astype(np.int64)
        # ids as last tie-breaker preserves stable original image enumeration.
        order = np.lexsort((ids, ids//nimg, direction[:, 2], direction[:, 1], direction[:, 0], shell))[:max_neigh]
        best_ids, best_vec, best_len = ids[order], vec[order], length[order]
    if current is not None:
        flush(current, shifts, nimg)
    if not src:
        return np.zeros(0, np.int64), np.zeros(0, np.int64), np.zeros((0, 3)), np.zeros((0, 3))
    return np.concatenate(src), np.concatenate(dst), np.concatenate(shift), np.concatenate(vectors)
