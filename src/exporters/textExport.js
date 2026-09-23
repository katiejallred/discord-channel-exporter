/**
 * textExport.js — minimal plain-text transcript.
 *
 * Exposed as `self.DCETextExport.generate({...}) → string`.
 *
 *   [2026-08-14 21:15:41] Dasha Wagner: This menu looks a bit confusing...
 *       continuation lines are indented
 *       ↳ https://cdn.discordapp.com/attachments/.../Screenshot.png
 *       ↳ jump: https://discord.com/channels/…/…/…
 *
 * Rich markup (bold/italic/underline/strike/spoiler/code fences/headers), HTML
 * tags and role/bot badges are stripped; mentions/emoji are resolved to plain
 * names. Messages are expected oldest → newest, normalized by content.js.
 */
(() => {
  if (self.DCETextExport) return;
  const U = self.DCEUtils;
  if (!U) throw new Error('DCEUtils (src/utils/helpers.js) must load before textExport.js');
  const { displayName, fmtDateISO, stickerUrl } = U;
  const INDENT = '    ';
  const fmtTs = (d) => U.fmtDateTime(d, true);

  /** Discord markdown → plain text. */
  function stripMarkup(text, ctx) {
    if (!text) return '';
    let t = String(text).replace(/\r\n?/g, '\n');
    // Tokens first
    t = t
      .replace(/<@!?(\d+)>/g, (_, id) => `@${ctx.users.has(id) ? displayName(ctx.users.get(id)) : `user:${id}`}`)
      .replace(/<@&(\d+)>/g, (_, id) => `@${ctx.roles.get(id)?.name || `role:${id}`}`)
      .replace(/<#(\d+)>/g, (_, id) => `#${ctx.channels.get(id)?.name || id}`)
      .replace(/<a?:(\w+):\d+>/g, ':$1:')
      .replace(/<t:(\d+)(?::[tTdDfFR])?>/g, (_, unix) => fmtTs(new Date(Number(unix) * 1000)));
    // Code fences → keep contents, drop fences (and language tag)
    t = t.replace(/```(?:[\w+#.-]*\n)?([\s\S]*?)```/g, '$1');
    t = t.replace(/`([^`\n]+)`/g, '$1');
    // Masked links → text (url)
    t = t.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '$1 ($2)');
    // Inline emphasis / spoilers / headers / subtext / quotes
    t = t
      .replace(/\|\|([\s\S]+?)\|\|/g, '$1')
      .replace(/\*\*\*([\s\S]+?)\*\*\*/g, '$1')
      .replace(/\*\*([\s\S]+?)\*\*/g, '$1')
      .replace(/__([\s\S]+?)__/g, '$1')
      .replace(/~~([\s\S]+?)~~/g, '$1')
      .replace(/(^|[^*\w])\*([^*\n]+?)\*(?!\*)/g, '$1$2')
      .replace(/(^|[^_\w])_([^_\n]+?)_(?![_\w])/g, '$1$2')
      .replace(/^#{1,3} +/gm, '')
      .replace(/^-# +/gm, '')
      .replace(/^>>> ?/gm, '')
      .replace(/^> ?/gm, '');
    // Any literal HTML tags
    t = t.replace(/<\/?[a-z][^>]*>/gi, '');
    // Collapse whitespace-only lines left behind by stripped fences/quotes
    t = t.replace(/[ \t]+$/gm, '').replace(/\n{2,}/g, '\n');
    return t.trim();
  }

  function renderMessage(m, ctx) {
    const ts = fmtTs(new Date(m.timestamp));
    const link = ctx.msgLink(m);
    if (m.system) return `[${ts}] * ${displayName(m.author)} ${m.system}${m.content ? ': ' + stripMarkup(m.content, ctx).replace(/\s+/g, ' ') : ''}`;
    const head = `[${ts}] ${displayName(m.author)}:`;
    const body = stripMarkup(m.content, ctx);
    const lines = [];
    if (m.reply_to) {
      const who = m.reply_author ? `@${displayName(m.reply_author)}` : 'message';
      let ex = stripMarkup(m.reply_content || '', ctx).replace(/\s+/g, ' ');
      if (ex.length > 80) ex = ex.slice(0, 77) + '...';
      lines.push(`${head} (replying to ${who}${ex ? `: "${ex}"` : ''})`);
      if (body) lines.push(...body.split('\n').map((l) => INDENT + l));
    } else if (body) {
      const bl = body.split('\n');
      lines.push(`${head} ${bl[0]}`);
      lines.push(...bl.slice(1).map((l) => INDENT + l));
    } else {
      lines.push(head);
    }
    for (const a of m.attachments || []) lines.push(`${INDENT}↳ ${a.url}`);
    for (const st of m.sticker_items || []) lines.push(`${INDENT}↳ [sticker: ${st.name}] ${stickerUrl(st)}`);
    for (const e of m.embeds || []) {
      const t = [e.title, e.description].filter(Boolean).map((s) => stripMarkup(s, ctx).replace(/\s+/g, ' ')).join(' — ');
      if (t || e.url) lines.push(`${INDENT}↳ [embed] ${t}${e.url ? ` ${e.url}` : ''}`.trimEnd());
    }
    if (link) lines.push(`${INDENT}↳ jump: ${link}`);
    return lines.join('\n');
  }

  function generate({ channelName, guildName, channelId, guildId, range, messages, lookups = {}, channelInfo = null }) {
    const ctx = {
      users: lookups.users || new Map(),
      roles: lookups.roles || new Map(),
      channels: lookups.channels || new Map(),
      msgLink: (m) => m.link || U.messageLink(guildId, m.thread?.id || channelId, m.id),
    };
    for (const m of messages) {
      if (m.author?.id && !ctx.users.has(m.author.id)) ctx.users.set(m.author.id, m.author);
      for (const u of m.mentions || []) if (u?.id && !ctx.users.has(u.id)) ctx.users.set(u.id, u);
    }
    const pad = fmtDateISO;
    const header = [
      `# ${guildName ? guildName + ' / ' : ''}${channelInfo?.label || '#' + (channelName || channelId)}`,
      `# ${range?.start ? pad(new Date(range.start)) : 'beginning'} to ${pad(new Date(range?.end || Date.now()))} — ${messages.length} messages — exported ${new Date().toISOString()}`,
      '',
    ];
    const lines = [];
    let lastThread = null;
    for (const m of messages) {
      const tid = m.thread?.id || null;
      if (tid !== lastThread) {
        if (m.thread) lines.push('', `=== Thread: ${m.thread.name} ===`);
        lastThread = tid;
      }
      lines.push(renderMessage(m, ctx));
    }
    return header.join('\n') + lines.join('\n').replace(/^\n/, '') + '\n';
  }

  self.DCETextExport = { generate, _internal: { stripMarkup, renderMessage } };
})();
