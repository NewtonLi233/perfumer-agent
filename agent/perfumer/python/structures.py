"""Read actual expanded structures and extract connected periodic layers."""
from __future__ import annotations
import hashlib
import json
from collections import Counter, deque
from pathlib import Path
import numpy as np
from ase import Atoms
from ase.io import read, write
from ase.neighborlist import natural_cutoffs, neighbor_list

EXAMPLES = Path(__file__).resolve().parent.parent / 'examples'

def load_structure(spec, workspace=None):
    if isinstance(spec, dict):
        data = spec
    elif isinstance(spec, str) and spec.lstrip().startswith('{'):
        data = json.loads(spec)
    else:
        p = Path(str(spec))
        if str(spec) in {'Si', 'GeSi', 'Al'}:
            p = EXAMPLES / (str(spec) + '.json')
        elif not p.is_absolute() and workspace:
            p = Path(workspace) / p
        if not p.is_file():
            raise ValueError(f'Structure file does not exist: {p}')
        if p.suffix.lower() == '.json':
            data = json.loads(p.read_text(encoding='utf-8-sig'))
        else:
            atoms = read(str(p))
            data = to_structure(atoms, name=p.stem)
            data['source_file'] = str(p)
    if isinstance(data, dict) and data.get('schema_version') == 'perfumer-fixedbands-input-v1':
        from band_input_v2 import INPUT_FIELDS, ordered_structure
        if set(data) != INPUT_FIELDS:
            raise ValueError('A fixed-rank model request must be input-only; targets and instructions are not accepted.')
        request = data
        data = {**ordered_structure(request), 'band_model_input': request}
    to_atoms(data)  # validate before any computation
    return data

def to_atoms(data):
    if not isinstance(data.get('sites'), list) or not 1 <= len(data['sites']) <= 4096:
        raise ValueError('RESOURCE_BUDGET: structure must contain 1..4096 ordered atomic sites.')
    cell = np.asarray(data['lattice'], float)
    frac = np.asarray([s['frac'] for s in data['sites']], float)
    if cell.shape != (3, 3) or abs(np.linalg.det(cell)) < 1e-6 or not np.isfinite(cell).all():
        raise ValueError('A finite, non-singular 3x3 lattice is required.')
    if frac.shape != (len(data['sites']), 3) or not len(frac) or not np.isfinite(frac).all():
        raise ValueError('Nonempty finite atomic coordinates are required.')
    return Atoms([s['element'] for s in data['sites']], scaled_positions=frac,
                 cell=cell, pbc=data.get('pbc', [True, True, True]))

def to_structure(atoms, name='structure', metadata=None):
    result = dict(name=name, formula=atoms.get_chemical_formula(),
                  lattice=atoms.cell.array.tolist(), pbc=atoms.pbc.tolist(),
                  sites=[dict(element=s, frac=f) for s, f in
                         zip(atoms.get_chemical_symbols(), atoms.get_scaled_positions(wrap=False).tolist())])
    if metadata:
        result.update(metadata)
    return result

def fingerprint(data):
    a = to_atoms(data)
    # A cell translation is equivalent only along periodic directions. In a
    # slab, wrapping z would let a changed geometry reuse a saved QE result.
    frac = a.get_scaled_positions(wrap=False)
    frac[:, a.pbc] %= 1
    frac = np.round(frac, 8)
    frac[:, a.pbc] %= 1
    frac[frac == 0] = 0.  # canonicalize negative zero
    value = [a.get_chemical_symbols(), np.round(a.cell.array, 8).tolist(),
             frac.tolist(), a.pbc.tolist()]
    return hashlib.sha256(json.dumps(value, sort_keys=True).encode()).hexdigest()

def components(atoms, scale=1.15):
    """Bond graph components plus rank of their periodic translation cycles."""
    a = atoms.copy()
    a.pbc = True  # distinguish isolated layers from bonds across cell boundaries
    from resource_budget import count_neighbors
    cutoffs = natural_cutoffs(a, mult=scale)
    count_neighbors(a.cell.array, a.get_scaled_positions(), cutoff=2*max(cutoffs), max_edges=100000)
    ii, jj, shifts = neighbor_list('ijS', a, cutoffs, max_nbins=100000)
    graph = [[] for _ in a]
    for i, j, shift in zip(ii, jj, shifts):
        graph[int(i)].append((int(j), shift))
    unseen = set(range(len(a)))
    found = []
    while unseen:
        first = min(unseen)
        offsets = {first: np.zeros(3, int)}
        queue = deque([first]); cycles = []
        while queue:
            i = queue.popleft(); unseen.discard(i)
            for j, shift in graph[i]:
                candidate = offsets[i] + shift
                if j not in offsets:
                    offsets[j] = candidate; queue.append(j)
                else:
                    cycle = candidate - offsets[j]
                    if np.any(cycle):
                        cycles.append(cycle)
        ids = sorted(offsets)
        cycle_array = np.asarray(cycles, int).reshape(-1, 3)
        rank = int(np.linalg.matrix_rank(cycle_array.astype(float))) if cycles else 0
        axes = [k for k in range(3) if rank == 2 and np.all(cycle_array[:, k] == 0)]
        found.append(dict(indices=ids, offsets=offsets, dimension=rank, normal_axes=axes,
                          formula=a[ids].get_chemical_formula()))
    return found

def inspect_structure(data):
    a = to_atoms(data)
    groups = components(a)
    layers = [g for g in groups if g['dimension'] == 2]
    report = dict(formula=a.get_chemical_formula(), n_atoms=len(a),
                  cell_lengths_A=a.cell.lengths().tolist(), cell_angles_deg=a.cell.angles().tolist(),
                  structure_hash=fingerprint(data),
                  components=[{k: g[k] for k in ['indices', 'dimension', 'normal_axes', 'formula']}
                              for g in groups],
                  layer_count=len(layers) if len(layers) == len(groups) else None,
                  method='Periodic bond connectivity, covalent radii x 1.15; not inferred from cell c alone.')
    if len(layers) == 1 and layers[0]['normal_axes'] == [2]:
        frac = a.get_scaled_positions()
        normal = np.cross(a.cell[0], a.cell[1]); normal /= np.linalg.norm(normal)
        z = np.array([(frac[i] + layers[0]['offsets'][i]) @ a.cell @ normal for i in layers[0]['indices']])
        report.update(thickness_A=float(np.ptp(z)), vacuum_gap_A=float(abs(a.cell[2] @ normal) - np.ptp(z)))
    report['interpretation'] = ('Layered cell with multiple layers, not a monolayer.' if report['layer_count'] and report['layer_count'] > 1
                                else 'One connected 2D layer; check the reported vacuum.' if report['layer_count'] == 1
                                else 'Not an unambiguous stack of separate 2D layers.')
    return report

def prepare_monolayer(data, workspace, vacuum_A=20., layer_index=None, normal_axis=None):
    vacuum_A = float(vacuum_A)
    if not 12 <= vacuum_A <= 80:
        raise ValueError('vacuum_A is the total empty inter-slab gap; use 12-80 Angstrom.')
    a = to_atoms(data); groups = components(a)
    if not groups or any(g['dimension'] != 2 or not g['normal_axes'] for g in groups):
        raise ValueError('Cannot identify separate 2D bonded layers along a cell axis. Do not cut arbitrary atomic planes; supply a slab or specify another structure.')
    if layer_index is None:
        if len({(g['formula'], len(g['indices'])) for g in groups}) > 1:
            raise ValueError('Inequivalent layer compositions: inspect_structure first and select layer_index explicitly.')
        layer_index = 0
    if not 0 <= int(layer_index) < len(groups):
        raise ValueError('layer_index is outside the detected layers.')
    group = groups[int(layer_index)]
    axis = group['normal_axes'][0] if normal_axis is None else int(normal_axis)
    if axis not in group['normal_axes']:
        raise ValueError('Requested normal axis cuts periodic bonds; extraction refused.')
    plane = [i for i in range(3) if i != axis]
    av, bv = a.cell[plane]
    normal = np.cross(av, bv); normal /= np.linalg.norm(normal)
    ex = av / np.linalg.norm(av); ey = np.cross(normal, ex)
    rotation = np.stack([ex, ey, normal], axis=1)
    frac = a.get_scaled_positions(wrap=False)
    positions = np.array([(frac[i] + group['offsets'][i]) @ a.cell for i in group['indices']]) @ rotation
    thickness = float(np.ptp(positions[:, 2]))
    length = thickness + vacuum_A
    # QE 2D Coulomb cutoff also needs room for the electron-density tails.
    if length <= 2 * (thickness + 5.291772109):
        raise ValueError('Vacuum too small for QE 2D isolation; increase vacuum_A.')
    cell = np.stack([av @ rotation, bv @ rotation, [0, 0, length]])
    positions[:, 2] += length / 2 - (positions[:, 2].max() + positions[:, 2].min()) / 2
    slab = Atoms(a[group['indices']].get_chemical_symbols(), positions=positions,
                 cell=cell, pbc=[True, True, False])
    slab.wrap()
    provenance = dict(operation='extract_monolayer', source_hash=fingerprint(data),
                      source_atoms=len(a), source_layers=len(groups), selected_layer=int(layer_index),
                      selected_atom_indices=group['indices'], normal_axis=axis,
                      result_atoms=len(slab), vacuum_gap_A=vacuum_A, thickness_A=thickness,
                      bond_cutoff_scale=1.15)
    prepared = to_structure(slab, name=data.get('name', 'structure') + '_monolayer',
                            metadata={'preparation': provenance})
    check = inspect_structure(prepared)
    if check['layer_count'] != 1:
        raise ValueError('Extracted structure did not validate as one connected layer.')
    folder = Path(workspace) / 'prepared'; folder.mkdir(exist_ok=True, parents=True)
    stem = 'monolayer_' + fingerprint(prepared)[:12]
    json_path = folder / (stem + '.json'); cif_path = folder / (stem + '.cif')
    json_path.write_text(json.dumps(prepared, ensure_ascii=False, indent=2), encoding='utf-8')
    write(str(cif_path), slab, format='cif')
    return dict(structure=prepared, inspection=check, preparation=provenance,
                structure_path=json_path.relative_to(workspace).as_posix(),
                cif_path=cif_path.relative_to(workspace).as_posix())
