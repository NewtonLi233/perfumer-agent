"""Stack two to four 2D layers into one commensurate slab.

Each layer keeps its internal geometry. The layers are put on one in-plane
lattice (the strain of every layer is reported), oriented relative to each
other, placed in a named registry and separated by a van der Waals gap.
Rotated (moire) supercells are outside this builder.
"""
from __future__ import annotations
import json
import math
from pathlib import Path
import numpy as np
from ase import Atoms
from ase.data import atomic_numbers, covalent_radii
from ase.data.vdw import vdw_radii as BONDI
from ase.data.vdw_alvarez import vdw_radii as ALVAREZ
from ase.io import write
from structures import (ELECTRONEGATIVITY, chemical_formula, components, fingerprint, inspect_structure,
                        to_atoms, to_structure)

# name -> (rotation of the upper layer relative to the aligned orientation, upper anchor, lower anchor).
# The upper anchor atom sits directly above the lower anchor atom.
STACKINGS = {
    'AB': (0, 'cation', 'anion'),
    'AA': (0, 'cation', 'cation'),
    'BA': (0, 'anion', 'cation'),
    "AA'": (180, 'cation', 'anion'),
    "AB'": (180, 'cation', 'cation'),
    "A'B": (180, 'anion', 'anion'),
}
ALIASES = {'3R': 'AB', 'R': 'AB', 'BERNAL': 'AB', '2H': "AA'", 'H': "AA'"}
DESCRIPTIONS = {
    'AB': 'aligned layers (R-type, 3R-like): upper cation above lower anion',
    'AA': 'aligned layers (R-type): every upper atom above its counterpart',
    'BA': 'aligned layers (R-type): upper anion above lower cation',
    "AA'": 'anti-aligned layers (H-type, 2H-like): upper cation above lower anion and upper anion above lower cation',
    "AB'": 'anti-aligned layers (H-type): upper cation above lower cation',
    "A'B": 'anti-aligned layers (H-type): upper anion above lower anion',
}
CONTACT = 0.965          # closest interlayer atoms at this fraction of the sum of their van der Waals radii
MAX_REPEAT = 6
MAX_ATOMS = 300
XY_TOLERANCE_A = 0.3
Z_TOLERANCE_A = 0.5
BOHR = 0.529177210903


def vdw_radius(symbol):
    number = atomic_numbers[symbol]
    for table in (BONDI, ALVAREZ):
        if number < len(table) and np.isfinite(table[number]):
            return float(table[number])
    return 2.0


def rotation(degrees):
    angle = math.radians(degrees)
    return np.array([[math.cos(angle), -math.sin(angle)], [math.sin(angle), math.cos(angle)]])


def reduced_cell(cell):
    """Shortest right-handed in-plane basis; the obtuse choice when both lengths are equal."""
    a, b = np.array(cell[0], float), np.array(cell[1], float)
    for _ in range(200):
        if a @ a > (b @ b) * (1 + 1e-9):
            a, b = b, a
        multiple = round(float(a @ b) / float(a @ a))
        if multiple == 0:
            break
        b = b - multiple * a
    if a[0] * b[1] - a[1] * b[0] < 0:
        b = -b
    if a @ b > 1e-6 * (a @ a) and abs(np.linalg.norm(a) - np.linalg.norm(b)) < 2e-3 * np.linalg.norm(a):
        a, b = b, -a
    return np.array([a, b])


def single_layer(data, label):
    """One bonded layer in its own frame: a along x, layer normal along z."""
    atoms = to_atoms(data)
    groups = components(atoms)
    if not groups or any(group['dimension'] != 2 or not group['normal_axes'] for group in groups):
        raise ValueError(f'HETERO_LAYER: {label} is not a two-dimensional layer or a layered crystal. '
                         'Supply a monolayer, or a layered bulk structure from which one layer can be taken.')
    kinds = {(group['formula'], len(group['indices'])) for group in groups}
    if len(kinds) > 1:
        raise ValueError(f'HETERO_LAYER: {label} contains different layers ({", ".join(sorted(k[0] for k in kinds))}). '
                         'Extract the one you need with prepare_structure (layer_index) and pass its structure_path.')
    group = groups[0]
    axis = group['normal_axes'][0]
    av, bv = atoms.cell[(axis + 1) % 3], atoms.cell[(axis + 2) % 3]
    normal = np.cross(av, bv)
    normal /= np.linalg.norm(normal)
    ex = av / np.linalg.norm(av)
    frame = np.stack([ex, np.cross(normal, ex), normal], axis=1)
    frac = atoms.get_scaled_positions(wrap=False)
    positions = np.array([(frac[i] + group['offsets'][i]) @ atoms.cell.array for i in group['indices']]) @ frame
    cell = reduced_cell(np.array([av @ frame, bv @ frame])[:, :2])
    turn = rotation(-math.degrees(math.atan2(cell[0, 1], cell[0, 0])))
    cell = cell @ turn.T
    cell[0, 1] = 0.
    xy = positions[:, :2] @ turn.T
    symbols = [atoms[i].symbol for i in group['indices']]
    lengths = np.linalg.norm(cell, axis=1)
    gamma = math.degrees(math.acos(float(np.clip(cell[0] @ cell[1] / (lengths[0] * lengths[1]), -1, 1))))
    return dict(label=label, symbols=symbols, formula=chemical_formula(symbols), frac=xy @ np.linalg.inv(cell),
                z=positions[:, 2] - positions[:, 2].min(), a=float(lengths[0]), b=float(lengths[1]), gamma=gamma,
                thickness=float(np.ptp(positions[:, 2])), source_layers=len(groups), source_atoms=len(atoms))


def match_lattices(layers, max_strain, lattice):
    """Smallest repeats that put every layer on one in-plane cell within the strain limit."""
    reference = layers[0]
    for layer in layers[1:]:
        if abs(layer['gamma'] - reference['gamma']) > 2.0:
            raise ValueError('HETERO_LATTICE: the in-plane cells have different shapes: ' + lattice_text(layers) +
                             '. Layers with different lattice types cannot be stacked by this tool.')
    isotropic = abs(reference['a'] - reference['b']) < 0.02 * reference['a']

    def solve(key, repeat):
        repeats = [max(1, round(repeat * reference[key] / layer[key])) for layer in layers]
        lengths = [count * layer[key] for count, layer in zip(repeats, layers)]
        target = lengths[0] if lattice == 'lower' else lengths[-1] if lattice == 'upper' else float(np.mean(lengths))
        strains = [(target - length) / length for length in lengths]
        return repeats, target, strains

    def search(keys):
        for repeat in range(1, MAX_REPEAT + 1):
            found = [solve(key, repeat) for key in keys]
            if (all(max(abs(s) for s in item[2]) <= max_strain for item in found)
                    and (len(found) == 1 or found[0][0] == found[1][0] or not isotropic)):
                return found
        return None
    if isotropic:
        found = search(['a', 'b'])
    else:
        first, second = search(['a']), search(['b'])
        found = first + second if first and second else None
    if not found:
        raise ValueError(f'HETERO_LATTICE: the in-plane lattices do not match within {100 * max_strain:g}% for cells up to '
                         f'{MAX_REPEAT}x{MAX_REPEAT}: {lattice_text(layers)}. Raise max_strain_percent or choose layers with '
                         'compatible lattices. Rotated (moire) supercells are not built by this tool.')
    (repeats_a, length_a, strain_a), (repeats_b, length_b, strain_b) = found
    gamma = float(np.mean([layer['gamma'] for layer in layers]))
    for exact in (60., 90., 120.):
        if abs(gamma - exact) < 0.5:
            gamma = exact
    cell = np.array([[length_a, 0.], [length_b * math.cos(math.radians(gamma)), length_b * math.sin(math.radians(gamma))]])
    return cell, list(zip(repeats_a, repeats_b)), list(zip(strain_a, strain_b)), gamma


def lattice_text(layers):
    return '; '.join(f"{layer['formula']} a = {layer['a']:.3f} A, b = {layer['b']:.3f} A, gamma = {layer['gamma']:.1f} deg"
                     for layer in layers)


def lattice_rotations(cell):
    """In-plane rotation angles that map the lattice onto itself."""
    inverse, found = np.linalg.inv(cell), []
    for angle in (0, 60, 90, 120, 180, 240, 270, 300):
        image = (cell @ rotation(angle).T) @ inverse
        if np.abs(image - np.round(image)).max() < 2e-3:
            found.append(angle)
    return found


def placed(layer, repeat, cell):
    """Atoms of a repeated layer on the common cell (in-plane strain applied, heights kept)."""
    p, q = repeat
    shifts = np.array([[s, t] for s in range(p) for t in range(q)], float)
    frac = (layer['frac'][None, :, :] + shifts[:, None, :]).reshape(-1, 2) / np.array([p, q], float)
    return dict(symbols=layer['symbols'] * (p * q), xy=frac @ cell, z=np.tile(layer['z'], p * q))


def lateral(cell, delta):
    """Shortest in-plane length of each displacement modulo the lattice."""
    frac = delta @ np.linalg.inv(cell)
    frac -= np.round(frac)
    images = np.array([[s, t] for s in (-1, 0, 1) for t in (-1, 0, 1)], float)
    return np.linalg.norm((frac[..., None, :] + images) @ cell, axis=-1).min(axis=-1)


def aligning_rotations(lower, upper, cell):
    """Rotations that put the upper layer in the same orientation as the lower one.

    The layers must be the same structure type: every upper atom lands on a
    lower atom of matching height, and the element pairing keeps the order of
    electronegativity (Mo with W, Se with S; never a cation with an anion).
    """
    if len(lower['symbols']) != len(upper['symbols']):
        return []
    middle = lambda layer: layer['z'] - (layer['z'].max() + layer['z'].min()) / 2
    lower_z, upper_z = middle(lower), middle(upper)
    negativity = lambda symbol: ELECTRONEGATIVITY.get(symbol, 5.)
    found = []
    for angle in lattice_rotations(cell):
        xy = upper['xy'] @ rotation(angle).T
        for start in range(len(lower_z)):
            if abs(lower_z[start] - upper_z[0]) > Z_TOLERANCE_A:
                continue
            moved, used, pairs = xy + (lower['xy'][start] - xy[0]), set(), {}
            for index in range(len(upper_z)):
                distance = lateral(cell, lower['xy'] - moved[index])
                choice = next((int(i) for i in np.argsort(distance) if distance[i] < XY_TOLERANCE_A
                               and abs(lower_z[i] - upper_z[index]) < Z_TOLERANCE_A and int(i) not in used), None)
                if choice is None or pairs.setdefault(upper['symbols'][index], lower['symbols'][choice]) != lower['symbols'][choice]:
                    break
                used.add(choice)
            else:
                order = sorted(pairs, key=negativity)
                if all(negativity(pairs[x]) <= negativity(pairs[y]) + 1e-9 for x, y in zip(order, order[1:])):
                    found.append(angle)
                    break
    return found


def anchor(layer, choice, cell, lowest):
    """Index of the anchor atom: an element symbol, or the cation/anion of the layer, on the facing side."""
    symbols, elements = layer['symbols'], list(dict.fromkeys(layer['symbols']))
    if choice in ('cation', 'anion') and len(elements) == 1:
        if choice == 'cation':
            return 0
        distance = lateral(cell, layer['xy'] - layer['xy'][0])
        return next((int(i) for i in range(len(symbols)) if distance[i] > XY_TOLERANCE_A), 0)
    if choice in ('cation', 'anion'):
        ranked = sorted(elements, key=lambda symbol: (ELECTRONEGATIVITY.get(symbol, 5.), symbol))
        element = ranked[0] if choice == 'cation' else ranked[-1]
    elif choice in elements:
        element = choice
    else:
        raise ValueError(f'HETERO_STACKING: element {choice} is not in the layer {chemical_formula(symbols)} ({", ".join(elements)}).')
    indices = [i for i, symbol in enumerate(symbols) if symbol == element]
    heights = layer['z'][indices]
    target = heights.min() if lowest else heights.max()
    return next(i for i, height in zip(indices, heights) if abs(height - target) < 1e-3)


def contact_ratio(lower, upper, cell, gap):
    """Smallest interlayer distance over the sum of van der Waals radii, with the pair that sets it."""
    distance = lateral(cell, upper['xy'][None, :, :] - lower['xy'][:, None, :])
    height = (lower['z'].max() - lower['z'])[:, None] + (upper['z'] - upper['z'].min())[None, :] + gap
    radii = np.array([vdw_radius(s) for s in lower['symbols']])[:, None] + np.array([vdw_radius(s) for s in upper['symbols']])[None, :]
    separation = np.sqrt(distance ** 2 + height ** 2)
    i, j = np.unravel_index(np.argmin(separation / radii), separation.shape)
    return float(separation[i, j] / radii[i, j]), float(separation[i, j]), (lower['symbols'][i], upper['symbols'][j])


def contact_gap(lower, upper, cell):
    low, high = 1.0, 12.0
    if contact_ratio(lower, upper, cell, low)[0] >= CONTACT:
        return low
    for _ in range(60):
        middle = (low + high) / 2
        if contact_ratio(lower, upper, cell, middle)[0] < CONTACT:
            low = middle
        else:
            high = middle
    return round(high, 4)


def number(params, key, low, high, default=None):
    value = params.get(key, default)
    if value is None:
        return None
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value) or not low <= value <= high:
        raise ValueError(f'HETERO_INPUT: {key} must be a number from {low:g} to {high:g}.')
    return float(value)


def build_heterostructure(structures, workspace, params, sources=None):
    allowed = {'layers', 'layer_sources', 'stacking', 'upper_atom', 'lower_atom', 'twist_deg', 'shift_frac',
               'interlayer_gap_A', 'interlayer_distance_A', 'vacuum_A', 'lattice', 'max_strain_percent'}
    if not isinstance(params, dict) or set(params) - allowed:
        raise ValueError('HETERO_INPUT: unsupported parameters for build_heterostructure.')
    if not 2 <= len(structures) <= 4:
        raise ValueError('HETERO_INPUT: give two to four layers, from bottom to top.')
    name = str(params.get('stacking', 'AB')).strip().replace('’', "'").replace('′', "'")
    name = ALIASES.get(name.upper(), name.upper() if name.upper() in STACKINGS else name)
    if name not in STACKINGS:
        raise ValueError('HETERO_STACKING: stacking must be one of ' + ', '.join(f'{key} ({text})' for key, text in DESCRIPTIONS.items()) + '.')
    twist, upper_choice, lower_choice = STACKINGS[name]
    if params.get('twist_deg') is not None:
        twist = number(params, 'twist_deg', -360, 360) % 360
    upper_choice = params.get('upper_atom') or upper_choice
    lower_choice = params.get('lower_atom') or lower_choice
    shift = params.get('shift_frac', [0., 0.])
    if (not isinstance(shift, list) or len(shift) != 2
            or any(isinstance(v, bool) or not isinstance(v, (int, float)) or not math.isfinite(v) for v in shift)):
        raise ValueError('HETERO_INPUT: shift_frac must be two fractional in-plane coordinates, for example [0.333, 0.667].')
    lattice = params.get('lattice', 'average')
    if lattice not in ('average', 'lower', 'upper'):
        raise ValueError('HETERO_INPUT: lattice must be average, lower or upper.')
    max_strain = number(params, 'max_strain_percent', 0.1, 15, 5.) / 100
    gap_choice = number(params, 'interlayer_gap_A', 1.0, 12)
    distance_choice = number(params, 'interlayer_distance_A', 2.0, 30)
    if gap_choice is not None and distance_choice is not None:
        raise ValueError('HETERO_INPUT: give interlayer_gap_A or interlayer_distance_A, not both.')
    sources = sources if isinstance(sources, list) and len(sources) == len(structures) else [None] * len(structures)
    layers = [single_layer(data, f'layer {index + 1}') for index, data in enumerate(structures)]
    cell, repeats, strains, gamma = match_lattices(layers, max_strain, lattice)
    total = sum(len(layer['symbols']) * p * q for layer, (p, q) in zip(layers, repeats))
    if total > MAX_ATOMS:
        raise ValueError(f'HETERO_LATTICE: the smallest matching cell has {total} atoms (limit {MAX_ATOMS}): {lattice_text(layers)}. '
                         'Raise max_strain_percent to allow a smaller cell.')
    allowed_twists = lattice_rotations(cell)
    if not any(abs(twist - angle) < 1e-6 for angle in allowed_twists):
        raise ValueError(f'HETERO_STACKING: a twist of {twist:g} degrees does not keep this lattice commensurate. '
                         f'Allowed twists: {", ".join(str(a) for a in allowed_twists)} degrees.')
    stack = [placed(layers[0], repeats[0], cell)]
    report, bottom = [], 0.
    for index in range(1, len(layers)):
        lower, upper = stack[-1], placed(layers[index], repeats[index], cell)
        aligned = aligning_rotations(lower, upper, cell)
        turn = ((aligned[0] if aligned else 0) + twist) % 360
        upper['xy'] = upper['xy'] @ rotation(turn).T
        up, down = anchor(upper, upper_choice, cell, lowest=True), anchor(lower, lower_choice, cell, lowest=False)
        upper['xy'] = upper['xy'] + (lower['xy'][down] - upper['xy'][up]) + np.asarray(shift, float) @ cell
        thickness = (float(np.ptp(lower['z'])), float(np.ptp(upper['z'])))
        if distance_choice is not None:
            gap = distance_choice - (thickness[0] + thickness[1]) / 2
            if gap < 1.0:
                raise ValueError(f'HETERO_INPUT: interlayer_distance_A = {distance_choice:g} A is the distance between the middle '
                                 f'planes of the two layers; these layers are {thickness[0]:.2f} and {thickness[1]:.2f} A thick, so it '
                                 f'must exceed {(thickness[0] + thickness[1]) / 2 + 1:.2f} A. Omit it to use the van der Waals gap.')
        else:
            gap = gap_choice if gap_choice is not None else contact_gap(lower, upper, cell)
        ratio, closest, pair = contact_ratio(lower, upper, cell, gap)
        covalent = covalent_radii[atomic_numbers[pair[0]]] + covalent_radii[atomic_numbers[pair[1]]]
        if closest < 1.25 * covalent:
            raise ValueError(f'HETERO_OVERLAP: with this gap the closest {pair[0]}-{pair[1]} atoms of neighbouring layers are '
                             f'{closest:.2f} A apart, a bonding distance. Increase the interlayer gap or omit it.')
        over = lateral(cell, upper['xy'][None, :, :] - lower['xy'][:, None, :]) < XY_TOLERANCE_A
        overlaps = sorted({f"{upper['symbols'][j]} above {lower['symbols'][i]}" for i, j in zip(*np.nonzero(over))})
        bottom_upper = bottom + thickness[0] + gap
        report.append(dict(between=[index, index + 1], interlayer_gap_A=round(gap, 4),
            interlayer_distance_A=round(gap + (thickness[0] + thickness[1]) / 2, 4),
            closest_atoms=dict(pair=f'{pair[0]}-{pair[1]}', distance_A=round(closest, 4), van_der_waals_fraction=round(ratio, 3)),
            gap_source='interlayer_distance_A' if distance_choice is not None else 'interlayer_gap_A' if gap_choice is not None
                else f'van der Waals contact ({CONTACT} x sum of radii)',
            same_structure_type=bool(aligned), rotation_applied_deg=turn,
            orientation=('aligned' if twist % 360 == 0 else f'rotated by {twist:g} degrees') if aligned
                else 'as supplied (the layers are different structure types)' if twist % 360 == 0
                else f'rotated by {twist:g} degrees from the supplied orientation (the layers are different structure types)',
            atoms_directly_above=overlaps,
            anchor=f"{upper['symbols'][up]} above {lower['symbols'][down]}"))
        upper['z'] = upper['z'] - upper['z'].min() + bottom_upper
        bottom = bottom_upper
        stack.append(upper)
    thickness = float(max(layer['z'].max() for layer in stack))
    required = thickness + 20 * BOHR + 0.01
    vacuum = number(params, 'vacuum_A', 12, 80)
    if vacuum is None:
        vacuum = max(20., math.ceil(2 * required) / 2)
    elif vacuum <= required:
        raise ValueError(f'HETERO_INPUT: this stack is {thickness:.1f} A thick; vacuum_A must exceed {required:.1f} A '
                         '(needed for the QE 2D relaxation). Omit vacuum_A to use the default.')
    length = thickness + vacuum
    symbols = [symbol for layer in stack for symbol in layer['symbols']]
    positions = np.vstack([np.column_stack([layer['xy'], layer['z'] + vacuum / 2]) for layer in stack])
    slab = Atoms(symbols, positions=positions, cell=[[cell[0, 0], 0, 0], [cell[1, 0], cell[1, 1], 0], [0, 0, length]],
                 pbc=[True, True, False])
    slab.wrap()
    formulas = [layer['formula'] for layer in layers]
    label = '/'.join(formulas)
    start, summary = 0, []
    for index, (layer, placed_layer, repeat, strain) in enumerate(zip(layers, stack, repeats, strains)):
        count = len(placed_layer['symbols'])
        summary.append(dict(position=index + 1, formula=layer['formula'], source=sources[index], atoms=count,
            site_indices=[start, start + count - 1], repeat=list(repeat),
            source_lattice=dict(a_A=round(layer['a'], 4), b_A=round(layer['b'], 4), gamma_deg=round(layer['gamma'], 2)),
            strain_percent=dict(a=round(100 * strain[0], 3), b=round(100 * strain[1], 3)),
            thickness_A=round(layer['thickness'], 4), taken_from_layers=layer['source_layers'],
            z_range_A=[round(float(placed_layer['z'].min() + vacuum / 2), 4), round(float(placed_layer['z'].max() + vacuum / 2), 4)]))
        start += count
    lengths = np.linalg.norm(cell, axis=1)
    hetero = dict(label=label, order='bottom to top', layers=summary, stacking=name if params.get('twist_deg') is None
        and not params.get('upper_atom') and not params.get('lower_atom') and not any(shift) else 'custom',
        stacking_description=DESCRIPTIONS[name], interfaces=report,
        lattice=dict(a_A=round(float(lengths[0]), 4), b_A=round(float(lengths[1]), 4), gamma_deg=round(gamma, 2), choice=lattice),
        thickness_A=round(thickness, 4), vacuum_A=round(vacuum, 4), cell_c_A=round(length, 4), n_atoms=len(slab))
    provenance = dict(operation='build_heterostructure', source_hashes=[fingerprint(data) for data in structures],
                      result_atoms=len(slab), vacuum_gap_A=vacuum, thickness_A=thickness, bond_cutoff_scale=1.15)
    tag = name if hetero['stacking'] != 'custom' else 'custom'
    prepared = to_structure(slab, name='-'.join(formulas) + '_' + tag,
                            metadata={'preparation': provenance, 'heterostructure': hetero})
    check = inspect_structure(prepared)
    if check['layer_count'] != len(layers):
        raise ValueError('HETERO_OVERLAP: the stacked layers are bonded to each other at this gap. Increase the interlayer gap.')
    folder = Path(workspace) / 'prepared'
    folder.mkdir(exist_ok=True, parents=True)
    stem = 'heterostructure_' + fingerprint(prepared)[:12]
    json_path, cif_path = folder / (stem + '.json'), folder / (stem + '.cif')
    json_path.write_text(json.dumps(prepared, ensure_ascii=False, indent=2), encoding='utf-8')
    write(str(cif_path), slab, format='cif')
    return dict(structure=prepared, inspection=check, preparation=provenance, heterostructure=hetero,
                structure_path=json_path.relative_to(workspace).as_posix(),
                cif_path=cif_path.relative_to(workspace).as_posix())
