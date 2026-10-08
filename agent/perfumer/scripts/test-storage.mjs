import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {saveUpload, safeUploadName, archiveSession, restoreSession, listArchivedSessions} from '../src/storage.mjs';

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'perfumer-storage-test-'));
  const workspaces = path.join(root, 'workspaces');
  const sessions = path.join(root, 'sessions');
  fs.mkdirSync(sessions);
  t.after(() => {
    const resolved = path.resolve(root);
    const parent = path.resolve(os.tmpdir());
    assert.equal(path.dirname(resolved), parent);
    assert(path.basename(resolved).startsWith('perfumer-storage-test-'));
    fs.rmSync(resolved, {recursive: true, force: true});
  });
  return {root, workspaces, sessions};
}

test('same-name uploads preserve both original bytes and readable Chinese filenames', t => {
  const {workspaces} = fixture(t);
  const first = saveUpload(workspaces, 'sample_1', '单层 WSe2.cif', Buffer.from('first CIF'));
  const second = saveUpload(workspaces, 'sample_1', '单层 WSe2.cif', Buffer.from('revised CIF'));
  assert.equal(first.filename, '单层 WSe2.cif');
  assert.equal(second.filename, '单层 WSe2 (2).cif');
  assert.equal(second.original_name, '单层 WSe2.cif');
  assert.equal(fs.readFileSync(path.join(workspaces, 'sample_1', first.path), 'utf8'), 'first CIF');
  assert.equal(fs.readFileSync(path.join(workspaces, 'sample_1', second.path), 'utf8'), 'revised CIF');
  assert.equal(second.size, Buffer.byteLength('revised CIF'));
});

test('upload names cannot escape the session and retain usable format extensions', t => {
  const {root, workspaces} = fixture(t);
  for (const unsafe of ['../../outside.cif', '..\\..\\outside.cif', 'C:\\outside.cif', '/outside.cif']) {
    const file = saveUpload(workspaces, 'safe', unsafe, Buffer.from('data'));
    assert.equal(path.dirname(path.resolve(workspaces, 'safe', file.path)), path.join(workspaces, 'safe', 'uploads'));
    assert.equal(path.extname(file.filename), '.cif');
  }
  assert(!fs.existsSync(path.join(root, 'outside.cif')));
  assert.equal(safeUploadName('CON.cif'), '_CON.cif');
  assert.equal(safeUploadName('POSCAR'), 'POSCAR');
  assert.equal(safeUploadName('..'), 'upload.bin');
  assert.equal(safeUploadName('bad:name.cif. '), 'bad_name.cif');
  assert(safeUploadName('单'.repeat(200) + '.cif').endsWith('.cif'));
  assert(Array.from(safeUploadName('单'.repeat(200) + '.cif')).length <= 120);
  for (const id of ['../outside', '..\\outside', '', '.', '..', 'bad/id'])
    assert.throws(() => saveUpload(workspaces, id, 'file.cif', Buffer.from('data')), {code: 'INVALID_SESSION_ID'});
  assert.throws(() => saveUpload(workspaces, 'safe', 'empty.cif', Buffer.alloc(0)), {code: 'EMPTY_UPLOAD'});
});

test('archive and restore move only the transcript while calculation files remain downloadable', t => {
  const {workspaces, sessions} = fixture(t);
  const upload = saveUpload(workspaces, 'sample', 'WSe2.cif', Buffer.from('original CIF'));
  const source = path.join(sessions, 'sample.json');
  const transcript = JSON.stringify({id: 'sample', title: '单层 WSe2', created: 1, updated: 2,
    events: [{type: 'user', text: 'relax'}], messages: [{role: 'user', content: 'relax'}]});
  fs.writeFileSync(source, transcript);
  const result = path.join(workspaces, 'sample', 'qe.out');
  fs.writeFileSync(result, 'JOB DONE.');
  assert.equal(archiveSession(sessions, 'sample').archived, true);
  assert(!fs.existsSync(source));
  assert.equal(fs.readFileSync(path.join(sessions, 'archive', 'sample.json'), 'utf8'), transcript);
  assert.equal(fs.readFileSync(result, 'utf8'), 'JOB DONE.');
  assert.equal(fs.readFileSync(path.join(workspaces, 'sample', upload.path), 'utf8'), 'original CIF');
  assert.deepEqual(listArchivedSessions(sessions), [{id: 'sample', title: '单层 WSe2', created: 1, updated: 2, turns: 1, archived: true}]);
  assert.equal(restoreSession(sessions, 'sample').archived, false);
  assert.equal(fs.readFileSync(source, 'utf8'), transcript);
  assert.deepEqual(listArchivedSessions(sessions), []);
  assert.equal(fs.readFileSync(result, 'utf8'), 'JOB DONE.');
});

test('archive and restore conflicts preserve both transcripts instead of overwriting', t => {
  const {sessions} = fixture(t);
  fs.mkdirSync(path.join(sessions, 'archive'));
  const live = path.join(sessions, 'same.json');
  const archived = path.join(sessions, 'archive', 'same.json');
  fs.writeFileSync(live, 'live copy');
  fs.writeFileSync(archived, 'archived copy');
  assert.throws(() => archiveSession(sessions, 'same'), {code: 'SESSION_CONFLICT', status: 409});
  assert.throws(() => restoreSession(sessions, 'same'), {code: 'SESSION_CONFLICT', status: 409});
  assert.equal(fs.readFileSync(live, 'utf8'), 'live copy');
  assert.equal(fs.readFileSync(archived, 'utf8'), 'archived copy');
  assert.throws(() => archiveSession(sessions, 'missing'), {code: 'SESSION_NOT_FOUND', status: 404});
  assert.throws(() => restoreSession(sessions, 'missing'), {code: 'ARCHIVE_NOT_FOUND', status: 404});
  for (const action of [archiveSession, restoreSession])
    assert.throws(() => action(sessions, '../outside'), {code: 'INVALID_SESSION_ID'});
});

test('redirected upload and archive directories are refused', t => {
  const {root, workspaces, sessions} = fixture(t);
  const elsewhere = path.join(root, 'elsewhere');
  fs.mkdirSync(elsewhere);
  fs.mkdirSync(path.join(workspaces, 'sample'), {recursive: true});
  try {
    fs.symlinkSync(elsewhere, path.join(workspaces, 'sample', 'uploads'), process.platform === 'win32' ? 'junction' : 'dir');
    fs.symlinkSync(elsewhere, path.join(sessions, 'archive'), process.platform === 'win32' ? 'junction' : 'dir');
  } catch (error) {
    if (['EPERM', 'EACCES', 'ENOSYS'].includes(error.code)) return t.skip('Filesystem does not support directory links for this test.');
    throw error;
  }
  assert.throws(() => saveUpload(workspaces, 'sample', 'file.cif', Buffer.from('data')), {code: 'LINKED_STORAGE_PATH'});
  fs.writeFileSync(path.join(sessions, 'sample.json'), '{}');
  assert.throws(() => archiveSession(sessions, 'sample'), {code: 'LINKED_STORAGE_PATH'});
  assert.equal(fs.readFileSync(path.join(sessions, 'sample.json'), 'utf8'), '{}');
  assert.deepEqual(fs.readdirSync(elsewhere), []);
});
