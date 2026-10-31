"""Private, read-only electronic request metadata. No spectra or geometries stored."""
from collections import Counter
from functools import lru_cache
import hashlib
import json
import math
from pathlib import Path
import sqlite3
import struct

ROOT = Path(__file__).resolve().parents[3]
DEFAULT_DIRECTORY = ROOT / 'band_package' / 'electronic-prior'
SCHEMA = 'perfumer-electronic-prior-v3'


def canonical(value):
    return json.dumps(value, sort_keys=True, separators=(',', ':'), ensure_ascii=False, allow_nan=False)


def digest(value):
    return hashlib.sha256(canonical(value).encode('utf-8')).digest()


def normalized_geometry(value):
    lattice = value['lattice']
    matrix = lattice['matrix'] if isinstance(lattice, dict) else lattice
    pbc = value.get('pbc', lattice.get('pbc', [True]*3) if isinstance(lattice, dict) else [True]*3)
    if len(pbc) != 3 or any(type(b) is not bool for b in pbc):
        raise ValueError('Invalid periodicity in electronic-prior geometry.')
    matrix = [[float(x) for x in row] for row in matrix]
    if len(matrix) != 3 or any(len(row) != 3 for row in matrix):
        raise ValueError('Invalid electronic-prior lattice.')
    sites = []
    for s in value['sites']:
        if 'species' in s:
            if len(s['species']) != 1 or s['species'][0].get('occu') != 1:
                raise ValueError('Electronic prior requires ordered fully occupied sites.')
            element = s['species'][0]['element']
        else:
            element = s['element']
        frac = [float(x) for x in s.get('frac', s.get('abc'))]
        if len(frac) != 3:
            raise ValueError('Invalid electronic-prior site.')
        frac = [x % 1. if periodic else x for x, periodic in zip(frac, pbc)]
        sites.append({'element': element, 'frac': [0. if x == 0 else x for x in frac]})
    result = {'lattice': [[0. if x == 0 else x for x in row] for row in matrix], 'pbc': pbc, 'sites': sites}
    canonical(result)  # rejects NaN/Infinity
    return result


def geometry_key(structure):
    # Full precision and atom order are intentional. No fuzzy or phase matching.
    return digest(normalized_geometry(structure))


def formula_key(structure):
    counts = Counter(s['element'] for s in normalized_geometry(structure)['sites'])
    divisor = math.gcd(*counts.values())
    return digest(sorted((s, n // divisor) for s, n in counts.items())), divisor


def pseudo_group(structure, pc):
    """A conservative scalar, no-Hubbard condition group for formula priors."""
    spin, km = pc.get('spin', {}), pc.get('known_mask', {})
    if not isinstance(spin,dict) or not isinstance(km,dict):
        return None
    hubbard, hubbard_mask = pc.get('hubbard'), km.get('hubbard')
    if not isinstance(hubbard,dict) or not isinstance(hubbard_mask,dict):
        return None
    if (spin.get('representation') != 'scalar' or spin.get('spin_orbit') is not False
            or spin.get('noncollinear') is not False or hubbard.get('enabled') is not False
            or hubbard_mask.get('enabled') is not True):
        return None
    sites = normalized_geometry(structure)['sites']
    potentials, potential_masks = pc.get('pseudopotentials'), km.get('pseudopotentials')
    if not isinstance(potentials,dict) or not isinstance(potential_masks,dict):
        return None
    pseudos, masks = potentials.get('by_site'), potential_masks.get('by_site')
    if (not isinstance(pseudos,list) or not isinstance(masks,list)
            or len(pseudos) != len(sites) or len(masks) != len(sites)):
        return None
    grouped = {}
    for site, p, m in zip(sites, pseudos, masks):
        if not isinstance(p,dict) or not isinstance(m,dict):
            return None
        if not m.get('type') or not m.get('xc_functional'):
            return None
        signature = {k: [p.get(k), bool(m.get(k))] for k in ('type', 'xc_functional', 'valence_electrons', 'relativity')}
        prior = grouped.setdefault(site['element'], signature)
        if prior != signature:
            return None
    return digest(grouped)


@lru_cache(maxsize=4)
def _verified_database(directory, manifest_stamp, database_stamp):
    folder = Path(directory)
    manifest = json.loads((folder / 'manifest.json').read_text(encoding='utf-8'))
    if manifest.get('schema_version') != SCHEMA:
        return None
    database = folder / 'decisions.sqlite3'
    with database.open('rb') as stream:
        checksum = hashlib.file_digest(stream, 'sha256').hexdigest()
    if checksum != manifest.get('artifact', {}).get('sha256'):
        return None
    return database, manifest


def _training_template(con, rows):
    """Never pick an arbitrary physical protocol among conflicting records."""
    from training_condition_templates import decode_training_conditions
    unique = {row['conditions'] for row in rows}
    templates = []
    for key in unique:
        template = con.execute('SELECT pc_zlib,pc_sha256,projection_version,projection_json FROM training_conditions WHERE conditions=?',(key,)).fetchone()
        if template is None:
            return None, {'status':'missing_training_conditions_template'}
        pc = decode_training_conditions(template['pc_zlib'],template['pc_sha256'])
        templates.append((digest(pc),pc,template))
    if len({entry[0] for entry in templates}) != 1:
        return None, {'status':'conflicting_training_conditions','template_count':len(templates),
                      'fallback':'consensus_model_electrons_and_spin_only'}
    checksum,pc,template = templates[0]
    return pc, {'status':'unique_supported_training_conditions','template_sha256':checksum.hex(),
                'projection_version':template['projection_version'],
                'projection':json.loads(template['projection_json'])}


def lookup(structure, *, physical_conditions=None, n_spin=None, estimated_electrons=None, directory=None, allow_partial=False):
    """Return unique compatible metadata or None; never ask for a library choice."""
    directory = Path(directory or DEFAULT_DIRECTORY)
    try:
        mf, db = directory / 'manifest.json', directory / 'decisions.sqlite3'
        verified = _verified_database(str(directory.resolve()), mf.stat().st_mtime_ns, (db.stat().st_mtime_ns, db.stat().st_size))
        if verified is None:
            return None
        database, manifest = verified
        con = sqlite3.connect(database.as_uri() + '?mode=ro&immutable=1', uri=True)
        con.row_factory = sqlite3.Row
        try:
            rows = con.execute('SELECT * FROM samples WHERE geometry=?', (geometry_key(structure),)).fetchall()
            if physical_conditions is not None:
                rows = [r for r in rows if r['conditions'] == digest(physical_conditions)]
            if n_spin is not None:
                rows = [r for r in rows if r['spin'] == n_spin]
            decisions = {(r['ne'], r['spin'], r['reference'], r['start_up'], r['start_down'], r['anchor'], r['rank_kind']) for r in rows}
            partial = bool(allow_partial and rows and len(decisions) != 1
                           and len({(r['ne'],r['spin'],r['reference']) for r in rows}) == 1)
            if rows and (len(decisions) == 1 or partial):
                row = rows[0]
                starts = [row['start_up']] + ([row['start_down']] if row['spin'] == 2 else [])
                from structures import fingerprint
                context = {'source': 'internal_electronic_prior', 'verified': True,
                    'structure_fingerprint': fingerprint(structure), 'electron_count': row['ne'],
                    'spin_channels': row['spin'], 'convention': 'vb' if row['reference'] == 0 else 'fermi',
                    'occupied_bands': [s + 5 for s in starts] if not partial and all(s is not None for s in starts) else None,
                    'anchor_kpoint_fractional': list(struct.unpack('<3d', row['anchor'])) if not partial else None,
                    'rank_evidence': 'conflicting_fixed_ranks_not_transferred' if partial else {0:'unavailable',1:'legacy_native_columns_as_rank_estimate',2:'audited_fixed_global_rank_metadata'}[row['rank_kind']],
                    'occupancy_source': 'source_request_metadata_not_independent_occupation_measurement',
                    'evidence': {'match': 'exact_geometry_consistent_electrons_reference_ambiguous_ranks' if partial else 'exact_full_precision_geometry_and_compatible_conditions',
                        'record_ids': [r['record_id'] for r in rows], 'source_sha256': manifest['source']['sha256'],
                        'conditions_sha256': None if partial else row['conditions'].hex(),
                        'compatible_conditions_sha256': sorted({r['conditions'].hex() for r in rows}),
                        'source_path_sha256': None if partial else row['path'].hex(),
                        'fixed_rank_set': not partial and row['rank_kind'] == 2,
                        'original_indices_stable_over_path': False if partial else bool(row['stable']),
                        'rank_is_estimated': partial or row['rank_kind'] != 2}}
                pc, template_evidence = _training_template(con,rows)
                context['evidence']['training_conditions'] = template_evidence
                if pc is not None:
                    context['training_physical_conditions'] = pc
                return context
            # Ambiguous exact geometry is not diluted into a formula consensus.
            if rows:
                return None
            if n_spin not in (None, 1) or estimated_electrons is None:
                return None
            key, divisor = formula_key(structure)
            groups = con.execute('SELECT * FROM formula_priors WHERE formula=? AND abs(ne_per_formula-?)<1e-8',
                                 (key, estimated_electrons / divisor)).fetchall()
            if physical_conditions is not None:
                group = pseudo_group(structure, physical_conditions)
                groups = [r for r in groups if r['pseudo'] == group] if group is not None else []
            # Different pseudopotential families remain ambiguous even if the
            # material happens to have the same total number of electrons.
            if len(groups) != 1 or groups[0]['records'] < 3 or groups[0]['reference'] not in (0, 1):
                return None
            row = groups[0]
            return {'source': 'internal_electronic_prior', 'formula_prior': True,
                'convention': 'vb' if row['reference'] == 0 else 'fermi',
                'evidence': {'match': 'formula_reference_consensus_estimate', 'records': row['records'],
                    'consensus_fraction': 1., 'source_sha256': manifest['source']['sha256'],
                    'pseudo_group_sha256': row['pseudo'].hex(), 'ne_per_formula': row['ne_per_formula'],
                    'ranks_or_electron_counts_transferred': False}}
        finally:
            con.close()
    except (OSError, ValueError, KeyError, TypeError, sqlite3.Error):
        return None
