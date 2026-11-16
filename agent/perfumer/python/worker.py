"""Execute one material job, preserving actual input provenance."""
import json
import math
import sys
import os
from pathlib import Path
# Embedded Python may have an isolated _pth pointing at another installation.
# Resolve trusted worker modules beside this exact entry point, before imports.
sys.path.insert(0, str(Path(__file__).resolve().parent))
from structures import load_structure, fingerprint, inspect_structure, prepare_monolayer, make_supercell


def require_verified_qe_state(state):
    """A successful label alone cannot establish a usable relaxed geometry."""
    if not state.get('converged') or state.get('engine') != 'Quantum ESPRESSO pw.x':
        raise ValueError('QE has not converged. Relaxed band prediction is blocked.')
    evidence = (state.get('schema_version', 0) >= 2
        and state.get('refinement_run') is True and state.get('qe_ionic_converged') is True
        and state.get('qe_job_done') is True and state.get('qe_returncode') == 0
        and state.get('qe_runner_returncode') == 0
        and state.get('qe_cancelled') is False and state.get('qe_timed_out') is False)
    target, force = state.get('fmax_target_ev_per_A'), state.get('fmax_final_ev_per_A')
    try:
        forces_verified = (math.isfinite(float(target)) and math.isfinite(float(force))
            and 0 < float(target) <= 0.2 and 0 <= float(force) <= float(target))
    except (ValueError, TypeError):
        forces_verified = False
    if not evidence or not forces_verified:
        raise ValueError('QE verification evidence is incomplete or final force exceeds the requested threshold. '
                         'Run a new relaxation in this version before relaxed band prediction.')

def relaxed_geometry_available(workspace, structure):
    """True when this conversation holds a verified QE relaxation of exactly this structure."""
    state_file, final_file = Path(workspace) / 'relaxation-state.json', Path(workspace) / 'relaxed_structure.json'
    if not state_file.exists() or not final_file.exists():
        return False
    try:
        state = json.loads(state_file.read_text(encoding='utf-8'))
        require_verified_qe_state(state)
        return fingerprint(structure) in {state.get('input_hash'), state.get('output_hash')}
    except (ValueError, OSError):
        return False


def main():
    job = json.loads(Path(sys.argv[1]).read_text(encoding='utf-8-sig'))
    if job.get('cancelPath'):
        os.environ['PERFUMER_CANCEL_FILE'] = job['cancelPath']
    def check_cancelled():
        if job.get('cancelPath') and Path(job['cancelPath']).exists():
            raise RuntimeError('Calculation cancelled by the user.')
    check_cancelled()
    ws = Path(job['workspace']).resolve(); ws.mkdir(parents=True, exist_ok=True)
    params = job.get('params', {}); tool = job['tool']
    # Discovery operates on input records, before any structure loading or model import.
    if tool in {'search_material_library', 'load_material_library_structure'}:
        from material_library import search_material_library, load_material_library_structure
        allowed = {'query', 'limit', 'offset'} if tool == 'search_material_library' else {'record_id'}
        if not isinstance(params, dict) or set(params) - allowed:
            raise ValueError(f'Unsupported parameters for {tool}.')
        check_cancelled()
        if tool == 'search_material_library':
            result = search_material_library(params.get('query'), params.get('limit', 10), params.get('offset', 0))
        else:
            result = load_material_library_structure(params.get('record_id'), ws)
        check_cancelled()
        Path(job['resultPath']).write_text(json.dumps(result, ensure_ascii=False, allow_nan=False), encoding='utf-8')
        return 0
    if tool == 'build_heterostructure':
        from heterostructure import build_heterostructure
        layers = params.get('layers') if isinstance(params, dict) else None
        if not isinstance(layers, list) or not 2 <= len(layers) <= 4:
            raise ValueError('HETERO_INPUT: layers must list two to four structures, from bottom to top.')
        check_cancelled()
        result = build_heterostructure([load_structure(layer, ws) for layer in layers], ws, params,
                                       sources=params.get('layer_sources'))
        result['material'] = result['heterostructure']['label']
        from result_exports import export_result
        check_cancelled()
        export_result(tool, result, ws, Path(job['resultPath']).stem)
        Path(job['resultPath']).write_text(json.dumps(result, ensure_ascii=False, default=str), encoding='utf-8')
        return 0
    spec = params.get('structure_spec')
    if spec is None:
        raise ValueError('structure_spec is required: a structure file path, a built-in example name or inline JSON.')
    structure = load_structure(spec, ws)
    preparation = None
    geometry_note = None
    if tool == 'validate_band_input':
        from band_infer import validate_band_input
        result = validate_band_input(structure, convention=params.get('convention'),
            requested_band_indices=params.get('requested_band_indices'), n_spin=params.get('n_spin'),
            physical_conditions=params.get('physical_conditions'), kpath_frac=params.get('kpath_frac'),
            kpath=params.get('kpath'), n_kpoints=params.get('n_kpoints', 60))
        check_cancelled()
        Path(job['resultPath']).write_text(json.dumps(result, ensure_ascii=False, allow_nan=False), encoding='utf-8')
        return 0
    elif tool == 'generate_material_candidates':
        from material_candidates import generate_material_candidates
        result = generate_material_candidates(structure, ws, params, check_cancelled)
    elif tool == 'inspect_structure':
        result = inspect_structure(structure)
        result['input_structure'] = structure
        from material_library import lookup_structure
        result['material_library'] = lookup_structure(structure)
    elif tool == 'prepare_structure':
        result = prepare_monolayer(structure, ws, params.get('vacuum_A', 20),
                                  params.get('layer_index'), params.get('normal_axis'))
    elif tool == 'make_supercell':
        result = make_supercell(structure, ws, params.get('repeat'))
    else:
        # A stack built by build_heterostructure is used whole; a monolayer request does not cut it.
        monolayer_wanted = (params.get('require_monolayer') or params.get('monolayer')) and not structure.get('heterostructure')
        report = inspect_structure(structure) if monolayer_wanted else None
        if (monolayer_wanted and report['layer_count'] is None and not params.get('monolayer')
                and structure.get('band_model_input') is None):
            # The conversation asked for monolayers earlier. This crystal is bonded in three dimensions,
            # so there is no layer to take and it is calculated as supplied.
            monolayer_wanted = False
            geometry_note = ('This structure is a three-dimensional crystal without separate layers, so it was calculated '
                             'as supplied; the monolayer request of this conversation applies to layered crystals.')
        if monolayer_wanted:
            vacuum = float(params.get('vacuum_A', 20))
            complete_input = structure.get('band_model_input')
            if complete_input is not None and report['layer_count'] != 1:
                raise ValueError('The complete band input is not a single layer. Its geometry, periodicity and '
                    'target conditions cannot be changed implicitly. Run prepare_structure separately, then '
                    'use the returned geometry for a new model target request.')
            if complete_input is not None and 'vacuum_A' in params:
                if not 12 <= vacuum <= 80:
                    raise ValueError('vacuum_A is the total empty inter-slab gap; use 12-80 Angstrom.')
                gap = report.get('vacuum_gap_A')
                if gap is None or not math.isfinite(gap) or gap < vacuum - 1e-6:
                    raise ValueError('The complete band input does not satisfy the explicit vacuum_A constraint. '
                        'Its geometry cannot be changed implicitly. Run prepare_structure separately, then '
                        'use the returned geometry for a new model target request.')
            verified_final = False
            state_path = ws / 'relaxation-state.json'
            if complete_input is None and state_path.exists():
                saved = json.loads(state_path.read_text(encoding='utf-8'))
                verified_final = (saved.get('converged') and saved.get('engine') == 'Quantum ESPRESSO pw.x'
                                  and saved.get('output_hash') == fingerprint(structure)
                                  and structure.get('preparation', {}).get('vacuum_gap_A', 0) >= vacuum)
            # A complete request already defines its geometry and graph PBC.
            # Monolayer intent validates its bonded layer count; it must not
            # silently replace an archived slab's vacuum, frame, or conditions.
            ready = (complete_input is not None or (report['layer_count'] == 1
                     and structure.get('pbc') == [True, True, False]
                     and (report.get('vacuum_gap_A', 0) >= vacuum - 1e-6 or verified_final)))
            if not ready:
                preparation = prepare_monolayer(structure, ws, vacuum)
                structure = preparation['structure']
                print(json.dumps({'progress': f"Monolayer prepared: {preparation['preparation']['source_atoms']} -> {len(structure['sites'])} atoms, {vacuum:g} A vacuum gap."}), flush=True)
        if tool == 'relax_structure':
            import relax_infer
            result = relax_infer.relax_structure(structure, fmax=float(params.get('fmax', 0.05)),
                ai_steps=int(params.get('ai_steps', 100)), ai_step_mode=params.get('ai_step_mode', 'fixed'),
                continue_relax=bool(params.get('continue_relax', False)),
                workspace=str(ws), cancel_file=job.get('cancelPath'))
        elif tool == 'predict_band_structure':
            from material_library import lookup_structure, load_input
            mode = params.get('library_mode', 'auto')
            if mode not in {'auto', 'off', 'required'}:
                raise ValueError('library_mode must be auto, off, or required.')
            if mode == 'off' and params.get('library_record_id') is not None:
                raise ValueError('library_record_id conflicts with library_mode=off.')
            explicit_input = structure.get('band_model_input')
            # A path or sampling chosen by the user is a custom prediction: a stored library input keeps its
            # own path, so it is reused only when the user selected that record or required the library.
            custom_path = (any(params.get(key) is not None for key in ('kpath', 'kpath_frac', 'n_kpoints'))
                           and mode == 'auto' and params.get('library_record_id') is None)
            match = lookup_structure(structure) if mode != 'off' and explicit_input is None else {'status': 'none', 'reason': 'explicit_input' if explicit_input else 'disabled'}
            # A matched original input is the default; an explicit relaxation request always wins.
            use_relaxed = params.get('use_relaxed')
            if use_relaxed is None:
                # Without an explicit choice the relaxed geometry is used when this structure has a verified one.
                use_relaxed = (explicit_input is None and match['status'] not in {'matched', 'ambiguous'}
                               and mode != 'required' and params.get('library_record_id') is None
                               and relaxed_geometry_available(ws, structure))
            selected = None
            selection_context = None
            qe_context = None
            relaxation_lineage = None
            if use_relaxed:
                if explicit_input is not None:
                    raise ValueError('A complete fixed-rank input includes its original geometry. Use a separate verified relaxed structure and explicit rank/condition parameters for relaxed prediction.')
                if mode == 'required' or params.get('library_record_id') is not None:
                    raise ValueError('Original library inputs cannot replace a requested QE-relaxed geometry. Use use_relaxed=false to reuse the original input.')
                state_file = ws / 'relaxation-state.json'; final_file = ws / 'relaxed_structure.json'
                if not state_file.exists() or not final_file.exists():
                    raise ValueError('No verified QE-relaxed structure. Run relax_structure first, or pass use_relaxed=false '
                                     'to predict from the structure as supplied.')
                state = json.loads(state_file.read_text(encoding='utf-8'))
                require_verified_qe_state(state)
                if fingerprint(structure) not in {state['input_hash'], state['output_hash']}:
                    raise ValueError('Requested structure differs from the saved QE relaxation; refusing stale or bulk/monolayer-mismatched geometry.')
                requested_structure = structure
                structure = load_structure(str(final_file))
                if fingerprint(structure) != state['output_hash']:
                    raise ValueError('Saved relaxed structure changed after QE verification.')
                from qe_band_context import load_qe_band_context
                qe_context = load_qe_band_context(ws, state, structure)
                from relaxation_lineage import load_original_relaxation_structure
                original_structure, relaxation_lineage = load_original_relaxation_structure(
                    ws, state, requested_structure, structure)
                from training_band_context import build_training_selection_context
                selection_context = build_training_selection_context(original_structure, structure,
                    state, qe_context, lineage=relaxation_lineage)
            elif mode != 'off':
                requested = params.get('library_record_id')
                if requested is not None:
                    if isinstance(requested, bool) or not isinstance(requested, int):
                        raise ValueError('library_record_id must be an integer returned by inspect_structure.')
                    selected = next((group for group in match.get('matches', [])
                                     if requested in group['equivalent_record_ids']), None)
                    if selected is None:
                        raise ValueError('The selected library record does not match this uploaded structure.')
                    source_record = next(item for item in selected['equivalent_records'] if item['record_id'] == requested)
                    selected = {**selected, **source_record, 'record_id': requested}
                elif match['status'] == 'matched':
                    selected = match['matches'][0]
                elif match['status'] == 'ambiguous' and custom_path:
                    match = {**match, 'reason': 'custom_k_path'}
                elif match['status'] == 'ambiguous':
                    ids = [group['record_id'] for group in match['matches']]
                    raise ValueError(f'This structure has multiple different library inputs {ids}. Select library_record_id, or explicitly use library_mode=off; none was chosen silently.')
                elif mode == 'required':
                    raise ValueError('No verified matching input in the installed material library.')
            import band_infer
            check_cancelled()
            npoints = int(params.get('n_kpoints', 60))
            if not 10 <= npoints <= 400:
                raise ValueError('n_kpoints must be between 10 and 400.')
            library_input = load_input(selected['record_id']) if selected else None
            if library_input is not None:
                reference = library_input['band_request']['energy_reference']
                stored_convention = {'shared_vbm_zero': 'vb', 'fermi_zero': 'fermi'}.get(reference)
                stored_path = library_input['k_geometry']['kpoints_fractional']
                path_differs = (params.get('n_kpoints') is not None and npoints != len(stored_path)
                                or params.get('kpath_frac') is not None and params['kpath_frac'] != stored_path
                                or params.get('kpath') is not None)
                if (params.get('convention') is not None and params['convention'] != stored_convention
                        or path_differs and not custom_path):
                    raise ValueError('The requested convention or k path differs from the stored input. Set library_mode=off for an explicitly customized prediction; the original input was not silently changed.')
                if path_differs:
                    # The user's path: predict this structure along it instead of reusing the stored input.
                    selected, library_input, match = None, None, {**match, 'reason': 'custom_k_path'}
            result = band_infer.predict_bands(structure, convention=params.get('convention'),
                n_kpoints=npoints, kpath_frac=params.get('kpath_frac'), kpath=params.get('kpath'), library_input=library_input,
                requested_band_indices=params.get('requested_band_indices'), n_spin=params.get('n_spin'),
                physical_conditions=params.get('physical_conditions'), selection_context=selection_context)
            if structure.get('heterostructure'):
                # The plot and the answer name a stack by its layers.
                result['input_structure']['heterostructure'] = {key: structure['heterostructure'].get(key) for key in ('label', 'stacking', 'order')}
            result['geometry_source'] = ('material library input (MP/VASP; not locally QE-verified)' if selected
                                         else 'QE-relaxed' if use_relaxed else 'unrelaxed input')
            result['structure_fingerprint'] = fingerprint(result['input_structure'])
            result['material_library'] = {**match, 'reused': bool(selected),
                'selected_record': selected,
                'reason': 'original_input_reused' if selected else 'requested_QE_geometry' if use_relaxed else match.get('reason')}
            if use_relaxed:
                result['relaxation_verification'] = state
                result['relaxation_lineage'] = relaxation_lineage
                result['qe_electronic_evidence'] = qe_context
            result['band_engine'] = (result.get('model_version') or 'Perfumer-band model') + '; machine-learning prediction, not QE bands and not an SOC calculation'
        else:
            raise ValueError(f'Unknown material tool: {tool}')
        if preparation:
            result['structure_preparation'] = {k: v for k, v in preparation.items() if k != 'structure'}
        elif structure.get('preparation'):
            result['structure_preparation'] = {'preparation': structure['preparation']}
    result['material'] = spec if isinstance(spec, str) and len(spec) < 300 else 'inline structure'
    if geometry_note:
        result['geometry_note'] = geometry_note
    from result_exports import export_result
    check_cancelled()
    export_result(tool, result, ws, Path(job['resultPath']).stem)
    Path(job['resultPath']).write_text(json.dumps(result, ensure_ascii=False, default=str), encoding='utf-8')
    return 0

if __name__ == '__main__':
    try:
        raise SystemExit(main())
    finally:
        from resource_budget import release_models
        release_models()
