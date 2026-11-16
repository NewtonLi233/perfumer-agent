// Settings opens in its own window (like Dependencies & models), holds the categories
// moved from the sidebar footer, applies saved changes to the workspace and closes.
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { _electron } = require('playwright');
const desktop = path.resolve(__dirname, '..');
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'perfumer-settings-window-'));
fs.mkdirSync(path.join(profile, 'data'), { recursive: true });
fs.writeFileSync(path.join(profile, 'data', 'config.json'), JSON.stringify({ builtin: false, model: 'fixture-model', base_url: 'http://127.0.0.1:9/v1',
  context_length: 131072, context_mode: 'auto', ui_language: 'en', ai_steps: 100 }));
const env = { ...process.env, PERFUMER_DESKTOP_DATA_DIR: profile }; delete env.ELECTRON_RUN_AS_NODE;
let app;
async function until(fn, label, tries = 600) { for (let i = 0; i < tries; i++) { const value = await fn(); if (value) return value; await delay(50); } throw Error('Timed out: ' + label); }
const settingsPage = () => until(() => app.windows().find(page => page.url().includes('view=settings')), 'settings window');
const settingsClosed = () => until(() => !app.windows().some(page => page.url().includes('view=settings')), 'settings window closed');
(async () => {
  app = await _electron.launch({ args: [desktop], cwd: desktop, env });
  const page = await until(() => app.windows().find(item => item.url().startsWith('http:')), 'workspace');
  const errors = []; page.on('pageerror', error => errors.push(error.message));
  await page.waitForSelector('#desktop-chrome'); await page.waitForFunction(() => typeof currentConfig !== 'undefined' && currentConfig.model === 'fixture-model');
  const footer = await page.evaluate(() => [...document.querySelectorAll('.sb-foot > button')].filter(node => getComputedStyle(node).display !== 'none').map(node => node.id));
  assert.deepEqual(footer, ['btnCfg', 'llmStat'], 'Only Settings and the model status stay in the sidebar footer');

  await page.click('#btnCfg');
  const settings = await settingsPage(); settings.on('pageerror', error => errors.push('settings: ' + error.message));
  await settings.waitForSelector('#desktop-chrome'); await settings.waitForFunction(() => settingsReady && !settingsLoading);
  const frame = await settings.evaluate(() => ({ shell: document.documentElement.dataset.desktopShell, lights: document.querySelectorAll('#desktop-chrome .chrome-lights button').length,
    title: document.title, sidebar: getComputedStyle(document.getElementById('sidebar')).display,
    tabs: [...document.querySelectorAll('#settingsTabs button')].filter(node => !node.hidden).map(node => node.dataset.category) }));
  assert.deepEqual(frame, { shell: 'child', lights: 3, title: 'Settings', sidebar: 'none',
    tabs: ['connection', 'context', 'web', 'calculation', 'language', 'data', 'memory', 'archives', 'import', 'dependencies'] });
  const parent = await app.evaluate(({ BrowserWindow }) => !!BrowserWindow.getAllWindows().find(win => win.webContents.getURL().includes('view=settings')).getParentWindow());
  assert.equal(parent, true, 'Settings is a child window of the workspace');
  for (const id of ['memory', 'archives', 'import', 'dependencies']) {
    await settings.click('#settings-tab-' + id);
    assert.equal(await settings.evaluate(() => document.querySelector('#settingsTabs [aria-selected=true]').dataset.category), id);
  }
  assert.match(await settings.locator('#settingsMemoryEmpty').innerText(), /Open a conversation/);
  assert.match(await settings.locator('#settingsArchiveList').innerText(), /No archived conversations/);

  await settings.click('#settings-tab-calculation'); await settings.fill('#cf_steps', '37'); await settings.click('#cfSave');
  await settingsClosed();
  await page.waitForFunction(() => currentConfig.ai_steps === 37);

  await page.click('#contextStat');
  const again = await settingsPage(); await again.waitForFunction(() => typeof settingsReady !== 'undefined' && settingsReady && !settingsLoading);
  assert.equal(await again.evaluate(() => document.querySelector('#settingsTabs [aria-selected=true]').id), 'settings-tab-context');
  await again.click('#desktop-chrome .chrome-lights [data-action="close"]').catch(() => {});
  await settingsClosed();
  assert.deepEqual(errors, []);
  console.log('PASS Settings window: own frame with window controls, ten categories, saved changes reach the workspace, close by window control');
})().catch(error => { console.error('FAIL', error.stack); process.exitCode = 1; })
  .finally(async () => { try { await app?.close(); } catch {} fs.rmSync(profile, { recursive: true, force: true }); });
