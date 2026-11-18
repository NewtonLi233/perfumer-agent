"""Read actual expanded structures and extract connected periodic layers."""
from __future__ import annotations
import hashlib
import json
import math
import re
from collections import Counter, deque
from pathlib import Path
import numpy as np
from ase import Atoms
from ase.io import read, write
from ase.neighborlist import natural_cutoffs, neighbor_list

EXAMPLES = Path(__file__).resolve().parent.parent / 'examples'

# Pauling electronegativities; noble gases without a value sort last.
ELECTRONEGATIVITY = {item.split(':')[0]: float(item.split(':')[1]) for item in (
    'H:2.20 Li:0.98 Be:1.57 B:2.04 C:2.55 N:3.04 O:3.44 F:3.98 Na:0.93 Mg:1.31 Al:1.61 Si:1.90 P:2.19 S:2.58 Cl:3.16 K:0.82 Ca:1.00 Sc:1.36 Ti:1.54 V:1.63 Cr:1.66 Mn:1.55 Fe:1.83 Co:1.88 Ni:1.91 Cu:1.90 Zn:1.65 Ga:1.81 Ge:2.01 As:2.18 Se:2.55 Br:2.96 Kr:3.00 Rb:0.82 Sr:0.95 Y:1.22 Zr:1.33 Nb:1.60 Mo:2.16 Tc:1.90 Ru:2.20 Rh:2.28 Pd:2.20 Ag:1.93 Cd:1.69 In:1.78 Sn:1.96 Sb:2.05 Te:2.10 I:2.66 Xe:2.60 Cs:0.79 Ba:0.89 La:1.10 Ce:1.12 Pr:1.13 Nd:1.14 Pm:1.13 Sm:1.17 Eu:1.20 Gd:1.20 Tb:1.10 Dy:1.22 Ho:1.23 Er:1.24 Tm:1.25 Yb:1.10 Lu:1.27 Hf:1.30 Ta:1.50 W:2.36 Re:1.90 Os:2.20 Ir:2.20 Pt:2.28 Au:2.54 Hg:2.00 Tl:1.62 Pb:2.33 Bi:2.02 Po:2.00 At:2.20 Rn:2.20 Fr:0.70 Ra:0.90 Ac:1.10 Th:1.30 Pa:1.50 U:1.38 Np:1.36 Pu:1.28').split()}


def chemical_formula(symbols):
    """Reduced formula with the cation first: GaAs, WSe2, NaCl, Ga2AsP.

    Elements whose electronegativities differ by less than 0.12 keep alphabetical order (GeSi, AsP).
    """
    from math import gcd
    from functools import reduce, cmp_to_key
    counts = Counter(symbols)
    if not counts:
        return ''
    factor = reduce(gcd, counts.values())
    negativity = lambda element: ELECTRONEGATIVITY.get(element, 5.)

    def compare(first, second):
        difference = negativity(first) - negativity(second)
        return (first > second) - (first < second) if abs(difference) < 0.12 else (1 if difference > 0 else -1)
    order = sorted(sorted(counts), key=cmp_to_key(compare))
    return ''.join(element + (str(counts[element] // factor) if counts[element] // factor != 1 else '') for element in order)


def load_structure(spec, workspace=None):
    if isinstance(spec, dict):
        data = spec
    elif isinstance(spec, str) and spec.lstrip().startswith('{'):
        data = json.loads(spec)
    else:
        p = Path(str(spec))
        # GeSi was a built-in example up to 1.6.0 and stays readable for conversations saved then.
        if str(spec) in {'Si', 'WSe2', 'Al', 'GaAs', 'GeSi'}:
            p = EXAMPLES / (str(spec) + '.json')
        elif not p.is_absolute() and workspace:
            p = Path(workspace) / p
        if not p.is_file():
            raise ValueError(f'STRUCTURE_NOT_FOUND: {spec} is not a file in this conversation. Use a path returned by a tool '
                             'or an uploaded file under uploads/; a formula or MP ID is looked up with search_material_library.')
        text = decode_text(p.read_bytes())
        if p.suffix.lower() == '.json' or text.lstrip().startswith(('{', '[')):
            try:
                data = json.loads(text)
            except json.JSONDecodeError as error:
                raise ValueError(f'STRUCTURE_JSON: {p.name} is not valid JSON ({error.msg}, line {error.lineno}).') from None
        else:
            data = to_structure(read_structure_text(text, p.name), name=p.stem)
            data['source_file'] = str(p)
    data = normalise_json_structure(data)
    if isinstance(data, dict) and data.get('schema_version') == 'perfumer-fixedbands-input-v1':
        from band_input_v2 import INPUT_FIELDS, ordered_structure
        if set(data) != INPUT_FIELDS:
            raise ValueError('A fixed-rank model request must be input-only; targets and instructions are not accepted.')
        request = data
        data = {**ordered_structure(request), 'band_model_input': request}
    check_distances(to_atoms(data))  # validate before any computation
    return data


SUPPORTED_FILES = ('CIF, POSCAR/CONTCAR, extended XYZ (with Lattice=), XSF, Quantum ESPRESSO pw.x input (.in/.pwi) '
                   'or output (.out/.pwo), and JSON {"lattice": 3x3, "sites": [{"element", "frac"}]}')


def decode_text(raw):
    """Text of an uploaded file: UTF-8 with or without a byte-order mark, or UTF-16."""
    if raw[:2] in (b'\xff\xfe', b'\xfe\xff'):
        return raw.decode('utf-16', errors='replace')
    if raw[:3] == b'\xef\xbb\xbf':
        raw = raw[3:]
    try:
        return raw.decode('utf-8')
    except UnicodeDecodeError:
        return raw.decode('latin-1')


def read_structure_text(text, name='structure'):
    """Atoms from the text of a CIF, POSCAR, XYZ, XSF or Quantum ESPRESSO pw.x input or output.

    The format is recognised from the content, so the file name and extension do not matter.
    """
    from io import StringIO
    from qe_input import looks_like_pw_input, read_pw_input
    text = text.replace('\r\n', '\n').replace('\r', '\n')
    if looks_like_pw_input(text):
        return read_pw_input(text)
    first = next((line.strip() for line in text.split('\n') if line.strip()), '')
    if 'Program PWSCF' in text[:20000]:
        kind = 'espresso-out'            # the last geometry of a pw.x run
    elif re.search(r'^\s*&(?:control|system)\b', text, re.I | re.M):
        raise ValueError(f'QE_INPUT: {name} has no &SYSTEM namelist with an ATOMIC_POSITIONS card, so it holds no structure.')
    elif re.search(r'^\s*data_', text, re.M) and re.search(r'_cell_length_a|_atom_site_', text):
        kind = 'cif'
    elif 'PRIMVEC' in text and 'PRIMCOORD' in text:
        kind = 'xsf'
    elif re.fullmatch(r'\d+', first):
        kind = 'extxyz'
    else:
        kind = 'vasp'
    try:
        atoms = read(StringIO(text), index=-1, format=kind)
    except Exception as error:  # noqa: BLE001 - every reader failure becomes one message that names the formats
        raise ValueError(f'STRUCTURE_FILE: {name} could not be read as a crystal structure ({type(error).__name__}: '
                         f'{str(error)[:160]}). Supported files: {SUPPORTED_FILES}.') from None
    if kind == 'cif':
        partial = sorted({', '.join(f'{symbol} {value:g}' for symbol, value in site.items())
                          for site in (atoms.info.get('occupancy') or {}).values()
                          if len(site) > 1 or any(abs(float(value) - 1) > 1e-3 for value in site.values())})
        if partial:
            raise ValueError(f'PARTIAL_OCCUPANCY: {name} has sites with fractional occupancy ({"; ".join(partial[:4])}). '
                             'Perfumer needs an ordered structure in which every site holds one whole atom; supply an ordered '
                             'cell or supercell.')
    if abs(atoms.cell.volume) < 1e-6:
        raise ValueError(f'XYZ_NO_LATTICE: {name} has no lattice vectors. Add Lattice="ax ay az bx by bz cx cy cz" to the second '
                         'line (extended XYZ), or supply CIF or POSCAR.')
    return atoms


def read_structure_file(path):
    path = Path(path)
    return read_structure_text(decode_text(path.read_bytes()), path.name)


def normalise_json_structure(data):
    """Accept the common spellings of a JSON structure and say exactly what is missing otherwise."""
    from ase.data import atomic_numbers
    if not isinstance(data, dict):
        raise ValueError('STRUCTURE_JSON: the structure must be an object {"lattice": 3x3 in Angstrom, "sites": [{"element": "Si", "frac": [0, 0, 0]}]}.')
    if data.get('schema_version') == 'perfumer-fixedbands-input-v1':
        return data
    lattice, sites, pbc = data.get('lattice'), data.get('sites'), data.get('pbc')
    changed = False
    if isinstance(lattice, dict):        # pymatgen Structure.as_dict()
        pbc = pbc if pbc is not None else lattice.get('pbc')
        lattice, changed = lattice.get('matrix'), True
    if lattice is None or not isinstance(sites, list) or not sites:
        raise ValueError('STRUCTURE_JSON: "lattice" (3x3 in Angstrom) and a non-empty "sites" list are required.')
    try:
        matrix = np.asarray(lattice, float)
    except (TypeError, ValueError):
        matrix = np.zeros(0)
    if matrix.shape != (3, 3) or not np.isfinite(matrix).all() or abs(np.linalg.det(matrix)) < 1e-6:
        raise ValueError('STRUCTURE_JSON: "lattice" must be three finite, non-coplanar lattice vectors [[ax, ay, az], [bx, by, bz], [cx, cy, cz]] in Angstrom.')
    result = []
    for index, site in enumerate(sites):
        if not isinstance(site, dict):
            raise ValueError(f'STRUCTURE_JSON: site {index} must be an object {{"element": "Si", "frac": [x, y, z]}}.')
        element, frac = site.get('element'), site.get('frac')
        if element is None and isinstance(site.get('species'), list) and site['species']:
            species = site['species']
            if len(species) != 1 or abs(float(species[0].get('occu', 1)) - 1) > 1e-3:
                raise ValueError(f'PARTIAL_OCCUPANCY: site {index} is shared or partly occupied. Perfumer needs an ordered '
                                 'structure in which every site holds one whole atom.')
            element = species[0].get('element')
        if element is None:
            element = site.get('symbol', site.get('label'))
        symbol = re.match(r'[A-Za-z]{1,2}', element).group(0).capitalize() if isinstance(element, str) and re.match(r'[A-Za-z]', element) else None
        if symbol not in atomic_numbers and symbol and symbol[:1] in atomic_numbers and len(str(element)) > 2:
            symbol = symbol[:1]
        if symbol not in atomic_numbers or atomic_numbers[symbol] < 1:
            raise ValueError(f'STRUCTURE_JSON: site {index} needs "element" with a chemical symbol such as "Ga"; got {element!r}.')
        if frac is None and site.get('abc') is not None:
            frac = site['abc']
        if frac is None and site.get('xyz') is not None:
            try:
                frac = (np.asarray(site['xyz'], float) @ np.linalg.inv(matrix)).tolist()
            except (TypeError, ValueError):
                frac = None
        try:
            ok = frac is not None and len(frac) == 3 and all(np.isfinite(float(value)) for value in frac)
        except (TypeError, ValueError):
            ok = False
        if not ok:
            raise ValueError(f'STRUCTURE_JSON: site {index} needs "frac": [x, y, z] in fractional coordinates '
                             '(or "xyz": [x, y, z] in Angstrom).')
        if site.get('element') == symbol and site.get('frac') is frac:
            result.append(site)
        else:
            changed = True
            result.append({**{key: value for key, value in site.items() if key not in ('species', 'abc', 'xyz')},
                           'element': symbol, 'frac': [float(value) for value in frac]})
    if not changed:
        return data
    data = {**data, 'lattice': matrix.tolist(), 'sites': result}
    if pbc is not None:
        data['pbc'] = [bool(value) for value in pbc]
    return data


def check_distances(atoms):
    """Refuse atoms that sit on top of each other (a typical slip in hand-written coordinates)."""
    if len(atoms) > 2000:
        return
    cutoffs = natural_cutoffs(atoms, mult=0.4)
    first, second, distance = neighbor_list('ijd', atoms, cutoffs, max_nbins=100000)
    if len(distance):
        worst = int(np.argmin(distance))
        i, j = int(first[worst]), int(second[worst])
        raise ValueError(f'ATOMS_OVERLAP: atoms {i} ({atoms[i].symbol}) and {j} ({atoms[j].symbol}) are {float(distance[worst]):.2f} A '
                         'apart, closer than any chemical bond. Check that the coordinates are fractional (0 to 1), that no '
                         'atom is listed twice and that the lattice vectors are in Angstrom.')


def make_supercell(data, workspace, repeat):
    """Repeat the cell along its lattice vectors and save the result as a new structure file."""
    if (not isinstance(repeat, list) or len(repeat) != 3
            or any(type(value) is not int or not 1 <= value <= 8 for value in repeat) or max(repeat) == 1):
        raise ValueError('SUPERCELL: repeat must be three whole numbers from 1 to 8, for example [2, 2, 1], with at least one above 1.')
    atoms = to_atoms(data)
    if any(count > 1 and not flag for count, flag in zip(repeat, atoms.pbc)):
        raise ValueError('SUPERCELL: a slab is repeated only along its two in-plane directions; use 1 along the vacuum direction.')
    if len(atoms) * int(np.prod(repeat)) > 512:
        raise ValueError(f'SUPERCELL: the result would have {len(atoms) * int(np.prod(repeat))} atoms; the limit is 512.')
    larger = atoms.repeat(tuple(repeat))
    provenance = dict(operation='make_supercell', repeat=repeat, source_hash=fingerprint(data), source_atoms=len(atoms),
                      result_atoms=len(larger))
    for key in ('vacuum_gap_A', 'thickness_A'):
        if key in data.get('preparation', {}):
            provenance[key] = data['preparation'][key]
    metadata = {'preparation': provenance}
    if 'heterostructure' in data:
        metadata['heterostructure'] = data['heterostructure']
    prepared = to_structure(larger, name=f"{data.get('name', 'structure')}_{repeat[0]}x{repeat[1]}x{repeat[2]}", metadata=metadata)
    folder = Path(workspace) / 'prepared'
    folder.mkdir(exist_ok=True, parents=True)
    stem = 'supercell_' + fingerprint(prepared)[:12]
    json_path, cif_path = folder / (stem + '.json'), folder / (stem + '.cif')
    json_path.write_text(json.dumps(prepared, ensure_ascii=False, indent=2), encoding='utf-8')
    write(str(cif_path), larger, format='cif')
    lengths = larger.cell.lengths()
    return dict(structure=prepared, preparation=provenance, formula=chemical_formula(larger.get_chemical_symbols()),
                n_atoms=len(larger), cell_lengths_A=[float(value) for value in lengths],
                structure_path=json_path.relative_to(workspace).as_posix(),
                cif_path=cif_path.relative_to(workspace).as_posix())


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
    report = dict(formula=a.get_chemical_formula(), reduced_formula=chemical_formula(a.get_chemical_symbols()), n_atoms=len(a),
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
    stack = layer_stack(a, groups) if report['layer_count'] and report['layer_count'] > 1 else None
    if stack:
        report.update(stack)
    report['interpretation'] = (f"Slab of {report['layer_count']} stacked layers ({' / '.join(report['layer_formulas'])}, bottom to top) "
                                f"with {report['vacuum_gap_A']:.1f} A of vacuum." if stack and stack['vacuum_gap_A'] >= SLAB_VACUUM_A
                                else 'Layered cell with multiple layers, not a monolayer.' if report['layer_count'] and report['layer_count'] > 1
                                else 'One connected 2D layer; check the reported vacuum.' if report['layer_count'] == 1
                                else 'Three-dimensional crystal: its atoms are bonded in all directions, with no separate layers.'
                                if all(group['dimension'] == 3 for group in groups)
                                else 'Not an unambiguous stack of separate 2D layers.')
    return report


# Wider than any gap between the layers of a bulk crystal, narrower than the vacuum of any slab model.
SLAB_VACUUM_A = 7.0


def layer_stack(atoms, groups):
    """Heights of separate 2D layers along their common normal: stack thickness, gaps and vacuum."""
    axes = set.intersection(*(set(group['normal_axes']) for group in groups))
    if not axes:
        return None
    axis = min(axes)
    normal = np.cross(atoms.cell[(axis + 1) % 3], atoms.cell[(axis + 2) % 3])
    normal /= np.linalg.norm(normal)
    height = float(abs(atoms.cell[axis] @ normal))
    frac = atoms.get_scaled_positions()
    spans = []
    for group in groups:
        z = np.array([(frac[i] + group['offsets'][i]) @ atoms.cell.array @ normal for i in group['indices']])
        z -= math.floor(((z.max() + z.min()) / 2) / height) * height
        spans.append((float(z.min()), float(z.max()), chemical_formula([atoms[i].symbol for i in group['indices']])))
    spans.sort(key=lambda span: (span[0] + span[1]) / 2)
    gaps = [spans[(k + 1) % len(spans)][0] + (height if k == len(spans) - 1 else 0) - spans[k][1] for k in range(len(spans))]
    widest = int(np.argmax(gaps))
    order = spans[widest + 1:] + spans[:widest + 1]
    return dict(thickness_A=float(height - gaps[widest]), vacuum_gap_A=float(gaps[widest]),
                interlayer_gaps_A=[float(g) for g in gaps[widest + 1:] + gaps[:widest]],
                layer_formulas=[span[2] for span in order], stack_normal_axis=axis)


def vacuum_axes(structure, threshold=SLAB_VACUUM_A):
    """Cell axes across which the atoms leave an empty slab at least `threshold` Angstrom thick."""
    atoms = to_atoms(structure)
    frac = atoms.get_scaled_positions(wrap=True)
    cell, found = atoms.cell.array, []
    for axis in range(3):
        normal = np.cross(cell[(axis + 1) % 3], cell[(axis + 2) % 3])
        height = abs(cell[axis] @ normal) / np.linalg.norm(normal)
        values = np.sort(frac[:, axis] % 1.)
        gap = max(float(np.max(np.diff(values))) if len(values) > 1 else 0., float(values[0] + 1 - values[-1]))
        found.append(bool(gap * height >= threshold))
    return found


def path_periodicity(structure):
    """Directions with band dispersion: periodic by flag and not separated by vacuum."""
    pbc = list(structure.get('pbc', [True, True, True]))
    return [bool(flag) and not empty for flag, empty in zip(pbc, vacuum_axes(structure))]

def prepare_monolayer(data, workspace, vacuum_A=20., layer_index=None, normal_axis=None):
    vacuum_A = float(vacuum_A)
    if not 12 <= vacuum_A <= 80:
        raise ValueError('vacuum_A is the total empty inter-slab gap; use 12-80 Angstrom.')
    a = to_atoms(data); groups = components(a)
    if not groups or any(g['dimension'] != 2 or not g['normal_axes'] for g in groups):
        raise ValueError('Cannot identify separate 2D bonded layers along a cell axis. Do not cut arbitrary atomic planes; supply a slab or specify another structure. '
                         'A three-dimensional crystal has no monolayer: calculate it as bulk, without monolayer.')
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
