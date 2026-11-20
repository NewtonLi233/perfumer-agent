"""MACE/FIRE pre-relaxation followed by actual Quantum ESPRESSO relax."""
import json
import os
import hashlib
from copy import deepcopy
from pathlib import Path
import numpy as np
from ase.data import chemical_symbols
from structures import to_atoms, to_structure, fingerprint
from qe_infer import relax_qe, preflight_pseudopotentials
from atomic_motion import capture_frame, attach_motion
from relax_identity import release_identity
from model_assets import verified_asset, mace_calculator
from resource_budget import plan_structure
from relaxation_lineage import save_initial_structure, strict_geometry_sha256

_root = Path(__file__).resolve().parents[3]
_default_model = _root / 'models/Perfumer-relax-model.model'
_legacy_model = _root / 'relax_package/models/relax_model.model'
if not _default_model.exists() and _legacy_model.is_file():
    _default_model = _legacy_model
RELAX_MODEL = Path(os.environ.get('PERFUMER_RELAX_MODEL', _default_model)).resolve()
RELAX_RELEASE = release_identity()
RELAX_SHA256 = RELAX_RELEASE['model_sha256']
RELAX_LABEL = RELAX_RELEASE['label']


def relax_model_provenance():
    if not RELAX_MODEL.is_file():
        raise FileNotFoundError(f'Required relax model is missing: {RELAX_MODEL}')
    asset = verified_asset(RELAX_MODEL, RELAX_SHA256, 'Relax model')
    actual = asset['sha256']
    return dict(checkpoint_path=str(RELAX_MODEL.resolve()), checkpoint_sha256=actual,
                device='cpu', dtype='float64', engine=RELAX_LABEL + ' + ASE FIRE',
                model_version=RELAX_LABEL, release_version=RELAX_RELEASE['version'],
                compatibility=RELAX_RELEASE['compatibility'])

def dump(path, value):
    path.write_text(json.dumps(value, ensure_ascii=False, indent=2), encoding='utf-8')

def relax_structure(structure, fmax=0.05, ai_steps=100, ai_step_mode='fixed', continue_relax=False, workspace=None, cancel_file=None):
    def check_cancelled():
        if cancel_file and Path(cancel_file).exists():
            raise RuntimeError('AI relaxation cancelled; no new QE calculation will start.')
    check_cancelled()
    # Checked first: without Quantum ESPRESSO or a pseudopotential nothing is loaded, written or relaxed.
    preflight_pseudopotentials(structure)
    from ase.optimize import FIRE
    from mace.calculators import MACECalculator
    if workspace is None:
        raise ValueError('A workspace is required for QE.')
    if ai_step_mode not in {'fixed', 'budget'}:
        raise ValueError('ai_step_mode must be fixed or budget.')
    if not 0.001 <= float(fmax) <= 0.2 or not 1 <= int(ai_steps) <= 500:
        raise ValueError('Use fmax in [0.001, 0.2] eV/A and ai_steps in [1, 500].')
    ws = Path(workspace); ws.mkdir(parents=True, exist_ok=True)
    source_hash = fingerprint(structure)
    original = structure
    original_geometry_hash = strict_geometry_sha256(original)
    original_geometry_verified = True
    if continue_relax:
        state_file = ws / 'ai-state.json'
        if not state_file.exists():
            raise ValueError('No AI relaxation exists to resume.')
        previous = json.loads(state_file.read_text(encoding='utf-8'))
        if previous['input_hash'] != source_hash:
            raise ValueError('Cannot resume: structure differs from the previous input.')
        if previous.get('input_geometry_sha256') is not None and previous['input_geometry_sha256'] != original_geometry_hash:
            raise ValueError('Cannot resume: original structure differs at full precision from the previous input.')
        original_geometry_verified = (previous.get('input_geometry_sha256') == original_geometry_hash
                                      and previous.get('input_geometry_verified') is True)
        structure = previous['structure']
        # A QE run that stopped before convergence left its last geometry: continue from there, and let the
        # model phase stop as soon as its own force target is met instead of re-running every step.
        last_qe = ws / 'qe-last-structure.json'
        if last_qe.exists():
            saved = json.loads(last_qe.read_text(encoding='utf-8'))
            if saved.get('input_hash') == source_hash and not saved.get('converged'):
                structure, ai_step_mode = saved['structure'], 'budget'
    # A resumed call starts at its saved geometry, not the original request.
    run_start = deepcopy(structure)
    # Nothing is written before the model phase succeeds: a failed start leaves an earlier verified relaxation usable.
    resource_plan = plan_structure(structure, 1, relaxation=True)
    model_info = relax_model_provenance()
    print(json.dumps({'progress': RELAX_LABEL + ' pre-relaxation started.'}), flush=True)
    atoms = to_atoms(structure)
    atoms.calc = mace_calculator(RELAX_MODEL, RELAX_SHA256, device='cpu', default_dtype='float64')
    calculate = atoms.calc.calculate
    def budgeted_calculate(atoms=None, *args, **kwargs):
        check_cancelled()
        if atoms is not None:
            plan_structure(to_structure(atoms), 1, relaxation=True)
        return calculate(atoms, *args, **kwargs)
    atoms.calc.calculate = budgeted_calculate
    supported_numbers = getattr(getattr(atoms.calc, 'z_table', None), 'zs', None)
    if supported_numbers is None:
        raise ValueError('Cannot verify supported elements from the loaded relax model.')
    supported = {int(z) for z in supported_numbers}
    unsupported = sorted(set(atoms.numbers) - supported)
    if unsupported:
        raise ValueError('Relax model does not support: ' + ', '.join(chemical_symbols[z] for z in unsupported))
    model_info['supported_elements'] = [chemical_symbols[z] for z in sorted(supported)]
    check_cancelled()
    trajectory = []
    motion_frames = []
    target = max(0.15, 3 * fmax)
    optimizer = FIRE(atoms, logfile=None)
    def snapshot():
        if cancel_file and Path(cancel_file).exists():
            raise RuntimeError('AI relaxation cancelled; QE has not run.')
        energy = float(atoms.get_potential_energy())
        force = float(np.linalg.norm(atoms.get_forces(), axis=1).max())
        if not np.isfinite(energy) or not np.isfinite(force):
            raise RuntimeError('AI returned non-finite energy/forces; QE has not run.')
        step = optimizer.get_number_of_steps()
        trajectory.append(dict(step=step, phase='ai', energy_ev=energy, fmax_ev_per_A=force))
        motion_frames.append(capture_frame(atoms, 'ai', step))
        if step % 10 == 0 or step == int(ai_steps):
            print(json.dumps({'progress': f'{RELAX_LABEL}: {step}/{int(ai_steps)} steps ({ai_step_mode}), max force {force:.5f} eV/A.'}), flush=True)
    optimizer.attach(snapshot, interval=1)
    # A negative threshold disables ASE's early stop. Each iteration still runs
    # the real optimizer; no padding or duplicated synthetic trajectory points.
    optimizer.run(fmax=-float('inf') if ai_step_mode == 'fixed' else target, steps=int(ai_steps))
    ai_converged = trajectory[-1]['fmax_ev_per_A'] <= target
    metadata = {key: original[key] for key in ('preparation', 'heterostructure') if key in original} or None
    ai_structure = to_structure(atoms, name=original.get('name', 'relaxed'), metadata=metadata)
    dump(ws / 'ai-state.json', dict(input_hash=source_hash, input_geometry_sha256=original_geometry_hash,
        input_geometry_verified=original_geometry_verified, structure=ai_structure, converged=ai_converged))
    ai_delta = trajectory[-1]['energy_ev'] - trajectory[0]['energy_ev']
    result = dict(converged=False, ai_converged=ai_converged, refinement_run=False,
        input_structure=original, run_start_structure=run_start, run_start_hash=fingerprint(run_start),
        continued_from_ai_state=bool(continue_relax), ai_structure=ai_structure,
        relaxed_structure=ai_structure, input_hash=source_hash, trajectory=trajectory,
        model=model_info, resource_usage_plan=resource_plan, structure_fingerprint=fingerprint(ai_structure),
        phases=[dict(id='ai', name=RELAX_LABEL, steps=optimizer.get_number_of_steps(), converged=ai_converged,
                     fmax_target_ev_per_A=target, energy_change_ev=ai_delta)], ai_energy_change_ev=ai_delta,
        energy_change_ev=None, energy_initial_ev=None, energy_final_ev=None,
        fmax_initial_ev_per_A=trajectory[0]['fmax_ev_per_A'], fmax_final_ev_per_A=None,
        fmax_target_ev_per_A=fmax, n_steps_run=optimizer.get_number_of_steps(),
        ai_steps_requested=int(ai_steps), ai_step_mode=ai_step_mode,
        engine=RELAX_LABEL + ' -> Quantum ESPRESSO/PBE relax', advice='')
    if not ai_converged:
        result['advice'] = 'The configured AI run finished without convergence. QE has not run; do not predict relaxed bands. Ask before adding steps beyond the requested run, then resume the SAME structure with continue_relax=true.'
        return attach_motion(result, motion_frames)
    print(json.dumps({'progress': 'AI converged. Preparing real QE DFT relaxation.'}), flush=True)
    check_cancelled()
    # Do not retain MACE weights/force graph while QE allocates its own process tree.
    atoms.calc = None
    optimizer = None
    calculate = None
    import gc
    gc.collect()
    # From here a new QE result replaces the saved one.
    initial_lineage = save_initial_structure(ws, original, verified=original_geometry_verified)
    dump(ws / 'relaxation-state.json', dict(schema_version=3, input_hash=source_hash, **initial_lineage,
        converged=False, refinement_run=False, engine='pending QE', fmax_target_ev_per_A=fmax))
    qe = relax_qe(ai_structure, ws, fmax=fmax, cancel_file=cancel_file)
    if qe.get('geometry_available'):
        dump(ws / 'qe-last-structure.json', dict(input_hash=source_hash, converged=bool(qe['converged']), structure=qe['structure']))
    motion_frames.extend(qe.pop('_internal_motion_frames', []))
    offset = result['n_steps_run'] + 1
    trajectory.extend({**point, 'step': offset + i} for i, point in enumerate(qe['trajectory']))
    result.update(qe=qe, refinement_run=True, converged=qe['converged'], relaxed_structure=qe['structure'],
        structure_fingerprint=fingerprint(qe['structure']),
        fmax_final_ev_per_A=qe['fmax_final_ev_per_A'], qe_energy_change_ev=qe['energy_change_ev'],
        artifacts=qe['artifacts'], energy_initial_ev=qe['energy_initial_ev'], energy_final_ev=qe['energy_final_ev'],
        n_steps_run=result['n_steps_run'] + qe['steps'],
        advice=qe.get('error', 'QE converged. Band prediction may use the verified final structure.'))
    result['phases'].append(dict(id='qe', name='QE / PBE / BFGS', steps=qe['steps'], converged=qe['converged'],
                                fmax_target_ev_per_A=fmax, energy_change_ev=qe['energy_change_ev']))
    runner = qe.get('runner') or {}
    dump(ws / 'relaxation-state.json', dict(schema_version=3, **initial_lineage,
        input_hash=source_hash, output_hash=fingerprint(qe['structure']),
        output_geometry_sha256=strict_geometry_sha256(qe['structure']),
        converged=qe['converged'], refinement_run=True, engine='Quantum ESPRESSO pw.x',
        qe_artifacts=qe['artifacts'], fmax_target_ev_per_A=fmax,
        fmax_final_ev_per_A=qe['fmax_final_ev_per_A'],
        qe_ionic_converged=qe.get('ionic_converged', False), qe_job_done=qe.get('job_done', False),
        qe_returncode=qe.get('returncode'), qe_runner_returncode=runner.get('returncode'),
        qe_cancelled=bool(runner.get('cancelled')), qe_timed_out=bool(runner.get('timed_out'))))
    if qe['converged']:
        dump(ws / 'relaxed_structure.json', qe['structure'])
    return attach_motion(result, motion_frames)
