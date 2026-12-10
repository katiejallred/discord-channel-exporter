/* popup.js — UI controller. All heavy lifting happens in content.js on the Discord tab. */
(() => {
  const $ = (id) => document.getElementById(id);
  const els = {
    guildId: $('guildId'), channelId: $('channelId'), contextHint: $('contextHint'), btnGrantAccess: $('btnGrantAccess'),
    presets: $('presets'), startDate: $('startDate'), endDate: $('endDate'),
    format: $('format'), statusPill: $('statusPill'), barFill: $('barFill'),
    htmlOptions: $('htmlOptions'), embedMode: $('embedMode'), theme: $('theme'), phaseLine: $('phaseLine'),
    embedRow: $('embedRow'), htmlHint: $('htmlHint'), zipHint: $('zipHint'), pdfHint: $('pdfHint'), printRow: $('printRow'), autoPrint: $('autoPrint'),
    filtersDrawer: $('filtersDrawer'), filterBadge: $('filterBadge'), btnResetFilters: $('btnResetFilters'),
    fAuthors: $('fAuthors'), fRoles: $('fRoles'), roleList: $('roleList'), btnLoadRoles: $('btnLoadRoles'),
    fIncludeBots: $('fIncludeBots'), fBotsOnly: $('fBotsOnly'), fHumansOnly: $('fHumansOnly'),
    fPinned: $('fPinned'), fKeyword: $('fKeyword'), fRegexError: $('fRegexError'),
    fCase: $('fCase'), fRegex: $('fRegex'), fInvert: $('fInvert'),
    fMediaOnly: $('fMediaOnly'), mediaSubs: $('mediaSubs'),
    matchLine: $('matchLine'), statScanned: $('statScanned'), statMatched: $('statMatched'),
    modeTabs: $('modeTabs'), kindRow: $('kindRow'), channelKind: $('channelKind'), forumRow: $('forumRow'), forumAll: $('forumAll'),
    batchCard: $('batchCard'), batchGuild: $('batchGuild'), btnLoadTree: $('btnLoadTree'), btnSelectText: $('btnSelectText'),
    btnDeselectAll: $('btnDeselectAll'), channelTree: $('channelTree'), batchSummary: $('batchSummary'),
    batchLine: $('batchLine'), btnStartBatch: $('btnStartBatch'),
    statCount: $('statCount'), statOldest: $('statOldest'), statRate: $('statRate'),
    statReq: $('statReq'), statBatch: $('statBatch'), statRL: $('statRL'),
    message: $('message'), btnStart: $('btnStart'), btnPause: $('btnPause'), btnCancel: $('btnCancel'),
    version: $('version'),
  };

  els.version.textContent = 'v' + chrome.runtime.getManifest().version;

  let tabId = null;
  let pollTimer = null;
  let currentStatus = 'idle';
  const DEFAULT_FILTERS = {
    authors: '', roles: '', includeBots: true, botsOnly: false, humansOnly: false,
    pinnedOnly: false, keyword: '', caseSensitive: false, regex: false, invert: false,
    mediaOnly: false, media: { images: true, videos: true, audio: true, documents: true, links: true },
  };
  const ui = { preset: '30d', format: 'json', start: '', end: '', embedImages: false, theme: 'dark', autoPrint: true, mode: 'single', forumAll: true, filters: { ...DEFAULT_FILTERS, media: { ...DEFAULT_FILTERS.media } } };
  let regexValid = true;

  // ---------- Helpers ----------
  const DAY = 86_400_000;
  const toISODate = (d) => {
    const z = new Date(d.getTime() - d.getTimezoneOffset() * 60_000);
    return z.toISOString().slice(0, 10);
  };
  function presetRange(preset) {
    const now = new Date();
    const end = toISODate(now);
    switch (preset) {
      case '30d': return { start: toISODate(new Date(now - 30 * DAY)), end };
      case '90d': return { start: toISODate(new Date(now - 90 * DAY)), end };
      case '365d': return { start: toISODate(new Date(now - 365 * DAY)), end };
      case 'quarter': {
        const q = Math.floor(now.getMonth() / 3);
        return { start: toISODate(new Date(now.getFullYear(), q * 3, 1)), end };
      }
      case 'all': return { start: '', end };
      default: return { start: '', end };
    }
  }
  // Local-midnight boundaries: start of startDate → end of endDate (23:59:59.999)
  function rangeToMs() {
    const startMs = ui.start ? new Date(ui.start + 'T00:00:00').getTime() : null;
    const endMs = ui.end ? new Date(ui.end + 'T23:59:59.999').getTime() : Date.now();
    return { startMs, endMs: Math.min(endMs, Date.now()) };
  }
  function setMessage(text, cls = '') {
    els.message.textContent = text || '';
    els.message.className = 'hint ' + cls;
  }
  function fmtNum(n) { return n.toLocaleString(); }

  // ---------- Persist settings ----------
  function saveSettings() { chrome.storage.local.set({ settings: { ...ui } }); }
  function applyPreset(p, { keepDates = false } = {}) {
    ui.preset = p;
    [...els.presets.children].forEach((b) => b.classList.toggle('active', b.dataset.preset === p));
    if (!keepDates && p !== 'custom') {
      const r = presetRange(p);
      ui.start = r.start; ui.end = r.end;
      els.startDate.value = r.start; els.endDate.value = r.end;
    }
    saveSettings();
  }
  const FORMATS = ['json', 'csv', 'md', 'txt', 'html', 'pdf', 'zip'];
  function applyFormat(f) {
    if (!FORMATS.includes(f)) f = 'json';
    ui.format = f;
    els.format.value = f;
    els.htmlOptions.hidden = !(f === 'html' || f === 'zip' || f === 'pdf');
    els.embedRow.hidden = !(f === 'html' || f === 'pdf');   // ZIP always stores media locally
    els.printRow.hidden = f !== 'pdf';
    els.htmlHint.hidden = f !== 'html';
    els.zipHint.hidden = f !== 'zip';
    els.pdfHint.hidden = f !== 'pdf';
    saveSettings();
  }
  function applyEmbed(embed) {
    ui.embedImages = Boolean(embed);
    [...els.embedMode.children].forEach((b) => b.classList.toggle('active', (b.dataset.embed === 'embed') === ui.embedImages));
    saveSettings();
  }
  function applyTheme(t) {
    ui.theme = t === 'light' ? 'light' : 'dark';
    [...els.theme.children].forEach((b) => b.classList.toggle('active', b.dataset.theme === ui.theme));
    saveSettings();
  }
  const htmlOptions = () => ({ embedImages: ui.embedImages, theme: ui.theme, autoPrint: ui.autoPrint !== false });

  els.presets.addEventListener('click', (e) => {
    const b = e.target.closest('button[data-preset]');
    if (b) applyPreset(b.dataset.preset);
  });
  els.format.addEventListener('change', () => applyFormat(els.format.value));
  els.autoPrint.addEventListener('change', () => { ui.autoPrint = els.autoPrint.checked; saveSettings(); });
  els.embedMode.addEventListener('click', (e) => {
    const b = e.target.closest('button[data-embed]');
    if (b) applyEmbed(b.dataset.embed === 'embed');
  });
  els.theme.addEventListener('click', (e) => {
    const b = e.target.closest('button[data-theme]');
    if (b) applyTheme(b.dataset.theme);
  });
  els.startDate.addEventListener('change', () => { ui.start = els.startDate.value; applyPreset('custom', { keepDates: true }); });
  els.endDate.addEventListener('change', () => { ui.end = els.endDate.value; applyPreset('custom', { keepDates: true }); });

  // ---------- Advanced filters ----------
  function readFiltersFromUI() {
    const f = ui.filters;
    f.authors = els.fAuthors.value.trim();
    f.roles = els.fRoles.value.trim();
    f.includeBots = els.fIncludeBots.checked;
    f.botsOnly = els.fBotsOnly.checked;
    f.humansOnly = els.fHumansOnly.checked;
    f.pinnedOnly = els.fPinned.checked;
    f.keyword = els.fKeyword.value;
    f.caseSensitive = els.fCase.checked;
    f.regex = els.fRegex.checked;
    f.invert = els.fInvert.checked;
    f.mediaOnly = els.fMediaOnly.checked;
    for (const cb of els.mediaSubs.querySelectorAll('input[data-media]')) f.media[cb.dataset.media] = cb.checked;
  }
  function writeFiltersToUI() {
    const f = ui.filters;
    els.fAuthors.value = f.authors || '';
    els.fRoles.value = f.roles || '';
    els.fIncludeBots.checked = f.includeBots !== false;
    els.fBotsOnly.checked = Boolean(f.botsOnly);
    els.fHumansOnly.checked = Boolean(f.humansOnly);
    els.fPinned.checked = Boolean(f.pinnedOnly);
    els.fKeyword.value = f.keyword || '';
    els.fCase.checked = Boolean(f.caseSensitive);
    els.fRegex.checked = Boolean(f.regex);
    els.fInvert.checked = Boolean(f.invert);
    els.fMediaOnly.checked = Boolean(f.mediaOnly);
    for (const cb of els.mediaSubs.querySelectorAll('input[data-media]')) cb.checked = f.media?.[cb.dataset.media] !== false;
  }
  function activeFilterCount(f) {
    let n = 0;
    if (f.authors) n++;
    if (f.roles) n++;
    if (f.botsOnly || f.humansOnly || f.includeBots === false) n++;
    if (f.pinnedOnly) n++;
    if (f.keyword) n++;
    if (f.mediaOnly) n++;
    return n;
  }
  function validateRegexUI() {
    const f = ui.filters;
    regexValid = true;
    els.fRegexError.hidden = true;
    els.fKeyword.classList.remove('invalid');
    if (f.regex && f.keyword) {
      try { new RegExp(f.keyword, f.caseSensitive ? 'u' : 'iu'); }
      catch (_) {
        try { new RegExp(f.keyword, f.caseSensitive ? '' : 'i'); }
        catch (e) {
          regexValid = false;
          els.fKeyword.classList.add('invalid');
          els.fRegexError.textContent = 'Invalid regex: ' + e.message.replace(/^Invalid regular expression:\s*/, '');
          els.fRegexError.hidden = false;
        }
      }
    }
  }
  function syncFilterUI() {
    const f = ui.filters;
    // bots-only / humans-only are mutually exclusive; bots-only implies include bots
    els.fBotsOnly.parentElement.classList.toggle('disabled', f.humansOnly);
    els.fHumansOnly.parentElement.classList.toggle('disabled', f.botsOnly);
    els.fIncludeBots.parentElement.classList.toggle('disabled', f.botsOnly || f.humansOnly);
    els.fCase.parentElement.classList.toggle('disabled', !f.keyword);
    els.fRegex.parentElement.classList.toggle('disabled', !f.keyword);
    els.fInvert.parentElement.classList.toggle('disabled', !f.keyword);
    for (const cb of els.mediaSubs.querySelectorAll('input[data-media]')) { cb.disabled = !f.mediaOnly; cb.parentElement.classList.toggle('disabled', !f.mediaOnly); }
    const n = activeFilterCount(f);
    els.filterBadge.hidden = n === 0;
    els.filterBadge.textContent = String(n);
    validateRegexUI();
    els.btnStart.disabled = els.btnStart.disabled || !regexValid;
  }
  function onFilterChange(e) {
    const t = e.target;
    if (t === els.fBotsOnly && t.checked) { els.fHumansOnly.checked = false; els.fIncludeBots.checked = true; }
    if (t === els.fHumansOnly && t.checked) { els.fBotsOnly.checked = false; }
    if (t === els.fIncludeBots && !t.checked) { els.fBotsOnly.checked = false; }
    readFiltersFromUI();
    syncFilterUI();
    saveSettings();
    // Re-evaluate Start button state (regex validity may have changed).
    if (!(currentStatus === 'running' || currentStatus === 'paused')) els.btnStart.disabled = !regexValid || els.btnStart.dataset.noctx === '1';
  }
  els.filtersDrawer.addEventListener('input', onFilterChange);
  els.filtersDrawer.addEventListener('change', onFilterChange);
  els.btnResetFilters.addEventListener('click', (e) => {
    e.preventDefault(); e.stopPropagation();
    ui.filters = { ...DEFAULT_FILTERS, media: { ...DEFAULT_FILTERS.media } };
    writeFiltersToUI(); syncFilterUI(); saveSettings();
    if (!(currentStatus === 'running' || currentStatus === 'paused')) els.btnStart.disabled = els.btnStart.dataset.noctx === '1';
  });
  els.btnLoadRoles.addEventListener('click', (e) => { e.preventDefault(); loadRoles(true); });
  async function loadRoles(force = false) {
    if (!force && els.roleList.children.length) return;
    els.btnLoadRoles.textContent = 'loading…';
    const r = await sendToTab({ type: 'GET_ROLES' });
    els.roleList.innerHTML = '';
    if (r?.ok && r.roles?.length) {
      for (const role of r.roles) {
        const o = document.createElement('option');
        o.value = role.name; o.label = role.id;
        els.roleList.appendChild(o);
      }
      els.btnLoadRoles.textContent = `${r.roles.length} roles`;
    } else {
      els.btnLoadRoles.textContent = r?.ok ? 'no roles (DM?)' : 'load';
    }
  }
  const filtersPayload = () => (activeFilterCount(ui.filters) ? JSON.parse(JSON.stringify(ui.filters)) : null);

  // ---------- Mode tabs / forum / batch ----------
  let tree = null;          // { guild, counts, tree:[{id,name,channels:[...]}] }
  let lastChannelInfo = null;
  function applyMode(mode) {
    ui.mode = mode === 'batch' ? 'batch' : 'single';
    [...els.modeTabs.children].forEach((b) => b.classList.toggle('active', b.dataset.mode === ui.mode));
    const batch = ui.mode === 'batch';
    els.batchCard.hidden = !batch;
    els.btnStart.hidden = batch;
    els.btnStartBatch.hidden = !batch;
    els.forumRow.hidden = batch || !(lastChannelInfo?.isForum || lastChannelInfo?.parentIsForum);
    saveSettings();
    if (batch && !tree && tabId !== null) loadTree();
  }
  els.modeTabs.addEventListener('click', (e) => {
    const b = e.target.closest('button[data-mode]');
    if (b) applyMode(b.dataset.mode);
  });
  els.forumAll.addEventListener('change', () => { ui.forumAll = els.forumAll.checked; saveSettings(); });

  function renderChannelInfo(info) {
    lastChannelInfo = info || null;
    if (!info) { els.kindRow.hidden = true; els.forumRow.hidden = true; return; }
    const kindLabel = { text: 'Text channel', announcement: 'Announcement', voice: 'Voice text chat', stage: 'Stage text chat', forum: 'Forum', media: 'Media forum', thread: info.parentIsForum ? 'Forum post' : 'Thread', dm: 'Direct message', group_dm: 'Group DM' }[info.kind] || info.kind;
    els.channelKind.textContent = `${kindLabel} · ${info.label}`;
    els.kindRow.hidden = false;
    els.forumRow.hidden = ui.mode === 'batch' || !(info.isForum || info.parentIsForum);
  }

  const selected = new Set();
  function renderTree() {
    els.channelTree.innerHTML = '';
    if (!tree) return;
    els.batchGuild.textContent = tree.guild?.name ? `· ${tree.guild.name}` : '';
    for (const cat of tree.tree) {
      const det = document.createElement('details'); det.open = true;
      const sum = document.createElement('summary');
      const catCb = document.createElement('input'); catCb.type = 'checkbox'; catCb.title = 'Toggle category';
      catCb.addEventListener('click', (e) => { e.stopPropagation(); });
      catCb.addEventListener('change', () => { for (const ch of cat.channels) { if (catCb.checked) selected.add(ch.id); else selected.delete(ch.id); } renderTree(); });
      sum.appendChild(catCb);
      sum.appendChild(document.createTextNode(cat.name));
      det.appendChild(sum);
      let all = true, any = false;
      for (const ch of cat.channels) {
        const lab = document.createElement('label'); lab.className = 'leaf';
        const cb = document.createElement('input'); cb.type = 'checkbox'; cb.checked = selected.has(ch.id);
        cb.addEventListener('change', () => { if (cb.checked) selected.add(ch.id); else selected.delete(ch.id); renderTree(); });
        lab.appendChild(cb);
        lab.appendChild(document.createTextNode(ch.label));
        const tag = document.createElement('span'); tag.className = 'muted';
        tag.textContent = ch.isForum ? 'forum' : ch.isVoice ? 'voice' : ch.isAnnouncement ? 'news' : '';
        lab.appendChild(tag);
        det.appendChild(lab);
        if (cb.checked) any = true; else all = false;
      }
      catCb.checked = all && cat.channels.length > 0;
      catCb.indeterminate = any && !all;
      els.channelTree.appendChild(det);
    }
    const n = selected.size;
    els.batchSummary.textContent = n ? `${n} channel${n === 1 ? '' : 's'} selected · ${tree.counts.total} available (${tree.counts.text} text, ${tree.counts.announcement} announcement, ${tree.counts.forum} forum, ${tree.counts.voice} voice)` : `${tree.counts.total} channels available — none selected.`;
    els.btnStartBatch.disabled = n === 0 || !regexValid;
    els.btnSelectText.disabled = els.btnDeselectAll.disabled = false;
  }
  async function loadTree() {
    els.btnLoadTree.textContent = 'loading…';
    els.channelTree.innerHTML = '<div class="hint muted">Fetching channel list…</div>';
    const r = await sendToTab({ type: 'GET_CHANNEL_TREE' });
    if (!r?.ok) {
      tree = null;
      els.channelTree.innerHTML = '';
      const errEl = document.createElement('div'); errEl.className = 'hint error';
      errEl.textContent = r?.error || 'Could not load channels (reload the Discord tab).';
      els.channelTree.appendChild(errEl);
      els.btnLoadTree.textContent = 'Load channels';
      return;
    }
    tree = r;
    els.btnLoadTree.textContent = 'Reload channels';
    renderTree();
  }
  els.btnLoadTree.addEventListener('click', () => loadTree());
  els.btnSelectText.addEventListener('click', () => {
    if (!tree) return;
    for (const cat of tree.tree) for (const ch of cat.channels) if (!ch.isForum && !ch.isVoice) selected.add(ch.id);
    renderTree();
  });
  els.btnDeselectAll.addEventListener('click', () => { selected.clear(); renderTree(); });

  function selectedChannels() {
    const out = [];
    if (!tree) return out;
    for (const cat of tree.tree) for (const ch of cat.channels) if (selected.has(ch.id)) {
      out.push({ id: ch.id, name: ch.name, label: ch.label, kind: ch.kind, isForum: ch.isForum, categoryName: cat.id ? cat.name : null });
    }
    return out;
  }
  function batchText(b, s) {
    if (!b) return '';
    if (b.phase === 'zip') return `Bundling ZIP… [${Math.round(b.zipPercent || 0)}%] · ${fmtNum(b.done)} channels, ${fmtNum(b.messages)} messages${b.failed ? ` · ${b.failed} failed` : ''}`;
    const cur = b.channelName ? ` (#${b.channelName})` : '';
    const pct = s.startMs === null ? `${fmtNum(s.count)} msgs` : `${Math.round(b.percent || 0)}%`;
    const thread = s.threadsTotal ? ` · post ${fmtNum(s.threadsDone + 1)}/${fmtNum(s.threadsTotal)}` : '';
    return `Scraping Channel ${fmtNum(Math.min(b.index + 1, b.total))} of ${fmtNum(b.total)}${cur}… [${pct}]${thread}`;
  }

  // ---------- Messaging ----------
  function sendToTab(msg) {
    return new Promise((resolve) => {
      if (tabId === null) return resolve(null);
      chrome.tabs.sendMessage(tabId, msg, (resp) => {
        if (chrome.runtime.lastError) return resolve(null);
        resolve(resp);
      });
    });
  }
  async function ensureContent() {
    let r = await sendToTab({ type: 'PING' });
    if (r) return r;
    await new Promise((res) => chrome.runtime.sendMessage({ type: 'ENSURE_CONTENT', tabId }, () => res()));
    await new Promise((res) => setTimeout(res, 300));
    r = await sendToTab({ type: 'PING' });
    return r;
  }

  // ---------- Render ----------
  function render(resp) {
    const ctx = resp?.context;
    if (resp && 'channelInfo' in resp) renderChannelInfo(resp.channelInfo);
    if (ctx) {
      els.guildId.textContent = ctx.guildId === '@me' ? 'DM (no server)' : ctx.guildId;
      els.channelId.textContent = ctx.threadId ? `${ctx.parentChannelId} › ${ctx.threadId}` : ctx.channelId;
      els.contextHint.textContent = 'Auto-detected from the current Discord tab.';
      els.contextHint.className = 'hint muted';
    } else {
      els.guildId.textContent = '—';
      els.channelId.textContent = '—';
      els.contextHint.textContent = 'Open a channel on discord.com/channels/... to auto-detect.';
      els.contextHint.className = 'hint error';
    }

    const s = resp?.state;
    if (!s) {
      setControls('idle', Boolean(ctx));
      return;
    }
    currentStatus = s.status;
    els.statusPill.textContent = s.status;
    els.statusPill.className = 'pill ' + s.status;

    els.statCount.textContent = fmtNum(s.count);
    const b = s.batch;
    els.batchLine.hidden = !b;
    if (b) {
      els.batchLine.innerHTML = '';
      els.batchLine.appendChild(document.createTextNode(b.active ? batchText(b, s) : `Batch ${s.status === 'cancelled' ? 'stopped' : 'finished'}: ${fmtNum(b.done)}/${fmtNum(b.total)} channels, ${fmtNum(b.messages)} messages${b.failed ? `, ${b.failed} failed` : ''}`));
      if (b.active && s.filtersActive) { const sub = document.createElement('span'); sub.className = 'sub'; sub.textContent = `Scanned ${fmtNum(s.scanned)} · matched ${fmtNum(s.matched)} in current channel`; els.batchLine.appendChild(sub); }
    }
    const showMatch = s.filtersActive || (s.scanned > 0 && s.scanned !== s.count);
    els.matchLine.hidden = !showMatch;
    els.statScanned.textContent = fmtNum(s.scanned || 0);
    els.statMatched.textContent = fmtNum(s.matched || 0);
    els.statOldest.textContent = s.oldestTs ? new Date(s.oldestTs).toISOString().slice(0, 10) : '—';
    els.statRate.textContent = s.rate ? `${s.rate.toFixed(1)} msg/s` : '—';
    els.statReq.textContent = fmtNum(s.requests);
    els.statBatch.textContent = s.lastBatchMs ? `${s.lastBatchMs} ms` : '—';
    els.statRL.textContent = fmtNum(s.rateLimitHits);

    let indeterminate = s.status === 'running' && s.startMs === null;
    let pct = Math.round((s.progress || 0) * 100);
    if (s.batch?.active) {
      indeterminate = false;
      const b = s.batch;
      const per = b.phase === 'zip' ? 1 : Math.max(0, Math.min(1, (b.percent || 0) / 100));
      pct = Math.round(((b.index + per) / Math.max(1, b.total)) * 100);
      if (b.phase === 'zip') pct = 100;
    } else if (s.exporting) {
      indeterminate = false;
      if (s.phase === 'media') pct = s.mediaTotal ? Math.round((s.mediaDone / s.mediaTotal) * 100) : 0;
      else if (s.phase === 'build') pct = s.buildTotal ? Math.round((s.buildDone / s.buildTotal) * 100) : 0;
      else if (s.phase === 'zip') pct = Math.round(s.zipPercent || 0);
    }
    els.barFill.classList.toggle('indeterminate', indeterminate);
    if (!indeterminate) els.barFill.style.width = `${pct}%`;

    els.phaseLine.textContent = phaseText(s);

    if (s.status === 'error') setMessage((s.errorCode === 'AUTH' ? 'Session rejected — reload the Discord tab. ' : s.errorCode === 'FORBIDDEN' ? 'No access to this channel. ' : '') + (s.error || 'Unknown error'), 'error');
    else if (s.exporting) setMessage(s.format === 'zip' ? 'Building ZIP archive… (keep this tab open)' : s.format === 'pdf' ? 'Rendering print view…' : `Building ${String(s.format).toUpperCase()} export…`);
    else if (s.batch && !s.batch.active && s.status === 'done') setMessage(`Batch done — ${fmtNum(s.batch.messages)} messages from ${fmtNum(s.batch.done)} channels → ${s.batch.filename || 'ZIP downloaded'}.`, 'ok');
    else if (s.batch && !s.batch.active && s.status === 'cancelled') setMessage(`Batch stopped — saved ${fmtNum(s.batch.done)} channels to ZIP.`, 'ok');
    else if (s.status === 'done') setMessage(s.format === 'pdf'
      ? `Done — ${fmtNum(s.count)} messages from #${s.channelName || s.channelId}. Print view opened in a new tab.`
      : `Done — ${fmtNum(s.count)} messages from #${s.channelName || s.channelId}. File downloaded.`, 'ok');
    else if (s.status === 'cancelled') setMessage(`Stopped — saved ${fmtNum(s.count)} messages.`, 'ok');
    else if (s.status === 'paused') setMessage('Paused. Resume to continue or Cancel / Save to export what you have.');
    else if (s.status === 'running' && s.batch?.active) setMessage(s.batch.phase === 'zip' ? 'Bundling archive…' : `Batch running — keep this Discord tab open.`);
    else if (s.status === 'running') setMessage(s.threadsTotal ? `Scraping forum post ${fmtNum(s.threadsDone + 1)}/${fmtNum(s.threadsTotal)}: ${s.currentThread || ''}` : `Scraping ${s.channelInfo?.label || '#' + (s.channelName || s.channelId)}…`);

    setControls(s.status, Boolean(ctx), s.exporting);
  }

  function fmtBytes(n) {
    if (!n) return '0 B';
    if (n < 1024 ** 2) return `${(n / 1024).toFixed(0)} KB`;
    if (n < 1024 ** 3) return `${(n / 1024 ** 2).toFixed(1)} MB`;
    return `${(n / 1024 ** 3).toFixed(2)} GB`;
  }
  function phaseText(s) {
    const scraped = (s.filtersActive
      ? `Scanned: ${fmtNum(s.scanned || 0)} | Matched Filters: ${fmtNum(s.matched || 0)}`
      : `Scraping messages… ${fmtNum(s.count)}`) + (s.phase === 'threads' ? ' → Listing forum posts…' : s.threadsTotal ? ` → Posts ${fmtNum(s.threadsDone)}/${fmtNum(s.threadsTotal)}` : '');
    const isZip = s.format === 'zip';
    const noun = isZip ? 'assets' : 'images';
    const verb = isZip ? 'Downloading media' : 'Embedding media';
    const mediaDone = s.mediaTotal
      ? ` → ${isZip ? 'Downloaded' : 'Embedded'} ${fmtNum(s.mediaTotal - s.mediaFailed)}/${fmtNum(s.mediaTotal)} ${noun}${isZip && s.mediaBytes ? ` (${fmtBytes(s.mediaBytes)})` : ''}`
      : '';
    if (s.phase === 'media') {
      return `${scraped} → ${verb}… ${fmtNum(s.mediaDone)}/${fmtNum(s.mediaTotal)} ${noun}${isZip && s.mediaBytes ? ` · ${fmtBytes(s.mediaBytes)}` : ''}${s.mediaFailed ? ` (${s.mediaFailed} failed)` : ''}`;
    }
    if (s.phase === 'build') {
      return `${scraped}${mediaDone} → Rendering HTML… ${fmtNum(s.buildDone)}/${fmtNum(s.buildTotal)}`;
    }
    if (s.phase === 'zip') {
      return `${scraped}${mediaDone} → Compressing ZIP… ${Math.round(s.zipPercent || 0)}%`;
    }
    if (s.status === 'running' || s.status === 'paused') return scraped;
    return '';
  }

  function setControls(status, hasCtx, exporting = false) {
    const active = status === 'running' || status === 'paused';
    els.btnStartBatch.disabled = active || exporting || selected.size === 0 || !regexValid;
    els.modeTabs.querySelectorAll('button').forEach((b) => { b.disabled = active || exporting; });
    els.forumAll.disabled = active || exporting;
    [els.btnLoadTree, els.btnSelectText, els.btnDeselectAll].forEach((b) => { b.disabled = active || exporting || (b !== els.btnLoadTree && !tree); });
    els.channelTree.querySelectorAll('input').forEach((i) => { i.disabled = active || exporting; });
    els.btnStart.dataset.noctx = hasCtx ? '0' : '1';
    els.btnStart.disabled = active || exporting || !hasCtx || !regexValid;
    els.btnStart.textContent = status === 'done' || status === 'cancelled' || status === 'error' ? 'Start New Scrape' : 'Start Scraping';
    els.btnPause.disabled = !active;
    els.btnPause.textContent = status === 'paused' ? 'Resume' : 'Pause';
    els.btnCancel.disabled = !active;
    [...els.presets.children, els.format, els.autoPrint, ...els.embedMode.children, ...els.theme.children, els.startDate, els.endDate,
      ...els.filtersDrawer.querySelectorAll('input, button')]
      .forEach((el) => { el.disabled = active || exporting; });
    if (!(active || exporting)) syncFilterUI(); // restore media-sub disabled state etc.
  }

  function startPolling() {
    stopPolling();
    pollTimer = setInterval(async () => {
      const r = await sendToTab({ type: 'GET_STATE', resolve: false });
      if (r) render(r);
      if (r && !(r.state.status === 'running' || r.state.status === 'paused' || r.state.exporting || r.state.batch?.active)) stopPolling();
    }, 500);
  }
  function stopPolling() { if (pollTimer) { clearInterval(pollTimer); pollTimer = null; } }

  // ---------- Controls ----------
  els.btnStart.addEventListener('click', async () => {
    const { startMs, endMs } = rangeToMs();
    if (startMs !== null && startMs > endMs) { setMessage('Start date must be before end date.', 'error'); return; }
    setMessage('');
    if (!regexValid) { setMessage('Fix the regular expression before starting.', 'error'); return; }
    const r = await sendToTab({ type: 'START', startMs, endMs, format: ui.format, htmlOptions: htmlOptions(), filters: filtersPayload(), forumAll: ui.forumAll !== false });
    if (!r) { setMessage('Could not reach the Discord tab. Reload it and try again.', 'error'); return; }
    if (!r.ok) { setMessage(r.error, 'error'); return; }
    render({ context: parseUrlCtx(), state: r.state });
    startPolling();
  });
  els.btnStartBatch.addEventListener('click', async () => {
    const { startMs, endMs } = rangeToMs();
    if (startMs !== null && startMs > endMs) { setMessage('Start date must be before end date.', 'error'); return; }
    if (!regexValid) { setMessage('Fix the regular expression before starting.', 'error'); return; }
    const channels = selectedChannels();
    if (!channels.length) { setMessage('Select at least one channel.', 'error'); return; }
    setMessage('');
    const r = await sendToTab({
      type: 'START_BATCH', startMs, endMs, channels,
      guildId: tree?.guild?.id, guildName: tree?.guild?.name || null,
      format: ui.format, htmlOptions: htmlOptions(), filters: filtersPayload(),
    });
    if (!r) { setMessage('Could not reach the Discord tab. Reload it and try again.', 'error'); return; }
    if (!r.ok) { setMessage(r.error, 'error'); return; }
    render({ context: parseUrlCtx(), state: r.state });
    startPolling();
  });
  els.btnPause.addEventListener('click', async () => {
    const r = await sendToTab({ type: currentStatus === 'paused' ? 'RESUME' : 'PAUSE' });
    if (r) render({ context: parseUrlCtx(), state: r.state });
  });
  els.btnCancel.addEventListener('click', async () => {
    setMessage('Saving current progress…');
    startPolling(); // keep the phase line live while the export builds
    const r = await sendToTab({ type: 'CANCEL_SAVE', format: ui.format, htmlOptions: htmlOptions() });
    if (r) {
      render({ context: parseUrlCtx(), state: r.state });
      if (r.batchCancel) { setMessage('Stopping after the current channel — the ZIP will download with everything collected so far.'); startPolling(); return; }
      if (r.ok) setMessage(r.printView ? `Opened print view with ${fmtNum(r.count)} messages.` : `Saved ${fmtNum(r.count)} messages → ${r.filename}`, 'ok');
      else setMessage(r.error || 'Nothing saved.', 'error');
    }
    stopPolling();
  });

  let tabUrl = '';
  function parseUrlCtx() {
    const m = tabUrl.match(/\/channels\/(@me|\d+)\/(\d+)(?:\/(\d+))?/);
    return m ? { guildId: m[1], channelId: m[3] || m[2], parentChannelId: m[2], threadId: m[3] || null } : null;
  }

  // ---------- Init ----------
  async function init() {
    const { settings } = await chrome.storage.local.get('settings');
    if (settings) Object.assign(ui, settings);
    applyFormat(ui.format || 'json');
    applyEmbed(ui.embedImages);
    applyTheme(ui.theme);
    els.autoPrint.checked = ui.autoPrint !== false;
    els.forumAll.checked = ui.forumAll !== false;
    if (!ui.filters || typeof ui.filters !== 'object') ui.filters = { ...DEFAULT_FILTERS, media: { ...DEFAULT_FILTERS.media } };
    ui.filters = { ...DEFAULT_FILTERS, ...ui.filters, media: { ...DEFAULT_FILTERS.media, ...(ui.filters.media || {}) } };
    writeFiltersToUI();
    syncFilterUI();
    if (activeFilterCount(ui.filters)) els.filtersDrawer.open = true;
    els.filtersDrawer.addEventListener('toggle', () => { if (els.filtersDrawer.open && tabId !== null) loadRoles(false); });
    if (ui.preset === 'custom' && (ui.start || ui.end)) {
      els.startDate.value = ui.start; els.endDate.value = ui.end;
      applyPreset('custom', { keepDates: true });
    } else {
      applyPreset(ui.preset || '30d');
    }

    // If site access was switched off, offer to request it instead of a misleading "switch tabs" hint.
    const origins = chrome.runtime.getManifest().host_permissions || [];
    if (origins.length && !(await chrome.permissions.contains({ origins }))) {
      render(null);
      els.contextHint.textContent = 'This extension is not allowed to access discord.com.';
      els.contextHint.className = 'hint error';
      els.btnGrantAccess.hidden = false;
      els.btnGrantAccess.addEventListener('click', () => {
        // permissions.request must run directly in the click handler.
        chrome.permissions.request({ origins }).then(
          (granted) => { if (granted) location.reload(); else setMessage('Access to discord.com was not granted.', 'error'); },
          (err) => setMessage(`Could not request access: ${err?.message || err}`, 'error'),
        );
      });
      return;
    }

    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab || !/^https:\/\/(ptb\.|canary\.)?discord\.com\//.test(tab.url || '')) {
      render(null);
      els.contextHint.textContent = 'Switch to a discord.com tab and open a channel.';
      els.contextHint.className = 'hint error';
      return;
    }
    tabId = tab.id;
    tabUrl = tab.url;

    const r = await ensureContent();
    if (!r) {
      render({ context: parseUrlCtx(), state: null });
      setMessage('Content script not ready — reload the Discord tab.', 'error');
      return;
    }
    render(r);
    applyMode(ui.mode || 'single');
    if (els.filtersDrawer.open) loadRoles(false);
    if (r.state && (r.state.status === 'running' || r.state.status === 'paused' || r.state.exporting || r.state.batch?.active)) startPolling();
  }

  init();
})();
