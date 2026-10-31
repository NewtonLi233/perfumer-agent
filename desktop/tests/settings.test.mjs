import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {once} from 'node:events';
import settings from '../settings.cjs';

function temporary(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'perfumer desktop settings '));
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  return root;
}

function withEnvironment(overrides, callback) {
  const original = Object.fromEntries(Object.keys(overrides).map(key => [key, process.env[key]]));
  try {
    for (const [key, value] of Object.entries(overrides)) process.env[key] = value;
    return callback();
  } finally {
    for (const [key, value] of Object.entries(original)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

test('optional dependency paths can be absent or blank', () => {
  assert.deepEqual(settings.validate({}), {});
  assert.deepEqual(settings.validate(Object.fromEntries(Object.keys(settings.fields).map(key => [key, ' \t ']))), {});
});

test('all dependency fields accept absolute paths containing spaces and Unicode', t => {
  const root = temporary(t), chosen = {};
  for (const [key, [, type]] of Object.entries(settings.fields)) {
    const target = path.join(root, `${key} 模型 with spaces`);
    if (type === 'directory') fs.mkdirSync(target);
    else fs.writeFileSync(target, 'test fixture only');
    chosen[key] = target;
  }
  const before = structuredClone(chosen);
  assert.deepEqual(settings.validate(chosen), chosen);
  assert.deepEqual(chosen, before, 'Validation must not rewrite the caller settings.');
});

test('settings reject invalid objects, unknown keys and invalid paths', t => {
  const root = temporary(t), file = path.join(root, 'python fixture.exe');
  fs.writeFileSync(file, 'fixture');
  for (const value of [null, undefined, [], 'path', 42, true]) {
    assert.throws(() => settings.validate(value), /Settings must be an object/);
  }
  for (const key of ['unexpected', 'constructor', '__proto__']) {
    assert.throws(() => settings.validate(Object.fromEntries([[key, file]])), /Unknown setting/);
  }
  for (const value of [null, 1, {}, [], `${file}\0suffix`]) {
    assert.throws(() => settings.validate({python: value}), /Invalid path/);
  }
  assert.throws(() => settings.validate({python: 'relative/python.exe'}), /absolute path/);
  assert.throws(() => settings.validate({python: path.join(root, 'missing.exe')}), {code: 'ENOENT'});
  assert.throws(() => settings.validate({python: root}), /Invalid file type/);
  assert.throws(() => settings.validate({material_library: file}), /Invalid file type/);
});

test('save/read round trip keeps paths and rejected updates preserve existing settings', t => {
  const root = temporary(t), file = path.join(root, 'desktop settings.json');
  const python = path.join(root, 'Python 3.12 模型.exe');
  fs.writeFileSync(python, 'fixture');
  assert.deepEqual(settings.read(file), {});
  assert.deepEqual(settings.save(file, {python, shell: ''}), {python});
  assert.deepEqual(settings.read(file), {python});
  const before = fs.readFileSync(file);
  assert.throws(() => settings.save(file, {python: 'relative.exe'}), /absolute path/);
  assert.deepEqual(fs.readFileSync(file), before);
  assert.equal(fs.existsSync(file + '.tmp'), false);
  fs.writeFileSync(file, '{broken json');
  assert.throws(() => settings.read(file), SyntaxError);
});

test('desktop environment drops inherited service paths, credentials and Node injection', t => {
  const root = temporary(t), data = path.join(root, 'personal data');
  const overrides = {
    PERFUMER_PORT: '8301', PERFUMER_HOST: '0.0.0.0', PERFUMER_DATA_DIR: 'untrusted inherited data',
    PERFUMER_PYTHON: 'untrusted python', PERFUMER_MATERIAL_CONFIG: 'untrusted material config',
    PERFUMER_DESKTOP_TOKEN: 'inherited-secret', PERFUMER_UNKNOWN: 'unexpected',
    NODE_OPTIONS: '--require untrusted.js', NODE_PATH: 'untrusted modules', ELECTRON_RUN_AS_NODE: '0',
    PERFUMER_TEST_ORDINARY: 'removed', DESKTOP_TEST_ORDINARY: 'retained',
  };
  withEnvironment(overrides, () => {
    const env = settings.environment(root, data, {});
    assert.equal(env.PERFUMER_PORT, '0');
    assert.equal(env.PERFUMER_HOST, '127.0.0.1');
    assert.equal(env.PERFUMER_DESKTOP, '1');
    assert.equal(env.PERFUMER_DATA_DIR, data);
    assert.equal(env.PERFUMER_QE_CONFIG, path.join(data, 'qe-config.json'));
    assert.equal(env.PYTHONDONTWRITEBYTECODE, '1');
    assert.equal(env.ELECTRON_RUN_AS_NODE, '1');
    assert.equal(env.DESKTOP_TEST_ORDINARY, 'retained');
    for (const key of ['PERFUMER_PYTHON', 'PERFUMER_MATERIAL_CONFIG', 'PERFUMER_DESKTOP_TOKEN',
      'PERFUMER_UNKNOWN', 'PERFUMER_TEST_ORDINARY', 'NODE_OPTIONS', 'NODE_PATH']) {
      assert.equal(Object.hasOwn(env, key), false, key);
    }
    assert.equal(process.env.PERFUMER_PORT, '8301', 'Building the child environment must not mutate its parent.');
  });
});

test('environment sanitization is case insensitive for Windows launchers', t => {
  const root = temporary(t);
  withEnvironment({pErFuMeR_UnKnOwN: 'untrusted', nOdE_oPtIoNs: '--require untrusted.js', nOdE_pAtH: 'untrusted'}, () => {
    const env = settings.environment(root, path.join(root, 'data'), {});
    assert.equal(Object.keys(env).some(key => key.toUpperCase() === 'PERFUMER_UNKNOWN'), false);
    assert.equal(Object.keys(env).some(key => ['NODE_OPTIONS', 'NODE_PATH'].includes(key.toUpperCase())), false);
  });
});

test('only explicitly selected dependencies are forwarded with spaces preserved', t => {
  const root = temporary(t), data = path.join(root, 'data');
  const selected = Object.fromEntries(Object.keys(settings.fields).map(key => [key, path.join(root, key + ' with spaces')]));
  const before = structuredClone(selected), env = settings.environment(root, data, selected);
  const mapping = {python: 'PYTHON', shell: 'SHELL', band_checkpoint: 'BAND_CHECKPOINT',
    relax_model: 'RELAX_MODEL', material_library: 'MATERIAL_LIBRARY_DIR', qe_config: 'QE_CONFIG'};
  for (const [key, suffix] of Object.entries(mapping)) assert.equal(env['PERFUMER_' + suffix], selected[key]);
  for(const suffix of ['MACE_MODEL','MACE_NORM','BAND_FEATURE_MODEL'])assert.equal(env['PERFUMER_'+suffix],undefined);
  assert.deepEqual(selected, before);
});

test('dependency commands preserve literal arguments, cwd, log output and child handle', async t => {
  const root = temporary(t), literal = 'argument with spaces; $HOME & "quotes"';
  let child;
  const logs = [];
  const output = await settings.run(process.execPath, ['-e',
    'process.stdout.write(JSON.stringify({arg:process.argv[1],cwd:process.cwd(),noBytecode:process.env.PYTHONDONTWRITEBYTECODE}));', literal],
  {cwd: root, log: chunk => logs.push(chunk), onChild: value => { child = value; }});
  assert.deepEqual(JSON.parse(output), {arg: literal, cwd: root, noBytecode: '1'});
  assert.equal(logs.join(''), output);
  assert.equal(child.exitCode, 0);
});

test('installed science bundle overrides stale user paths and inherited model settings', t => {
  const root=temporary(t), data=path.join(root,'personal data');
  fs.writeFileSync(path.join(root,'SCIENCE-BUNDLE.json'),'{}');
  const env=settings.environment(root,data,{python:'stale python',band_checkpoint:'old checkpoint',mace_model:'old features',relax_model:'old relaxation',mace_norm:'old normalization',shell:'chosen shell'});
  assert.equal(env.PERFUMER_PYTHON,path.join(root,'runtime','python','python.exe'));
  assert.equal(env.PERFUMER_BAND_CHECKPOINT,path.join(root,'models','Perfumer-band-model.pt'));
  assert.equal(env.PERFUMER_MACE_MODEL,undefined);
  assert.equal(env.PERFUMER_BAND_FEATURE_MODEL,undefined);
  assert.equal(env.PERFUMER_RELAX_MODEL,path.join(root,'models','Perfumer-relax-model.model'));
  assert.equal(env.PERFUMER_MACE_NORM,undefined);
  assert.equal(env.PERFUMER_SHELL,'chosen shell');
  assert.deepEqual(Object.keys(settings.optionalFields),['shell','material_library','qe_config']);
});

test('dependency failures surface stderr and missing executables', async t => {
  const root = temporary(t);
  await assert.rejects(settings.run(process.execPath, ['-e', 'process.stderr.write("missing dependency fixture");process.exit(7);']), /missing dependency fixture/);
  await assert.rejects(settings.run(path.join(root, 'nonexistent executable.exe'), []), {code: 'ENOENT'});
});

test('a timed-out dependency command is stopped', async t => {
  let child, closed;
  t.after(() => { if (child && child.exitCode === null && child.signalCode === null) child.kill(); });
  await assert.rejects(settings.run(process.execPath, ['-e', 'setInterval(()=>{},1000)'], {
    timeout: 200, onChild: value => { child = value; closed = once(value, 'close'); },
  }), /timed out/);
  await closed;
  assert(child.exitCode !== null || child.signalCode !== null);
});
