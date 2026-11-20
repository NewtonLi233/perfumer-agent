/* Settings as its own window, and the categories that used to sit in the sidebar footer.
 *
 * In the desktop app the main window's Settings entries open a separate window
 * (like Dependencies & models) that loads this page with ?view=settings. That
 * view shows only the Settings card; closing the card closes the window, and
 * saved changes are reported back so the main window reloads them. Without the
 * desktop bridge (browser use, unit harnesses) Settings stays an in-page dialog.
 * Memory & files, archived conversations, conversation import and
 * Dependencies & models are categories of Settings in both cases.
 */
(() => {
  const $id = id => document.getElementById(id);
  const desktop = window.perfumerDesktop;
  const params = new URLSearchParams(location.search);
  const windowed = document.documentElement.classList.contains('settings-window');
  const SECTIONS = ['connection', 'context', 'web', 'calculation', 'language', 'data', 'memory', 'archives', 'import', 'dependencies'];
  const say = (zh, en) => (typeof ui === 'function' ? ui(zh, en) : en);
  const notify = detail => { try { desktop?.settingsChanged?.(detail); } catch {} };

  // Memory & files: the conversation memory panel now lives in its category.
  const memoryCard = document.querySelector('#memoryModal .card'), memoryHost = $id('settingsMemoryHost');
  if (memoryCard && memoryHost) for (const node of [...memoryCard.children]) if (!node.classList.contains('dialog-heading')) memoryHost.append(node);
  function showMemory() {
    const session = typeof curSession === 'string' && curSession ? curSession : null;
    $id('settingsMemoryEmpty').hidden = !!session;
    memoryHost.hidden = !session;
    if (!session) return;
    $id('btnMemory').click();                           // memory.js loads this conversation's memory
    $id('memoryModal').style.display = 'none';          // ...into the category, not an overlay
  }

  // Archived conversations.
  let archiveRequest = 0;
  async function showArchives() {
    const request = ++archiveRequest, list = $id('settingsArchiveList');
    list.textContent = say('正在载入…', 'Loading…');
    let sessions = [];
    try {
      const response = await fetch('/api/archives');
      if (!response.ok) throw new Error((await response.json()).error || response.statusText);
      sessions = await response.json();
    } catch (error) {
      if (request === archiveRequest) list.textContent = say('无法载入已归档会话。', 'Archived conversations could not be loaded.') + ' ' + String(error?.message || error);
      return;
    }
    if (request !== archiveRequest) return;
    list.replaceChildren();
    if (!sessions.length) { list.textContent = say('暂无已归档会话。', 'No archived conversations.'); return; }
    for (const session of sessions) {
      const row = document.createElement('div'), name = document.createElement('span'), restore = document.createElement('button');
      row.className = 'settings-archive-row'; row.setAttribute('role', 'listitem');
      name.textContent = session.title || session.id; name.title = name.textContent;
      restore.type = 'button'; restore.className = 'secondary-button settings-secondary'; restore.textContent = say('恢复并打开', 'Restore and open');
      restore.onclick = async () => {
        restore.disabled = true;
        try {
          if (!windowed && typeof changeSessionArchive === 'function') { $id('cfCancel').click(); await changeSessionArchive(session, true); return; }
          const response = await fetch('/api/sessions/' + encodeURIComponent(session.id) + '/restore', { method: 'POST' });
          if (!response.ok) throw new Error((await response.json()).error || response.statusText);
          notify({ kind: 'open-session', session: session.id });
          row.remove();
          if (!list.children.length) list.textContent = say('暂无已归档会话。', 'No archived conversations.');
        } catch (error) { restore.disabled = false; restore.title = String(error?.message || error); }
      };
      row.append(name, restore); list.append(row);
    }
  }

  // Import conversation: memory.js reads the chosen bundle; afterwards the
  // conversation opens in the main window.
  function imported(result) {
    const text = say(`已导入会话及 ${result.file_count} 个文件。模型接口和 QE 环境需在本机另行配置。`,
      `Imported the conversation and ${result.file_count} files. Set up the model endpoint and QE environment on this computer.`);
    $id('settingsImportStatus').textContent = text;
    if (windowed) notify({ kind: 'open-session', session: result.id });
    return text;
  }

  function labels() {
    $id('settingsMemoryEmpty').textContent = say('打开一个会话后，这里显示它的记忆与文件。', 'Open a conversation to see its memory and files here.');
    $id('settingsArchivesHelp').textContent = say('归档的会话保留聊天和计算文件，恢复后回到会话列表。', 'Archived conversations keep their chat and calculation files; restoring returns them to the conversation list.');
    $id('settingsImportHelp').textContent = say('导入由“导出会话迁移包”生成的 .perfumer.json.gz 文件，包括聊天和文件。', 'Import a .perfumer.json.gz bundle made with Export conversation bundle, including its chat and files.');
    $id('settingsImportButton').textContent = say('选择迁移包…', 'Choose bundle…');
    $id('settingsDependenciesHelp').textContent = say('查看和管理科学运行环境、Perfumer 模型、Quantum ESPRESSO 环境和个人数据文件夹。', 'Check and manage the scientific runtime, Perfumer models, the Quantum ESPRESSO environment and the personal data folder.');
    $id('settingsOpenSetup').textContent = say('打开依赖与模型', 'Open Dependencies & models');
    $id('settingsArchives').textContent = say('已归档会话', 'Archived conversations');
    if (windowed) document.title = say('设置', 'Settings');
  }
  $id('settingsImportButton').onclick = () => { $id('settingsImportStatus').textContent = ''; $id('bundleInput').click(); };
  $id('settingsOpenSetup').onclick = () => desktop?.openSetup?.();
  const dependencies = $id('settings-tab-dependencies');
  if (dependencies) dependencies.hidden = typeof desktop?.openSetup !== 'function';

  window.addEventListener('perfumer:settings-category', event => {
    const category = event.detail?.category;
    if (category === 'memory') showMemory();
    if (category === 'archives') showArchives();
  });
  window.addEventListener('perfumer:language-sync', () => setTimeout(labels));
  const refreshTabs = window.PerfumerSettingsTabs?.refresh;
  if (refreshTabs) window.PerfumerSettingsTabs.refresh = () => { refreshTabs(); labels(); };

  // The settings view: only the card, sized by the window; closing it closes the window.
  async function boot() {
    const session = params.get('session');
    if (session && /^[A-Za-z0-9_-]{1,120}$/.test(session)) curSession = session;
    try { await loadConfig(); } catch {}
    labels();
    const modal = $id('modal');
    // Saving and cancelling both hide the card; the main window reloads settings before this window closes.
    new MutationObserver(() => { if (modal.style.display === 'none') { notify({ kind: 'config' }); desktop?.close?.(); } }).observe(modal, { attributes: true, attributeFilter: ['style'] });
    const compact = () => { $id('settingsCard').classList.toggle('settings-compact', innerWidth < 640); window.PerfumerSettingsTabs?.orient(); };
    addEventListener('resize', compact); compact();
    const section = SECTIONS.includes(params.get('section')) ? params.get('section') : 'connection';
    const opened = await openSettings(section, null);
    if (opened === true && params.get('service') === 'local') $id('cfLocalService')?.click();
    desktop?.onSettingsOpen?.(detail => {
      if (detail?.session && /^[A-Za-z0-9_-]{1,120}$/.test(detail.session)) curSession = detail.session;
      if (SECTIONS.includes(detail?.section)) window.PerfumerSettingsTabs?.select(detail.section);
      if (detail?.service === 'local') $id('cfLocalService')?.click();
    });
  }

  // The main window: Settings opens the separate window and follows its changes.
  // openSettings() itself stays the in-page dialog that the Settings window shows.
  let open = null;
  if (!windowed && typeof desktop?.openSettings === 'function') {
    open = (section = 'connection', extra = {}) => {
      desktop.openSettings({ section: SECTIONS.includes(section) ? section : 'connection',
        session: typeof curSession === 'string' && curSession ? curSession : undefined, ...extra });
      return 'window';
    };
    for (const [id, section] of [['btnCfg', 'connection'], ['btnModelSettings', 'connection'], ['contextStat', 'context'], ['llmStat', 'connection']])
      if ($id(id)) $id(id).onclick = () => open(section);
    desktop.onSettingsChanged?.(async detail => {
      if (detail?.kind === 'config') { try { await loadConfig(); } catch {} }
      if (detail?.kind === 'open-session' && /^[A-Za-z0-9_-]{1,120}$/.test(detail.session || '')) {
        showingArchives = false; await refreshChatlist();
        // While a task is running the conversation cannot be switched: it is in the list, ready to open afterwards.
        if (typeof interactionLocked === 'function' && interactionLocked()) {
          const note = document.createElement('div');
          note.className = 'app-toast'; note.setAttribute('role', 'status');
          note.textContent = typeof ui === 'function' ? ui('当前任务结束后，可在左侧列表中打开该会话。', 'The conversation is in the list on the left; open it when the current task finishes.') : '';
          document.body.appendChild(note); setTimeout(() => note.remove(), 5000);
          return;
        }
        await loadSession(detail.session);
      }
    });
  }

  labels();
  window.PerfumerSettingsWindow = Object.freeze({ active: windowed, boot, imported, open });
})();
