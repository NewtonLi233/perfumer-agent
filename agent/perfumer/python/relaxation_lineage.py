"""Bind saved relaxed geometry to its original request without changing basis.

Geometry lineage is not pseudopotential, charge, spin or spectral-basis
equivalence. The band request layer must assess those conditions separately.
"""
from copy import deepcopy
import hashlib
import json
from pathlib import Path
import numpy as np
from structures import fingerprint, to_atoms

MAX_JSON_BYTES = 32 * 1024 * 1024
MAX_LEGACY_FILES = 32
MAX_LEGACY_TOTAL_BYTES = 64 * 1024 * 1024
FIXED_CELL_TOLERANCE_ANGSTROM = 1e-5  # QE text/ASE cell readback precision, as in XML verification.


def strict_geometry_sha256(structure):
    """Full precision, periodic coordinates, species order and cell; no rounding."""
    from electronic_prior import geometry_key
    to_atoms(structure)
    return geometry_key(structure).hex()


def _confined(workspace, relative):
    if not isinstance(relative, str) or not relative or Path(relative).is_absolute():
        raise ValueError('Saved initial geometry must use a workspace-relative path.')
    root = Path(workspace).resolve()
    path = (root / relative).resolve()
    if not path.is_relative_to(root) or path == root:
        raise ValueError('Saved initial geometry escapes its workspace.')
    return path


def _read_json(path):
    if not path.is_file() or not 0 < path.stat().st_size <= MAX_JSON_BYTES:
        raise ValueError('Saved geometry evidence is missing or oversized.')
    with path.open('rb') as stream:
        raw = stream.read(MAX_JSON_BYTES + 1)
    if len(raw) > MAX_JSON_BYTES:
        raise ValueError('Saved geometry evidence exceeds its size limit.')
    value = json.loads(raw.decode('utf-8-sig'))
    if not isinstance(value, dict):
        raise ValueError('Saved geometry evidence must be a JSON object.')
    return value, hashlib.sha256(raw).hexdigest()


def save_initial_structure(workspace, structure, *, verified=True):
    """Persist exactly the original request before an actual relaxation run."""
    path = _confined(workspace, 'relaxation-input.json')
    raw = (json.dumps(structure, ensure_ascii=False, indent=2, allow_nan=False) + '\n').encode('utf-8')
    if len(raw) > MAX_JSON_BYTES:
        raise ValueError('Initial structure exceeds the lineage size limit.')
    geometry_hash = strict_geometry_sha256(structure)
    path.write_bytes(raw)
    return dict(initial_structure_path='relaxation-input.json',
        initial_structure_sha256=hashlib.sha256(raw).hexdigest(),
        input_geometry_sha256=geometry_hash, input_geometry_verified=bool(verified))


def _invariants(original, final):
    a, b = to_atoms(original), to_atoms(final)
    return dict(atom_order_verified=a.get_chemical_symbols() == b.get_chemical_symbols(),
        pbc_verified=bool(np.array_equal(a.pbc, b.pbc)),
        fixed_cell_verified=bool(np.allclose(a.cell.array, b.cell.array,
            atol=FIXED_CELL_TOLERANCE_ANGSTROM, rtol=0)))


def _protocol_constraints(structure):
    pc = structure.get('physical_conditions')
    if not isinstance(pc, dict):
        request = structure.get('band_model_input')
        pc = request.get('physical_conditions', {}) if isinstance(request, dict) else {}
    pc = pc if isinstance(pc, dict) else {}
    known = pc.get('known_mask', {})
    known = known if isinstance(known, dict) else {}
    result = {}
    if known.get('total_charge_e') is True:
        result['total_charge_e'] = pc.get('total_charge_e')
    spin, spin_known = pc.get('spin', {}), known.get('spin', {})
    if isinstance(spin, dict) and isinstance(spin_known, dict):
        result['spin'] = {key: spin.get(key) for key in
            ('representation', 'spin_orbit', 'noncollinear', 'total_spin_electron_constraint')
            if spin_known.get(key) is True}
        if not result['spin']:
            result.pop('spin')
    for name in ('charge', 'total_charge_e', 'n_spin', 'spin_channels'):
        if name in structure:
            result['structure.' + name] = structure[name]
    return result


def _protocol_conflicts(original, requested):
    left, right = _protocol_constraints(original), _protocol_constraints(requested)
    for key in left.keys() & right.keys():
        if key == 'spin':
            if any(left[key][name] != right[key][name] for name in left[key].keys() & right[key].keys()):
                return True
        elif left[key] != right[key]:
            return True
    return False


def _unavailable(reason, final_hash, **extra):
    return None, dict(verified=False, source='unavailable', reason=reason,
        output_geometry_sha256=final_hash, training_basis_inherited=False,
        geometry_verification_establishes_pseudopotential_equivalence=False, **extra)


def _verified(original, final, requested, state, source, **extra):
    before, after = strict_geometry_sha256(original), strict_geometry_sha256(final)
    if fingerprint(original) != state.get('input_hash') or fingerprint(final) != state.get('output_hash'):
        raise ValueError('Saved relaxation geometry lineage does not match its state hashes.')
    requested_hash = strict_geometry_sha256(requested)
    if requested_hash not in (before, after):
        raise ValueError('Requested geometry only matches a rounded fingerprint; exact saved lineage differs.')
    checks = _invariants(original, final)
    if not all(checks.values()):
        return _unavailable('relaxation_changed_species_order_pbc_or_fixed_cell', after, **checks)
    if _protocol_conflicts(original, requested):
        return _unavailable('explicit_charge_or_spin_protocol_changed', after, **checks)
    return deepcopy(original), dict(verified=True, source=source,
        input_geometry_sha256=before, output_geometry_sha256=after,
        input_fingerprint=state['input_hash'], output_fingerprint=state['output_hash'],
        requested_geometry_sha256=requested_hash, source_request_constraints=_protocol_constraints(original),
        explicit_request_protocol_conflict=False,
        actual_qe_conditions_are_separate=True,
        fixed_cell_tolerance_angstrom=FIXED_CELL_TOLERANCE_ANGSTROM,
        cell_max_abs_difference_angstrom=float(np.max(np.abs(to_atoms(original).cell.array - to_atoms(final).cell.array))),
        geometry_verification_establishes_pseudopotential_equivalence=False,
        **checks, **extra)


def load_original_relaxation_structure(workspace, state, requested, final):
    """Return verified original geometry or None with an explicit fallback reason.

    Legacy rounded state hashes alone never establish exact input inheritance.
    Their saved complete relaxation export must independently agree with both
    the original request and final geometry. No original files are modified.
    """
    root = Path(workspace).resolve()
    final_hash = strict_geometry_sha256(final)
    if state.get('output_geometry_sha256') is not None and state['output_geometry_sha256'] != final_hash:
        raise ValueError('Saved final geometry changed at full precision after QE verification.')
    if state.get('schema_version', 0) >= 3:
        required = ('initial_structure_path', 'initial_structure_sha256', 'input_geometry_sha256', 'output_geometry_sha256')
        if any(not isinstance(state.get(k), str) or not state[k] for k in required):
            raise ValueError('Saved relaxation is missing its full-precision geometry lineage.')
        original, checksum = _read_json(_confined(root, state['initial_structure_path']))
        if checksum != state['initial_structure_sha256'] or strict_geometry_sha256(original) != state['input_geometry_sha256']:
            raise ValueError('Saved original geometry or its exact file checksum changed.')
        if state.get('input_geometry_verified') is not True:
            return _unavailable('legacy_resumed_ai_input_not_verified_at_full_precision', final_hash)
        return _verified(original, final, requested, state, 'saved_initial_structure',
            initial_structure_path=state['initial_structure_path'], initial_structure_sha256=checksum)
    exports = root / 'exports'
    if not exports.is_dir():
        return _unavailable('legacy_state_has_no_exact_saved_original', final_hash)
    candidates, total_bytes = [], 0
    for index, folder in enumerate(exports.iterdir()):
        if index >= MAX_LEGACY_FILES:
            return _unavailable('legacy_export_search_limit_exceeded', final_hash)
        if not folder.is_dir():
            continue
        path = (folder / 'relaxation_result.json').resolve()
        if not path.is_relative_to(root) or not path.is_file():
            continue
        total_bytes += path.stat().st_size
        if total_bytes > MAX_LEGACY_TOTAL_BYTES:
            return _unavailable('legacy_export_size_limit_exceeded', final_hash)
        try:
            result, checksum = _read_json(path)
            original, saved_final, qe = result['input_structure'], result['relaxed_structure'], result['qe']
            runner = qe.get('runner', {})
            if not (result.get('converged') is True and result.get('refinement_run') is True
                    and result.get('input_hash') == state.get('input_hash')
                    and result.get('structure_fingerprint') == state.get('output_hash')
                    and qe.get('converged') is True and qe.get('ionic_converged') is True
                    and qe.get('job_done') is True and qe.get('returncode') == 0
                    and runner.get('returncode') == 0 and not runner.get('cancelled') and not runner.get('timed_out')
                    and not runner.get('memory_limit_exceeded')
                    and qe.get('artifacts') == state.get('qe_artifacts')
                    and strict_geometry_sha256(saved_final) == final_hash):
                continue
            origin, evidence = _verified(original, final, requested, state, 'legacy_export',
                legacy_export_path=path.relative_to(root).as_posix(), legacy_export_sha256=checksum)
            if origin is not None:
                candidates.append((origin, evidence))
        except (OSError, ValueError, KeyError, TypeError):
            continue
    if not candidates:
        return _unavailable('legacy_state_has_no_matching_exact_saved_original', final_hash)
    if len({item[1]['input_geometry_sha256'] for item in candidates}) != 1:
        return _unavailable('legacy_saved_originals_are_ambiguous', final_hash)
    return candidates[0]
