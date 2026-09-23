/**
 * markdownExport.js — LLM / documentation-friendly Markdown transcript.
 *
 * Exposed as `self.DCEMarkdownExport.generate({...}) → string`.
 *
 * ---
 * guild: "Server Name"
 * channel: "#channel-name"
 * date_range: "YYYY-MM-DD to YYYY-MM-DD"
 * total_messages: 1250
 * exported_at: "YYYY-MM-DDTHH:mm:ssZ"
 * ---
 *
 * ## YYYY-MM-DD                                (day divider)
 *
 * ### AuthorName *(YYYY-MM-DD HH:mm)* · [↗ jump](https://discord.com/channels/…)
 * > **Replying to @User:** excerpt…
 * message content (Discord markdown passed through, mentions resolved)
 * ![photo.png](https://…)  /  [📎 report.pdf](https://…)
 * > **Embed title**
 * > description
 * > | Field | Value |
 *
 * Messages are expected oldest → newest, normalized by content.js.
 */
(() => {
  if (self.DCEMarkdownExport) return;
  const U = self.DCEUtils;
  if (!U) throw new Error('DCEUtils (src/utils/helpers.js) must load before markdownExport.js');
  const { isImageAttachment: isImage, fmtDateISO: fmtDate, fmtDateTime, displayName, stickerUrl } = U;
  const yamlStr = (s) => JSON.stringify(String(s ?? ''));
  const mdEscapeCell = (s) => String(s ?? '').replace(/\|/g, '\\|').replace(/\r?\n/g, '<br>');
  const quote = (text) => String(text).replace(/\n{2,}/g, '\n').split('\n').map((l) => `> ${l}`.trimEnd()).join('\n');

  /** Resolve Discord-specific tokens to plain markdown; leave standard markdown alone. */
  function resolveTokens(text, ctx) {
    if (!text) return '';
    return String(text)
      .replace(/<@!?(\d+)>/g, (_, id) => `@${displayName(ctx.users.get(id)) === 'Unknown' ? `user:${id}` : displayName(ctx.users.get(id))}`)
      .replace(/<@&(\d+)>/g, (_, id) => `@${ctx.roles.get(id)?.name || `role:${id}`}`)
      .replace(/<#(\d+)>/g, (_, id) => `#${ctx.channels.get(id)?.name || id}`)
      .replace(/<a?:(\w+):\d+>/g, ':$1:')
      .replace(/<t:(\d+)(?::[tTdDfFR])?>/g, (_, unix) => fmtDateTime(new Date(Number(unix) * 1000)))
      .replace(/^(\s*)-# /gm, '$1') // "-# subtext" has no markdown equivalent
      .replace(/\|\|([\s\S]+?)\|\|/g, '||$1||');
  }

  function renderAttachments(m) {
    const lines = [];
    for (const a of m.attachments || []) {
      lines.push(isImage(a) ? `![${a.filename}](${a.url})` : `[📎 ${a.filename}](${a.url})`);
    }
    for (const st of m.sticker_items || []) {
      lines.push(`![Sticker: ${st.name}](${stickerUrl(st)})`);
    }
    return lines;
  }

  function renderEmbed(e, ctx) {
    const parts = [];
    const head = [];
    if (e.provider) head.push(`*${e.provider}*`);
    if (e.author?.name) head.push(e.author.url ? `**[${e.author.name}](${e.author.url})**` : `**${e.author.name}**`);
    if (head.length) parts.push(head.join(' · '));
    if (e.title) parts.push(e.url ? `**[${resolveTokens(e.title, ctx)}](${e.url})**` : `**${resolveTokens(e.title, ctx)}**`);
    else if (e.url) parts.push(`<${e.url}>`);
    if (e.description) parts.push(resolveTokens(e.description, ctx));
    if (e.fields?.length) {
      parts.push('| Field | Value |');
      parts.push('| --- | --- |');
      for (const f of e.fields) parts.push(`| **${mdEscapeCell(resolveTokens(f.name, ctx))}** | ${mdEscapeCell(resolveTokens(f.value, ctx))} |`);
    }
    if (e.image) parts.push(`![embed image](${e.image})`);
    if (e.thumbnail && !e.image) parts.push(`![thumbnail](${e.thumbnail})`);
    if (e.video) parts.push(`[▶ video](${e.video})`);
    if (e.footer) parts.push(`*${resolveTokens(e.footer, ctx)}*`);
    return quote(parts.join('\n'));
  }

  function renderReactions(m) {
    if (!m.reactions?.length) return '';
    const items = m.reactions.map((r) => `${r.emoji_id ? `:${r.emoji_name}:` : (r.emoji_name || r.emoji)} ${r.count}`);
    return `*Reactions: ${items.join(' · ')}*`;
  }

  function renderMessage(m, ctx, inThread = false) {
    const d = new Date(m.timestamp);
    const out = [];
    const link = ctx.msgLink(m);
    if (m.system) return `*→ ${displayName(m.author)} ${m.system}${m.content ? ': ' + resolveTokens(m.content, ctx) : ''} (${fmtDateTime(d)})*${link ? ` [↗](${link})` : ''}`;
    out.push(`${inThread ? '####' : '###'} ${displayName(m.author)}${m.author?.bot ? ' `BOT`' : ''} *(${fmtDateTime(d)})*${link ? ` · [↗ jump](${link})` : ''}`);
    if (m.reply_to) {
      const who = m.reply_author ? `@${displayName(m.reply_author)}` : 'message';
      let excerpt = resolveTokens(m.reply_content || '', ctx).replace(/\s+/g, ' ').trim();
      if (!excerpt) excerpt = m.reply_deleted ? '*(original message deleted)*' : '*(attachment)*';
      if (excerpt.length > 140) excerpt = excerpt.slice(0, 137) + '…';
      out.push(`> **Replying to ${who}:** ${excerpt}`);
    }
    const blocks = [];
    const content = resolveTokens(m.content, ctx);
    if (content) blocks.push(content + (m.edited_timestamp ? ' *(edited)*' : ''));
    const att = renderAttachments(m);
    if (att.length) blocks.push(att.join('\n'));
    for (const e of m.embeds || []) blocks.push(renderEmbed(e, ctx));
    const rx = renderReactions(m);
    if (rx) blocks.push(rx);
    // Blank line between header/reply and body, and between blocks.
    if (blocks.length) out.push(m.reply_to ? '' : null, ...blocks.flatMap((b, i) => (i ? ['', b] : [b])));
    return out.filter((l) => l !== null).join('\n');
  }

  function generate({ channelName, guildName, channelId, guildId, range, messages, lookups = {}, filters = null, channelInfo = null }) {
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
    const start = range?.start ? fmtDate(new Date(range.start)) : (messages.length ? fmtDate(new Date(messages[0].timestamp)) : 'beginning');
    const end = fmtDate(new Date(range?.end || Date.now()));

    const fm = [
      '---',
      `guild: ${yamlStr(guildName || (guildId === '@me' ? 'Direct Messages' : guildId || ''))}`,
      `channel: ${yamlStr('#' + (channelName || channelId || ''))}`,
      `channel_id: ${yamlStr(channelId || '')}`,
      `date_range: ${yamlStr(`${start} to ${end}`)}`,
      `total_messages: ${messages.length}`,
      `exported_at: ${yamlStr(new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'))}`,
    ];
    if (channelInfo?.kind) fm.push(`channel_type: ${yamlStr(channelInfo.kind)}`);
    const threadCount = new Set(messages.filter((m) => m.thread).map((m) => m.thread.id)).size;
    if (threadCount) fm.push(`threads: ${threadCount}`);
    if (filters?.length) fm.push(`filters: ${yamlStr(filters.join('; '))}`);
    fm.push('---', '');

    const body = [`# ${channelInfo?.label || '#' + (channelName || channelId)}${guildName ? ` — ${guildName}` : ''}`, ''];
    let lastDay = null, lastThread = null;
    for (const m of messages) {
      const tid = m.thread?.id || null;
      if (tid !== lastThread) {
        if (m.thread) body.push(`## 🧵 ${m.thread.name}`, '');
        lastThread = tid; lastDay = null;
      }
      const day = fmtDate(new Date(m.timestamp));
      if (day !== lastDay) { body.push(`${m.thread ? '###' : '##'} ${day}`, ''); lastDay = day; }
      body.push(renderMessage(m, ctx, Boolean(m.thread)), '');
    }
    return fm.join('\n') + body.join('\n').trimEnd() + '\n';
  }

  self.DCEMarkdownExport = { generate, _internal: { resolveTokens, renderEmbed, renderMessage } };
})();
