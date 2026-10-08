"""Execute one material job, preserving actual input provenance."""
import json
import sys
from pathlib import Path
from structures import load_structure, fingerprint, inspect_structure, prepare_monolayer

def main():
    job = json.loads(Path(sys.argv[1]).read_text(encoding='utf-8-sig'))
    def check_cancelled():
        if job.get('cancelPath') and Path(job['cancelPath']).exists():
            raise RuntimeError('Calculation cancelled by the user.')
    check_cancelled()
    ws = Path(job['workspace']).resolve(); ws.mkdir(parents=True, exist_ok=True)
    params = job.get('params', {}); tool = job['tool']
    spec = params.get('structure_spec', 'GeSi')
    structure = load_structure(spec, ws)
    preparation = None
    if tool == 'inspect_structure':
        result = inspect_structure(structure)
        result['input_structure'] = structure
    elif tool == 'prepare_structure':
        result = prepare_monolayer(structure, ws, params.get('vacuum_A', 20),
                                  params.get('layer_index'), params.get('normal_axis'))
    else:
        if params.get('require_monolayer') or params.get('monolayer'):
            report = inspect_structure(structure); vacuum = float(params.get('vacuum_A', 20))
            verified_final = False
            state_path = ws / 'relaxation-state.json'
            if state_path.exists():
                saved = json.loads(state_path.read_text(encoding='utf-8'))
                verified_final = (saved.get('converged') and saved.get('engine') == 'Quantum ESPRESSO pw.x'
                                  and saved.get('output_hash') == fingerprint(structure)
                                  and structure.get('preparation', {}).get('vacuum_gap_A', 0) >= vacuum)
            ready = (report['layer_count'] == 1 and structure.get('pbc') == [True, True, False]
                     and (report.get('vacuum_gap_A', 0) >= vacuum - 1e-6 or verified_final))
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
            if params.get('use_relaxed', True):
                state_file = ws / 'relaxation-state.json'; final_file = ws / 'relaxed_structure.json'
                if not state_file.exists() or not final_file.exists():
                    raise ValueError('No verified QE-relaxed structure. Run relax_structure first; old ML-only results are not QE results.')
                state = json.loads(state_file.read_text(encoding='utf-8'))
                if not state['converged'] or state.get('engine') != 'Quantum ESPRESSO pw.x':
                    raise ValueError('QE has not converged. Relaxed band prediction is blocked.')
                if fingerprint(structure) not in {state['input_hash'], state['output_hash']}:
                    raise ValueError('Requested structure differs from the saved QE relaxation; refusing stale or bulk/monolayer-mismatched geometry.')
                structure = load_structure(str(final_file))
                if fingerprint(structure) != state['output_hash']:
                    raise ValueError('Saved relaxed structure changed after QE verification.')
            import band_infer
            check_cancelled()
            npoints = int(params.get('n_kpoints', 60))
            if not 10 <= npoints <= 400:
                raise ValueError('n_kpoints must be between 10 and 400.')
            result = band_infer.predict_bands(structure, convention=params.get('convention', 'vb'),
                                             n_kpoints=npoints, kpath_frac=params.get('kpath_frac'))
            result['geometry_source'] = 'QE-relaxed' if params.get('use_relaxed', True) else 'unrelaxed input'
            result['band_engine'] = 'Perfumer band model; machine-learning prediction, not QE bands and not an SOC calculation'
        else:
            raise ValueError(f'Unknown material tool: {tool}')
        if preparation:
            result['structure_preparation'] = {k: v for k, v in preparation.items() if k != 'structure'}
        elif structure.get('preparation'):
            result['structure_preparation'] = {'preparation': structure['preparation']}
    result['material'] = spec if isinstance(spec, str) and len(spec) < 300 else 'inline structure'
    from result_exports import export_result
    check_cancelled()
    export_result(tool, result, ws, Path(job['resultPath']).stem)
    Path(job['resultPath']).write_text(json.dumps(result, ensure_ascii=False, default=str), encoding='utf-8')
    return 0

if __name__ == '__main__':
    raise SystemExit(main())

