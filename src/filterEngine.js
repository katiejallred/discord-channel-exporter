/**
 * filterEngine.js — pipeline-based message filter.
 *
 * Pure module (no DOM, no chrome.*) exposed as `self.DCEFilterEngine`, so it can
 * run in the content script and be unit-tested in Node.
 *
 *   const compiled = DCEFilterEngine.compile(rawConfig, guildContext);
 *   DCEFilterEngine.matchesFilters(rawDiscordMessage, compiled, guildContext) // → boolean
 *
 * Raw config shape (what the popup stores):
 * {
 *   authors: "alice, 123456789012345678",      // usernames / global names / user IDs
 *   roles: "Mods, 987654321098765432",          // role names / role IDs
 *   includeBots: true, botsOnly: false, humansOnly: false,
 *   pinnedOnly: false,
 *   keyword: "", caseSensitive: false, regex: false, invert: false,
 *   mediaOnly: false,
 *   media: { images: true, videos: true, audio: true, documents: true, links: true },
 * }
 *
 * guildContext: { roles: Map<roleId,{name,color}>, memberRoles: Map<userId, string[]> }
 */
(() => {
  if (self.DCEFilterEngine) return;
  const U = self.DCEUtils;
  if (!U) throw new Error('DCEUtils (src/utils/helpers.js) must load before filterEngine.js');

  const { VOICE_MESSAGE_FLAG, IMAGE_EXT, VIDEO_EXT, AUDIO_EXT, escapeRegExp: escapeRe, isSnowflake } = U;
  const URL_RE = /https?:\/\/[^\s<>]+/i;
  const GIF_HOST_RE = /https?:\/\/(?:[\w-]+\.)?(tenor\.com|giphy\.com|gfycat\.com|imgur\.com)\//i;

  const DEFAULTS = Object.freeze({
    authors: '',
    roles: '',
    includeBots: true,
    botsOnly: false,
    humansOnly: false,
    pinnedOnly: false,
    keyword: '',
    caseSensitive: false,
    regex: false,
    invert: false,
    mediaOnly: false,
    media: { images: true, videos: true, audio: true, documents: true, links: true },
  });

  const splitList = (s) => String(s || '').split(/[,\n;]+/).map((x) => x.trim()).filter(Boolean);

  /** Validate a regex pattern. Returns { ok, error }. */
  function validateRegex(pattern, caseSensitive = false) {
    if (!pattern) return { ok: true, error: null };
    try {
      // eslint-disable-next-line no-new
      new RegExp(pattern, caseSensitive ? 'u' : 'iu');
      return { ok: true, error: null };
    } catch (e) {
      // Retry without the 'u' flag: some valid-but-legacy patterns (e.g. "\-") fail in unicode mode.
      try { new RegExp(pattern, caseSensitive ? '' : 'i'); return { ok: true, error: null }; }
      catch (e2) { return { ok: false, error: e2.message.replace(/^Invalid regular expression:\s*/, '') }; }
    }
  }

  function compileRegex(pattern, caseSensitive) {
    try { return new RegExp(pattern, caseSensitive ? 'u' : 'iu'); }
    catch (_) { return new RegExp(pattern, caseSensitive ? '' : 'i'); }
  }

  /**
   * Turn the raw popup config into a fast, pre-resolved matcher config.
   * guildContext.roles is used to resolve role *names* to IDs (case-insensitive).
   */
  function compile(raw = {}, guildContext = {}) {
    const cfg = { ...DEFAULTS, ...raw, media: { ...DEFAULTS.media, ...(raw.media || {}) } };

    // Authors: split into ID set + lowercase name set.
    const authorIds = new Set();
    const authorNames = new Set();
    for (const a of splitList(cfg.authors)) {
      const v = a.replace(/^<@!?|>$/g, '').replace(/^@/, '');
      if (/^\d+$/.test(v)) authorIds.add(v);            // any all-digit token may be an ID…
      if (!isSnowflake(v)) authorNames.add(v.toLowerCase()); // …but short/non-numeric ones are also names
    }

    // Roles: IDs directly; names resolved against guild roles now (and lazily at match time too).
    const roleIds = new Set();
    const roleNames = new Set();
    for (const r of splitList(cfg.roles)) {
      const v = r.replace(/^<@&|>$/g, '').replace(/^@/, '');
      if (/^\d+$/.test(v)) roleIds.add(v);
      if (!isSnowflake(v)) roleNames.add(v.toLowerCase());
    }
    resolveRoleNames(roleIds, roleNames, guildContext.roles);

    // Keyword / regex
    let matcher = null;
    let regexError = null;
    const kw = String(cfg.keyword || '');
    if (kw) {
      if (cfg.regex) {
        const v = validateRegex(kw, cfg.caseSensitive);
        if (v.ok) matcher = compileRegex(kw, cfg.caseSensitive);
        else regexError = v.error;
      } else {
        matcher = new RegExp(escapeRe(kw), cfg.caseSensitive ? '' : 'i');
      }
    }

    const media = { ...cfg.media };
    const anyMediaSub = Object.values(media).some(Boolean);

    const compiled = {
      raw: cfg,
      authorIds, authorNames, roleIds, roleNames,
      authorFilterActive: authorIds.size > 0 || authorNames.size > 0,
      roleFilterActive: roleIds.size > 0 || roleNames.size > 0,
      botMode: cfg.botsOnly ? 'bots' : cfg.humansOnly ? 'humans' : cfg.includeBots === false ? 'humans' : 'all',
      pinnedOnly: Boolean(cfg.pinnedOnly),
      matcher, invert: Boolean(cfg.invert), regexError,
      mediaOnly: Boolean(cfg.mediaOnly),
      media: anyMediaSub ? media : { images: true, videos: true, audio: true, documents: true, links: true },
    };
    compiled.active = isActive(compiled);
    compiled.needsMemberRoles = compiled.roleFilterActive;
    return compiled;
  }

  function resolveRoleNames(roleIds, roleNames, rolesMap) {
    if (!rolesMap || !roleNames.size) return;
    for (const [id, r] of rolesMap) {
      if (r?.name && roleNames.has(String(r.name).toLowerCase())) roleIds.add(id);
    }
  }

  function isActive(c) {
    return Boolean(
      c.authorFilterActive || c.roleFilterActive || c.botMode !== 'all' || c.pinnedOnly ||
      c.matcher || c.mediaOnly
    );
  }

  /** Human-readable list of active filters (for the popup badge / export metadata). */
  function describe(c) {
    const out = [];
    if (c.pinnedOnly) out.push('pinned only');
    if (c.authorFilterActive) out.push(`authors: ${[...c.authorIds, ...c.authorNames].join(', ')}`);
    if (c.roleFilterActive) out.push(`roles: ${[...c.roleNames, ...c.roleIds].join(', ')}`);
    if (c.botMode === 'bots') out.push('bots only');
    if (c.botMode === 'humans') out.push('humans only');
    if (c.matcher) out.push(`${c.invert ? 'excluding' : 'containing'} ${c.raw.regex ? '/' + c.raw.keyword + '/' : JSON.stringify(c.raw.keyword)}${c.raw.caseSensitive ? ' (case-sensitive)' : ''}`);
    if (c.mediaOnly) out.push(`media: ${Object.entries(c.media).filter(([, v]) => v).map(([k]) => k).join('/')}`);
    return out;
  }

  // ----------------------------------------------------------- predicates
  function attachmentKind(a) {
    const ct = (a.content_type || '').toLowerCase();
    const name = a.filename || a.url || '';
    if (ct.startsWith('image/') || IMAGE_EXT.test(name)) return 'images';
    if (ct.startsWith('video/') || VIDEO_EXT.test(name)) return 'videos';
    if (ct.startsWith('audio/') || AUDIO_EXT.test(name) || a.waveform) return 'audio';
    return 'documents';
  }

  function mediaKinds(m) {
    const kinds = new Set();
    for (const a of m.attachments || []) kinds.add(attachmentKind(a));
    if (((m.flags || 0) & VOICE_MESSAGE_FLAG) !== 0) kinds.add('audio');
    for (const e of m.embeds || []) {
      const t = (e.type || '').toLowerCase();
      if (t === 'image' || t === 'gifv' || e.image || e.thumbnail) kinds.add('images');
      if (t === 'video' || e.video) kinds.add('videos');
      if (e.url || t === 'link' || t === 'article' || t === 'rich') kinds.add('links');
    }
    for (const st of m.sticker_items || []) { void st; kinds.add('images'); }
    const content = m.content || '';
    if (URL_RE.test(content)) {
      kinds.add('links');
      if (GIF_HOST_RE.test(content)) kinds.add('images');
    }
    return kinds;
  }

  function authorPasses(m, c) {
    const a = m.author || {};
    if (c.botMode === 'bots' && !a.bot) return false;
    if (c.botMode === 'humans' && a.bot) return false;
    if (c.authorFilterActive) {
      const idHit = a.id && c.authorIds.has(a.id);
      const nameHit =
        (a.username && c.authorNames.has(a.username.toLowerCase())) ||
        (a.global_name && c.authorNames.has(a.global_name.toLowerCase())) ||
        (m.member?.nick && c.authorNames.has(m.member.nick.toLowerCase())) ||
        (a.discriminator && a.discriminator !== '0' && c.authorNames.has(`${a.username}#${a.discriminator}`.toLowerCase()));
      if (!idHit && !nameHit) return false;
    }
    return true;
  }

  function rolePasses(m, c, ctx) {
    if (!c.roleFilterActive) return true;
    // Names may have resolved after compile (lookups loaded later) — resolve lazily once.
    if (c.roleNames.size && ctx?.roles && !c._rolesResolvedLate) {
      resolveRoleNames(c.roleIds, c.roleNames, ctx.roles);
      c._rolesResolvedLate = true;
    }
    const roles = m.member?.roles || ctx?.memberRoles?.get(m.author?.id) || null;
    if (!roles) return false; // unknown membership → cannot prove role → exclude
    return roles.some((r) => c.roleIds.has(r));
  }

  function keywordPasses(m, c) {
    if (!c.matcher) return true;
    const hit = c.matcher.test(m.content || '');
    return c.invert ? !hit : hit;
  }

  function mediaPasses(m, c) {
    if (!c.mediaOnly) return true;
    const kinds = mediaKinds(m);
    if (!kinds.size) return false;
    for (const k of kinds) if (c.media[k]) return true;
    return false;
  }

  /**
   * Evaluate one *raw Discord API* message against the compiled config.
   * Returns true only if all active conditions pass.
   */
  function matchesFilters(message, config, guildContext) {
    const c = config && config.raw ? config : compile(config, guildContext);
    if (!c.active) return true;
    // 1. Pinned
    if (c.pinnedOnly && !message.pinned) return false;
    // 2. Author / bot / role
    if (!authorPasses(message, c)) return false;
    if (!rolePasses(message, c, guildContext)) return false;
    // 3. Keyword / regex
    if (!keywordPasses(message, c)) return false;
    // 4. Media / attachments
    if (!mediaPasses(message, c)) return false;
    return true;
  }

  self.DCEFilterEngine = { DEFAULTS, compile, matchesFilters, validateRegex, isActive, describe, mediaKinds, splitList };
})();
