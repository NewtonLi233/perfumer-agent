"""Fixed-cell, atom-order-preserving displacement analysis; no trajectory synthesis."""
import numpy as np
from ase import Atoms
from ase.geometry import find_mic
from structures import to_atoms

# QE prints dimensionless crystal axes with finite precision before ASE
# multiplies by alat. Hexagonal off-diagonal vectors can differ by >1e-6 A
# after that round trip even for a fixed cell; 1e-5 A covers this rounding.
CELL_ATOL_A = 1e-5
ZERO_ATOL_A = 1e-12
NOTES = [
    'Atoms are matched by their original order; indices are one-based. Same-element exchanges cannot be identified from endpoints alone.',
    'Vectors are net minimum-image displacements in the fixed cell, not cumulative path lengths. Nonperiodic directions are not wrapped.',
    'Zero displacement has unit_direction_cart=[0,0,0]. AI endpoints and unconverged QE endpoints are candidates, not verified QE geometry.',
    'Trend steps are local to each phase: actual AI optimizer snapshots and parsed QE energy/force evaluations only; no interpolation.',
]


class MotionUnavailable(ValueError):
    def __init__(self, code):
        self.code = code
        super().__init__(code)


def _header():
    return dict(version=1, available=False, unit='angstrom', method='minimum_image_fixed_cell',
                stages=[], trend=[], trajectory_available=False, notes=list(NOTES), cell_tolerance_A=CELL_ATOL_A)


def unavailable(reason):
    result = _header()
    result['reason'] = reason
    return result


def _atoms(structure):
    if structure is None:
        raise MotionUnavailable('missing_structure')
    try:
        atoms = structure.copy() if isinstance(structure, Atoms) else to_atoms(structure)
        if not len(atoms) or atoms.cell.rank != 3 or not np.isfinite(atoms.cell.array).all():
            raise MotionUnavailable('invalid_structure')
        if not np.isfinite(atoms.positions).all():
            raise MotionUnavailable('nonfinite_coordinates')
        return atoms
    except MotionUnavailable:
        raise
    except Exception as exc:
        raise MotionUnavailable('invalid_structure') from exc


def _compare(start, end):
    before, after = _atoms(start), _atoms(end)
    if len(before) != len(after):
        raise MotionUnavailable('atom_count_mismatch')
    if before.get_chemical_symbols() != after.get_chemical_symbols():
        raise MotionUnavailable('element_order_mismatch')
    if not np.array_equal(before.pbc, after.pbc):
        raise MotionUnavailable('pbc_mismatch')
    if not np.allclose(before.cell.array, after.cell.array, rtol=1e-8, atol=CELL_ATOL_A):
        raise MotionUnavailable('cell_mismatch')
    try:
        vectors, lengths = find_mic(after.positions - before.positions, cell=before.cell, pbc=before.pbc)
    except Exception as exc:
        raise MotionUnavailable('minimum_image_failed') from exc
    vectors, lengths = np.asarray(vectors, float), np.asarray(lengths, float)
    if not np.isfinite(vectors).all() or not np.isfinite(lengths).all():
        raise MotionUnavailable('nonfinite_displacement')
    zero = lengths <= ZERO_ATOL_A
    vectors[zero] = 0.; lengths[zero] = 0.
    summary = dict(max_displacement_A=float(lengths.max()), mean_displacement_A=float(lengths.mean()),
                   rms_displacement_A=float(np.sqrt(np.mean(lengths ** 2))), max_atom_index=int(np.argmax(lengths)) + 1)
    return before, after, vectors, lengths, summary


def displacement_stage(start, end, stage_id='total', target='ai_final', verified=False):
    before, after, vectors, lengths, summary = _compare(start, end)
    directions = np.divide(vectors, lengths[:, None], out=np.zeros_like(vectors), where=lengths[:, None] > ZERO_ATOL_A)
    rows = []
    for index, symbol in enumerate(before.get_chemical_symbols()):
        rows.append(dict(index=index + 1, element=symbol, start_cart_A=before.positions[index].tolist(),
                         end_cart_A=after.positions[index].tolist(),
                         end_unwrapped_cart_A=(before.positions[index] + vectors[index]).tolist(),
                         displacement_cart_A=vectors[index].tolist(), displacement_A=float(lengths[index]),
                         unit_direction_cart=directions[index].tolist(),
                         direction_status='zero' if lengths[index] == 0 else 'defined'))
    return dict(id=stage_id, target=target, verified=bool(verified), n_atoms=len(before),
                cell=before.cell.array.tolist(), pbc=before.pbc.tolist(), summary=summary, atoms=rows)


def capture_frame(atoms, phase, step):
    """Copy one actually observed geometry; callers must never pad missing steps."""
    actual = _atoms(atoms)
    return dict(phase=phase, step=int(step), elements=actual.get_chemical_symbols(),
                cell=actual.cell.array.tolist(), pbc=actual.pbc.tolist(), positions_cart_A=actual.positions.tolist())


def _frame_atoms(frame):
    try:
        positions = np.asarray(frame['positions_cart_A'], float)
        symbols = frame['elements']
        if positions.shape != (len(symbols), 3) or not np.isfinite(positions).all():
            raise ValueError('invalid frame coordinates')
        return _atoms(Atoms(symbols=symbols, positions=positions, cell=frame['cell'], pbc=frame['pbc']))
    except Exception as exc:
        raise MotionUnavailable('invalid_trajectory_frame') from exc


def qe_verified(result):
    qe = result.get('qe') or {}
    runner = qe.get('runner') or {}
    return bool(result.get('converged') is True and qe.get('converged') is True
                and qe.get('job_done') is True and qe.get('returncode') == 0
                and runner.get('returncode') == 0 and not runner.get('cancelled') and not runner.get('timed_out'))


def analyze_result(result, frames=None):
    """Endpoint and recorded-step analysis for a new or already-recorded result.

    Legacy results with only endpoint structures have no coordinate trajectory.
    Resumed runs must provide their own start, never substitute the old request.
    """
    if result.get('continued_from_ai_state') and not result.get('run_start_structure'):
        return unavailable('run_start_unavailable')
    start = result.get('run_start_structure', result.get('input_structure'))
    final = result.get('relaxed_structure')
    if start is None:
        return unavailable('missing_start_structure')
    if final is None:
        return unavailable('missing_end_structure')
    qe = result.get('qe') or {}
    attempted_qe = bool(result.get('refinement_run') and qe)
    if attempted_qe and (qe.get('geometry_available') is False or qe.get('energy_evaluations') == 0
                        or qe.get('runner', {}).get('parse_error') and not qe.get('trajectory')):
        return unavailable('qe_geometry_unavailable')
    ai = result.get('ai_structure')
    target = 'qe_final' if attempted_qe else 'ai_final'
    verified = qe_verified(result)
    try:
        stages = [displacement_stage(start, final, 'total', target, verified)]
        if ai is not None:
            stages.append(displacement_stage(start, ai, 'ai', 'ai_final', False))
            if attempted_qe:
                stages.append(displacement_stage(ai, final, 'qe', 'qe_final', verified))
        # Without an archived AI endpoint we cannot reconstruct its separate phase.
        trend = []
        previous_steps = {}
        phase_starts = {'ai': start, 'qe': ai}
        for frame in frames or []:
            phase, step = frame.get('phase'), frame.get('step')
            if phase not in phase_starts or phase_starts[phase] is None:
                raise MotionUnavailable('trajectory_phase_start_unavailable')
            if isinstance(step, bool) or not isinstance(step, int) or step < 0 or step <= previous_steps.get(phase, -1):
                raise MotionUnavailable('trajectory_step_order_invalid')
            previous_steps[phase] = step
            summary = _compare(phase_starts[phase], _frame_atoms(frame))[-1]
            trend.append(dict(phase=phase, step=step, **{key: summary[key] for key in
                ['max_displacement_A', 'mean_displacement_A', 'rms_displacement_A']}))
        motion = _header()
        motion.update(available=True, stages=stages, trend=trend, trajectory_available=bool(trend))
        if not trend:
            motion['trajectory_reason'] = 'step_coordinates_not_recorded'
        return motion
    except MotionUnavailable as exc:
        return unavailable(exc.code)


def attach_motion(result, frames):
    """Keep full coordinates private until the exporter consumes them."""
    result['atomic_motion'] = analyze_result(result, frames)
    result['_internal_motion_frames'] = frames
    return result
