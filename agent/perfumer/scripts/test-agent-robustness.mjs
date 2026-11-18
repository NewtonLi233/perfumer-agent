// What a small model meets when it uses the tools: file paths, error text, tool lists, intents and status text.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import {fileURLToPath} from 'node:url';

process.env.PERFUMER_DATA_DIR ||= fs.mkdtempSync(path.join(os.tmpdir(), 'perfumer-robust-'));
const {snapshotStructureInput, resolveWorkspacePath, readWorkspaceFile, STRUCTURE_EXTENSIONS} = await import('../src/workspace-boundary.mjs');
const {workerFailure, TOOL_MEMORY_MB} = await import('../src/worker-runner.mjs');
const {ScientificBudget} = await import('../src/scientific-budget.mjs');
const {localizedError, localizedToolSummary} = await import('../src/language.mjs');
const {collectDownloads} = await import('../src/downloads.mjs');
const {TOOL_DEFS, structureIntent, inspectionSummary} = await import('../src/tools.mjs');
const {onlineResearchPrompt, quantumEspressoInstalled} = await import('../src/agent.mjs');
const {safeUploadName} = await import('../src/storage.mjs');
const here = path.dirname(fileURLToPath(import.meta.url));

function workspace() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'perfumer-ws-'));
  fs.mkdirSync(path.join(root, 'uploads'));
  fs.mkdirSync(path.join(root, '.perfumer-jobs', 'job'), {recursive: true});
  return root;
}

test('structure files of every supported kind pass the workspace boundary', () => {
  const root = workspace(), job = path.join(root, '.perfumer-jobs', 'job');
  for (const name of ['a.cif', 'POSCAR', 'CONTCAR', 'MoS2.CONTCAR', 'b.vasp', 'c.xyz', 'd.extxyz', 'e.xsf', 'WSe2_scf.in', 'f.pwi', 'g.out', 'h.pwo', 'POSCAR.txt', 'i.json']) {
    fs.writeFileSync(path.join(root, 'uploads', name), 'data');
    const snapshot = snapshotStructureInput(root, 'uploads/' + name, job);
    assert.ok(fs.existsSync(path.join(root, snapshot)), name);
  }
  assert.ok(STRUCTURE_EXTENSIONS.includes('.in') && STRUCTURE_EXTENSIONS.includes(''));
  // A leading ./ is the same file.
  assert.equal(resolveWorkspacePath(root, './uploads/a.cif').relative, 'uploads/a.cif');
  assert.equal(readWorkspaceFile(root, './uploads/a.cif').toString(), 'data');
  fs.writeFileSync(path.join(root, 'uploads', 'movie.lammpstrj'), 'data');
  assert.throws(() => snapshotStructureInput(root, 'uploads/movie.lammpstrj', job), /STRUCTURE_FILE.*CIF, POSCAR/);
});

test('a missing structure names the next step and never the host path', () => {
  const root = workspace(), job = path.join(root, '.perfumer-jobs', 'job');
  fs.writeFileSync(path.join(root, 'uploads', 'real.cif'), 'data');
  const missing = error => { assert.equal(error.code, 'STRUCTURE_NOT_FOUND'); assert.ok(!error.message.includes(root)); return true; };
  assert.throws(() => snapshotStructureInput(root, 'uploads/none.cif', job), error => missing(error) && /Files here: uploads\/real\.cif/.test(error.message));
  for (const formula of ['MoS2', 'mp-149', 'Dy(HO)3'])
    assert.throws(() => snapshotStructureInput(root, formula, job), error => missing(error) && /search_material_library/.test(error.message));
  assert.throws(() => readWorkspaceFile(root, 'uploads/none.txt'), error => error.code === 'ENOENT' && !error.message.includes(root));
});

test('uploaded names are stored in a form the file tools accept', () => {
  assert.equal(safeUploadName('Si~1.cif'), 'Si_1.cif');
  assert.equal(safeUploadName('result-abc.json'), 'upload-result-abc.json');
  assert.equal(safeUploadName('job-1.json'), 'upload-job-1.json');
  assert.equal(safeUploadName('WSe2_scf.in'), 'WSe2_scf.in');
});

test('a worker failure is reported as its reason, without the traceback', () => {
  const stderr = 'Traceback (most recent call last):\n  File "worker.py", line 3, in <module>\n    main()\nValueError: BAND_CELL_TOO_SMALL: this Si2 cell has 8 valence electrons.\n';
  assert.deepEqual(workerFailure(stderr), {type: 'ValueError', message: 'BAND_CELL_TOO_SMALL: this Si2 cell has 8 valence electrons.'});
  assert.equal(workerFailure('FileNotFoundError: [Errno 2] No such file').type, 'FileNotFoundError');
  assert.equal(workerFailure('killed'), null);
});

test('memory admission says how much is needed and how much is free', async () => {
  const GiB = 1024 ** 3;
  // The system keeps a twentieth of the machine, at least 512 MiB.
  const tight = new ScientificBudget({memory: () => ({total: 8 * GiB, free: 2 * GiB})});
  await assert.rejects(tight.acquire({minBytes: 2 * GiB}), error => error.code === 'RESOURCE_BUDGET'
    && /needs 2\.5 GB free and 2\.0 GB is free now/.test(error.message) && !/smaller structure/.test(error.message));
  const enough = new ScientificBudget({memory: () => ({total: 8 * GiB, free: 3 * GiB})});
  const lease = await enough.acquire({minBytes: 2 * GiB});
  assert.equal(lease.bytes, 2.5 * GiB);
  lease.release();
});

test('a calculation starts when the memory it keeps in use is free, with the budget it needs', async () => {
  const GiB = 1024 ** 3, MiB = 1024 ** 2;
  const band = TOOL_MEMORY_MB.predict_band_structure, relax = TOOL_MEMORY_MB.relax_structure;
  assert.deepEqual([band, relax], [{budget: 1280, resident: 768}, {budget: 1536, resident: 1152}]);
  assert.deepEqual(TOOL_MEMORY_MB.generate_material_candidates, band);
  const need = tool => ({minBytes: tool.budget * MiB, residentBytes: tool.resident * MiB});
  // A 16 GB laptop with 1.6 GB free: 0.8 GB stays with the system and a band prediction keeps 0.75 GB in use.
  const laptop = new ScientificBudget({memory: () => ({total: 16 * GiB, free: 1.6 * GiB})});
  const lease = await laptop.acquire(need(band));
  // The budget also covers what the process commits without using, so it is not cut to the free memory.
  assert.equal(lease.bytes, 1280 * MiB);
  lease.release();
  // The same laptop cannot start a relaxation, which also runs Quantum ESPRESSO: 1.9 GB must be free.
  await assert.rejects(laptop.acquire(need(relax)), error => error.code === 'RESOURCE_BUDGET'
    && /needs 1\.9 GB free and 1\.6 GB is free now/.test(error.message));
  // With more memory free the budget grows, up to the 8 GB limit, for larger cells.
  const roomy = new ScientificBudget({memory: () => ({total: 16 * GiB, free: 6 * GiB})});
  const large = await roomy.acquire(need(band));
  assert.equal(large.bytes, Math.floor(5.2 * GiB));
  large.release();
  // A configured limit below what a calculation needs is reported as such.
  const capped = new ScientificBudget({memory: () => ({total: 16 * GiB, free: 12 * GiB}), maxBytes: GiB});
  await assert.rejects(capped.acquire(need(band)), error => error.code === 'RESOURCE_BUDGET'
    && /PERFUMER_SCIENTIFIC_MEMORY_MB allows 1\.0 GB/.test(error.message));
});

test('Chinese error text names the cause, and an unknown cause is shown as reported', () => {
  const zh = message => localizedError(message, 'zh');
  assert.match(zh('QE_NOT_INSTALLED: Quantum ESPRESSO is not set up'), /尚未安装 Quantum ESPRESSO/);
  assert.match(zh('QE_LAUNCH_FAILED: wsl'), /没有启动/);
  assert.match(zh('PARTIAL_OCCUPANCY: partial.cif'), /部分占位/);
  assert.match(zh('ATOMS_OVERLAP: atoms 0 and 1'), /重叠/);
  assert.match(zh('KPATH: A is not a named point'), /k 点路径/);
  assert.match(zh('HETERO_LATTICE: no match'), /晶格/);
  assert.match(zh('Insufficient available memory: this calculation needs 2.8 GB'), /内存不足/);
  assert.match(zh('RESOURCE_BUDGET: a band prediction for this cell (432 atoms, 12096 neighbour pairs) needs about 1.5 GB of memory; 1.2 GB is available to the calculation.'), /改用更小的晶胞/);
  assert.match(zh('401 Incorrect API key provided'), /401.*API 密钥/);
  assert.match(zh('404 The model `x` does not exist'), /404/);
  assert.match(zh('429 Rate limit reached'), /429/);
  assert.match(zh('fetch failed'), /无法连接模型服务/);
  assert.equal(zh('A connection test is already running.'), '请求执行失败：A connection test is already running.');
  assert.doesNotMatch(zh('LLM_CONNECTION_ERROR'), /127\.0\.0\.1|快捷方式/);
});

test('tool summaries state what happened', () => {
  assert.match(localizedToolSummary('inspect_structure', {formula: 'AsGa', reduced_formula: 'GaAs', n_atoms: 2, layer_count: null}, 'zh'), /^GaAs：晶胞内 2 个原子；三维晶体/);
  assert.match(localizedToolSummary('inspect_structure', {formula: 'MoSe2', n_atoms: 3, layer_count: 1}, 'en'), /1 two-dimensional layer\./);
  const relax = {phases: [{steps: 100}], refinement_run: false, converged: false, fmax_final_ev_per_A: null};
  assert.match(localizedToolSummary('relax_structure', relax, 'zh'), /QE 尚未运行/);
  assert.doesNotMatch(localizedToolSummary('relax_structure', relax, 'en'), /not converged/);
  const stack = {heterostructure: {label: 'MoSe2/WSe2', stacking: 'AB', n_atoms: 6, vacuum_A: 20.5, interfaces: [{interlayer_distance_A: 6.4433}]}};
  assert.match(localizedToolSummary('build_heterostructure', stack, 'zh'), /已堆叠 MoSe2\/WSe2（AB 堆叠）：6 个原子，层间距 6\.4433 Å/);
  assert.match(localizedToolSummary('make_supercell', {formula: 'Si', n_atoms: 16, preparation: {repeat: [2, 2, 2]}}, 'en'), /2×2×2 supercell: Si, 16 atoms/);
});

test('the tool list offers stacking, supercells and a user-written k path', () => {
  const names = TOOL_DEFS.map(tool => tool.name);
  assert.ok(names.includes('build_heterostructure') && names.includes('make_supercell'));
  const band = TOOL_DEFS.find(tool => tool.name === 'predict_band_structure').parameters.properties;
  assert.equal(band.kpath.type, 'string');
  assert.match(band.convention.description, /metal-like/);
  assert.match(band.n_spin.description, /magnetic/);
  const stack = TOOL_DEFS.find(tool => tool.name === 'build_heterostructure');
  assert.match(stack.description, /never write stacked coordinates by hand/);
  assert.deepEqual(stack.parameters.required, ['layers']);
});

test('a heterostructure request is not a monolayer request', () => {
  assert.deepEqual(structureIntent(['用 MoSe2 单层和 WSe2 单层构建异质结并预测能带']), {monolayer: false});
  assert.deepEqual(structureIntent(['Stack a MoSe2 monolayer on a WSe2 monolayer into a heterostructure']), {monolayer: false});
  assert.deepEqual(structureIntent(['计算 MoS2 单层的能带']), {monolayer: true});
  assert.deepEqual(structureIntent(['计算 MoS2 单层的能带', '再把它和 WSe2 叠成异质结']), {monolayer: false});
});

test('the model reads a short inspection summary', () => {
  const summary = inspectionSummary({formula: 'AsGa', reduced_formula: 'GaAs', n_atoms: 2, cell_lengths_A: [3.99731, 3.99731, 3.99731],
    cell_angles_deg: [60, 60, 60], layer_count: null, structure_hash: 'abc', interpretation: 'Three-dimensional crystal',
    components: [{formula: 'AsGa', dimension: 3, indices: [0, 1], normal_axes: []}],
    material_library: {status: 'matched', matches: [{record_id: 7, mp_id: 'mp-2534', equivalent_records: [{sha256: 'x'.repeat(64)}]}]}});
  const text = JSON.stringify(summary);
  assert.equal(summary.formula, 'GaAs');
  assert.deepEqual(summary.material_library, {status: 'matched', records: [{record_id: 7, mp_id: 'mp-2534'}]});
  assert.ok(!text.includes('sha256') && !text.includes('structure_hash') && !text.includes('indices'));
});

test('the online section of the prompt offers only the tools that exist and names the services that are off', () => {
  assert.match(onlineResearchPrompt(['inspect_structure']), /switched off/);
  assert.doesNotMatch(onlineResearchPrompt(['inspect_structure']), /web_search and fetch_web_page can be used/);
  assert.match(onlineResearchPrompt(['web_search', 'fetch_web_page']), /web_search and fetch_web_page can be used/);
  assert.doesNotMatch(onlineResearchPrompt(['web_search']), /search_materials_project/);
  assert.match(onlineResearchPrompt(['web_search']), /Switched off in Settings > Research: Read public web pages, Materials Project\./);
  assert.match(onlineResearchPrompt(['search_materials_project']), /search_materials_project/);
  // Materials Project on, Google Search off: a request for a web search is answered with that fact, not with another lookup.
  const onlyMp = onlineResearchPrompt(['search_materials_project', 'import_materials_project_structure']);
  assert.match(onlyMp, /Switched off in Settings > Research: Google Search, Read public web pages\./);
  assert.match(onlyMp, /say first that it is switched off/);
  assert.doesNotMatch(onlyMp, /web_search|fetch_web_page/);
  assert.doesNotMatch(onlineResearchPrompt(['web_search', 'fetch_web_page', 'search_materials_project']), /Switched off/);
  const offline = onlineResearchPrompt(['inspect_structure'], {offline: true});
  assert.match(offline, /asked to stay offline/);
  assert.doesNotMatch(offline, /Settings/);
  assert.equal(quantumEspressoInstalled(path.join(os.tmpdir(), 'no-such-qe-config.json')), false);
  assert.equal(quantumEspressoInstalled(undefined), true);
});

test('files of two calculations in one turn carry what tells them apart', () => {
  const band = (url, spin) => ({type: 'tool_result', name: 'predict_band_structure', result: {n_spin: spin, kpath_x: Array(60).fill(0),
    geometry_source: 'unrelaxed input', input_structure: {formula: 'AsGa', reduced_formula: 'GaAs'}, downloads: [{url, filename: 'ml_bands.csv'}]}});
  const files = collectDownloads([band('/a', 1), band('/b', 2)]);
  assert.deepEqual(files.map(file => file.context), [{material: 'GaAs', kpoints: 60, spin: false, customPath: false, relaxed: false}, {material: 'GaAs', kpoints: 60, spin: true, customPath: false, relaxed: false}]);
});

test('an interrupted run asks its worker to stop in the current job folder layout', async () => {
  const {requestInterruptedJobCancellation} = await import('../src/recovery.mjs');
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'perfumer-recovery-')));
  const id = '0f8fad5b-d9cb-469f-a165-70867728950e', folder = path.join(root, 'conversation', '.perfumer-jobs', id);
  fs.mkdirSync(folder, {recursive: true});
  const started = Date.now() - 5000;
  fs.writeFileSync(path.join(folder, 'job-' + id + '.json'), JSON.stringify({tool: 'predict_band_structure', session: 'conversation',
    workspace: path.join(root, 'conversation'), cancelPath: path.join(folder, 'cancel'), resultPath: path.join(folder, 'result-' + id + '.json')}));
  const summary = requestInterruptedJobCancellation([{sessionId: 'conversation', run: {id: 'run-1', status: 'interrupted', started_at: started, ended_at: Date.now()}}], root);
  assert.equal(summary.requested, 1, JSON.stringify(summary.results));
  assert.ok(fs.existsSync(path.join(folder, 'cancel')));
});

test('the relaxation panel recognises the phases the worker writes', () => {
  const sandbox = {};
  vm.runInNewContext(fs.readFileSync(path.join(here, '..', 'web', 'relax-display.js'), 'utf8'), sandbox);
  const model = JSON.parse(JSON.stringify(sandbox.PerfumerRelax.buildModel({trajectory: [{step: 0, phase: 'ai', energy_ev: -1, fmax_ev_per_A: .3}, {step: 1, phase: 'ai', energy_ev: -1.1, fmax_ev_per_A: .1}],
    phases: [{name: 'Perfumer-relax model', steps: 100, converged: true, fmax_target_ev_per_A: 0.15}]})));
  const first = model.phaseList.find(phase => phase.id === 'ai');
  assert.ok(first, JSON.stringify(model.phaseList));
  assert.equal(first.steps, 100);
  assert.equal(first.targetForce, 0.15);
});

test('result names follow one scheme: number, material, calculation, what distinguishes it, outcome', () => {
  const sandbox = {};
  vm.runInNewContext(fs.readFileSync(path.join(here, '..', 'web', 'results-view.js'), 'utf8'), sandbox);
  const view = sandbox.PerfumerResultsView, zh = (a, b) => a, en = (a, b) => b;
  assert.equal(view.prettyFormula('AsGa', {order: true}), 'GaAs');
  assert.equal(view.prettyFormula('GeSi', {order: true}), 'GeSi');
  assert.equal(view.prettyFormula('Se4W2', {order: true}), 'WSe₂');
  assert.equal(view.prettyFormula('Cl4Na4', {order: true}), 'NaCl');
  assert.equal(view.displayLabel('AsGa · GaAs.json'), 'GaAs');
  // A generated candidate is one entry of its batch: its formula and the number of its candidate file.
  const candidate = {sequence: 6, candidateId: 'candidate-03', formula: 'AsGa2P', name: 'AsGa2P', status: 'completed'};
  assert.equal(view.candidateNumber(candidate), 3);
  assert.equal(view.materialName(candidate, 'x', zh), 'Ga₂AsP · 候选 03');
  assert.equal(view.optionLabel(candidate, {identity: 'x', action: 'a', status: 'Completed', ui: en}), '6. Ga₂AsP · Candidate 03');
  assert.equal(view.optionLabel({...candidate, status: 'failed'}, {identity: 'x', action: 'a', status: '失败', ui: zh}), '6. Ga₂AsP · 候选 03 · 失败');
  // A later calculation on a candidate's file keeps that name and says what was calculated.
  const band = (extra = {}) => ({kpath_x: Array(60).fill(0), n_spin: 1, geometry_source: 'unrelaxed input', ...extra});
  const later = {sequence: 9, name: 'candidate-02', source: 'candidate-runs/candidates-ab/candidate-02.json', structure: {formula: 'AsGa', sites: []}, status: 'completed', band: band()};
  assert.equal(view.optionLabel(later, {identity: 'x', action: '能带预测', status: '已完成', ui: zh}), '9. GaAs · 候选 02 — 能带预测 · 未弛豫');
  const stack = {sequence: 2, tool: 'predict_band_structure', status: 'completed', structure: {formula: 'MoSe4W', heterostructure: {label: 'MoSe2/WSe2', stacking: 'AB'}}};
  assert.equal(view.materialName(stack, 'MoSe4W · MoSe2-WSe2_AB', zh), 'MoSe₂/WSe₂ · AB');
  assert.equal(view.optionLabel(stack, {identity: 'x', action: '能带预测', status: '已完成', ui: zh}), '2. MoSe₂/WSe₂ · AB — 能带预测');
  // Every band entry states its spin channels and the geometry that was predicted; a completed one needs no status.
  const label = (record, options = {}) => view.optionLabel(record, {identity: 'AsGa · GaAs', action: options.ui === en ? 'Band prediction' : '能带预测', status: '已完成', ui: zh, ...options});
  assert.equal(label({sequence: 3, status: 'completed', band: band()}), '3. GaAs — 能带预测 · 未弛豫');
  assert.equal(label({sequence: 4, status: 'completed', band: band({n_spin: 2})}), '4. GaAs — 能带预测 · 双自旋 · 未弛豫');
  assert.equal(label({sequence: 4, status: 'completed', band: band({n_spin: 2})}, {distinguish: true}), '4. GaAs — 能带预测 · 双自旋 · 未弛豫 · 60 k', 'The k-point count is added where two records differ only in sampling');
  assert.equal(label({sequence: 5, status: 'completed', band: band({geometry_source: 'QE-relaxed', calculation_parameters: {kpath_source: 'given by the user'}})}, {ui: en}), '5. GaAs — Band prediction · QE-relaxed · custom path');
  assert.equal(label({sequence: 6, status: 'completed', band: band({geometry_source: 'material-library input', material_library: {reused: true}})}), '6. GaAs — 能带预测 · 材料库输入');
  assert.equal(view.qualifier({band: band({n_spin: 2})}, en), 'two spin channels · unrelaxed · 60 k');
  assert.equal(view.qualifier({band: band({n_spin: 2})}, en, {sampling: false}), 'two spin channels · unrelaxed');
  assert.equal(view.qualifier({relax: {}}, zh), '', 'Only band calculations have qualifiers');
  // Any outcome other than completed is stated at the end.
  assert.equal(view.optionLabel({sequence: 7, status: 'unconverged', relax: {}}, {identity: 'AsGa · GaAs', action: '结构弛豫', status: '未收敛', ui: zh}), '7. GaAs — 结构弛豫 · 未收敛');
  assert.equal(view.optionLabel({sequence: 8, status: 'completed', relax: {}}, {identity: 'AsGa · GaAs', action: '结构弛豫', status: '已完成', ui: zh}), '8. GaAs — 结构弛豫');
  // A structure the workers named themselves is shown by its formula.
  const generated = {sequence: 11, status: 'completed', formula: 'MoS2', name: 'structure_monolayer'};
  assert.equal(view.materialName(generated, 'structure_monolayer · MoS2_slab.json', zh), 'MoS₂ · MoS2_slab');
  assert.equal(view.materialName({formula: 'Si16', name: 'structure_2x2x2'}, 'structure_2x2x2', zh), 'Si');
  assert.equal(view.materialName({formula: 'Si2', name: 'Silicon sample'}, 'Silicon sample · Si.cif', zh), 'Silicon sample · Si', 'A name the user gave is kept');
});
