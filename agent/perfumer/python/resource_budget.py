"""Conservative pre-allocation budgets; process limits are a second line of defence."""
from __future__ import annotations

import ctypes
import os
import sys
from pathlib import Path
import numpy as np

GIB = 1024**3
PACKAGE = Path(os.environ.get('PERFUMER_BAND_PACKAGE_ROOT', Path(__file__).resolve().parents[3] / 'band_package'))
if str(PACKAGE) not in sys.path:
    sys.path.append(str(PACKAGE))
from bounded_geometry import count_neighbors, geometry_plan, check_cancelled


def available_memory():
    if os.name == 'nt':
        class Status(ctypes.Structure):
            _fields_ = [('length', ctypes.c_ulong), ('load', ctypes.c_ulong)] + [(name, ctypes.c_ulonglong) for name in ('total', 'available', 'total_page', 'available_page', 'total_virtual', 'available_virtual', 'extended')]
        status = Status(); status.length = ctypes.sizeof(status)
        if not ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(status)):
            raise RuntimeError('Cannot determine available system memory.')
        return int(status.total), int(status.available)
    try:
        values = dict(line.split(':', 1) for line in Path('/proc/meminfo').read_text().splitlines())
        return int(values['MemTotal'].split()[0])*1024, int(values['MemAvailable'].split()[0])*1024
    except (OSError, KeyError):
        return os.sysconf('SC_PHYS_PAGES')*os.sysconf('SC_PAGE_SIZE'), os.sysconf('SC_AVPHYS_PAGES')*os.sysconf('SC_PAGE_SIZE')


def budget_bytes():
    specified = os.environ.get('PERFUMER_WORKER_MEMORY_BYTES')
    if specified:
        value = int(specified)
        if not 64*1024**2 <= value <= 64*GIB:
            raise ValueError('Invalid scientific worker memory budget.')
        return value
    # Without a budget from the service: the free memory less the reserve the service keeps.
    total, free = available_memory()
    return max(0, min(8*GIB, free - max(GIB//2, int(total*.05))))


def plan_structure(structure, n_kpoints=60, *, relaxation=False, budget=None):
    check_cancelled()
    n = len(structure.get('sites', []))
    if type(n_kpoints) is not int or not 1 <= n_kpoints <= 10000:
        raise ValueError('RESOURCE_BUDGET: the sampled path must contain 1..10000 k points.')
    lattice = np.asarray(structure['lattice'], np.float64)
    frac = np.asarray([s['frac'] for s in structure['sites']], np.float64)
    _, _, shifts, _, pair_work = geometry_plan(lattice, frac)
    edges = count_neighbors(lattice, frac)
    budget = budget_bytes() if budget is None else int(budget)
    # Includes interpreter/torch, model tensors and allocator overhead. Measured for the relax model with
    # four threads (float64): 0.62 GiB committed for 3 atoms, 0.92 GiB for 48 atoms with 1,568 edges and
    # 1.77 GiB for 128 atoms with 5,888 edges: about 0.2 MiB for each edge of the cutoff graph.
    base = int((0.75 if relaxation else 2.5)*GIB)
    # MACE uses the full cutoff graph, unlike the band encoder's degree cap.
    descriptor = edges*(262144 if relaxation else 65536) + n*256*8*8
    graph = n*32*160 + min(n*len(shifts), 16384)*128
    outputs = n_kpoints*(1024*4*16 + 12*2*8) + n*1024*4*16
    fixed = base + descriptor + graph + outputs
    per_k = max(1, min(edges, n*32))*1024*4*10 + n*1024*4*16
    chunk = min(32, n_kpoints, (budget-fixed)//per_k) if not relaxation else 1
    required = fixed + (per_k if not relaxation else 0)
    if required > budget or chunk < 1:
        raise ValueError(f'RESOURCE_BUDGET: {"relaxing" if relaxation else "a calculation for"} this cell ({n} atoms, {edges} neighbour pairs) needs about '
                         f'{required/GIB:.2f} GB of memory; {budget/GIB:.2f} GB is available to the calculation. '
                         'Close other applications or use a smaller cell.')
    return dict(schema_version='perfumer-resource-budget-v1', atom_count=n, kpoint_count=n_kpoints,
        periodic_image_count=len(shifts), neighbor_pair_work=pair_work, descriptor_edge_count=edges,
        band_degree_cap=32, encoder_k_chunk=int(chunk), budget_bytes=budget,
        estimated_peak_bytes=int(fixed + (per_k*chunk if not relaxation else 0)),
        graph_candidate_chunk=16384, candidate_concurrency=1, worker_concurrency=1,
        policy='reject unsafe geometry or insufficient budget before model/feature allocations; reduce encoder k chunk without changing sampled k points',
        numerical_note='Changing the k chunk changes float32 operation shapes and may slightly change energies; this is not a change to the sampled path or a correction of ranks.',
        estimate_is_conservative=True)


def plan_qe(structure, ecutwfc, ecutrho, kgrid, valence_electrons, mpi_ranks, budget=None):
    """Conservative full k-grid upper bound; do not assume symmetry reductions."""
    budget = budget_bytes() if budget is None else int(budget)
    cell = np.asarray(structure['lattice'], float) / .529177210903
    if not np.isfinite([ecutwfc, ecutrho, valence_electrons]).all() or min(ecutwfc, ecutrho, valence_electrons) <= 0:
        raise ValueError('RESOURCE_BUDGET: invalid QE basis planning inputs.')
    nk = int(np.prod(kgrid))
    bands = int(np.ceil(valence_electrons*.6)) + 8
    plane_waves = int(np.ceil(abs(np.linalg.det(cell))*ecutwfc**1.5/(6*np.pi**2)))
    fft_points = int(np.prod(np.maximum(1, np.ceil(2*np.linalg.norm(cell, axis=1)*np.sqrt(ecutrho)/np.pi)).astype(np.int64)))
    # Wavefunction arrays for all full-grid points (disk_io=nowf), solver work,
    # density/FFT work and replicated MPI metadata. A full grid overestimates
    # irreducible k points deliberately; it is not an accuracy setting change.
    shared = plane_waves*bands*16*(nk+12) + fft_points*8*24 + bands*bands*16*16
    ranks = min(max(1, int(mpi_ranks)), 4)
    while ranks > 1 and shared + ranks*256*1024**2 + 512*1024**2 > budget:
        ranks -= 1
    estimated = shared + ranks*256*1024**2 + 512*1024**2
    if estimated > budget:
        raise ValueError(f'RESOURCE_BUDGET: conservative QE basis estimate {estimated/GIB:.2f} GiB exceeds {budget/GIB:.2f} GiB. Use a smaller cell or configure a physically justified QE setup; cutoffs/k-grid were not silently reduced.')
    return dict(budget_bytes=budget,estimated_peak_bytes=int(estimated),mpi_ranks=ranks,
        requested_mpi_ranks=int(mpi_ranks),full_grid_kpoints=nk,estimated_bands=bands,
        estimated_plane_waves=plane_waves,estimated_fft_points=fft_points,
        method='conservative plane-wave and FFT basis bound; full k-grid; no symmetry discount',
        per_rank_address_limit_bytes=budget//ranks)


def release_models():
    """Release per-job caches; the owned worker exit reclaims allocator arenas."""
    import gc
    bi = sys.modules.get('band_infer')
    if bi is not None:
        bi._MODEL_CACHE = bi._MODEL_CACHE_KEY = None
    bp = getattr(bi, 'bp_predict', None) if bi is not None else sys.modules.get('bp_predict')
    if bp is not None:
        bp._mace_calc = None
    gc.collect()
    torch = sys.modules.get('torch')
    if torch is not None and torch.cuda.is_available():
        torch.cuda.empty_cache()
