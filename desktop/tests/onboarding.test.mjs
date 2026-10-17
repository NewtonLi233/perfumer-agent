import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {createOnboarding} from '../onboarding.cjs';
import I from '../i18n.js';
test('onboarding remembers deferral, progress and completion without touching connection settings',()=>{
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'perfumer-onboarding-'));
  const file=path.join(directory,'desktop-onboarding.json'),config=path.join(directory,'config.json');
  fs.writeFileSync(config,'{"context_length":65536,"context_mode":"manual","ui_language":"zh"}');
  const original=fs.readFileSync(config,'utf8'),store=createOnboarding(file);
  assert.equal(store.needsIntroduction(),true);store.step(2);store.defer();
  assert.equal(createOnboarding(file).needsIntroduction(),false);assert.equal(createOnboarding(file).read().step,2);
  store.complete();assert.equal(createOnboarding(file).read().status,'completed');assert.equal(createOnboarding(file).read().step,3);
  assert.throws(()=>store.step(7));assert.equal(fs.readFileSync(config,'utf8'),original);
});
test('every desktop dictionary entry has English and Chinese text',()=>{
  for(const [key,pair]of Object.entries(I.words)){assert.equal(pair.length,2,key);assert.ok(pair.every(value=>typeof value==='string'&&value.length),key);}
  assert.equal(I.t('updateCurrent','zh',{version:'v1.1'}),'当前启用：v1.1');
  const html=fs.readFileSync(new URL('../setup.html',import.meta.url),'utf8');
  for(const [,key]of html.matchAll(/data-i18n="([^"]+)"/g))assert.ok(I.words[key],key);
});
