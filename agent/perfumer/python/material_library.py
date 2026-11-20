"""Read-only access to the packaged crystal inputs, with conservative geometry matching.

This index identifies the same ordered cell and sites, including a rigid change
of the Cartesian reference frame. It does not search axis permutations, origin
shifts, primitive/conventional cells, or supercells, and it does not certify
that any stored geometry completed a local QE calculation.
"""
from __future__ import annotations

from collections import Counter
from contextlib import closing
from functools import lru_cache
import hashlib
import json
import math
import os
from pathlib import Path
import re
import secrets
import sqlite3

import numpy as np
from ase.data import atomic_numbers
from ase.geometry import find_mic
from scipy.optimize import linear_sum_assignment
from material_library_codec import decode_input_json


PROJECT_ROOT = Path(__file__).resolve().parents[3]
DATABASE_NAME = 'library.sqlite3'
MANIFEST_NAME = 'manifest.json'
INDEX_VERSION = 'same-cell-element-bijection-v1'
MATCH_VERSION = 'same-cell-rigid-frame-element-bijection-v1'
LATTICE_ATOL_A = 1e-6
SITE_ATOL_A = 1e-6
SEARCH_LIMIT = 20
SEARCH_OFFSET_LIMIT = 10000


def _reduced_composition(counts):
    if (not counts or any(element not in atomic_numbers or atomic_numbers[element] <= 0
                          or type(count) is not int or not 0 < count <= 1000000
                          for element, count in counts.items())):
        raise ValueError('A composition requires valid elements and positive integer counts.')
    divisor = math.gcd(*counts.values())
    return canonical_json(sorted((element, count // divisor) for element, count in counts.items()))


def formula_composition_key(formula):
    """Parse bounded integer formulas, including nested groups, without guessing names."""
    if not isinstance(formula, str) or not formula.strip() or len(formula) > 256:
        raise ValueError('query must be a formula or exact mp-ID of at most 256 characters.')
    formula = formula.strip().translate(str.maketrans('₀₁₂₃₄₅₆₇₈₉', '0123456789'))
    position = 0

    def number():
        nonlocal position
        start = position
        while position < len(formula) and formula[position] in '0123456789':
            position += 1
        value = int(formula[start:position]) if position > start else 1
        if not 0 < value <= 1000000:
            raise ValueError('Formula counts must be positive integers no greater than 1000000.')
        return value

    def group(depth=0, closing_char=None):
        nonlocal position
        if depth > 8:
            raise ValueError('Formula nesting is too deep.')
        counts = Counter()
        while position < len(formula):
            char = formula[position]
            if char.isspace():
                position += 1
                continue
            if char in ')]':
                if char != closing_char or not counts:
                    raise ValueError('Formula contains an empty or mismatched group.')
                position += 1
                return counts
            if char in '([':
                position += 1
                nested = group(depth + 1, ')' if char == '(' else ']')
                multiplier = number()
                counts.update({element: amount * multiplier for element, amount in nested.items()})
            else:
                match = re.match(r'[A-Z][a-z]?', formula[position:])
                if not match or match[0] not in atomic_numbers or atomic_numbers[match[0]] <= 0:
                    raise ValueError('Use a chemical formula with valid elements and integer counts, or an exact mp-ID.')
                element = match[0]
                position += len(element)
                counts[element] += number()
            if sum(counts.values()) > 1000000:
                raise ValueError('Formula atom count exceeds the supported limit.')
        if closing_char:
            raise ValueError('Formula contains an unclosed group.')
        return counts

    return _reduced_composition(group())


def _record_number(record_id):
    if isinstance(record_id, bool) or not isinstance(record_id, (int, str)):
        raise ValueError('record_id must be a positive library record number.')
    if isinstance(record_id, str) and (len(record_id) > 19 or not record_id.isascii() or not record_id.isdecimal()):
        raise ValueError('record_id must be a positive library record number.')
    number = int(record_id)
    if number < 1 or number > 2**63 - 1:
        raise ValueError('record_id must be a positive library record number.')
    return number


def canonical_json(value):
    return json.dumps(value, sort_keys=True, separators=(',', ':'),
                      ensure_ascii=False, allow_nan=False)


def input_sha256(value):
    return hashlib.sha256(canonical_json(value).encode('utf-8')).hexdigest()


def normalize_structure(structure):
    """Convert app or input-only JSONL geometry without rounding or reordering.

Absent PBC means the dataset's ordinary 3D periodic crystal convention. Partial
occupancies and conflicting site species are rejected, never guessed.
    """
    if not isinstance(structure, dict):
        raise ValueError('Structure must be an object.')
    raw_lattice = structure.get('lattice')
    lattice = np.asarray(raw_lattice.get('matrix') if isinstance(raw_lattice, dict)
                         else raw_lattice, dtype=np.float64)
    if (lattice.shape != (3, 3) or not np.isfinite(lattice).all()
            or abs(float(np.linalg.det(lattice))) < 1e-6):
        raise ValueError('A finite, nonsingular 3x3 lattice in Angstrom is required.')
    raw_pbc = structure.get('pbc', raw_lattice.get('pbc', [True] * 3)
                            if isinstance(raw_lattice, dict) else [True] * 3)
    if (not isinstance(raw_pbc, (list, tuple, np.ndarray)) or len(raw_pbc) != 3
            or any(not isinstance(v, (bool, np.bool_)) for v in raw_pbc)):
        raise ValueError('PBC must contain exactly three booleans.')
    pbc = [bool(v) for v in raw_pbc]
    raw_sites = structure.get('sites')
    if not isinstance(raw_sites, list) or not raw_sites:
        raise ValueError('A nonempty site list is required.')
    sites = []
    for site in raw_sites:
        if not isinstance(site, dict):
            raise ValueError('Each atomic site must be an object.')
        element = site.get('element')
        if 'species' in site:
            species = site['species']
            if not isinstance(species, list) or len(species) != 1 or not isinstance(species[0], dict):
                raise ValueError('Disordered or mixed-occupancy sites are unsupported.')
            occupant = species[0]
            occupancy = float(occupant.get('occu', occupant.get('occupancy', 1.0)))
            if not np.isfinite(occupancy) or abs(occupancy - 1.0) > 1e-8:
                raise ValueError('Partial site occupancy is unsupported.')
            if element is not None and element != occupant.get('element'):
                raise ValueError('Conflicting elements on the same site.')
            element = occupant.get('element')
        if not isinstance(element, str) or element not in atomic_numbers or atomic_numbers[element] <= 0:
            raise ValueError(f'Unsupported element symbol: {element!r}')
        frac = np.asarray(site.get('frac', site.get('abc')), dtype=np.float64)
        if frac.shape != (3,) or not np.isfinite(frac).all():
            raise ValueError('Each site requires three finite fractional coordinates.')
        sites.append({'element': element, 'frac': frac.tolist()})
    return {'lattice': lattice.tolist(), 'pbc': pbc, 'sites': sites}


def library_index_fields(structure):
    """Stable candidate metadata; the structure hash alone is not a match proof."""
    structure = normalize_structure(structure)
    lattice = np.round(np.asarray(structure['lattice']), 8)
    lattice[lattice == 0] = 0.0
    frac = np.asarray([site['frac'] for site in structure['sites']])
    pbc = np.asarray(structure['pbc'], dtype=bool)
    frac[:, pbc] %= 1.0
    frac = np.round(frac, 8)
    frac[:, pbc] %= 1.0
    frac[frac == 0] = 0.0
    species = [site['element'] for site in structure['sites']]
    rows = sorted((element, *position.tolist()) for element, position in zip(species, frac))
    signature = {'version': INDEX_VERSION, 'lattice': lattice.tolist(),
                 'pbc': structure['pbc'], 'sites': rows}
    return {'composition_key': canonical_json(sorted(Counter(species).items())),
            'pbc_key': ''.join('1' if value else '0' for value in pbc),
            'n_atoms': len(species), 'structure_key': input_sha256(signature)}


def _library_directory(library_dir=None):
    if library_dir is not None:
        return Path(library_dir).resolve()
    configured = os.environ.get('PERFUMER_MATERIAL_LIBRARY_DIR')
    if configured:
        return Path(configured).resolve()
    data = Path(os.environ.get('PERFUMER_DATA_DIR', PROJECT_ROOT / 'data'))
    return (data / 'material-library').resolve()


def status(library_dir=None):
    """Read the local manifest; never build a library or scan the source JSONL."""
    folder = _library_directory(library_dir)
    database = folder / DATABASE_NAME
    manifest_file = folder / MANIFEST_NAME
    result = {'status': 'unavailable', 'available': False,
              'database_path': str(database), 'matching_version': MATCH_VERSION}
    if not database.is_file() or not manifest_file.is_file():
        return {**result, 'reason': 'library_not_installed'}
    try:
        manifest = json.loads(manifest_file.read_text(encoding='utf-8-sig'))
        if not isinstance(manifest, dict):
            raise ValueError('Manifest must be an object.')
        if manifest.get('status') in {'building', 'incomplete', 'failed'}:
            return {**result, 'reason': 'library_not_ready', 'manifest': manifest}
    except (OSError, ValueError) as exc:
        return {**result, 'reason': 'invalid_manifest', 'error': str(exc)}
    return {**result, 'status': 'ready', 'available': True, 'manifest': manifest}


def _connect(library_dir=None):
    database = _library_directory(library_dir) / DATABASE_NAME
    connection = sqlite3.connect(database.as_uri() + '?mode=ro', uri=True, timeout=5)
    connection.row_factory = sqlite3.Row
    connection.execute('PRAGMA query_only=ON')
    return connection


def match_same_cell(query, reference, lattice_atol_A=LATTICE_ATOL_A,
                    site_atol_A=SITE_ATOL_A):
    """Return a query-index -> reference-index bijection, or None.

Only lattice-vector differences <= 1e-6 A after rigid frame alignment and
periodic minimum-image site distances <= 1e-6 A are allowed by default.
Species and PBC must agree exactly. The ordered fractional basis is preserved.
An assignment is constrained to the tolerance before optimization, preventing
two query atoms from sharing one reference atom or a least-sum false match.
    """
    query = normalize_structure(query)
    reference = normalize_structure(reference)
    if (not np.isfinite([lattice_atol_A, site_atol_A]).all()
            or lattice_atol_A <= 0 or site_atol_A <= 0):
        raise ValueError('Matching tolerances must be finite and positive.')
    q_species = [s['element'] for s in query['sites']]
    r_species = [s['element'] for s in reference['sites']]
    if query['pbc'] != reference['pbc'] or Counter(q_species) != Counter(r_species):
        return None
    q_cell = np.asarray(query['lattice'])
    r_cell = np.asarray(reference['lattice'])
    # ASE/CIF canonicalizes the Cartesian cell frame while preserving fractional
    # coordinates. Orthogonal Procrustes admits only a rigid frame change, not
    # strain or cell-axis relabeling. Reflections are valid frame changes too.
    left, _, right = np.linalg.svd(q_cell.T @ r_cell)
    frame_transform = left @ right
    lattice_error = float(np.linalg.norm(q_cell @ frame_transform - r_cell, axis=1).max())
    if lattice_error > lattice_atol_A:
        return None
    q_frac = np.asarray([s['frac'] for s in query['sites']])
    r_frac = np.asarray([s['frac'] for s in reference['sites']])
    pbc = np.asarray(query['pbc'], dtype=bool)
    # Compare fractional site placement in both almost-identical cells. This
    # avoids making a periodic integer wrapping depend on coordinate magnitude.
    q_frac[:, pbc] %= 1.0
    r_frac[:, pbc] %= 1.0
    mapping = [-1] * len(q_species)
    maximum_distance = 0.0
    for element in sorted(set(q_species)):
        qi = np.flatnonzero(np.asarray(q_species) == element)
        ri = np.flatnonzero(np.asarray(r_species) == element)
        delta = q_frac[qi, None, :] - r_frac[None, ri, :]
        distances = []
        for cell in (q_cell, r_cell):
            _, lengths = find_mic((delta @ cell).reshape(-1, 3), cell, pbc=pbc)
            distances.append(lengths.reshape(len(qi), len(ri)))
        distance = np.maximum(*distances)
        allowed = distance <= site_atol_A
        if not allowed.any(axis=0).all() or not allowed.any(axis=1).all():
            return None
        cost = np.where(allowed, distance / site_atol_A, len(qi) + 1.0)
        rows, columns = linear_sum_assignment(cost)
        if not allowed[rows, columns].all():
            return None
        maximum_distance = max(maximum_distance, float(distance[rows, columns].max()))
        for row, column in zip(rows, columns):
            mapping[int(qi[row])] = int(ri[column])
    return {'query_to_library_atom_indices': mapping,
            'max_site_distance_A': maximum_distance, 'max_lattice_difference_A': lattice_error,
            'query_to_library_cartesian_transform': frame_transform.tolist(),
            'rigid_cell_frame_change': bool(np.max(np.abs(frame_transform - np.eye(3))) > 1e-8)}


def _record_summary(row, mapping):
    provenance = json.loads(row['provenance_json']) if row['provenance_json'] else {}
    return {'record_id': row['record_number'], 'record_number': row['record_number'],
            'mp_id': row['mp_id'], 'source_line': row['source_line'],
            'source_row_sha256': row['source_row_sha256'], 'input_sha256': row['input_sha256'],
            'engine': row['engine'], 'engine_verified': bool(row['engine_verified']),
            'provenance_verified': bool(row['provenance_verified']),
            'provenance': provenance, **mapping}


def _input_summary(value):
    conditions = value.get('physical_conditions', {})
    known = conditions.get('known_mask', {})
    precision = conditions.get('precision', {})
    spin = conditions.get('spin', {})
    request = value.get('band_request', {})
    return {'target_kind': value.get('target_kind'),
            'energy_reference': request.get('energy_reference'),
            'n_kpoints': len(value.get('k_geometry', {}).get('kpoints_fractional', [])),
            'spin_representation': spin.get('representation'),
            'spin_orbit': {'value': spin.get('spin_orbit'),
                           'known': bool(known.get('spin', {}).get('spin_orbit'))},
            'plane_wave_cutoff_ev': {'value': precision.get('plane_wave_cutoff_ev'),
                                    'known': bool(known.get('precision', {}).get('plane_wave_cutoff_ev'))},
            'occupations': conditions.get('occupations', {}),
            'hubbard_enabled': {'value': conditions.get('hubbard', {}).get('enabled'),
                                'known': bool(known.get('hubbard', {}).get('enabled'))}}


def lookup_structure(structure, library_dir=None):
    """Find all verified same-cell input groups; never silently pick conditions.

Missing/broken libraries and unmatched inputs return status=none, so ordinary
structure-only inference remains available. Matched records sharing the exact
same canonical input digest are one equivalent-input group. Different complete
inputs remain ambiguous even if their geometry is identical.
    """
    policy = {'version': MATCH_VERSION, 'lattice_atol_A': LATTICE_ATOL_A,
              'site_atol_A': SITE_ATOL_A, 'atom_permutation_allowed': True,
              'periodic_integer_wrap_allowed': True,
              'rigid_cartesian_frame_change_allowed': True,
              'axis_permutations_origin_shifts_or_supercells_allowed': False}
    base = {'status': 'none', 'matches': [], 'matching': policy}
    library = status(library_dir)
    if not library['available']:
        return {**base, 'reason': library['reason']}
    try:
        query = normalize_structure(structure)
        fields = library_index_fields(query)
    except (ValueError, TypeError, KeyError) as exc:
        return {**base, 'reason': 'invalid_structure', 'error': str(exc)}
    groups = {}
    candidates_checked = 0
    try:
        with closing(_connect(library_dir)) as connection:
            # Rounded geometry hashes are deliberately not exclusive filters:
            # values on opposite rounding-bin boundaries can still be equal
            # within the documented precision. Formula alone is never proof.
            candidates = connection.execute('''SELECT record_number, mp_id, source_line,
                source_row_sha256, structure_json, input_sha256, engine,
                engine_verified, provenance_json, provenance_verified FROM records
                WHERE composition_key=? AND pbc_key=? AND n_atoms=? ORDER BY record_number''',
                (fields['composition_key'], fields['pbc_key'], fields['n_atoms']))
            for row in candidates:
                candidates_checked += 1
                reference = json.loads(row['structure_json'])
                mapping = match_same_cell(query, reference)
                if mapping is None:
                    continue
                digest = row['input_sha256']
                if not isinstance(digest, str) or len(digest) != 64:
                    raise ValueError('Library input digest is invalid.')
                summary = _record_summary(row, mapping)
                if digest not in groups:
                    stored = connection.execute('SELECT input_json FROM records WHERE record_number=?',
                                                (row['record_number'],)).fetchone()
                    value = json.loads(decode_input_json(stored['input_json']))
                    if input_sha256(value) != digest:
                        raise ValueError('Matched material input failed its SHA256 verification.')
                    groups[digest] = {**summary, 'equivalent_record_ids': [],
                                      'equivalent_records': [], 'input_summary': _input_summary(value)}
                groups[digest]['equivalent_record_ids'].append(summary['record_id'])
                groups[digest]['equivalent_records'].append(summary)
    except (sqlite3.Error, OSError, ValueError, TypeError, KeyError) as exc:
        return {**base, 'reason': 'library_unavailable', 'error': str(exc)}
    matches = list(groups.values())
    result = {**base, 'matches': matches, 'candidates_checked': candidates_checked,
              'input_group_count': len(matches),
              'matched_record_count': sum(len(group['equivalent_record_ids']) for group in matches)}
    if not matches:
        return {**result, 'reason': 'no_same_cell_match'}
    if len(matches) > 1:
        return {**result, 'status': 'ambiguous', 'reason': 'multiple_distinct_inputs'}
    return {**result, 'status': 'matched', 'reason': 'one_equivalent_input_group',
            'record_id': matches[0]['record_id'],
            'query_to_library_atom_indices': matches[0]['query_to_library_atom_indices']}


def load_input(record_id, library_dir=None):
    """Load only a validated numeric ID from the installed read-only database."""
    number = _record_number(record_id)
    library = status(library_dir)
    if not library['available']:
        raise FileNotFoundError(f"Material library unavailable: {library['reason']}")
    with closing(_connect(library_dir)) as connection:
        row = connection.execute('SELECT input_json, input_sha256 FROM records WHERE record_number=?',
                                 (number,)).fetchone()
    if row is None:
        raise KeyError(f'No material-library record {number}.')
    return _decode_input_row(row)


def _decode_input_row(row):
    value = json.loads(decode_input_json(row['input_json']))
    if not isinstance(value, dict) or input_sha256(value) != row['input_sha256']:
        raise ValueError('Stored material input failed its SHA256 verification.')
    if 'instruction' in value or 'output' in value:
        raise ValueError('Material library must contain input-only records.')
    normalize_structure(value['structure'])
    return value


def _candidate_summary(row, value):
    structure = normalize_structure(value['structure'])
    counts = Counter(site['element'] for site in structure['sites'])
    cell = np.asarray(structure['lattice'])
    return {'record_id': row['record_number'], 'mp_id': row['mp_id'],
            'formula': ''.join(element + (str(amount) if amount != 1 else '')
                               for element, amount in sorted(counts.items())),
            'composition': dict(sorted(counts.items())), 'n_atoms': len(structure['sites']),
            'cell_lengths_A': np.linalg.norm(cell, axis=1).tolist(),
            'cell_volume_A3': abs(float(np.linalg.det(cell))), 'pbc': structure['pbc'],
            'engine': row['engine'], 'engine_verified': bool(row['engine_verified']),
            'provenance_verified': bool(row['provenance_verified']),
            'input_sha256': row['input_sha256'], 'input_summary': _input_summary(value)}


def search_material_library(query, limit=10, offset=0, library_dir=None):
    """Return composition/MP-ID candidates, never a proof of geometric identity.

    Only small index columns are scanned. At most 20 input-only records are
    decoded for summaries; the database remains read-only and no output is read.
    """
    if type(limit) is not int or not 1 <= limit <= SEARCH_LIMIT:
        raise ValueError(f'limit must be an integer between 1 and {SEARCH_LIMIT}.')
    if type(offset) is not int or not 0 <= offset <= SEARCH_OFFSET_LIMIT:
        raise ValueError(f'offset must be an integer between 0 and {SEARCH_OFFSET_LIMIT}.')
    if not isinstance(query, str) or not query.strip() or len(query) > 256:
        raise ValueError('query must be a formula or exact mp-ID of at most 256 characters.')
    query = query.strip()
    if re.fullmatch(r'mp-[a-z]{1,12}', query):
        # Materials Project also writes mp-149 as mp-aaaaaaft: the number in base 26 with a=0. Records are stored by number.
        number = 0
        for letter in query[3:]:
            number = number * 26 + ord(letter) - 97
        query = f'mp-{number}'
    is_mp = bool(re.fullmatch(r'mp-[1-9][0-9]{0,17}', query))
    key = None if is_mp else formula_composition_key(query)
    library = status(library_dir)
    if not library['available']:
        raise FileNotFoundError(f"Material library unavailable: {library['reason']}")
    with closing(_connect(library_dir)) as connection:
        if is_mp:
            predicate, parameter = 'mp_id=?', query
        else:
            @lru_cache(maxsize=4096)
            def reduced_key(raw):
                return _reduced_composition(dict(json.loads(raw))) if raw else None
            connection.create_function('reduced_composition', 1, reduced_key, deterministic=True)
            predicate, parameter = 'reduced_composition(composition_key)=?', key
        total = connection.execute('SELECT count(*) FROM records WHERE ' + predicate,
                                   (parameter,)).fetchone()[0]
        cursor = connection.execute('''SELECT record_number, mp_id, input_json, input_sha256,
            engine, engine_verified, provenance_verified FROM records WHERE ''' + predicate +
            ' ORDER BY record_number LIMIT ? OFFSET ?', (parameter, limit, offset))
        candidates = [_candidate_summary(row, _decode_input_row(row)) for row in cursor]
    following = offset + len(candidates)
    has_more = following < total
    return {'status': 'candidates' if candidates else 'none', 'query': query,
            'query_kind': 'mp_id' if is_mp else 'reduced_composition',
            'reduced_composition': json.loads(key) if key else None,
            'total': total, 'limit': limit, 'offset': offset, 'has_more': has_more,
            'next_offset': following if has_more and following <= SEARCH_OFFSET_LIMIT else None,
            'pagination_capped': has_more and following > SEARCH_OFFSET_LIMIT,
            'candidates': candidates, 'geometry_match': False,
            'selection_rule': 'Candidates identify compositions or MP records, not an uploaded geometry. '
                              'Load a deliberately selected record to use its structure. Never replace an uploaded structure by composition.'}


def load_material_library_structure(record_id, workspace, library_dir=None):
    """Export only the chosen input geometry to a new file in this workspace."""
    number = _record_number(record_id)
    library = status(library_dir)
    if not library['available']:
        raise FileNotFoundError(f"Material library unavailable: {library['reason']}")
    with closing(_connect(library_dir)) as connection:
        row = connection.execute('''SELECT record_number, mp_id, input_json, input_sha256,
            engine, engine_verified, provenance_verified FROM records WHERE record_number=?''',
            (number,)).fetchone()
    if row is None:
        raise KeyError(f'No material-library record {number}.')
    value = _decode_input_row(row)
    structure = normalize_structure(value['structure'])
    folder = Path(workspace).resolve(strict=True)
    if not folder.is_dir():
        raise ValueError('workspace must be an existing directory.')
    # No caller-supplied filename, nested path, or overwrite; O_EXCL rejects even a
    # pre-existing symlink with the randomly generated name.
    path = folder / f'library-input-{number}-{secrets.token_hex(8)}.json'
    with path.open('x', encoding='utf-8') as output:
        json.dump(structure, output, ensure_ascii=False, allow_nan=False)
    return {**_candidate_summary(row, value), 'status': 'loaded',
            # Relative to the conversation workspace, like every other structure_path a tool returns.
            'structure_path': path.name, 'qe_verified': False,
            'geometry_source': 'material library input (MP/VASP; not locally QE-verified)',
            'usage': 'Use structure_path for inspect_structure or predict_band_structure. '
                     'For a specific archived configuration also pass this record_id as library_record_id. '
                     'This file is a selected library input, not a replacement for an uploaded structure.'}
