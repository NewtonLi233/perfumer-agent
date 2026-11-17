/** Real installed CPU model smoke test: no QE, LLM, network or child services. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {spawn} from 'node:child_process';

const suppliedRoot = process.argv[2];
assert(suppliedRoot && path.isAbsolute(suppliedRoot), 'Pass the absolute installed resources/perfumer directory.');
const root = path.resolve(suppliedRoot);
const desktop = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const output = path.resolve(process.argv[3] || path.join(desktop, 'test-results', 'installed-science-' + Date.now()));
const probeSamples = process.argv[4] ? path.resolve(process.argv[4]) : '';
if (probeSamples) assert(fs.existsSync(probeSamples), 'External input-only sample manifest is missing.');
fs.mkdirSync(output, {recursive: true});
for (const name of ['temporary', 'isolated-user']) fs.mkdirSync(path.join(output, name), {recursive: true});
const bundle = JSON.parse(fs.readFileSync(path.join(root, 'SCIENCE-BUNDLE.json'), 'utf8'));
const inside = relative => {
  const resolved = path.resolve(root, relative);
  const local = path.relative(root, resolved);
  assert(local && !local.startsWith('..') && !path.isAbsolute(local), 'Asset must be inside installed bundle: ' + relative);
  assert(fs.existsSync(resolved), 'Installed asset is missing: ' + resolved);
  return resolved;
};
const python = inside(bundle.runtime);
assert.equal(python, path.join(root, 'runtime', 'python', 'python.exe'));
const selected = Object.fromEntries(bundle.files.map(file => [file.key, inside(file.path)]));
assert.deepEqual(Object.keys(selected).sort(),['band_checkpoint','relax_model']);
assert.deepEqual(bundle.modelVersions,{relax:'1.0.0',band:'3.0.0'});
assert.equal(bundle.sharedFeatureModel,undefined,'Band v2 must not depend on the relaxation model');
assert(bundle.internalElectronicPrior?.source_records >= 100000, 'The internal index must use the latest complete corpus.');
inside(bundle.internalElectronicPrior.database);
inside(bundle.internalElectronicPrior.manifest);
const systemRoot = process.env.SystemRoot || 'C:/Windows';
const env = {
  SystemRoot: systemRoot, WINDIR: systemRoot, PATH: path.join(systemRoot, 'System32'),
  USERPROFILE: path.join(output, 'isolated-user'), TEMP: path.join(output, 'temporary'), TMP: path.join(output, 'temporary'),
  PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8', PYTHONDONTWRITEBYTECODE: '1',
  OMP_NUM_THREADS: '2', MKL_NUM_THREADS: '2', OPENBLAS_NUM_THREADS: '2',
  MPLCONFIGDIR: path.join(output, 'matplotlib'), TORCH_HOME: path.join(output, 'torch'),
  PERFUMER_BAND_CHECKPOINT: selected.band_checkpoint, PERFUMER_RELAX_MODEL: selected.relax_model,
  PERFUMER_MATERIAL_LIBRARY_DIR: path.join(output, 'no-material-library'),
  PERFUMER_QE_CONFIG: path.join(output, 'no-qe-config.json'),
};

const probe = String.raw`
import hashlib, importlib, importlib.metadata, json, math, os, pathlib, sys, time
root, output = (pathlib.Path(value).resolve() for value in sys.argv[1:3])
runtime = root / 'runtime' / 'python'
started = time.monotonic()
blocked = []
def audit(event, args):
    if event in {'socket.connect', 'socket.getaddrinfo', 'subprocess.Popen', 'os.system', 'os.exec', 'os.spawn'}:
        blocked.append(event)
        raise RuntimeError('Installed science check forbids networking and subprocesses: ' + event)
sys.addaudithook(audit)
assert pathlib.Path(sys.executable).resolve() == runtime / 'python.exe'
assert pathlib.Path(sys.prefix).resolve() == runtime and sys.prefix == sys.base_prefix
assert sys.version_info[:3] == (3, 12, 10) and sys.flags.isolated == 1
assert not (runtime / 'pyvenv.cfg').exists()
def digest(file):
    value = hashlib.sha256()
    with pathlib.Path(file).open('rb') as stream:
        for chunk in iter(lambda: stream.read(8 * 1024 * 1024), b''):
            value.update(chunk)
    return value.hexdigest()
expected = {
 'PERFUMER_BAND_CHECKPOINT': '3711b9c95a1a26425831d71c55c4fd650be15509dd8e124ece46079addbfba3e',
 'PERFUMER_RELAX_MODEL': 'b25e6621e140d565a4796421209ad045259de06bdb5d37009e380064d8091e95',
}
assets = {}
for key, checksum in expected.items():
    file = pathlib.Path(os.environ[key]).resolve()
    assert file.is_relative_to(root), (key, file)
    actual = digest(file)
    assert actual == checksum, (key, actual)
    assets[key] = {'path':str(file), 'sha256':actual, 'bytes':file.stat().st_size}
schema_sha256 = '055b8872b04fbfccb43801919486324e7f530f35592556de5ca40c17d1876b77'
assert digest(root / 'band_package' / 'v2' / 'feature_schema.json') == schema_sha256
bundle = json.loads((root / 'SCIENCE-BUNDLE.json').read_text(encoding='utf-8'))
prior_bundle = bundle['internalElectronicPrior']
prior_manifest = json.loads((root / prior_bundle['manifest']).read_text(encoding='utf-8'))
assert prior_manifest['source']['record_count'] == prior_bundle['source_records'] >= 100000
assert digest(root / prior_bundle['database']) == prior_bundle['sha256'] == prior_manifest['artifact']['sha256']
assert (root / prior_bundle['database']).stat().st_size == prior_manifest['artifact']['size_bytes']
print('PASS Installed private electronic index matches its manifest and latest corpus size', flush=True)
print('PASS Installed model hashes match the independently pinned scientific assets', flush=True)
import numpy as np, torch
torch.set_num_threads(2)
torch.set_num_interop_threads(1)
modules = {}
for name in ['numpy','scipy','ase','spglib','h5py','torch','mace','e3nn']:
    module = importlib.import_module(name)
    file = pathlib.Path(module.__file__).resolve()
    assert file.is_relative_to(runtime), (name, file)
    modules[name] = str(file)
import ctypes
kernel32 = ctypes.WinDLL('kernel32', use_last_error=True)
kernel32.GetModuleHandleW.argtypes = [ctypes.c_wchar_p]
kernel32.GetModuleHandleW.restype = ctypes.c_void_p
kernel32.GetModuleFileNameW.argtypes = [ctypes.c_void_p, ctypes.c_wchar_p, ctypes.c_uint]
kernel32.GetModuleFileNameW.restype = ctypes.c_uint
native_manifest = json.loads((runtime / 'licenses' / 'MICROSOFT-VC-RUNTIME.json').read_text(encoding='utf-8'))
assert native_manifest['installer_sha256'] == '843068991daaa1f73ad9f6239bce4d0f6a07a51f18c37ea2a867e9beca71295c'
native_hashes = {item['path']:item['sha256'] for item in native_manifest['files']}
native_modules = {}
for name in ('msvcp140.dll', 'vcruntime140.dll', 'vcruntime140_1.dll'):
    handle = kernel32.GetModuleHandleW(name)
    assert handle, (name, ctypes.get_last_error())
    buffer = ctypes.create_unicode_buffer(32768)
    assert kernel32.GetModuleFileNameW(handle, buffer, len(buffer))
    file = pathlib.Path(buffer.value).resolve()
    assert file == runtime / name, (name, file, runtime)
    checksum = digest(file)
    assert checksum == native_hashes[name], (name, checksum)
    native_modules[name] = {'path':str(file), 'sha256':checksum}
print('PASS Microsoft C++ DLLs load from the installed bundle with verified payload hashes', flush=True)
from structures import load_structure, to_atoms, fingerprint, inspect_structure
structure = load_structure('Si')
input_hash = fingerprint(structure)
inspected = inspect_structure(structure)
assert inspected['formula'] == 'Si2' and inspected['n_atoms'] == 2
print('PASS Installed Si example and scientific packages load through isolated embedded Python', flush=True)
import band_infer
assert pathlib.Path(band_infer.__file__).resolve().is_relative_to(root)
# Use the bundled input-only WSe2 example's explicit ranks and physical conditions.
# This validates execution/provenance, not predictive accuracy or a physical gap.
from band_input_v2 import ordered_structure
request_file = root / 'agent' / 'perfumer' / 'examples' / 'band-v2' / 'WSe2-request.json'
band_request = json.loads(request_file.read_text(encoding='utf-8'))
original_request = json.dumps(band_request, sort_keys=True)
band_structure = ordered_structure(band_request)
band_input_hash = fingerprint(band_structure)
assert band_request['band_request']['requested_band_indices'] == [list(range(7,19))]
band_started = time.monotonic()
bands = band_infer.predict_bands(band_structure, model_input=band_request, device='cpu', smooth=False)
eigenvalues = np.asarray(bands['eigenvalues_ev'])
assert eigenvalues.shape == (1,77,12), eigenvalues.shape
assert np.isfinite(eigenvalues).all()
assert (np.diff(eigenvalues, axis=-1) >= -1e-6).all()
assert bands['structure_fingerprint'] == band_input_hash == fingerprint(band_structure)
assert json.dumps(band_request, sort_keys=True) == original_request
assert bands['model_version'] == 'Perfumer-band model'
assert bands['model_provenance']['model_release_version'] == '3.0.0'
assert bands['model_provenance']['model_compatibility'] == 'perfumer-band-hermitian-fixed-rank-v3'
assert bands['model_provenance']['strict_load'] is True
assert bands['model_provenance']['weight_branch'] == 'model_state'
assert bands['model_provenance']['inference_device'] == 'cpu'
assert bands['model_provenance']['checkpoint']['sha256'] == expected['PERFUMER_BAND_CHECKPOINT']
assert bands['model_provenance']['feature_schema_sha256'] == schema_sha256
assert bands['model_provenance']['descriptor_model'] is None
assert bands['model_provenance']['posthoc_energy_shift_ev'] == 0.0
assert bands['calculation_parameters']['kpath_source'] == 'archived input path'
assert bands['calculation_parameters']['physical_conditions'] == band_request['physical_conditions']
assert bands['calculation_parameters']['explicit_SOC'] is False
assert bands['smoothed'] is False and bands['band_axis_semantics'] == 'fixed_global_energy_rank'
assert bands['requested_band_indices'] == band_request['band_request']['requested_band_indices']
assert bands['model_input'] == band_request
for name in ['model','fixed_band_contract','schema_v2']:
    assert pathlib.Path(sys.modules[name].__file__).resolve().is_relative_to(root / 'band_package' / 'v2'), name
band_seconds = time.monotonic() - band_started
(output / 'band-v2-example-result.json').write_text(json.dumps(bands, indent=2, allow_nan=False), encoding='utf-8')
print('PASS Real Perfumer-band model v2.0 inference: finite ordered 1 x 77 x 12 fixed-rank samples', flush=True)
automatic_probes = []
if len(sys.argv) > 3 and sys.argv[3]:
    import electronic_prior, sqlite3
    assert electronic_prior.DEFAULT_DIRECTORY.resolve() == root / 'band_package' / 'electronic-prior'
    sample_manifest = json.loads(pathlib.Path(sys.argv[3]).read_text(encoding='utf-8-sig'))
    for item in sample_manifest['samples']:
        sample_file = pathlib.Path(item['structure_path']).resolve()
        sample_hash = digest(sample_file)
        sample_structure = load_structure(str(sample_file))
        hit = electronic_prior.lookup(sample_structure)
        expected_match = item.get('expected_match', 'exact')
        if expected_match == 'ambiguous_fallback':
            assert hit is None, item['name']
            connection = sqlite3.connect((root / prior_bundle['database']).as_uri() + '?mode=ro&immutable=1', uri=True)
            try:
                records = connection.execute('SELECT record_id,ne,spin,reference,start_up,start_down,anchor,rank_kind FROM samples WHERE geometry=?',
                    (electronic_prior.geometry_key(sample_structure),)).fetchall()
            finally:
                connection.close()
            record_ids = [row[0] for row in records]
            assert item['expected_record_id'] in record_ids and len({row[1:] for row in records}) > 1, item['name']
        else:
            assert expected_match == 'exact' and hit and not hit.get('formula_prior'), item['name']
            record_ids = hit['evidence']['record_ids']
            assert item['expected_record_id'] in record_ids, item['name']
        prediction = band_infer.predict_bands(sample_structure, n_kpoints=10, device='cpu', smooth=False)
        values = np.asarray(prediction['eigenvalues_ev'])
        assert values.shape[-1] == 12 and np.isfinite(values).all()
        assert (np.diff(values, axis=-1) >= -1e-6).all()
        assert prediction['band_request_resolution']
        if expected_match == 'ambiguous_fallback':
            assert prediction['band_request_resolution']['rank_source'] != 'internal_electronic_prior'
            assert prediction['band_request_resolution']['estimated'] is True
        assert digest(sample_file) == sample_hash
        automatic_probes.append({'name': item['name'], 'input_sha256': sample_hash,
            'expected_match': expected_match, 'index_record_ids': record_ids, 'shape': list(values.shape),
            'requested_band_indices': prediction['requested_band_indices'], 'convention': prediction['convention'],
            'sample_min_ev': float(values.min()), 'sample_max_ev': float(values.max()),
            'selection': prediction['band_request_resolution'], 'accuracy_claim': False})
        print('PASS Installed automatic index lookup and real prediction: ' + item['name'], flush=True)
from mace.calculators import MACECalculator
from relax_infer import relax_model_provenance
relax_model = relax_model_provenance()
assert relax_model['checkpoint_sha256'] == expected['PERFUMER_RELAX_MODEL']
relax_started = time.monotonic()
atoms = to_atoms(structure)
initial_positions = atoms.positions.copy()
atoms.calc = MACECalculator(model_paths=os.environ['PERFUMER_RELAX_MODEL'], device='cpu', default_dtype='float64')
assert 14 in {int(value) for value in atoms.calc.z_table.zs}
energy = float(atoms.get_potential_energy())
forces = np.asarray(atoms.get_forces(), dtype=float)
assert math.isfinite(energy) and forces.shape == (2,3) and np.isfinite(forces).all()
assert np.array_equal(atoms.positions, initial_positions)
assert input_hash == fingerprint(structure)
assert not blocked, blocked
print('PASS Real relax-model energy and force evaluation on unchanged Si; no optimizer or QE', flush=True)
versions = {name:importlib.metadata.version(name) for name in ['numpy','scipy','ase','spglib','h5py','torch','mace-torch','e3nn']}
result = {
 'success':True, 'installed_root':str(root), 'python':sys.version, 'executable':sys.executable,
 'prefix':sys.prefix, 'isolated':sys.flags.isolated, 'versions':versions, 'module_paths':modules,
 'loaded_native_modules':native_modules, 'microsoft_runtime_version':native_manifest['version'],
 'model_assets':assets, 'structure':{'formula':inspected['formula'],'n_atoms':2,'fingerprint':input_hash},
 'internal_electronic_prior':{'database_sha256':prior_bundle['sha256'],
         'source_records':prior_bundle['source_records'],'source_sha256':prior_manifest['source']['sha256']},
 'automatic_structure_only_probes':automatic_probes,
 'band':{'shape':list(eigenvalues.shape),'n_kpoints':77,'path':'unchanged packaged WSe2 input-only example',
         'structure_fingerprint':band_input_hash,'input_geometry_unchanged':True,
         'requested_band_indices':bands['requested_band_indices'],'convention':bands['convention'],'n_spin':1,'sample_min_ev':float(eigenvalues.min()),
         'sample_max_ev':float(eigenvalues.max()),'elapsed_seconds':band_seconds,
         'provenance':bands['model_provenance'], 'accuracy_claim':False, 'full_path_gap_claim':False},
 'relax_model_single_evaluation':{'energy_ev':energy,'forces_ev_per_A':forces.tolist(),
         'fmax_ev_per_A':float(np.linalg.norm(forces,axis=1).max()),'positions_unchanged':True,
         'optimization_steps':0,'elapsed_seconds':time.monotonic()-relax_started,'provenance':relax_model},
 'qe_run':False,'llm_run':False,'network_or_subprocess_attempts':blocked,
 'elapsed_seconds':time.monotonic()-started,
}
(output / 'installed-science-result.json').write_text(json.dumps(result, indent=2, allow_nan=False), encoding='utf-8')
print('RESULT ' + str(output / 'installed-science-result.json'), flush=True)
`;

console.log('Installed runtime: ' + python);
console.log('Evidence directory: ' + output);
const probeFile = path.join(output, 'installed-science-probe.py');
fs.writeFileSync(probeFile, probe);
let stdout = '', stderr = '', timedOut = false;
const code = await new Promise((resolve, reject) => {
  const child = spawn(python, ['-B', '-X', 'utf8', '-u', probeFile, root, output, probeSamples], {
    cwd: output, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
  });
  const timer = setTimeout(() => { timedOut = true; child.kill(); }, 300000);
  child.stdout.on('data', chunk => { stdout += chunk.toString(); process.stdout.write(chunk); });
  child.stderr.on('data', chunk => { stderr += chunk.toString(); process.stderr.write(chunk); });
  child.once('error', error => { clearTimeout(timer); reject(error); });
  child.once('close', code => { clearTimeout(timer); resolve(code); });
});
fs.writeFileSync(path.join(output, 'python-stdout.log'), stdout);
fs.writeFileSync(path.join(output, 'python-stderr.log'), stderr);
fs.writeFileSync(path.join(output, 'process-result.json'), JSON.stringify({root, python, code, timedOut, output}, null, 2));
assert.equal(timedOut, false, 'Installed scientific smoke test timed out.');
assert.equal(code, 0, 'Installed scientific smoke test failed; see evidence logs.');
const result = JSON.parse(fs.readFileSync(path.join(output, 'installed-science-result.json'), 'utf8'));
assert.equal(result.success, true);
console.log('PASS Installed scientific model checks completed without QE, LLM or network calls');
