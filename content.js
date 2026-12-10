/**
 * content.js — isolated-world content script on https://discord.com/*
 *
 * Hosts the scraping engine so a job keeps running even if the popup closes.
 * The popup talks to us via chrome.runtime messages (relayed through tabs).
 */
(() => {
  if (window.__dceContentLoaded) return;
  window.__dceContentLoaded = true;

  const U = self.DCEUtils;
  if (!U) throw new Error('DCEUtils (src/utils/helpers.js) must load before content.js');
  const { DCEError, snowflakeFromMs, msFromSnowflake, sleep, fmtDateISO, safeFilename, messageLink } = U;

  const BRIDGE_CHANNEL = '__dce_token_bridge__';
  // Follow the page origin so ptb./canary.discord.com work too.
  const API = `${location.origin}/api/v9`;
  const PAGE_SIZE = 100;
  const MIN_DELAY = 200;
  const MAX_DELAY = 500;
  const MAX_API_ATTEMPTS = 8;
  const jitter = () => U.jitter(MIN_DELAY, MAX_DELAY);

  // ---------- Token ----------
  let cachedToken = null;

  function bridgeCandidates() {
    return new Promise((resolve) => {
      const requestId = Math.random().toString(36).slice(2);
      const timer = setTimeout(() => { cleanup(); resolve([]); }, 3000);
      function onMsg(ev) {
        if (ev.source !== window) return;
        const d = ev.data;
        if (!d || d.channel !== BRIDGE_CHANNEL || d.type !== 'TOKEN' || d.requestId !== requestId) return;
        cleanup();
        if (Array.isArray(d.candidates) && d.candidates.length) resolve(d.candidates);
        else resolve(d.token ? [d.token] : []);
      }
      function cleanup() { clearTimeout(timer); window.removeEventListener('message', onMsg); }
      window.addEventListener('message', onMsg);
      window.postMessage({ channel: BRIDGE_CHANNEL, type: 'GET_TOKEN', requestId }, window.location.origin);
    });
  }

  async function tokenWorks(token) {
    try {
      const res = await fetch(`${API}/users/@me`, { headers: { Authorization: token }, credentials: 'include' });
      return res.ok;
    } catch (_) { return false; }
  }

  // Resolve to the first bridge candidate Discord actually accepts (verified
  // against /users/@me), or null if none work. Cached until a 401 clears it.
  async function requestToken() {
    if (cachedToken) return cachedToken;
    const candidates = await bridgeCandidates();
    for (const t of candidates) {
      if (await tokenWorks(t)) { cachedToken = t; return t; }
    }
    return null;
  }

  // ---------- Context detection ----------
  function parseContext(url = location.href) {
    const ctx = self.DCEContext?.parseUrl(url);
    if (!ctx) return null;
    return {
      guildId: ctx.guildId || '@me',   // '@me' kept as the DM sentinel throughout this file
      channelId: ctx.scrapeId,         // thread id when on /channels/g/c/t
      parentChannelId: ctx.channelId,
      threadId: ctx.threadId,
      kind: ctx.kind,
      isDM: ctx.isDM,
    };
  }

  // /channels/{id} lookups are cached per tab; DMs have no guild, so the name
  // comes from recipients. Returns a DCEContext.describeChannel() object or null.
  const channelInfoCache = new Map();
  async function resolveChannelInfo(channelId, token) {
    if (!channelId) return null;
    if (channelInfoCache.has(channelId)) return channelInfoCache.get(channelId);
    try {
      const ch = await apiFetch(`/channels/${channelId}`, token);
      const info = self.DCEContext?.describeChannel(ch) || null;
      channelInfoCache.set(channelId, info);
      return info;
    } catch (_) {
      return null;
    }
  }

  // ---------- Job state ----------
  const state = {
    status: 'idle', // idle | running | paused | done | cancelled | error
    channelId: null,
    guildId: null,
    channelName: null,
    startMs: null,
    endMs: null,
    format: 'json',
    messages: [],
    seen: new Set(),
    oldestTs: null,
    requests: 0,
    startedAt: null,
    lastBatchMs: 0,
    rateLimitHits: 0,
    error: null,
    errorCode: null,
    cancelRequested: false,
    pauseRequested: false,
    resolvePause: null,
    guildName: null,
    phase: 'idle',        // idle | scraping | media | build
    mediaDone: 0,
    mediaTotal: 0,
    mediaFailed: 0,
    buildDone: 0,
    buildTotal: 0,
    mediaBytes: 0,
    zipPercent: 0,
    zipStats: null,
    lookups: { roles: new Map(), channels: new Map(), users: new Map() },
    htmlOptions: { embedImages: false, theme: 'dark' },
    exporting: false,
    filtersRaw: null,        // popup config
    filters: null,           // compiled (DCEFilterEngine.compile)
    scanned: 0,              // messages inspected within the date range
    matched: 0,              // messages that passed all filters
    memberRoles: new Map(),  // userId → role IDs (only fetched when a role filter is active)
    printHtml: null,         // last rendered print-view HTML (served to print.html on request)
    channelInfo: null,       // DCEContext.describeChannel() for the scraped channel
    forumAll: true,          // forum channels: scrape every post/thread
    threadsTotal: 0,
    threadsDone: 0,
    currentThread: null,
    batch: null,             // multi-channel batch progress (see runBatchJob)
  };

  function publicState() {
    const elapsed = state.startedAt ? (Date.now() - state.startedAt) / 1000 : 0;
    const total = state.endMs - (state.startMs ?? 0);
    let progress = 0;
    if (state.status === 'done') progress = 1;
    else if (state.startMs && state.oldestTs && total > 0) {
      progress = Math.min(1, Math.max(0, (state.endMs - state.oldestTs) / total));
    }
    return {
      status: state.status,
      channelId: state.channelId,
      guildId: state.guildId,
      channelName: state.channelName,
      count: state.messages.length,
      oldestTs: state.oldestTs,
      requests: state.requests,
      elapsed,
      rate: elapsed > 0 ? state.messages.length / elapsed : 0,
      lastBatchMs: state.lastBatchMs,
      rateLimitHits: state.rateLimitHits,
      progress,
      error: state.error,
      errorCode: state.errorCode,
      format: state.format,
      startMs: state.startMs,
      endMs: state.endMs,
      guildName: state.guildName,
      phase: state.phase,
      mediaDone: state.mediaDone,
      mediaTotal: state.mediaTotal,
      mediaFailed: state.mediaFailed,
      buildDone: state.buildDone,
      buildTotal: state.buildTotal,
      mediaBytes: state.mediaBytes,
      zipPercent: state.zipPercent,
      zipStats: state.zipStats,
      exporting: state.exporting,
      scanned: state.scanned,
      matched: state.matched,
      channelInfo: state.channelInfo ? { kind: state.channelInfo.kind, label: state.channelInfo.label, isForum: state.channelInfo.isForum, isDM: state.channelInfo.isDM || state.channelInfo.isGroupDM, isVoice: state.channelInfo.isVoice, isThread: state.channelInfo.isThread, recipients: (state.channelInfo.recipients || []).length } : null,
      threadsTotal: state.threadsTotal,
      threadsDone: state.threadsDone,
      currentThread: state.currentThread,
      batch: state.batch ? { active: state.batch.active, index: state.batch.index, total: state.batch.total, channelName: state.batch.channelName, phase: state.batch.phase, percent: state.batch.percent, done: state.batch.done, failed: state.batch.failed, messages: state.batch.messages, zipPercent: state.batch.zipPercent } : null,
      filtersActive: Boolean(state.filters?.active),
      filterSummary: state.filters?.active && self.DCEFilterEngine ? self.DCEFilterEngine.describe(state.filters) : [],
    };
  }

  function resetState(opts) {
    Object.assign(state, {
      status: 'idle',
      channelId: opts.channelId,
      guildId: opts.guildId,
      channelName: null,
      startMs: opts.startMs ?? null,
      endMs: opts.endMs,
      format: opts.format || 'json',
      messages: [],
      seen: new Set(),
      oldestTs: null,
      requests: 0,
      startedAt: null,
      lastBatchMs: 0,
      rateLimitHits: 0,
      error: null,
      errorCode: null,
      cancelRequested: false,
      pauseRequested: false,
      resolvePause: null,
      guildName: null,
      phase: 'idle',
      mediaDone: 0, mediaTotal: 0, mediaFailed: 0, buildDone: 0, buildTotal: 0, mediaBytes: 0, zipPercent: 0, zipStats: null,
      lookups: { roles: new Map(), channels: new Map(), users: new Map() },
      htmlOptions: { embedImages: Boolean(opts.htmlOptions?.embedImages), theme: opts.htmlOptions?.theme === 'light' ? 'light' : 'dark', autoPrint: opts.htmlOptions?.autoPrint !== false },
      exporting: false,
      filtersRaw: opts.filters || null,
      filters: null,
      scanned: 0,
      matched: 0,
      memberRoles: new Map(),
      channelInfo: null,
      forumAll: opts.forumAll !== false,
      threadsTotal: 0, threadsDone: 0, currentThread: null,
      batch: null,
      printHtml: null, // release the previous print view's HTML
    });
  }

  // ---------- HTTP w/ rate-limit handling ----------
  async function apiFetch(path, token) {
    let lastStatus = 0;
    let retried401 = false;
    for (let attempt = 0; attempt < MAX_API_ATTEMPTS; attempt++) {
      // Prefer the freshest cached token: if a 401 refreshed it mid-run, callers
      // still hold the stale one for the rest of their run.
      const auth = cachedToken || token;
      let res;
      try {
        res = await fetch(`${API}${path}`, { headers: { Authorization: auth }, credentials: 'include' });
      } catch (netErr) {
        // Offline / DNS / aborted — retry with back-off, then surface a clear error.
        if (attempt < MAX_API_ATTEMPTS - 1) { await sleep(1000 * (attempt + 1)); continue; }
        throw new DCEError(`Network error talking to Discord: ${netErr?.message || netErr}`, 'NETWORK');
      }
      state.requests++;
      lastStatus = res.status;
      if (res.status === 429) {
        state.rateLimitHits++;
        let waitMs = 0;
        try {
          const body = await res.json();
          if (typeof body.retry_after === 'number') waitMs = body.retry_after * 1000;
        } catch (_) {}
        const hdr = res.headers.get('retry-after') || res.headers.get('x-ratelimit-reset-after');
        if (!waitMs && hdr) waitMs = parseFloat(hdr) * 1000;
        if (!waitMs) waitMs = 2000 * (attempt + 1);
        await sleep(waitMs + 250);
        continue;
      }
      if (res.status === 401) {
        cachedToken = null; // token expired / revoked — re-read from the page
        if (!retried401) {
          retried401 = true;
          const fresh = await requestToken(); // re-validates candidates from the bridge
          if (fresh && fresh !== auth) continue; // token rotated mid-session — retry with the live one
        }
        throw new DCEError(
          'HTTP 401: Discord rejected the session token, and no token found on the page passed validation. Make sure this tab is logged in to discord.com, then reload it.',
          'AUTH', { status: 401 }
        );
      }
      if (res.status === 403) {
        throw new DCEError('HTTP 403: your account cannot access this channel.', 'FORBIDDEN', { status: 403 });
      }
      if (res.status === 404) {
        throw new DCEError('HTTP 404: channel or resource not found (deleted, or you were removed).', 'NOT_FOUND', { status: 404 });
      }
      if (res.status >= 500) {
        await sleep(1000 * (attempt + 1));
        continue;
      }
      if (!res.ok) throw new DCEError(`HTTP ${res.status} from Discord API.`, 'HTTP', { status: res.status });
      if (res.status === 204) return null;
      // Pre-emptive throttle if the bucket is almost drained.
      const remaining = res.headers.get('x-ratelimit-remaining');
      const resetAfter = res.headers.get('x-ratelimit-reset-after');
      if (remaining !== null && Number(remaining) === 0 && resetAfter) {
        await sleep(parseFloat(resetAfter) * 1000 + 100);
      }
      try { return await res.json(); }
      catch (_) { throw new DCEError('Discord returned a response that was not valid JSON.', 'BAD_RESPONSE', { status: res.status }); }
    }
    throw new DCEError(`Gave up after ${MAX_API_ATTEMPTS} attempts (last HTTP ${lastStatus}) — Discord kept rate-limiting or erroring.`, lastStatus === 429 ? 'RATE_LIMIT' : 'UPSTREAM', { status: lastStatus });
  }

  // ---------- Message normalization ----------
  function normalizeUser(u) {
    if (!u) return null;
    return {
      id: u.id ?? null,
      username: u.username ?? null,
      global_name: u.global_name || u.username || null, // fall back to username when no display name is set
      bot: Boolean(u.bot),
      avatar: u.avatar ?? null, // extra (HTML transcript)
    };
  }

  /**
   * Public schema: id, timestamp, link, author{id,username,global_name,bot},
   * content, attachments[{url,filename}], reactions[{emoji,count}], reply_to.
   * Extra fields (avatar, size, content_type, width/height, emoji_id, mentions,
   * reply_author/reply_content, edited_timestamp) feed the HTML transcript and
   * are stripped from the JSON export by toPublic().
   */
  function normalize(m, thread = null) {
    const author = normalizeUser(m.author) || { id: null, username: null, global_name: null, bot: false, avatar: null };
    if (author.id) state.lookups.users.set(author.id, author);
    for (const u of m.mentions || []) if (u?.id) state.lookups.users.set(u.id, normalizeUser(u));
    const ref = m.referenced_message;
    const type = Number.isInteger(m.type) ? m.type : 0;
    return {
      id: m.id,
      timestamp: m.timestamp,
      link: messageLink(state.guildId, thread ? thread.id : state.channelId, m.id),
      type,
      system: U.isSystemMessage(type) ? (U.SYSTEM_MESSAGE_TEXT[type] || `system message (type ${type})`) : null,
      author,
      content: m.content ?? '',
      attachments: (m.attachments || []).map((a) => ({
        url: a.url, filename: a.filename,
        size: a.size ?? null, content_type: a.content_type ?? null,
        width: a.width ?? null, height: a.height ?? null,
        duration_secs: a.duration_secs ?? null, // voice messages
        waveform: a.waveform ?? null,           // base64 amplitude bytes (voice messages)
      })),
      flags: m.flags ?? 0,
      reactions: (m.reactions || []).map((r) => ({
        emoji: r.emoji?.id ? `${r.emoji.name}:${r.emoji.id}` : r.emoji?.name ?? '',
        count: r.count ?? 0,
        emoji_id: r.emoji?.id ?? null,
        emoji_name: r.emoji?.name ?? null,
        animated: Boolean(r.emoji?.animated),
      })),
      reply_to: m.message_reference?.message_id ?? null,
      reply_author: ref ? normalizeUser(ref.author) : null,
      reply_content: ref ? (ref.content || '') : null,
      reply_deleted: Boolean(m.message_reference?.message_id && ref === null),
      mentions: (m.mentions || []).map(normalizeUser),
      edited_timestamp: m.edited_timestamp ?? null,
      pinned: Boolean(m.pinned),
      thread: thread ? { id: thread.id, name: thread.name } : null,
      embeds: (m.embeds || []).map((e) => ({
        type: e.type ?? 'rich',
        title: e.title ?? null,
        description: e.description ?? null,
        url: e.url ?? null,
        color: e.color ?? null,
        author: e.author ? { name: e.author.name ?? null, url: e.author.url ?? null } : null,
        footer: e.footer?.text ?? null,
        image: e.image?.url ?? null,
        thumbnail: e.thumbnail?.url ?? null,
        video: e.video?.url ?? null,
        provider: e.provider?.name ?? null,
        fields: (e.fields || []).map((f) => ({ name: f.name ?? '', value: f.value ?? '', inline: Boolean(f.inline) })),
      })),
      sticker_items: (m.sticker_items || []).map((st) => ({ id: st.id, name: st.name, format_type: st.format_type })),
    };
  }

  function toPublic(m) {
    return {
      id: m.id,
      timestamp: m.timestamp,
      link: m.link,
      author: { id: m.author.id, username: m.author.username, global_name: m.author.global_name, bot: m.author.bot },
      content: m.content,
      attachments: m.attachments.map((a) => ({ url: a.url, filename: a.filename })),
      reactions: m.reactions.map((r) => ({ emoji: r.emoji, count: r.count })),
      reply_to: m.reply_to,
      ...(m.thread ? { thread: m.thread } : {}),
    };
  }

  // Best-effort guild lookups so <@&role> and <#channel> render with names.
  async function loadGuildLookups(token) {
    if (!state.guildId || state.guildId === '@me') return;
    try {
      const g = await apiFetch(`/guilds/${state.guildId}?with_counts=false`, token);
      state.guildName = g.name || null;
      for (const r of g.roles || []) state.lookups.roles.set(r.id, { name: r.name, color: r.color });
    } catch (_) {}
    try {
      const chans = await apiFetch(`/guilds/${state.guildId}/channels`, token);
      for (const c of chans || []) state.lookups.channels.set(c.id, { name: c.name, type: c.type });
    } catch (_) {}
  }

  // ---------- Filters ----------
  function compileFilters() {
    const engine = self.DCEFilterEngine;
    if (!engine || !state.filtersRaw) { state.filters = null; return; }
    state.filters = engine.compile(state.filtersRaw, { roles: state.lookups.roles, memberRoles: state.memberRoles });
    if (!state.filters.active) state.filters = null;
  }

  // Guild member roles are not included in channel message payloads, so when a
  // role filter is active we resolve each distinct author once via the members API.
  async function ensureMemberRoles(userId, token) {
    if (!userId || state.memberRoles.has(userId)) return;
    if (!state.guildId || state.guildId === '@me') { state.memberRoles.set(userId, []); return; }
    try {
      const mem = await apiFetch(`/guilds/${state.guildId}/members/${userId}`, token);
      state.memberRoles.set(userId, Array.isArray(mem?.roles) ? mem.roles : []);
    } catch (_) {
      state.memberRoles.set(userId, []); // left the guild / not visible → no roles
    }
    await sleep(Math.floor(jitter() / 2));
  }

  /** Apply date range + filters to a raw message. Returns 'hit' | 'skip' | 'stop'. */
  async function classify(m, token) {
    if (!m || !m.id) return 'skip';
    const ts = Date.parse(m.timestamp);
    if (Number.isNaN(ts)) return 'skip';
    if (state.startMs !== null && ts < state.startMs) return 'stop';
    if (ts > state.endMs) return 'skip';
    if (state.seen.has(m.id)) return 'skip';
    state.scanned++;
    if (state.filters) {
      if (state.filters.needsMemberRoles && !m.member?.roles) await ensureMemberRoles(m.author?.id, token);
      const ok = self.DCEFilterEngine.matchesFilters(m, state.filters, { roles: state.lookups.roles, memberRoles: state.memberRoles });
      if (!ok) return 'skip';
    }
    state.matched++;
    return 'hit';
  }

  /** Pinned-only fast path: one request to the pins endpoint instead of paging history. */
  async function scrapePinned(channelId, token, thread = null) {
    let pins;
    try {
      pins = await apiFetch(`/channels/${channelId}/pins`, token);
    } catch (e) {
      // Newer API surface: paginated /messages/pins → { items: [{ message }] }
      const r = await apiFetch(`/channels/${channelId}/messages/pins?limit=50`, token);
      pins = (r?.items || []).map((x) => x.message || x);
    }
    if (!Array.isArray(pins)) pins = [];
    pins = pins.filter((m) => m && m.id && m.timestamp);
    pins.sort((a, b) => U.compareSnowflakes(b.id, a.id)); // newest first, like history paging
    for (const m of pins) {
      if (state.cancelRequested) return 'cancelled';
      m.pinned = true;
      const verdict = await classify(m, token);
      if (verdict === 'hit') {
        state.seen.add(m.id);
        state.messages.push(normalize(m, thread));
        state.oldestTs = Math.min(state.oldestTs ?? Infinity, Date.parse(m.timestamp));
      }
    }
    return 'done';
  }

  /**
   * Reverse-paginate one message-bearing channel (text, voice chat, DM, thread)
   * into state.messages. Returns 'done' | 'cancelled'. Honors pause.
   * Voice/stage text chats are just channels whose ID is the voice channel's.
   */
  async function scrapeChannelMessages(channelId, token, thread = null) {
    if (state.filters?.pinnedOnly) return scrapePinned(channelId, token, thread);

    // Start just after the end of the range: `before` is exclusive, so +1 ms.
    let before = snowflakeFromMs(state.endMs + 1);
    while (true) {
      if (state.cancelRequested) return 'cancelled';
      if (state.pauseRequested) {
        state.status = 'paused';
        await new Promise((r) => { state.resolvePause = r; });
        if (state.cancelRequested) return 'cancelled';
        state.status = 'running';
      }

      const t0 = performance.now();
      const batch = await apiFetch(`/channels/${channelId}/messages?limit=${PAGE_SIZE}&before=${before}`, token);
      state.lastBatchMs = Math.round(performance.now() - t0);

      if (!Array.isArray(batch) || batch.length === 0) return 'done';

      let hitStart = false;
      for (const m of batch) {
        if (state.cancelRequested) break;
        const verdict = await classify(m, token);
        if (verdict === 'stop') { hitStart = true; break; }
        const ts = Date.parse(m.timestamp);
        state.oldestTs = Math.min(state.oldestTs ?? Infinity, ts);
        if (verdict === 'skip') continue;
        state.seen.add(m.id);
        state.messages.push(normalize(m, thread));
      }

      if (state.cancelRequested) return 'cancelled';
      const last = batch[batch.length - 1];
      // Guard against a non-advancing cursor (duplicate / unsorted page) → would loop forever.
      if (!last?.id || BigInt(last.id) >= BigInt(before)) return 'done';
      before = last.id;
      state.oldestTs = Math.min(state.oldestTs ?? Infinity, msFromSnowflake(last.id));

      if (hitStart || batch.length < PAGE_SIZE) return 'done';
      // Belt-and-braces: if the oldest snowflake is already before the start, stop.
      if (state.startMs !== null && msFromSnowflake(last.id) < state.startMs) return 'done';

      await sleep(jitter());
    }
  }

  /**
   * Forum / media channels hold no messages themselves — enumerate their posts
   * (threads): active via /threads/active, archived via /threads/archived/public
   * (paginated by archive_timestamp). Returns [{ id, name, createTs, archiveTs }], newest first.
   */
  async function listForumThreads(channelId, token) {
    const threads = new Map();
    const add = (arr) => { for (const t of arr || []) if (t?.id) threads.set(t.id, t); };
    try {
      const r = await apiFetch(`/channels/${channelId}/threads/active`, token);
      add(r?.threads);
    } catch (_) {
      // Fallback: guild-wide active threads filtered to this forum.
      if (state.guildId && state.guildId !== '@me') {
        try {
          const r = await apiFetch(`/guilds/${state.guildId}/threads/active`, token);
          add((r?.threads || []).filter((t) => t.parent_id === channelId));
        } catch (_) {}
      }
    }
    let before = null;
    for (let page = 0; page < 100; page++) {
      const q = before ? `&before=${encodeURIComponent(before)}` : '';
      let r;
      try { r = await apiFetch(`/channels/${channelId}/threads/archived/public?limit=100${q}`, token); }
      catch (_) { break; }
      add(r?.threads);
      if (!r?.has_more || !r.threads?.length) break;
      before = r.threads[r.threads.length - 1]?.thread_metadata?.archive_timestamp;
      if (!before) break;
      await sleep(jitter());
    }
    return [...threads.values()].map((t) => ({
      id: t.id,
      name: t.name || t.id,
      archived: Boolean(t.thread_metadata?.archived),
      archiveTs: t.thread_metadata?.archive_timestamp ? Date.parse(t.thread_metadata.archive_timestamp) : null,
      createTs: t.thread_metadata?.create_timestamp ? Date.parse(t.thread_metadata.create_timestamp) : msFromSnowflake(t.id),
      messageCount: t.message_count ?? null,
    })).sort((a, b) => b.createTs - a.createTs);
  }

  /** Scrape a forum: every post/thread whose lifetime overlaps the date range. Returns 'done' | 'cancelled'. */
  async function scrapeForum(channelId, token) {
    state.phase = 'threads';
    const all = await listForumThreads(channelId, token);
    const eligible = all.filter((t) =>
      t.createTs <= state.endMs &&
      !(state.startMs !== null && t.archived && t.archiveTs !== null && t.archiveTs < state.startMs));
    state.threadsTotal = eligible.length;
    state.threadsDone = 0;
    state.phase = 'scraping';
    for (const t of eligible) {
      if (state.cancelRequested) return 'cancelled';
      state.currentThread = t.name;
      const r = await scrapeChannelMessages(t.id, token, { id: t.id, name: t.name });
      state.threadsDone++;
      if (r === 'cancelled') return 'cancelled';
      await sleep(jitter());
    }
    state.currentThread = null;
    return 'done';
  }

  /** Resolve channel info + name for the current job (handles DMs, threads, forums, voice). */
  async function prepareChannel(token) {
    let info = await resolveChannelInfo(state.channelId, token);
    // On a thread URL with "scrape all forum posts" on, widen to the parent forum.
    if (info?.isThread && state.forumAll && info.parentId) {
      const parent = await resolveChannelInfo(info.parentId, token);
      if (parent?.isForum) { state.channelId = parent.id; info = parent; }
    }
    state.channelInfo = info;
    state.channelName = info?.name || state.channelId;
    // DM / group DM: recipients feed mention resolution; there is no guild.
    for (const r of info?.recipients || []) if (r.id && !state.lookups.users.has(r.id)) state.lookups.users.set(r.id, { id: r.id, username: r.username, global_name: r.global_name || r.username, bot: r.bot, avatar: r.avatar });
    if (info?.isDM || info?.isGroupDM) state.guildName = info.isGroupDM ? 'Group DM' : 'Direct Messages';
    return info;
  }

  // ---------- Main loop (single channel) ----------
  async function runJob() {
    const token = await requestToken();
    if (!token) {
      state.status = 'error';
      state.error = 'Could not find a working Discord session token on this page. Make sure this tab is logged in to discord.com and reload it.';
      return;
    }

    state.status = 'running';
    state.phase = 'scraping';
    state.startedAt = Date.now();

    try {
      const wantsRoles = Boolean(state.filtersRaw?.roles && String(state.filtersRaw.roles).trim());
      if (['html', 'zip', 'pdf', 'md', 'txt'].includes(state.format) || wantsRoles) await loadGuildLookups(token);
      compileFilters();
      const info = await prepareChannel(token);

      let result;
      if (info?.isForum) {
        if (!state.forumAll) throw new Error('This is a forum channel — it has no messages of its own. Enable "Scrape all forum posts / threads" or open a single post.');
        result = await scrapeForum(state.channelId, token);
      } else {
        result = await scrapeChannelMessages(state.channelId, token, null);
      }
      state.status = result === 'cancelled' ? 'cancelled' : 'done';
    } catch (err) {
      state.status = 'error';
      state.error = err?.message || String(err);
      state.errorCode = err?.code || null;
    } finally {
      // Free per-job scratch structures; messages stay until the next START so Cancel/Save-style re-export works.
      state.seen = new Set();
      state.memberRoles = new Map();
      state.resolvePause = null;
    }
  }

  // ---------- Batch (multi-channel) ----------
  /**
   * Sequentially scrape `channels` (from the popup's tree selector) into one ZIP:
   *   server_export_<guild>/<category>/<channel>.<ext>
   * Per-channel state (messages/seen/counters) is reset between channels; the
   * date range, filters and export options are shared.
   */
  async function runBatchJob(channels, fmt) {
    const token = await requestToken();
    if (!token) { state.status = 'error'; state.error = 'Could not find a working Discord session token on this page.'; state.batch.active = false; return; }
    const batchLib = self.DCEBatch, zipLib = self.DCEZipExport;
    if (!batchLib || !zipLib) { state.status = 'error'; state.error = 'Batch exporter not loaded — reload the Discord tab.'; state.batch.active = false; return; }

    state.status = 'running';
    state.phase = 'scraping';
    state.startedAt = Date.now();
    const exportFmt = ['json', 'csv', 'md', 'txt', 'html'].includes(fmt) ? fmt : 'html';

    try {
      await loadGuildLookups(token);
      compileFilters();
      const result = await batchLib.runBatch({
        guildName: state.guildName, guildId: state.guildId, channels,
        zipEntries: zipLib.zipEntries,
        isCancelled: () => state.cancelRequested,
        onProgress: (p) => {
          const b = state.batch;
          b.index = p.index; b.total = p.total; b.phase = p.phase;
          b.channelName = p.channel ? p.channel.name : null;
          if (p.phase === 'zip') b.zipPercent = p.percent || 0;
          else if (typeof p.percent === 'number') b.percent = p.percent;
        },
        scrapeChannel: async (ch, report) => {
          // Fresh per-channel scrape state; keep shared config/lookups.
          state.messages = []; state.seen = new Set(); state.oldestTs = null; state.scanned = 0; state.matched = 0;
          state.threadsTotal = 0; state.threadsDone = 0; state.currentThread = null;
          state.channelId = ch.id; state.channelName = ch.name;
          state.channelInfo = await resolveChannelInfo(ch.id, token);
          state.batch.percent = 0;
          const tick = setInterval(() => report({ percent: Math.round(publicState().progress * 100), count: state.messages.length }), 500);
          try {
            const r = ch.isForum ? await scrapeForum(ch.id, token) : await scrapeChannelMessages(ch.id, token, null);
            if (r === 'cancelled') state.batch.cancelled = true;
          } finally { clearInterval(tick); }
          report({ percent: 100, count: state.messages.length });
          return [...state.messages].reverse();
        },
        exportChannel: async (ch, msgs) => {
          const blob = await renderSimple(exportFmt, msgs, state.htmlOptions);
          state.batch.done++; state.batch.messages += msgs.length;
          return { ext: exportFmt, data: blob };
        },
      });
      state.batch.failed = result.results.filter((r) => r.error).length;
      state.batch.results = result.results;
      state.phase = 'idle';
      const filename = `server_export_${safeFilename(state.guildName || state.guildId, 60, true)}_${fmtDate(state.startMs ?? Date.now())}_to_${fmtDate(state.endMs)}.zip`;
      await downloadBlob(result.blob, filename);
      state.batch.filename = filename;
      state.status = state.cancelRequested ? 'cancelled' : 'done';
    } catch (err) {
      state.status = 'error';
      state.error = `Batch failed: ${err?.message || err}`;
      state.errorCode = err?.code || null;
    } finally {
      state.batch.active = false;
      state.exporting = false;
      state.seen = new Set();
      state.memberRoles = new Map();
    }
  }

  // ---------- Export ----------
  function csvEscape(v) {
    if (v === null || v === undefined) return '';
    const s = String(v);
    return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  }

  function toCSV(msgs) {
    const withThreads = msgs.some((m) => m.thread);
    const header = [
      'id', 'timestamp', 'link', 'author_id', 'author_username', 'author_global_name', 'author_bot',
      'content', 'attachments', 'reactions', 'reply_to',
      ...(withThreads ? ['thread_id', 'thread_name'] : []),
    ];
    const rows = msgs.map((m) => [
      m.id, m.timestamp, m.link, m.author.id, m.author.username, m.author.global_name, m.author.bot,
      m.content,
      m.attachments.map((a) => `${a.filename} <${a.url}>`).join(' | '),
      m.reactions.map((r) => `${r.emoji} x${r.count}`).join(' | '),
      m.reply_to,
      ...(withThreads ? [m.thread?.id ?? '', m.thread?.name ?? ''] : []),
    ].map(csvEscape).join(','));
    return '﻿' + [header.join(','), ...rows].join('\r\n');
  }


  const fmtDate = (ms) => fmtDateISO(ms);

  function buildFilename(format) {
    const safeName = safeFilename(state.channelName || state.channelId || 'channel', 60, true);
    const range = `${state.startMs !== null ? fmtDate(state.startMs) : 'all'}_to_${fmtDate(state.endMs)}`;
    return `${format === 'zip' ? 'discord_export' : 'discord'}_${safeName}_${range}.${format}`;
  }

  function buildJsonText(msgs) {
    return JSON.stringify({
      channel_id: state.channelId,
      guild_id: state.guildId,
      channel_name: state.channelName,
      range: { start: state.startMs !== null ? new Date(state.startMs).toISOString() : null, end: new Date(state.endMs).toISOString() },
      exported_at: new Date().toISOString(),
      filters: state.filters?.active ? { summary: self.DCEFilterEngine.describe(state.filters), config: state.filtersRaw, scanned: state.scanned, matched: state.matched } : null,
      message_count: msgs.length,
      messages: msgs.map(toPublic),
    }, null, 2);
  }

  /** Render json/csv/md/txt/html for a message list → Blob (used by single export and batch). */
  async function renderSimple(fmt, msgs, htmlOptions) {
    if (fmt === 'html') {
      const gen = self.DCEHtmlExport;
      if (!gen) throw new Error('HTML exporter not loaded — reload the Discord tab.');
      const opts = { ...state.htmlOptions, ...(htmlOptions || {}) };
      state.phase = opts.embedImages ? 'media' : 'build';
      state.mediaDone = 0; state.mediaTotal = 0; state.mediaFailed = 0; state.buildDone = 0; state.buildTotal = msgs.length;
      return gen.generate({
        channelName: state.channelName, guildName: state.guildName,
        channelId: state.channelId, guildId: state.guildId,
        channelInfo: state.channelInfo,
        range: { start: state.startMs, end: state.endMs },
        messages: msgs, lookups: state.lookups, options: opts,
        onProgress: (p) => {
          state.phase = p.phase;
          if (p.phase === 'media') { state.mediaDone = p.done; state.mediaTotal = p.total; state.mediaFailed = p.failed || 0; }
          else { state.buildDone = p.done; state.buildTotal = p.total; }
        },
        isCancelled: () => false,
      });
    }
    if (fmt === 'md' || fmt === 'txt') {
      const gen = fmt === 'md' ? self.DCEMarkdownExport : self.DCETextExport;
      if (!gen) throw new Error(`${fmt.toUpperCase()} exporter not loaded — reload the Discord tab.`);
      const text = gen.generate({
        channelName: state.channelName, guildName: state.guildName,
        channelId: state.channelId, guildId: state.guildId,
        channelInfo: state.channelInfo,
        range: { start: state.startMs, end: state.endMs },
        messages: msgs, lookups: state.lookups,
        filters: state.filters?.active ? self.DCEFilterEngine.describe(state.filters) : null,
      });
      return new Blob([text], { type: fmt === 'md' ? 'text/markdown;charset=utf-8' : 'text/plain;charset=utf-8' });
    }
    if (fmt === 'csv') return new Blob([toCSV(msgs)], { type: 'text/csv;charset=utf-8' });
    return new Blob([buildJsonText(msgs)], { type: 'application/json' });
  }

  async function downloadBlob(blob, filename) {
    const url = URL.createObjectURL(blob);
    // Prefer chrome.downloads (via background) so the file lands in the downloads
    // shelf with our filename; fall back to a same-origin anchor click.
    // Firefox can't download a content-script blob: URL, so the Blob goes along too (see background.js).
    let ok = false;
    try {
      const resp = await chrome.runtime.sendMessage({ type: 'DOWNLOAD', url, blob, filename });
      ok = Boolean(resp && resp.ok);
    } catch (_) { ok = false; }
    if (!ok) {
      const a = document.createElement('a');
      a.href = url; a.download = filename;
      document.body.appendChild(a); a.click(); a.remove();
    }
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
  }

  async function exportNow(format, htmlOptions) {
    const fmt = format || state.format || 'json';
    // Export chronologically (oldest first) — we scraped newest-first.
    const msgs = [...state.messages].reverse();
    let blob;
    state.exporting = true;
    if (fmt === 'zip') {
      const zipper = self.DCEZipExport;
      if (!zipper || !self.DCEHtmlExport) { state.exporting = false; return { ok: false, error: 'ZIP exporter not loaded — reload the Discord tab.' }; }
      const opts = { ...state.htmlOptions, ...(htmlOptions || {}) };
      state.phase = 'media';
      state.mediaDone = 0; state.mediaTotal = 0; state.mediaFailed = 0; state.mediaBytes = 0;
      state.buildDone = 0; state.buildTotal = msgs.length; state.zipPercent = 0;
      try {
        const rootName = buildFilename('zip').replace(/\.zip$/, '');
        const { blob: zipBlob, stats } = await zipper.generate({
          rootName,
          messages: msgs,
          transcript: {
            channelName: state.channelName, guildName: state.guildName,
            channelId: state.channelId, guildId: state.guildId,
            range: { start: state.startMs, end: state.endMs },
            lookups: state.lookups,
            options: { theme: opts.theme },
          },
          jsonText: buildJsonText(msgs),
          csvText: toCSV(msgs),
          onProgress: (p) => {
            state.phase = p.phase;
            if (p.phase === 'media') { state.mediaDone = p.done; state.mediaTotal = p.total; state.mediaFailed = p.failed || 0; state.mediaBytes = p.bytes || 0; }
            else if (p.phase === 'build') { state.buildDone = p.done; state.buildTotal = p.total; }
            else if (p.phase === 'zip') { state.zipPercent = p.percent || 0; }
          },
          isCancelled: () => false,
        });
        blob = zipBlob;
        state.zipStats = stats;
      } catch (err) {
        state.exporting = false;
        state.phase = 'idle';
        return { ok: false, error: `ZIP export failed: ${err?.message || err}` };
      }
    } else if (fmt === 'pdf') {
      // Print / PDF view: render the transcript with print CSS, hand it to print.html in a new tab.
      const gen = self.DCEHtmlExport;
      if (!gen) { state.exporting = false; return { ok: false, error: 'HTML exporter not loaded — reload the Discord tab.' }; }
      const opts = { ...state.htmlOptions, ...(htmlOptions || {}) };
      state.phase = opts.embedImages ? 'media' : 'build';
      state.mediaDone = 0; state.mediaTotal = 0; state.mediaFailed = 0; state.buildDone = 0; state.buildTotal = msgs.length;
      try {
        const htmlBlob = await gen.generate({
          channelName: state.channelName, guildName: state.guildName,
          channelId: state.channelId, guildId: state.guildId,
          range: { start: state.startMs, end: state.endMs },
          messages: msgs, lookups: state.lookups,
          options: { ...opts, print: true },
          onProgress: (p) => {
            state.phase = p.phase;
            if (p.phase === 'media') { state.mediaDone = p.done; state.mediaTotal = p.total; state.mediaFailed = p.failed || 0; }
            else { state.buildDone = p.done; state.buildTotal = p.total; }
          },
          isCancelled: () => false,
        });
        state.printHtml = await htmlBlob.text();
        const resp = await chrome.runtime.sendMessage({ type: 'OPEN_PRINT_VIEW', autoPrint: opts.autoPrint !== false });
        state.exporting = false; state.phase = 'idle';
        if (!resp?.ok) return { ok: false, error: `Could not open print view: ${resp?.error || 'unknown'}` };
        return { ok: true, filename: buildFilename('html').replace(/\.html$/, '.pdf'), count: msgs.length, printView: true };
      } catch (err) {
        state.exporting = false; state.phase = 'idle';
        return { ok: false, error: `Print view failed: ${err?.message || err}` };
      }
    } else {
      try { blob = await renderSimple(fmt, msgs, htmlOptions); }
      catch (err) { state.exporting = false; state.phase = 'idle'; return { ok: false, error: `${fmt.toUpperCase()} export failed: ${err?.message || err}` }; }
    }
    const filename = buildFilename(fmt);
    await downloadBlob(blob, filename);
    state.exporting = false;
    state.phase = 'idle';
    return { ok: true, filename, count: msgs.length };
  }

  // ---------- Message handling ----------
  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    (async () => {
     try {
      switch (msg?.type) {
        case 'PING':
        case 'GET_STATE': {
          const ctx = parseContext();
          const resp = { ok: true, context: ctx, state: publicState() };
          // Channel-type resolution costs a token round-trip + (cached) API call; PING asks for it,
          // the popup's 500 ms poll sends resolve:false so a missing token bridge can't stack timeouts.
          if (ctx && msg.resolve !== false) {
            let channelInfo = null;
            const token = await requestToken();
            const info = token ? await resolveChannelInfo(ctx.channelId, token) : null;
            if (info) channelInfo = { kind: info.kind, label: info.label, name: info.name, isForum: info.isForum, isDM: info.isDM || info.isGroupDM, isVoice: info.isVoice, isThread: info.isThread, parentId: info.parentId };
            if (info?.isThread && info.parentId && token) {
              const parent = await resolveChannelInfo(info.parentId, token);
              if (parent) channelInfo.parentIsForum = parent.isForum;
            }
            resp.channelInfo = channelInfo;
          }
          sendResponse(resp);
          break;
        }
        case 'START': {
          if (state.status === 'running' || state.status === 'paused') {
            sendResponse({ ok: false, error: 'A job is already running.' });
            break;
          }
          const ctx = parseContext();
          if (!ctx) { sendResponse({ ok: false, error: 'Open a Discord channel first.' }); break; }
          resetState({
            channelId: ctx.channelId,
            guildId: ctx.guildId,
            startMs: msg.startMs ?? null,
            endMs: msg.endMs ?? Date.now(),
            format: msg.format,
            htmlOptions: msg.htmlOptions,
            filters: msg.filters || null,
            forumAll: msg.forumAll !== false,
          });
          sendResponse({ ok: true, state: publicState() });
          runJob().then(async () => {
            if (state.status !== 'done' || msg.autoExport === false) return;
            try {
              const r = await exportNow(state.format);
              if (!r?.ok) { state.status = 'error'; state.error = r?.error || 'Export failed.'; state.errorCode = 'EXPORT'; }
            } catch (err) {
              state.status = 'error'; state.error = `Export failed: ${err?.message || err}`; state.errorCode = 'EXPORT';
              state.exporting = false; state.phase = 'idle';
            }
          });
          break;
        }
        case 'GET_CHANNEL_TREE': {
          // Channel tree for the batch selector (guild channels only).
          const ctx = parseContext();
          const guildId = msg.guildId || (ctx && ctx.guildId !== '@me' ? ctx.guildId : null);
          if (!guildId) { sendResponse({ ok: false, error: 'Open a server channel first — batch export needs a guild.' }); break; }
          try {
            const token = await requestToken();
            if (!token) { sendResponse({ ok: false, error: 'no token' }); break; }
            const res = await self.DCEBatch.listChannels(guildId, (path) => apiFetch(path, token));
            sendResponse({ ok: true, guild: res.guild, counts: res.counts, tree: res.tree.map((cat) => ({
              id: cat.id, name: cat.name,
              channels: cat.channels.map((ch) => ({ id: ch.id, name: ch.name, label: ch.label, kind: ch.kind, isForum: ch.isForum, isVoice: ch.isVoice, isAnnouncement: ch.isAnnouncement })),
            })) });
          } catch (e) {
            sendResponse({ ok: false, error: e?.message || String(e) });
          }
          break;
        }
        case 'START_BATCH': {
          if (state.status === 'running' || state.status === 'paused' || state.batch?.active) {
            sendResponse({ ok: false, error: 'A job is already running.' });
            break;
          }
          const ctx = parseContext();
          const guildId = msg.guildId || (ctx && ctx.guildId !== '@me' ? ctx.guildId : null);
          if (!guildId) { sendResponse({ ok: false, error: 'Batch export needs a server channel open.' }); break; }
          const channels = Array.isArray(msg.channels) ? msg.channels : [];
          if (!channels.length) { sendResponse({ ok: false, error: 'Select at least one channel.' }); break; }
          resetState({
            channelId: channels[0].id, guildId,
            startMs: msg.startMs ?? null, endMs: msg.endMs ?? Date.now(),
            format: msg.format, htmlOptions: msg.htmlOptions, filters: msg.filters || null, forumAll: true,
          });
          state.guildName = msg.guildName || null;
          state.batch = { active: true, index: 0, total: channels.length, channelName: channels[0].name, phase: 'scrape', percent: 0, done: 0, failed: 0, messages: 0, zipPercent: 0, results: null, filename: null, cancelled: false };
          sendResponse({ ok: true, state: publicState() });
          runBatchJob(channels, msg.format);
          break;
        }
        case 'GET_PRINT_HTML':
          if (!state.printHtml) { sendResponse({ ok: false, error: 'no print view rendered yet' }); break; }
          sendResponse({
            ok: true, html: state.printHtml, filename: buildFilename('html'),
            title: `#${state.channelName || state.channelId}`, count: state.messages.length,
          });
          break;
        case 'GET_ROLES': {
          // Populate the role picker in the popup (guild channels only).
          const ctx = parseContext();
          if (!ctx || ctx.guildId === '@me') { sendResponse({ ok: true, roles: [] }); break; }
          try {
            const token = await requestToken();
            if (!token) { sendResponse({ ok: false, error: 'no token' }); break; }
            const g = await apiFetch(`/guilds/${ctx.guildId}?with_counts=false`, token);
            const roles = (g.roles || [])
              .filter((r) => r.name !== '@everyone')
              .sort((a, b) => (b.position ?? 0) - (a.position ?? 0))
              .map((r) => ({ id: r.id, name: r.name, color: r.color }));
            sendResponse({ ok: true, guildName: g.name || null, roles });
          } catch (e) {
            sendResponse({ ok: false, error: e?.message || String(e) });
          }
          break;
        }
        case 'PAUSE':
          if (state.status === 'running') state.pauseRequested = true;
          sendResponse({ ok: true, state: publicState() });
          break;
        case 'RESUME':
          if (state.status === 'paused' && state.resolvePause) {
            state.pauseRequested = false;
            const r = state.resolvePause; state.resolvePause = null; r();
          }
          sendResponse({ ok: true, state: publicState() });
          break;
        case 'CANCEL_SAVE': {
          if (state.batch?.active) {
            // Batch: stop after the current channel; runBatchJob bundles what it has.
            state.cancelRequested = true;
            if (state.resolvePause) { const r = state.resolvePause; state.resolvePause = null; r(); }
            sendResponse({ ok: true, batchCancel: true, state: publicState() });
            break;
          }
          const wasActive = state.status === 'running' || state.status === 'paused';
          state.cancelRequested = true;
          if (state.resolvePause) { const r = state.resolvePause; state.resolvePause = null; r(); }
          if (wasActive) state.status = 'cancelled';
          const result = state.messages.length ? await exportNow(msg.format || state.format, msg.htmlOptions) : { ok: false, error: 'Nothing to save yet.' };
          sendResponse({ ...result, state: publicState() });
          break;
        }
        case 'EXPORT': {
          const result = state.messages.length ? await exportNow(msg.format || state.format, msg.htmlOptions) : { ok: false, error: 'Nothing to export.' };
          sendResponse({ ...result, state: publicState() });
          break;
        }
        default:
          sendResponse({ ok: false, error: `Unknown message type: ${String(msg?.type)}` });
      }
     } catch (err) {
      // A thrown handler must still answer, or the popup waits forever.
      try { sendResponse({ ok: false, error: err?.message || String(err), code: err?.code || null, state: publicState() }); } catch (_) {}
     }
    })();
    return true; // async
  });
})();
