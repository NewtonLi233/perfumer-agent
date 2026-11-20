"""Band exports and candidate target eligibility use the same raw semantics as band_analysis.

Runs with no arguments and needs no model. A band result is built from the GaAs example
(agent/perfumer/examples/GaAs.json) on its standard k path with synthetic 12-band predictions, exported
with export_result('predict_band_structure', ...), and read back. The ranking contract of
generate_material_candidates is checked with only the band predictor replaced.

  python scripts/test-science-result-contract.py [--out evidence.json]

Without --out the work folder and evidence are temporary and removed after a pass.
"""
import argparse
import copy
import csv
import json
from pathlib import Path
import shutil
import sys
import tempfile
from types import SimpleNamespace
from unittest.mock import patch
import numpy as np

ROOT = Path(__file__).resolve().parents[3]
APP = ROOT / 'agent/perfumer'
sys.path.insert(0, str(APP / 'python'))
from band_analysis import analyse_bands
from kpath_request import auto_kpath_labelled
from material_candidates import generate_material_candidates
from result_exports import export_result

RANKS = list(range(7, 19))


def band_result(structure, n_spin=1, npoints=30, seed=20261118):
    """A predict_band_structure result as band_infer.predict_bands returns it, with synthetic bands."""
    q, labels, x, breaks = auto_kpath_labelled(structure['lattice'], npoints)
    rng = np.random.default_rng(seed)
    # Irregular values with full float precision, so a CSV round trip has to be exact to pass.
    occupied = -np.sort(rng.uniform(0, 6, (n_spin, len(q), 6)), axis=-1)[..., ::-1]
    empty = 0.9 + np.sort(rng.uniform(0, 6, (n_spin, len(q), 6)), axis=-1)
    bands = np.concatenate([occupied, empty], axis=-1)
    bands[:, 0, 5] = 0.                                      # the valence band maximum is the energy zero
    assert (np.diff(bands, axis=-1) > 0).all()
    return {'model_version': 'Perfumer-band model', 'model_provenance': {'output_semantics': 'fixed_global_energy_rank'},
        'input_structure': copy.deepcopy(structure), 'band_axis_semantics': 'fixed_global_energy_rank',
        'requested_band_indices': [RANKS]*n_spin, 'convention': 'vb', 'n_spin': n_spin,
        'kpoints_frac': q.tolist(), 'kpath_x': list(x), 'kpath_x_unit': '1/Angstrom', 'segment_breaks': list(breaks),
        'highsym_labels': labels, 'eigenvalues_ev': bands.tolist(), 'smoothed': False,
        # A stale analysis of an older schema: the export must not repeat it.
        'analysis': {'schema_version': 'perfumer-band-analysis-v3', 'nominal_indirect_gap_ev': -.04, 'band_gap_ev': None},
        'note': 'historical note the export removes'}


def check_export(structure, workspace, n_spin):
    raw = band_result(structure, n_spin=n_spin)
    given = copy.deepcopy(raw)
    expected = analyse_bands(raw['eigenvalues_ev'], 'vb', fixed_ranks=raw['requested_band_indices'], kpath={
        'labels': raw['highsym_labels'], 'x': raw['kpath_x'], 'breaks': raw['segment_breaks'], 'kpoints': raw['kpoints_frac']})
    export_id = f'gaas-{n_spin}spin'
    returned = export_result('predict_band_structure', given, workspace, export_id)
    folder = Path(workspace) / 'exports' / export_id
    exported = json.loads((folder / 'ml_bands.json').read_text(encoding='utf-8'))
    assert exported['analysis'] == json.loads(json.dumps(expected)), 'exported analysis differs from analyse_bands of the raw bands'
    assert exported['analysis']['schema_version'] == 'perfumer-band-analysis-v4' and 'nominal_indirect_gap_ev' not in exported['analysis']
    assert exported['eigenvalues_ev'] == raw['eigenvalues_ev'] and exported['input_structure'] == structure
    assert exported['band_axis_semantics'] == 'fixed_global_energy_rank' and 'note' not in exported
    assert exported['analysis']['vbm']['band'] == 12 and exported['analysis']['cbm']['band'] == 13
    assert exported['analysis']['band_gap_ev'] > 0 and exported['analysis']['eligible_for_gap_target']
    if n_spin == 2:
        assert exported['analysis_by_spin'] == exported['analysis']['spin_channels'] and len(exported['analysis_by_spin']) == 2
    with (folder / 'ml_bands.csv').open(newline='', encoding='utf-8') as stream:
        rows = list(csv.DictReader(stream))
    nk = len(raw['kpoints_frac'])
    assert len(rows) == n_spin*nk
    recovered = np.asarray([[float(row[f'band_{b}_eV']) for b in range(12)] for row in rows]).reshape(n_spin, nk, 12)
    assert np.array_equal(recovered, np.asarray(raw['eigenvalues_ev'])), 'CSV does not return the eigenvalues exactly'
    assert [int(row['spin']) for row in rows] == [s for s in range(n_spin) for _ in range(nk)]
    assert [int(row['k_index']) for row in rows] == list(range(nk))*n_spin
    assert np.array_equal(np.asarray([[float(row[f'k{a}_frac']) for a in 'xyz'] for row in rows[:nk]]), np.asarray(raw['kpoints_frac']))
    assert [float(row['path_distance']) for row in rows[:nk]] == raw['kpath_x']
    downloads = {item['filename']: item for item in returned['downloads']}
    assert {'ml_bands.csv', 'ml_bands.json'} <= set(downloads), downloads
    assert downloads['ml_bands.csv']['data_source'] == 'raw_predictions'
    assert all(downloads[name]['model_version'] == 'Perfumer-band model' for name in ('ml_bands.csv', 'ml_bands.json'))
    return {'n_spin': n_spin, 'kpoints': nk, 'csv_rows': len(rows), 'analysis': exported['analysis']}


def ladder(shift=0., raise_first_k=0.):
    """Ten k points of twelve bands one eV apart; the whole spectrum at the first k point can be raised."""
    bands = np.tile(np.arange(12, dtype=float) - 5. + shift, (1, 10, 1))
    bands[0, 0] += raise_first_k
    return bands


def check_ranking(structure, workspace):
    # Analyses as version 4 produces them. With the automatic convention the band model may predict on the
    # fermi reference (overlapping bands); a fermi window entirely below zero cannot be classified at all.
    analyses = {
        0.: analyse_bands(ladder(-10.), 'fermi'),             # unknown gap and unknown metallicity
        .01: analyse_bands(ladder(), 'vb'),                    # a 1 eV gap, not metallic
        .02: analyse_bands(ladder(raise_first_k=1.5), 'vb'),  # valence top above the conduction bottom: gap 0, metallic
    }
    assert analyses[0.]['band_gap_ev'] is None and analyses[0.]['is_metallic_by_prediction'] is None
    assert analyses[.01]['band_gap_ev'] == 1. and analyses[.01]['is_metallic_by_prediction'] is False
    assert analyses[.02]['band_gap_ev'] == 0. and analyses[.02]['is_metallic_by_prediction'] is True
    path = np.column_stack([np.linspace(0, .5, 10), np.zeros(10), np.linspace(0, .5, 10)])
    calls = []

    def predict(candidate, **kwargs):
        calls.append(kwargs)
        assert kwargs['kpath_frac'] == path.tolist()
        return dict(analysis=copy.deepcopy(analyses[candidate['generation']['isotropic_strain']]), model_provenance={})

    fake = SimpleNamespace(validate_band_input=lambda *a, **kw: {'validated': True},
                           auto_path=lambda st, n: (path, {'G': [0], 'X': [9]}, list(range(10)), []),
                           predict_bands=predict)
    params = dict(max_candidates=3, n_kpoints=10, isotropic_strains=[0, .01, .02])
    order = lambda result: [(item['candidate_id'], item['target_eligible']) for item in result['screening']]
    with patch.dict(sys.modules, band_infer=fake):
        gap = generate_material_candidates(structure, workspace, dict(params, target_band_gap_ev=1.))
        metallic = generate_material_candidates(structure, workspace, dict(params, target_metallic=True))
    assert len(calls) == 6
    screen = gap['screening']
    # The eligible candidate with zero error first, then the metal (gap 0, error 1), then the unclassifiable one.
    assert order(gap) == [('candidate-02', True), ('candidate-03', True), ('candidate-01', False)], order(gap)
    assert screen[0]['target_gap_error_ev'] == 0 and screen[0]['band_gap_ev'] == 1.
    assert screen[1]['target_gap_error_ev'] == 1. and screen[1]['is_metallic_by_prediction'] is True
    assert screen[2]['band_gap_ev'] is None and screen[2]['target_gap_error_ev'] is None and screen[2]['screen_status'] == 'predicted'
    assert [row['rank'] for row in screen] == [1, 2, 3]
    screen = metallic['screening']
    assert order(metallic) == [('candidate-03', True), ('candidate-02', True), ('candidate-01', False)], order(metallic)
    assert [row['target_metallicity_match'] for row in screen] == [True, False, None]
    assert screen[2]['is_metallic_by_prediction'] is None and screen[2]['target_gap_error_ev'] is None
    with (Path(workspace) / gap['output_directory'] / 'screening.csv').open(newline='', encoding='utf-8') as stream:
        assert [row['candidate_id'] for row in csv.DictReader(stream)] == ['candidate-02', 'candidate-03', 'candidate-01']
    return gap['screening'], metallic['screening']


def main():
    parser = argparse.ArgumentParser(description=__doc__.split('\n')[0])
    parser.add_argument('--out', help='evidence JSON to keep (default: a temporary folder removed after a pass)')
    args = parser.parse_args()
    temp = Path(tempfile.mkdtemp(prefix='perfumer-result-contract-'))
    gaas = json.loads((APP / 'examples/GaAs.json').read_text(encoding='utf-8'))
    structure = {'name': 'GaAs', 'lattice': gaas['lattice'], 'sites': gaas['sites']}
    try:
        exports = [check_export(structure, temp, n_spin) for n_spin in (1, 2)]
        gap_screening, metallic_screening = check_ranking(structure, temp)
    except BaseException:
        print(f'Test files kept in {temp}', file=sys.stderr)
        raise
    evidence = dict(passed=True, exports=exports, gap_target_screening=gap_screening, metallicity_target_screening=metallic_screening,
        note='Actual export and candidate functions; synthetic bands on the GaAs path; only the candidate predictor is mocked.')
    out = Path(args.out) if args.out else temp / 'evidence.json'
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps(evidence, indent=2, ensure_ascii=False), encoding='utf-8')
    shutil.rmtree(temp)
    print(json.dumps(dict(passed=True, evidence=str(out) if args.out else None,
        gap_ranking=[row['candidate_id'] for row in gap_screening], metallic_ranking=[row['candidate_id'] for row in metallic_screening])))


if __name__ == '__main__':
    main()
