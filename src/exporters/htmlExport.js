/**
 * htmlExport.js — standalone Discord-style HTML transcript generator.
 *
 * Loaded as a content script (isolated world) before content.js and exposed on
 * `self.DCEHtmlExport`. Pure: it takes normalized messages + options and returns
 * a Blob. Builds output as chunked Blobs so 100k-message channels don't pin a
 * single giant string in memory, and yields to the event loop between chunks.
 *
 *   const blob = await DCEHtmlExport.generate({
 *     channelName, guildName, channelId, guildId, range: {start, end},
 *     messages,                 // oldest → newest, normalized by content.js
 *     lookups: { roles: Map, channels: Map, users: Map },
 *     options: { embedImages: bool, theme: 'dark'|'light', urlMap?: Map<url, localPath> },
 *     onProgress: ({ phase, done, total }) => {},
 *     fetchImpl: fetch,
 *   });
 */
(() => {
  if (self.DCEHtmlExport) return;
  const U = self.DCEUtils;
  if (!U) throw new Error('DCEUtils (src/utils/helpers.js) must load before htmlExport.js');

  const GROUP_WINDOW_MS = 7 * 60 * 1000;
  const CHUNK_MESSAGES = 250;
  const MEDIA_CONCURRENCY = 4;
  const MAX_EMBED_BYTES = 8 * 1024 * 1024; // skip embedding single files > 8 MB
  // Placeholder sentinel for stashed code blocks (NUL never appears in Discord text).
  const PH = String.fromCharCode(0);
  const PH_RE = new RegExp(PH + '(\\d+)' + PH, 'g');

  // ------------------------------------------------------------------ utils
  const { escapeHtml: esc, sleep, fmtBytes, pad2, sameDay, fmtClock, safeUrl, avatarUrl, customEmojiUrl, stickerUrl,
    isImageAttachment, isAudioAttachment, VOICE_MESSAGE_FLAG, CUSTOM_EMOJI_RE, messageLink } = U;
  const attr = esc;
  /** Timestamp element; a jump link to the message on Discord when available. */
  function timeEl(cls, inner, title, link) {
    return link
      ? `<a class="${cls}" href="${attr(link)}" target="_blank" rel="noopener noreferrer" title="${title} — open in Discord">${inner}</a>`
      : `<span class="${cls}" title="${title}">${inner}</span>`;
  }
  /** Escaped + scheme-checked value for href/src attributes. */
  const urlAttr = (u) => attr(safeUrl(u));
  function fmtTime(d) {
    return d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
  }
  function fmtFullDate(d) {
    return `${pad2(d.getMonth() + 1)}/${pad2(d.getDate())}/${d.getFullYear()}`;
  }
  function headerTimestamp(d, now = new Date()) {
    const y = new Date(now); y.setDate(now.getDate() - 1);
    if (sameDay(d, now)) return `Today at ${fmtTime(d)}`;
    if (sameDay(d, y)) return `Yesterday at ${fmtTime(d)}`;
    return `${fmtFullDate(d)} ${fmtTime(d)}`;
  }
  function dividerDate(d) {
    return d.toLocaleDateString(undefined, { year: 'numeric', month: 'long', day: 'numeric' });
  }

  const STICKER_FORMAT = { 1: 'png', 2: 'apng', 3: 'lottie', 4: 'gif' };

  function emojiImg(id, name, animated, jumbo, ctx) {
    const cls = `discord-emoji${animated ? ' discord-emoji-animated' : ''}${jumbo ? ' discord-emoji-jumbo' : ''}`;
    const url = ctx.resolveUrl(customEmojiUrl(id, animated));
    return `<img class="${cls}" src="${urlAttr(url)}" alt=":${attr(name)}:" title=":${attr(name)}:" loading="lazy" />`;
  }

  // Unicode emoji (incl. ZWJ sequences, skin tones, keycaps, flags) — used for jumbomoji detection.
  const UNICODE_EMOJI_SRC = String.raw`(?:\p{Regional_Indicator}{2}|(?:\p{Extended_Pictographic}|[0-9#*]\uFE0F?\u20E3)(?:\uFE0F|\uFE0E)?(?:\p{Emoji_Modifier})?(?:\u200D(?:\p{Extended_Pictographic})(?:\uFE0F)?(?:\p{Emoji_Modifier})?)*)`;
  const UNICODE_EMOJI_RE = new RegExp(UNICODE_EMOJI_SRC, 'gu');
  const EMOJI_ONLY_RE = new RegExp(String.raw`^(?:\s*(?:<a?:\w+:\d+>|${UNICODE_EMOJI_SRC})\s*){1,3}$`, 'u');

  /** Discord "jumbomoji": message is nothing but 1–3 emoji (custom or Unicode). */
  function isJumbo(content) {
    if (!content) return false;
    const t = content.trim();
    if (!t || t.length > 120) return false;
    if (!EMOJI_ONLY_RE.test(t)) return false;
    // Digits/#/* without the keycap combiner must not count as emoji.
    if (/^[0-9#*\s]+$/.test(t)) return false;
    return true;
  }

  const URL_IN_TEXT_RE = /https?:\/\/[^\s<>]+/i;
  /** Plain-text shadow of a message for the in-file search index. */
  function searchText(m, ctx) {
    const bits = [m.author?.global_name, m.author?.username, m.content];
    for (const a of m.attachments || []) bits.push(a.filename);
    for (const e of m.embeds || []) bits.push(e.title, e.description, e.author?.name, e.footer, ...(e.fields || []).flatMap((f) => [f.name, f.value]));
    for (const st of m.sticker_items || []) bits.push(st.name);
    if (m.thread?.name) bits.push(m.thread.name);
    let t = bits.filter(Boolean).join(' ');
    t = t.replace(/<@!?(\d+)>/g, (_, id) => '@' + ((ctx.users.get(id) || {}).global_name || (ctx.users.get(id) || {}).username || id))
         .replace(/<#(\d+)>/g, (_, id) => '#' + ((ctx.channels.get(id) || {}).name || id))
         .replace(/<@&(\d+)>/g, (_, id) => '@' + ((ctx.roles.get(id) || {}).name || id))
         .replace(/<a?:(\w+):\d+>/g, ':$1:');
    return t.replace(/\s+/g, ' ').trim().toLowerCase();
  }

  // --------------------------------------------------------------- markdown
  /**
   * Discord-flavoured markdown → safe HTML. Input is raw text; output is escaped.
   * Fenced + inline code are pulled out as placeholders first so their contents
   * are never touched by later passes; everything else is HTML-escaped before
   * any tags are introduced.
   */
  function renderMarkdown(src, ctx, { jumbo = false } = {}) {
    if (!src) return '';
    const ph = [];
    const stash = (html) => { ph.push(html); return `${PH}${ph.length - 1}${PH}`; };

    let text = src.replace(/\r\n?/g, '\n').split(PH).join('');

    // ``` fenced code blocks ```
    text = text.replace(/```(?:([\w+#.-]*)\n)?([\s\S]*?)```/g, (_, lang, code) => {
      const cls = lang ? ` class="lang-${attr(lang)}"` : '';
      return stash(`<pre class="codeblock"><code${cls}>${esc(code.replace(/\n$/, ''))}</code></pre>`);
    });
    // `inline code`
    text = text.replace(/(`+)([^`\n]|[^`\n][\s\S]*?[^`\n])\1(?!`)/g, (_, __, code) =>
      stash(`<code class="inline">${esc(code)}</code>`));

    // Escape everything else now.
    text = esc(text);

    // Mentions / channels / emoji / timestamps (work on escaped text: < is &lt;)
    text = text.replace(/&lt;@!?(\d+)&gt;/g, (_, id) => {
      const u = ctx.users.get(id);
      const name = u ? (u.global_name || u.username) : `user:${id}`;
      return `<span class="mention">@${esc(name)}</span>`;
    });
    text = text.replace(/&lt;@&amp;(\d+)&gt;/g, (_, id) => {
      const r = ctx.roles.get(id);
      const hex = r?.color ? r.color.toString(16).padStart(6, '0') : null;
      const style = hex ? ` style="color:#${hex};background:#${hex}1a"` : '';
      return `<span class="mention role"${style}>@${esc(r?.name || `role:${id}`)}</span>`;
    });
    text = text.replace(/&lt;#(\d+)&gt;/g, (_, id) => {
      const c = ctx.channels.get(id);
      return `<span class="mention channel">#${esc(c?.name || id)}</span>`;
    });
    text = text.replace(/&lt;(a?):(\w+):(\d+)&gt;/g, (_, a, name, id) => emojiImg(id, name, a === 'a', jumbo, ctx));
    if (jumbo) {
      text = text.replace(UNICODE_EMOJI_RE, (m) => `<span class="discord-emoji discord-emoji-jumbo unicode">${m}</span>`);
    }
    text = text.replace(/&lt;t:(\d+)(?::([tTdDfFR]))?&gt;/g, (_, unix, style) => {
      const d = new Date(Number(unix) * 1000);
      let out;
      switch (style) {
        case 't': out = fmtTime(d); break;
        case 'T': out = d.toLocaleTimeString(); break;
        case 'd': out = fmtFullDate(d); break;
        case 'D': out = dividerDate(d); break;
        case 'R': out = d.toLocaleString(); break;
        default: out = `${dividerDate(d)} ${fmtTime(d)}`;
      }
      return `<span class="timestamp-inline" title="${attr(d.toISOString())}">${esc(out)}</span>`;
    });
    text = text.replace(/@everyone|@here/g, (m) => `<span class="mention">${m}</span>`);

    // Block-level: blockquotes (>>> rest-of-message, > per line), headers, subtext
    const lines = text.split('\n');
    const out = [];
    let inMulti = false;
    let quoteBuf = null;
    const flushQuote = () => { if (quoteBuf !== null) { out.push(`<blockquote>${quoteBuf.join('<br>')}</blockquote>`); quoteBuf = null; } };
    for (const line of lines) {
      if (inMulti) { (quoteBuf ||= []).push(line); continue; }
      if (/^&gt;&gt;&gt; /.test(line)) { inMulti = true; (quoteBuf ||= []).push(line.slice(13)); continue; }
      if (/^&gt; /.test(line)) { (quoteBuf ||= []).push(line.slice(5)); continue; }
      flushQuote();
      const h = line.match(/^(#{1,3}) (.+)$/);
      if (h) { out.push(`<h${h[1].length} class="md-h">${h[2]}</h${h[1].length}>`); continue; }
      const sub = line.match(/^-# (.+)$/);
      if (sub) { out.push(`<span class="md-sub">${sub[1]}</span>`); continue; }
      out.push(line);
    }
    flushQuote();
    text = out.join('\n');

    // Inline: spoilers, bold, underline, italics, strikethrough
    text = text.replace(/\|\|([\s\S]+?)\|\|/g, '<span class="spoiler" tabindex="0">$1</span>');
    text = text.replace(/\*\*\*([\s\S]+?)\*\*\*/g, '<strong><em>$1</em></strong>');
    text = text.replace(/\*\*([\s\S]+?)\*\*/g, '<strong>$1</strong>');
    text = text.replace(/__([\s\S]+?)__/g, '<u>$1</u>');
    text = text.replace(/~~([\s\S]+?)~~/g, '<s>$1</s>');
    text = text.replace(/(^|[^*\w])\*([^*\n]+?)\*(?!\*)/g, '$1<em>$2</em>');
    text = text.replace(/(^|[^_\w])_([^_\n]+?)_(?![_\w])/g, '$1<em>$2</em>');

    // Links: masked [text](url) and bare URLs
    text = text.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>');
    text = text.replace(/(^|[^"'>=\]])(https?:\/\/[^\s<]+[^\s<.,;:!?)\]'"])/g, '$1<a href="$2" target="_blank" rel="noopener noreferrer">$2</a>');

    // Newlines → <br>
    text = text.replace(/\n/g, '<br>');

    // Restore placeholders
    text = text.replace(PH_RE, (_, i) => ph[Number(i)]);
    // A <pre> directly preceded/followed by <br> looks double-spaced; trim.
    text = text.replace(/<br>(<pre )/g, '$1').replace(/(<\/pre>)<br>/g, '$1');
    return text;
  }

  // ------------------------------------------------------------ media cache
  async function fetchAsDataUrl(url, fetchImpl) {
    const res = await fetchImpl(url, { mode: 'cors', credentials: 'omit' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const len = Number(res.headers.get('content-length') || 0);
    if (len > MAX_EMBED_BYTES) throw new Error('too large');
    const blob = await res.blob();
    if (blob.size > MAX_EMBED_BYTES) throw new Error('too large');
    return await new Promise((resolve, reject) => {
      const fr = new FileReader();
      fr.onload = () => resolve(fr.result);
      fr.onerror = () => reject(fr.error);
      fr.readAsDataURL(blob);
    });
  }

  /** Collect every URL we'd want to embed, fetch with bounded concurrency, return { map: Map(url → dataURL), failed }. */
  async function embedMedia(messages, fetchImpl, onProgress, isCancelled) {
    const urls = new Set();
    for (const m of messages) {
      urls.add(avatarUrl(m.author));
      for (const a of m.attachments || []) if (isImageAttachment(a)) urls.add(a.url);
      for (const r of m.reactions || []) if (r.emoji_id) urls.add(customEmojiUrl(r.emoji_id, r.animated));
      if (m.reply_author) urls.add(avatarUrl(m.reply_author));
      for (const x of (m.content || '').matchAll(CUSTOM_EMOJI_RE)) urls.add(customEmojiUrl(x[3], x[1] === 'a'));
      for (const st of m.sticker_items || []) urls.add(stickerUrl(st));
      for (const e of m.embeds || []) { if (e.image) urls.add(e.image); if (e.thumbnail) urls.add(e.thumbnail); }
    }
    const list = [...urls];
    const map = new Map();
    let done = 0, failed = 0;
    onProgress?.({ phase: 'media', done: 0, total: list.length, failed });
    let idx = 0;
    async function worker() {
      while (idx < list.length) {
        if (isCancelled?.()) return;
        const url = list[idx++];
        try { map.set(url, await fetchAsDataUrl(url, fetchImpl)); }
        catch (_) { failed++; }
        done++;
        if (done % 3 === 0 || done === list.length) onProgress?.({ phase: 'media', done, total: list.length, failed });
      }
    }
    await Promise.all(Array.from({ length: Math.min(MEDIA_CONCURRENCY, list.length) }, worker));
    return { map, failed };
  }

  // --------------------------------------------------------------- renderers
  function renderAudio(a, ctx, isVoice) {
    const src = safeUrl(ctx.resolveHref(a.url));
    const wave = a.waveform ? attr(String(a.waveform).replace(/[^A-Za-z0-9+/=]/g, '')) : '';
    const dur = a.duration_secs ? fmtClock(a.duration_secs) : '--:--';
    return `<div class="audio-pill${isVoice ? ' voice' : ''}" data-src="${attr(src)}" data-waveform="${wave}" data-duration="${a.duration_secs || ''}">
      <button class="audio-play" type="button" aria-label="Play" title="Play / Pause">&#9654;</button>
      <div class="audio-wave" role="slider" aria-label="Seek" tabindex="0"><canvas width="260" height="32"></canvas><div class="audio-cursor"></div></div>
      <span class="audio-time"><span class="cur">0:00</span> / <span class="dur">${dur}</span></span>
      <button class="audio-vol" type="button" aria-label="Mute" title="Mute / unmute">&#128266;</button>
      ${isVoice ? '' : `<a class="audio-name" href="${attr(src)}" target="_blank" rel="noopener noreferrer" download="${attr(a.filename)}" title="${attr(a.filename)}">${esc(a.filename)}</a>`}
      <audio preload="none" src="${attr(src)}"></audio>
    </div>`;
  }

  function renderAttachment(a, ctx, m) {
    if (isImageAttachment(a)) {
      const src = ctx.resolveUrl(a.url);
      const dims = a.width && a.height ? ` width="${a.width}" height="${a.height}"` : '';
      return `<a class="img-wrap lb" href="${urlAttr(ctx.resolveHref(a.url))}" data-name="${attr(a.filename)}" data-orig="${urlAttr(a.url)}" target="_blank" rel="noopener noreferrer"><img class="discord-attachment-image" src="${urlAttr(src)}" alt="${attr(a.filename)}"${dims} loading="lazy"></a>`;
    }
    if (isAudioAttachment(a)) {
      return renderAudio(a, ctx, Boolean(m && ((m.flags || 0) & VOICE_MESSAGE_FLAG)));
    }
    const ext = (a.filename || '').split('.').pop().toLowerCase();
    const kind = a.content_type?.startsWith('video/') ? 'video'
      : a.content_type?.startsWith('audio/') ? 'audio'
      : ['zip', 'rar', '7z', 'gz', 'tar'].includes(ext) ? 'archive'
      : ext === 'pdf' ? 'pdf' : 'file';
    return `<a class="file-card" href="${urlAttr(ctx.resolveHref(a.url))}" target="_blank" rel="noopener noreferrer" download="${attr(a.filename)}">
      <span class="file-icon ${kind}">${esc(kind.toUpperCase().slice(0, 5))}</span>
      <span class="file-meta"><span class="file-name">${esc(a.filename)}</span><span class="file-size">${esc(fmtBytes(a.size))}</span></span>
      <span class="file-dl" aria-hidden="true">&#x2913;</span></a>`;
  }

  function renderReactions(reactions, ctx) {
    if (!reactions?.length) return '';
    const pills = reactions.map((r) => {
      const em = r.emoji_id
        ? emojiImg(r.emoji_id, r.emoji_name || '', r.animated, false, ctx)
        : `<span class="uni">${esc(r.emoji_name || r.emoji || '')}</span>`;
      return `<span class="reaction">${em}<span class="count">${r.count}</span></span>`;
    });
    return `<div class="reactions">${pills.join('')}</div>`;
  }

  function renderStickers(stickers, ctx) {
    if (!stickers?.length) return '';
    const items = stickers.map((st) => {
      const fmt = STICKER_FORMAT[st.format_type] || 'png';
      const url = stickerUrl(st);
      const src = ctx.resolveUrl(url);
      // format_type 3 (Lottie) has no guaranteed raster on the CDN; we still try the
      // PNG frame and fall back to a labelled placeholder via onerror.
      return `<figure class="discord-sticker-wrap" data-format="${fmt}">
        <a class="lb sticker-lb" href="${urlAttr(url)}" data-name="${attr(st.name)}" data-orig="${urlAttr(url)}" target="_blank" rel="noopener noreferrer"><img class="discord-sticker" src="${urlAttr(src)}" alt="${attr(st.name)}" title="${attr(st.name)}" loading="lazy" onerror="this.parentNode.parentNode.classList.add('missing')" /></a>
        <figcaption class="discord-sticker-name">${esc(st.name)}${fmt === 'lottie' ? ' <span class="sticker-kind">(animated sticker)</span>' : ''}</figcaption>
      </figure>`;
    });
    return `<div class="discord-sticker-container">${items.join('')}</div>`;
  }

  function renderEmbeds(embeds, ctx) {
    if (!embeds?.length) return '';
    return embeds.map((e) => {
      const bar = e.color ? ` style="border-left-color:#${Number(e.color).toString(16).padStart(6, '0')}"` : '';
      const parts = [];
      if (e.provider) parts.push(`<div class="embed-provider">${esc(e.provider)}</div>`);
      if (e.author?.name) parts.push(`<div class="embed-author">${e.author.url ? `<a href="${urlAttr(e.author.url)}" target="_blank" rel="noopener noreferrer">${esc(e.author.name)}</a>` : esc(e.author.name)}</div>`);
      if (e.title) parts.push(`<div class="embed-title">${e.url ? `<a href="${urlAttr(e.url)}" target="_blank" rel="noopener noreferrer">${renderMarkdown(e.title, ctx)}</a>` : renderMarkdown(e.title, ctx)}</div>`);
      if (e.description) parts.push(`<div class="embed-desc">${renderMarkdown(e.description, ctx)}</div>`);
      if (e.fields?.length) {
        parts.push(`<div class="embed-fields">${e.fields.map((f) => `<div class="embed-field${f.inline ? ' inline' : ''}"><div class="embed-field-name">${renderMarkdown(f.name, ctx)}</div><div class="embed-field-value">${renderMarkdown(f.value, ctx)}</div></div>`).join('')}</div>`);
      }
      if (e.image) parts.push(`<a class="embed-image lb" href="${urlAttr(e.image)}" data-name="${attr(e.title || 'embed image')}" data-orig="${urlAttr(e.image)}" target="_blank" rel="noopener noreferrer"><img src="${urlAttr(ctx.resolveUrl(e.image))}" alt="" loading="lazy"></a>`);
      if (e.footer) parts.push(`<div class="embed-footer">${esc(e.footer)}</div>`);
      const thumb = e.thumbnail && !e.image ? `<a class="embed-thumb-wrap lb" href="${urlAttr(e.thumbnail)}" data-name="${attr(e.title || 'thumbnail')}" data-orig="${urlAttr(e.thumbnail)}" target="_blank" rel="noopener noreferrer"><img class="embed-thumb" src="${urlAttr(ctx.resolveUrl(e.thumbnail))}" alt="" loading="lazy"></a>` : '';
      return `<div class="embed"${bar}><div class="embed-body">${parts.join('')}</div>${thumb}</div>`;
    }).join('');
  }

  function renderReply(m, ctx) {
    if (!m.reply_to) return '';
    const ra = m.reply_author;
    const name = ra ? (ra.global_name || ra.username || 'Unknown') : 'Original message';
    const avatar = ra ? `<img class="reply-avatar" src="${urlAttr(ctx.resolveUrl(avatarUrl(ra)))}" alt="" loading="lazy">` : '';
    let preview = (m.reply_content || '').replace(/\s+/g, ' ').trim();
    if (!preview) preview = m.reply_deleted ? 'Original message was deleted' : 'Click to see attachment';
    if (preview.length > 120) preview = preview.slice(0, 117) + '…';
    return `<div class="reply"><span class="reply-spine"></span>${avatar}<span class="reply-author">${esc(name)}</span><a class="reply-preview" href="#msg-${attr(m.reply_to)}">${esc(preview)}</a></div>`;
  }

  function renderMessage(m, prev, ctx) {
    const d = new Date(m.timestamp);
    const prevD = prev ? new Date(prev.timestamp) : null;
    const continuation = prev && !prev.system && !m.reply_to && prev.author?.id === m.author?.id &&
      (d - prevD) < GROUP_WINDOW_MS && sameDay(d, prevD) && (m.thread?.id || null) === (prev.thread?.id || null);

    const parts = [];
    const name = m.author?.global_name || m.author?.username || 'Unknown';
    if (m.system) {
      // Join / boost / pin / call / thread-created… — one muted line, never grouped.
      const threadChangedS = (m.thread?.id || null) !== (prev?.thread?.id || null);
      if (m.thread && threadChangedS) parts.push(`<div class="thread-divider" id="thread-${attr(m.thread.id)}"><span class="thread-icon">&#x1F9F5;</span><span class="thread-name">${esc(m.thread.name)}</span></div>`);
      if (!prev || threadChangedS || !sameDay(d, prevD)) parts.push(`<div class="divider"><span>${esc(dividerDate(d))}</span></div>`);
      parts.push(`<div class="msg discord-message system" id="msg-${attr(m.id)}" data-text="${attr((name + ' ' + m.system).toLowerCase())}"><span class="sys-icon">&#8594;</span><div class="body"><span class="author">${esc(name)}</span> <span class="sys-text">${esc(m.system)}</span>${m.content ? ` <span class="sys-content">${renderMarkdown(m.content, ctx)}</span>` : ''}${timeEl('time', esc(headerTimestamp(d, ctx.now)), attr(d.toLocaleString()), ctx.msgLink(m))}</div></div>`);
      return parts.join('');
    }
    // Forum posts / threads: group under a thread header; restart day dividers + grouping.
    const threadChanged = (m.thread?.id || null) !== (prev?.thread?.id || null);
    if (m.thread && threadChanged) {
      parts.push(`<div class="thread-divider" id="thread-${attr(m.thread.id)}"><span class="thread-icon">&#x1F9F5;</span><span class="thread-name">${esc(m.thread.name)}</span></div>`);
    }
    if (!prev || threadChanged || !sameDay(d, prevD)) {
      parts.push(`<div class="divider"><span>${esc(dividerDate(d))}</span></div>`);
    }
    const hasLinks = URL_IN_TEXT_RE.test(m.content || '') || (m.embeds || []).some((e) => e.url);
    const hasImages = (m.attachments || []).some(isImageAttachment) || (m.embeds || []).some((e) => e.image || e.thumbnail) || (m.sticker_items || []).length > 0;
    const hasFiles = (m.attachments || []).some((a) => !isImageAttachment(a));
    const dataAttrs = ` data-text="${attr(searchText(m, ctx))}" data-author="${attr(name)}"${hasLinks ? ' data-links="1"' : ''}${hasImages ? ' data-images="1"' : ''}${hasFiles ? ' data-files="1"' : ''}`;
    const jumbo = isJumbo(m.content);
    const content = renderMarkdown(m.content, ctx, { jumbo });
    const stickers = renderStickers(m.sticker_items, ctx);
    const embeds = renderEmbeds(m.embeds, ctx);
    const edited = m.edited_timestamp ? ' <span class="edited">(edited)</span>' : '';
    const attachments = (m.attachments || []).length
      ? `<div class="attachments">${m.attachments.map((a) => renderAttachment(a, ctx, m)).join('')}</div>` : '';

    if (continuation) {
      parts.push(`<div class="msg discord-message cont" id="msg-${attr(m.id)}"${dataAttrs}>
        ${timeEl('hover-time', esc(fmtTime(d)), attr(d.toLocaleString()), ctx.msgLink(m))}
        <div class="body">${content ? `<div class="text${jumbo ? ' jumbo' : ''}">${content}${edited}</div>` : ''}${stickers}${attachments}${embeds}${renderReactions(m.reactions, ctx)}</div></div>`);
    } else {
      parts.push(`<div class="msg discord-message" id="msg-${attr(m.id)}"${dataAttrs}>
        ${renderReply(m, ctx)}
        <img class="avatar" src="${urlAttr(ctx.resolveUrl(avatarUrl(m.author)))}" alt="" loading="lazy">
        <div class="body">
          <div class="header"><span class="author">${esc(name)}</span>${m.author.bot ? '<span class="bot">&#x2713; APP</span>' : ''}${timeEl('time', esc(headerTimestamp(d, ctx.now)), attr(d.toLocaleString()), ctx.msgLink(m))}</div>
          ${content ? `<div class="text${jumbo ? ' jumbo' : ''}">${content}${edited}</div>` : ''}${stickers}${attachments}${embeds}${renderReactions(m.reactions, ctx)}
        </div></div>`);
    }
    return parts.join('');
  }

  // -------------------------------------------------------------- template
  const CSS = `
:root{--font:"gg sans","Whitney","Noto Sans","Helvetica Neue",Helvetica,Arial,sans-serif;--mono:Consolas,"Andale Mono WT","Andale Mono","Lucida Console","Lucida Sans Typewriter","DejaVu Sans Mono","Bitstream Vera Sans Mono","Liberation Mono","Nimbus Mono L",Monaco,"Courier New",Courier,monospace}
[data-theme=dark]{--bg:#313338;--bg-2:#2b2d31;--bg-3:#1e1f22;--bg-4:#383a40;--text:#dbdee1;--text-muted:#949ba4;--text-header:#f2f3f5;--link:#00a8fc;--mention:rgba(88,101,242,.3);--mention-text:#c9cdfb;--mention-hover:#5865f2;--border:#3f4147;--hover:rgba(2,2,2,.06);--code-bg:#2b2d31;--code-border:#1e1f22;--blockquote:#4e5058;--spoiler:#1e1f22;--reaction:#2b2d31;--reaction-border:#2b2d31;--bot:#5865f2;--card:#2b2d31;--divider:#3f4147}
[data-theme=light]{--bg:#ffffff;--bg-2:#f2f3f5;--bg-3:#e3e5e8;--bg-4:#ebedef;--text:#313338;--text-muted:#5c5e66;--text-header:#060607;--link:#006ce7;--mention:rgba(88,101,242,.15);--mention-text:#505cdc;--mention-hover:#5865f2;--border:#e3e5e8;--hover:rgba(6,6,7,.02);--code-bg:#f2f3f5;--code-border:#e3e5e8;--blockquote:#c4c9ce;--spoiler:#e3e5e8;--reaction:#f2f3f5;--reaction-border:#e3e5e8;--bot:#5865f2;--card:#f2f3f5;--divider:#e3e5e8}
*{box-sizing:border-box}html,body{margin:0;padding:0}
body{background:var(--bg);color:var(--text);font-family:var(--font);font-size:16px;line-height:1.375;-webkit-font-smoothing:antialiased}
a{color:var(--link);text-decoration:none}a:hover{text-decoration:underline}
.topbar{position:sticky;top:0;z-index:5;background:var(--bg);border-bottom:1px solid var(--border);padding:12px 16px;display:flex;align-items:center;gap:10px;box-shadow:0 1px 0 rgba(0,0,0,.1)}
.topbar .hash{color:var(--text-muted);font-size:22px;font-weight:500}
.topbar h1{margin:0;font-size:16px;font-weight:600;color:var(--text-header)}
.topbar .meta{margin-left:auto;color:var(--text-muted);font-size:12px;text-align:right;line-height:1.3}
.info{margin:16px 16px 0;padding:16px;background:var(--bg-2);border-radius:8px;color:var(--text-muted);font-size:14px}
.info b{color:var(--text-header)}.info code{font-family:var(--mono);font-size:12px}
.log{padding:8px 0 40px}
.divider{display:flex;align-items:center;margin:24px 16px 8px;color:var(--text-muted);font-size:12px;font-weight:600;line-height:13px}
.divider::before,.divider::after{content:"";flex:1;height:1px;background:var(--divider)}
.divider span{padding:2px 4px}
.msg{position:relative;display:flex;padding:2px 48px 2px 72px;margin-top:17px;min-height:44px}
.msg:hover{background:var(--hover)}
.msg.cont{margin-top:0;min-height:22px;padding-top:1px;padding-bottom:1px}
.avatar{position:absolute;left:16px;top:2px;width:40px;height:40px;border-radius:50%;object-fit:cover;background:var(--bg-3)}
.body{min-width:0;flex:1}
.header{display:flex;align-items:baseline;gap:6px;line-height:1.375}
.author{color:var(--text-header);font-weight:500}
.bot{background:var(--bot);color:#fff;font-size:10px;font-weight:600;border-radius:3px;padding:1px 4px;line-height:15px;vertical-align:baseline;text-transform:uppercase}
.time,.hover-time,.edited{color:var(--text-muted);font-size:12px}
.time{margin-left:2px}
.hover-time{position:absolute;left:0;width:56px;text-align:right;top:3px;font-size:11px;opacity:0;padding-right:4px}
.msg.cont:hover .hover-time{opacity:1}
.text{white-space:pre-wrap;word-wrap:break-word;overflow-wrap:anywhere}
.edited{font-size:10px}
.text strong{font-weight:700}.text em{font-style:italic}.text u{text-decoration:underline}.text s{text-decoration:line-through}
.md-h{margin:16px 0 4px;color:var(--text-header);line-height:1.25}h1.md-h{font-size:1.5em}h2.md-h{font-size:1.25em}h3.md-h{font-size:1em}
.md-sub{font-size:13px;color:var(--text-muted)}
code.inline{font-family:var(--mono);font-size:85%;background:var(--code-bg);padding:.2em;border-radius:3px;white-space:pre-wrap}
pre.codeblock{font-family:var(--mono);font-size:14px;background:var(--code-bg);border:1px solid var(--code-border);border-radius:4px;padding:8px;margin:6px 0;white-space:pre-wrap;overflow-x:auto;max-width:90%}
pre.codeblock code{font-family:inherit}
blockquote{margin:2px 0;padding:0 8px 0 12px;border-left:4px solid var(--blockquote);border-radius:0;max-width:90%}
.spoiler{background:var(--spoiler);color:transparent;border-radius:3px;cursor:pointer;padding:0 2px;user-select:none}
.spoiler:not(.open) *{visibility:hidden}
.spoiler.open{background:rgba(128,128,128,.15);color:inherit;user-select:auto}
.mention{background:var(--mention);color:var(--mention-text);border-radius:3px;padding:0 2px;font-weight:500;cursor:pointer;white-space:nowrap}
.mention:hover{background:var(--mention-hover);color:#fff}
.discord-emoji{object-fit:contain;width:1.375rem;height:1.375rem;vertical-align:-0.2rem;display:inline-block}
.discord-emoji-jumbo{width:3rem;height:3rem;vertical-align:bottom}
span.discord-emoji.unicode{width:auto;height:auto;line-height:1}
span.discord-emoji-jumbo.unicode{font-size:3rem;line-height:1.125}
.text.jumbo{line-height:1.2}
.discord-sticker-container{display:flex;flex-wrap:wrap;gap:8px;margin-top:4px}
.discord-sticker-wrap{margin:0;display:flex;flex-direction:column;align-items:flex-start}
.discord-sticker{width:160px;height:160px;object-fit:contain;border-radius:4px;margin-top:4px}
.discord-sticker-name{font-size:12px;color:var(--text-muted);margin-top:2px;max-width:160px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.discord-sticker-wrap.missing .discord-sticker{display:none}
.discord-sticker-wrap.missing::before{content:"";width:160px;height:160px;border-radius:4px;margin-top:4px;background:var(--bg-2) center/48px no-repeat url("data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='%23949ba4'><path d='M12 2a10 10 0 1 0 10 10A10 10 0 0 0 12 2Zm-3.5 7a1.5 1.5 0 1 1-1.5 1.5A1.5 1.5 0 0 1 8.5 9Zm7 0a1.5 1.5 0 1 1-1.5 1.5A1.5 1.5 0 0 1 15.5 9ZM12 18a5.5 5.5 0 0 1-5-3.2h10A5.5 5.5 0 0 1 12 18Z'/></svg>")}
.sticker-kind{opacity:.7}
.timestamp-inline{background:var(--bg-4);border-radius:3px;padding:0 2px}
.attachments{display:flex;flex-wrap:wrap;gap:4px;margin-top:4px;max-width:550px}
.img-wrap{display:block;max-width:550px;max-height:350px;overflow:hidden;border-radius:8px}
.img-wrap img{display:block;max-width:100%;max-height:350px;width:auto;height:auto;object-fit:contain;border-radius:8px;background:var(--bg-3)}
.attachments:has(> .img-wrap:nth-child(2)) .img-wrap{flex:1 1 200px;max-width:272px;max-height:272px}
.attachments:has(> .img-wrap:nth-child(2)) .img-wrap img{height:272px;width:100%;object-fit:cover}
.file-card{display:flex;align-items:center;gap:8px;background:var(--card);border:1px solid var(--border);border-radius:8px;padding:10px;max-width:432px;width:100%;color:inherit}
.file-card:hover{text-decoration:none;border-color:var(--text-muted)}
.file-icon{flex:none;width:40px;height:40px;border-radius:6px;display:flex;align-items:center;justify-content:center;font-size:10px;font-weight:700;color:#fff;background:#5865f2}
.file-icon.pdf{background:#da373c}.file-icon.archive{background:#f0b232;color:#000}.file-icon.video{background:#23a559}.file-icon.audio{background:#eb459e}
.file-meta{display:flex;flex-direction:column;min-width:0}
.file-name{color:var(--link);font-weight:500;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.file-size{color:var(--text-muted);font-size:12px}
.file-dl{margin-left:auto;color:var(--text-muted);font-size:20px}
.reactions{display:flex;flex-wrap:wrap;gap:4px;margin-top:4px}
.reaction{display:inline-flex;align-items:center;gap:6px;background:var(--reaction);border:1px solid var(--reaction-border);border-radius:8px;padding:2px 6px;font-size:14px;line-height:20px}
.reaction .discord-emoji{width:1rem;height:1rem;vertical-align:-0.15rem}
.reaction .count{color:var(--text-muted);font-weight:500;font-size:14px;min-width:9px}
.reply{position:absolute;top:-16px;left:72px;right:48px;display:flex;align-items:center;gap:4px;font-size:14px;line-height:1.125rem;color:var(--text-muted);white-space:nowrap}
.msg:has(> .reply){margin-top:31px}
.reply-spine{position:absolute;left:-36px;top:50%;width:33px;height:12px;border-left:2px solid var(--blockquote);border-top:2px solid var(--blockquote);border-top-left-radius:6px;margin-top:-1px}
.reply-avatar{width:16px;height:16px;border-radius:50%;flex:none;margin-left:4px}
.reply-author{color:var(--text-header);font-weight:500;opacity:.64;flex:none}
.reply-preview{color:var(--text-muted);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0}
.reply-preview:hover{color:var(--text);text-decoration:none}
.msg.system{min-height:22px;margin-top:17px;padding-left:72px;color:var(--text-muted);font-size:15px;align-items:baseline}
.msg.system .sys-icon{position:absolute;left:30px;top:0;color:var(--text-muted);font-size:16px}
.msg.system .author{color:var(--text-header);font-weight:500}
.msg.system .time{margin-left:6px}
.thread-divider{display:flex;align-items:center;gap:8px;margin:32px 16px 0;padding:10px 12px;background:var(--bg-2);border:1px solid var(--border);border-radius:8px;font-weight:600;color:var(--text-header);font-size:15px;break-after:avoid}
.thread-divider .thread-icon{font-size:16px}
.footer{padding:24px 16px;text-align:center;color:var(--text-muted);font-size:12px;border-top:1px solid var(--border)}
@media (max-width:600px){.msg{padding-left:64px;padding-right:12px}.avatar{left:12px;width:36px;height:36px}.reply{left:64px}}
.embed{display:flex;gap:16px;max-width:520px;margin-top:4px;padding:8px 16px 8px 12px;background:var(--bg-2);border-left:4px solid var(--border);border-radius:4px;font-size:14px}
.embed-body{min-width:0;flex:1}
.embed-provider{font-size:12px;color:var(--text-muted)}
.embed-author{font-weight:600;font-size:14px;color:var(--text-header);margin-top:4px}
.embed-title{font-weight:600;color:var(--text-header);margin-top:4px}
.embed-desc{margin-top:4px;white-space:pre-wrap}
.embed-fields{display:flex;flex-wrap:wrap;gap:8px 12px;margin-top:8px}
.embed-field{flex:1 1 100%;min-width:0}.embed-field.inline{flex:1 1 calc(33% - 12px)}
.embed-field-name{font-weight:600;color:var(--text-header);font-size:13px}
.embed-field-value{font-size:13px;white-space:pre-wrap}
.embed-image{display:block;margin-top:8px;max-width:400px}.embed-image img{max-width:100%;border-radius:4px}
.embed-thumb{width:80px;height:80px;object-fit:cover;border-radius:4px;flex:none}
.embed-footer{font-size:12px;color:var(--text-muted);margin-top:8px}
/* ---------- Toolbar (search / filters / theme) ---------- */
:root{--bg-primary:var(--bg);--bg-secondary:var(--bg-2);--bg-tertiary:var(--bg-3);--text-normal:var(--text);--text-muted-c:var(--text-muted);--header-primary:var(--text-header);--channel-textarea:var(--bg-4);--brand:#5865f2;--highlight:#f0b232}
body.theme-light{--bg:#ffffff;--bg-2:#f2f3f5;--bg-3:#e3e5e8;--bg-4:#ebedef;--text:#313338;--text-muted:#5c5e66;--text-header:#060607;--link:#006ce7;--mention:rgba(88,101,242,.15);--mention-text:#505cdc;--border:#e3e5e8;--hover:rgba(6,6,7,.02);--code-bg:#f2f3f5;--code-border:#e3e5e8;--blockquote:#c4c9ce;--spoiler:#e3e5e8;--reaction:#f2f3f5;--reaction-border:#e3e5e8;--card:#f2f3f5;--divider:#e3e5e8}
body.theme-dark{--bg:#313338;--bg-2:#2b2d31;--bg-3:#1e1f22;--bg-4:#383a40;--text:#dbdee1;--text-muted:#949ba4;--text-header:#f2f3f5;--link:#00a8fc;--mention:rgba(88,101,242,.3);--mention-text:#c9cdfb;--border:#3f4147;--hover:rgba(2,2,2,.06);--code-bg:#2b2d31;--code-border:#1e1f22;--blockquote:#4e5058;--spoiler:#1e1f22;--reaction:#2b2d31;--reaction-border:#2b2d31;--card:#2b2d31;--divider:#3f4147}
.toolbar{position:sticky;top:49px;z-index:4;display:flex;flex-wrap:wrap;align-items:center;gap:8px;padding:8px 16px;background:var(--bg-2);border-bottom:1px solid var(--border)}
.toolbar .search-wrap{position:relative;flex:1 1 240px;min-width:180px}
.toolbar input[type=search]{width:100%;box-sizing:border-box;padding:7px 30px 7px 32px;border-radius:6px;border:1px solid var(--border);background:var(--channel-textarea);color:var(--text);font:inherit;font-size:14px;outline:none}
.toolbar input[type=search]:focus{border-color:var(--brand)}
.toolbar .search-icon{position:absolute;left:10px;top:50%;transform:translateY(-50%);color:var(--text-muted);font-size:14px;pointer-events:none}
.toolbar .count{font-size:12px;color:var(--text-muted);white-space:nowrap;font-variant-numeric:tabular-nums}
.toolbar .count b{color:var(--text-header)}
.pill{border:1px solid var(--border);background:var(--bg);color:var(--text-muted);border-radius:999px;padding:4px 10px;font:inherit;font-size:12px;cursor:pointer;white-space:nowrap}
.pill:hover{color:var(--text)}
.pill.on{background:var(--brand);border-color:var(--brand);color:#fff}
.pill.clear{display:none}
.toolbar.filtering .pill.clear{display:inline-block}
.pill.theme{margin-left:auto}
.search-highlight,mark.search-highlight{background:var(--highlight);color:#111;border-radius:2px;padding:0 1px}
.msg.search-hide,.divider.search-hide,.thread-divider.search-hide{display:none}
.msg.search-context{opacity:.55}
.msg.search-context:hover{opacity:1}
.toolbar .shortcut{font-size:11px;color:var(--text-muted);opacity:.7}
/* ---------- Lightbox ---------- */
.lb{cursor:zoom-in}
.lightbox{position:fixed;inset:0;z-index:50;display:none;background:rgba(0,0,0,.88);flex-direction:column;user-select:none}
.lightbox.open{display:flex}
.lightbox .lb-top{display:flex;align-items:center;gap:12px;padding:10px 16px;color:#dbdee1;font-size:13px;background:rgba(0,0,0,.35)}
.lightbox .lb-name{font-weight:600;color:#fff;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:50vw}
.lightbox .lb-dims{color:#b5bac1;font-variant-numeric:tabular-nums}
.lightbox .lb-open{color:#00a8fc;margin-left:auto}
.lightbox .lb-close{background:none;border:none;color:#fff;font-size:22px;cursor:pointer;line-height:1;padding:0 4px}
.lightbox .lb-stage{flex:1;display:flex;align-items:center;justify-content:center;position:relative;min-height:0}
.lightbox .lb-stage img{max-width:92vw;max-height:calc(100vh - 90px);object-fit:contain;border-radius:4px;box-shadow:0 8px 32px rgba(0,0,0,.6)}
.lightbox .lb-nav{position:absolute;top:50%;transform:translateY(-50%);width:44px;height:72px;border:none;border-radius:6px;background:rgba(255,255,255,.08);color:#fff;font-size:28px;cursor:pointer}
.lightbox .lb-nav:hover{background:rgba(255,255,255,.18)}
.lightbox .lb-prev{left:12px}.lightbox .lb-next{right:12px}
.lightbox .lb-nav[disabled]{opacity:.25;cursor:default}
.lightbox .lb-counter{position:absolute;bottom:12px;left:50%;transform:translateX(-50%);color:#b5bac1;font-size:12px}
/* ---------- Audio / voice pill ---------- */
.audio-pill{display:flex;align-items:center;gap:8px;max-width:400px;width:100%;padding:8px 10px;border-radius:24px;background:var(--card);border:1px solid var(--border);margin-top:4px}
.audio-pill.voice{background:var(--brand);border-color:var(--brand);color:#fff}
.audio-pill button{border:none;background:var(--bg-4);color:var(--text-header);width:28px;height:28px;border-radius:50%;cursor:pointer;font-size:12px;display:flex;align-items:center;justify-content:center;flex:none}
.audio-pill.voice button{background:rgba(255,255,255,.2);color:#fff}
.audio-pill .audio-wave{position:relative;flex:1;height:32px;min-width:80px;cursor:pointer}
.audio-pill canvas{width:100%;height:32px;display:block}
.audio-pill .audio-cursor{position:absolute;top:0;bottom:0;left:0;width:2px;background:var(--text-header);opacity:0;pointer-events:none}
.audio-pill.voice .audio-cursor{background:#fff}
.audio-pill .audio-time{font-size:12px;color:var(--text-muted);font-variant-numeric:tabular-nums;white-space:nowrap}
.audio-pill.voice .audio-time{color:rgba(255,255,255,.85)}
.audio-pill .audio-name{font-size:12px;color:var(--link);max-width:120px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.audio-pill.playing .audio-cursor{opacity:1}
/* ---------- Print / PDF ---------- */
@page{margin:1.5cm;size:auto}
@media print{
  html,body,[data-theme=dark],[data-theme=light]{background:#ffffff !important;color:#111111 !important}
  :root,[data-theme=dark],[data-theme=light]{--bg:#ffffff;--bg-2:#f4f4f5;--bg-3:#ededee;--bg-4:#ededee;--text:#111111;--text-muted:#555555;--text-header:#000000;--link:#0b57d0;--mention:#e8ebff;--mention-text:#2b3a9e;--border:#d9d9de;--hover:transparent;--code-bg:#f4f4f5;--code-border:#d9d9de;--blockquote:#bdbdc4;--spoiler:#eeeeee;--reaction:#f4f4f5;--reaction-border:#d9d9de;--card:#f4f4f5;--divider:#d9d9de}
  body{font-size:11pt;line-height:1.35;-webkit-print-color-adjust:exact;print-color-adjust:exact}
  .topbar{position:static;box-shadow:none;border-bottom:1px solid #d9d9de;padding:0 0 8pt}
  .topbar h1{font-size:16pt}
  .info{margin:8pt 0;padding:8pt;border:1px solid #d9d9de;background:#fafafa}
  .log{padding:0}
  .msg,.discord-message{break-inside:avoid;page-break-inside:avoid;padding-left:56pt;padding-right:0;margin-top:10pt}
  .msg.cont{margin-top:0}
  .msg:hover{background:none}
  .avatar{left:0;width:32pt;height:32pt;top:0}
  .hover-time{opacity:1;left:-56pt;width:52pt;color:#777}
  .divider{break-after:avoid;page-break-after:avoid;margin:14pt 0 4pt;color:#333}
  .divider::before,.divider::after{background:#d9d9de}
  .reply{position:static;margin:0 0 2pt;white-space:normal}
  .reply-spine{display:none}
  .msg:has(> .reply){margin-top:10pt}
  .embed,pre.codeblock,blockquote,.img-wrap,.img-wrap img,.file-card,.attachments,.discord-sticker-container,.reactions{break-inside:avoid;page-break-inside:avoid}
  pre.codeblock{border:1px solid #d9d9de;max-width:100%;font-size:9pt;white-space:pre-wrap}
  .img-wrap,.img-wrap img{max-height:260pt}
  .attachments:has(> .img-wrap:nth-child(2)) .img-wrap img{height:auto;max-height:180pt;object-fit:contain}
  .spoiler,.spoiler:not(.open) *{color:inherit !important;visibility:visible !important;background:#eeeeee}
  .mention{background:#eeeeee;color:#111}
  .bot{background:#555;color:#fff;-webkit-print-color-adjust:exact;print-color-adjust:exact}
  a,a:visited{color:#0b57d0;text-decoration:underline}
  /* URL footprint for links whose text isn't the URL itself; images & anchors-to-self excluded */
  .text a[href^="http"]:not([href*="cdn.discordapp.com"])::after,.file-card::after,.embed-title a::after{content:" (" attr(href) ")";font-size:8pt;color:#555;word-break:break-all;text-decoration:none}
  .file-card{border:1px solid #d9d9de;display:block}
  .file-card::after{display:block;margin-top:2pt}
  .file-dl{display:none}
  .footer{border-top:1px solid #d9d9de;color:#555;margin-top:12pt}
  .print-toolbar,.toolbar,.lightbox,.audio-pill button,.audio-pill .audio-wave{display:none !important}
  .audio-pill{border:1px solid #d9d9de}
}
`.trim();

  const SCRIPT = `(function(){
'use strict';
var $=function(s,r){return (r||document).querySelector(s)};
var $$=function(s,r){return Array.prototype.slice.call((r||document).querySelectorAll(s))};
/* ---------- spoilers ---------- */
document.addEventListener('click',function(e){var sp=e.target.closest('.spoiler');if(sp&&!sp.classList.contains('open')){sp.classList.add('open');e.preventDefault();}});
/* ---------- theme ---------- */
var themeBtn=$('#themeToggle');
function applyTheme(t){document.body.classList.toggle('theme-light',t==='light');document.body.classList.toggle('theme-dark',t==='dark');document.documentElement.setAttribute('data-theme',t);if(themeBtn)themeBtn.textContent=t==='light'?'🌙 Dark':'☀️ Light';try{localStorage.setItem('dce-theme',t)}catch(_){}}
var initTheme=document.documentElement.getAttribute('data-theme')||'dark';try{initTheme=localStorage.getItem('dce-theme')||initTheme}catch(_){}
applyTheme(initTheme);
if(themeBtn)themeBtn.addEventListener('click',function(){applyTheme(document.body.classList.contains('theme-light')?'dark':'light')});
/* ---------- search & filters ---------- */
var input=$('#searchInput'),countEl=$('#matchCount'),toolbar=$('#toolbar'),clearBtn=$('#clearFilter');
var pills=$$('.pill[data-filter]');var active={};
var log=$('main.log');var msgs=log?$$('.msg',log):[];var total=msgs.length;
var escRe=function(s){return s.replace(/[.*+?^\${}()|[\\]\\\\]/g,'\\\\$&')};
function unhighlight(root){$$('mark.search-highlight',root).forEach(function(m){var p=m.parentNode;p.replaceChild(document.createTextNode(m.textContent),m);p.normalize();});}
function highlight(root,re){var walker=document.createTreeWalker(root,NodeFilter.SHOW_TEXT,{acceptNode:function(n){if(!n.nodeValue.trim())return NodeFilter.FILTER_REJECT;var p=n.parentNode;if(p.closest('pre')&&false)return NodeFilter.FILTER_REJECT;if(p.tagName==='MARK')return NodeFilter.FILTER_REJECT;return NodeFilter.FILTER_ACCEPT}});var nodes=[];while(walker.nextNode())nodes.push(walker.currentNode);nodes.forEach(function(n){var txt=n.nodeValue;re.lastIndex=0;if(!re.test(txt))return;re.lastIndex=0;var frag=document.createDocumentFragment();var last=0,m;while((m=re.exec(txt))){if(m.index>last)frag.appendChild(document.createTextNode(txt.slice(last,m.index)));var mk=document.createElement('mark');mk.className='search-highlight';mk.textContent=m[0];frag.appendChild(mk);last=m.index+m[0].length;if(!m[0].length)re.lastIndex++;}if(last<txt.length)frag.appendChild(document.createTextNode(txt.slice(last)));n.parentNode.replaceChild(frag,n);});}
var lastQ='';
function apply(){
  var q=(input?input.value:'').trim().toLowerCase();
  var words=q?q.split(/\\s+/).filter(Boolean):[];
  var anyFilter=words.length||active.links||active.images||active.files;
  if(toolbar)toolbar.classList.toggle('filtering',!!anyFilter);
  var shown=0;var visible=[];
  msgs.forEach(function(el){
    el.classList.remove('search-context');
    if(lastQ)unhighlight(el);
    var ok=true;
    if(words.length){var t=el.getAttribute('data-text')||'';for(var i=0;i<words.length;i++){if(t.indexOf(words[i])===-1){ok=false;break;}}}
    if(ok&&active.links&&!el.hasAttribute('data-links'))ok=false;
    if(ok&&active.images&&!el.hasAttribute('data-images'))ok=false;
    if(ok&&active.files&&!el.hasAttribute('data-files'))ok=false;
    el.classList.toggle('search-hide',!ok);
    if(ok){shown++;visible.push(el);}
  });
  /* reveal group heads for matched continuation messages (context) */
  if(anyFilter){visible.forEach(function(el){if(!el.classList.contains('cont'))return;var p=el.previousElementSibling;while(p&&p.classList.contains('msg')&&p.classList.contains('cont')){if(!p.classList.contains('search-hide'))return;p=p.previousElementSibling;}if(p&&p.classList.contains('msg')&&p.classList.contains('search-hide')){p.classList.remove('search-hide');p.classList.add('search-context');}});}
  /* dividers & thread headers: show only if something under them is visible */
  if(log){var kids=Array.prototype.slice.call(log.children);var curDay=null,curThread=null,dayHas=false,threadHas=false;
    function flushDay(){if(curDay)curDay.classList.toggle('search-hide',anyFilter&&!dayHas);}
    function flushThread(){if(curThread)curThread.classList.toggle('search-hide',anyFilter&&!threadHas);}
    kids.forEach(function(k){
      if(k.classList.contains('thread-divider')){flushDay();flushThread();curThread=k;threadHas=false;curDay=null;dayHas=false;return;}
      if(k.classList.contains('divider')){flushDay();curDay=k;dayHas=false;return;}
      if(k.classList.contains('msg')&&!k.classList.contains('search-hide')){dayHas=true;threadHas=true;}
    });flushDay();flushThread();}
  if(words.length){var re=new RegExp(words.map(escRe).join('|'),'gi');visible.forEach(function(el){highlight(el,re)});}
  lastQ=q;
  if(countEl)countEl.innerHTML=anyFilter?'Showing <b>'+shown.toLocaleString()+'</b> / '+total.toLocaleString()+' messages':'<b>'+total.toLocaleString()+'</b> messages';
}
var debounce;if(input){input.addEventListener('input',function(){clearTimeout(debounce);debounce=setTimeout(apply,120)});input.addEventListener('keydown',function(e){if(e.key==='Escape'){input.value='';apply();input.blur();}});}
pills.forEach(function(p){p.addEventListener('click',function(){var k=p.getAttribute('data-filter');active[k]=!active[k];p.classList.toggle('on',!!active[k]);apply();})});
if(clearBtn)clearBtn.addEventListener('click',function(){if(input)input.value='';active={};pills.forEach(function(p){p.classList.remove('on')});apply();});
document.addEventListener('keydown',function(e){if((e.ctrlKey||e.metaKey)&&e.key==='f'&&input&&!e.shiftKey){e.preventDefault();input.focus();input.select();}if(e.key==='/'&&input&&document.activeElement!==input&&!/INPUT|TEXTAREA/.test(document.activeElement.tagName)){e.preventDefault();input.focus();}});
apply();
/* ---------- lightbox ---------- */
var lbEl=$('#lightbox');
if(lbEl){var lbImg=$('.lb-img',lbEl),lbName=$('.lb-name',lbEl),lbDims=$('.lb-dims',lbEl),lbOpen=$('.lb-open',lbEl),lbPrev=$('.lb-prev',lbEl),lbNext=$('.lb-next',lbEl),lbCounter=$('.lb-counter',lbEl);
  var items=[],idx=-1;
  function collect(){items=$$('.lb').filter(function(a){return !a.closest('.search-hide')&&!a.closest('.missing')&&a.querySelector('img')});}
  function show(i){if(i<0||i>=items.length)return;idx=i;var a=items[i],img=a.querySelector('img');lbImg.src=img.currentSrc||img.src;lbImg.alt=a.getAttribute('data-name')||'';lbName.textContent=a.getAttribute('data-name')||img.alt||'image';lbDims.textContent='';var orig=a.getAttribute('data-orig')||a.href||'#';lbOpen.href=/^(https?:|assets\\/|data:image\\/)/i.test(orig)?orig:'#';lbCounter.textContent=(i+1)+' / '+items.length;lbPrev.disabled=i===0;lbNext.disabled=i===items.length-1;var set=function(){lbDims.textContent=lbImg.naturalWidth?lbImg.naturalWidth+' × '+lbImg.naturalHeight:'';};if(lbImg.complete&&lbImg.naturalWidth)set();else lbImg.onload=set;}
  function open(i){collect();lbEl.classList.add('open');document.body.style.overflow='hidden';show(i);}
  function close(){lbEl.classList.remove('open');document.body.style.overflow='';lbImg.src='';}
  document.addEventListener('click',function(e){var a=e.target.closest('.lb');if(!a||!a.querySelector('img'))return;if(e.metaKey||e.ctrlKey)return;e.preventDefault();collect();open(items.indexOf(a));});
  lbPrev.addEventListener('click',function(){show(idx-1)});lbNext.addEventListener('click',function(){show(idx+1)});
  $('.lb-close',lbEl).addEventListener('click',close);
  lbEl.addEventListener('click',function(e){if(e.target===lbEl||e.target.classList.contains('lb-stage'))close();});
  document.addEventListener('keydown',function(e){if(!lbEl.classList.contains('open'))return;if(e.key==='Escape')close();else if(e.key==='ArrowLeft')show(idx-1);else if(e.key==='ArrowRight')show(idx+1);});}
/* ---------- audio / voice player ---------- */
function fmtT(s){s=Math.max(0,Math.round(s||0));return Math.floor(s/60)+':'+String(s%60).padStart(2,'0');}
function decodeWave(b64){try{var bin=atob(b64);var out=new Array(bin.length),mx=0;for(var i=0;i<bin.length;i++){out[i]=bin.charCodeAt(i)/255;if(out[i]>mx)mx=out[i];}if(mx>0)for(var j=0;j<out.length;j++)out[j]=0.12+0.88*(out[j]/mx);return out;}catch(_){return null;}}
function synthWave(n){var out=[];for(var i=0;i<n;i++){out.push(0.35+0.55*Math.abs(Math.sin(i*0.55)*Math.cos(i*0.21)));}return out;}
function resample(arr,n){if(arr.length===n)return arr;var out=[];for(var i=0;i<n;i++){var a=Math.floor(i*arr.length/n),b=Math.max(a+1,Math.floor((i+1)*arr.length/n));var m=0;for(var j=a;j<b&&j<arr.length;j++)m=Math.max(m,arr[j]);out.push(m);}return out;}
$$('.audio-pill').forEach(function(pill){
  var audio=$('audio',pill),play=$('.audio-play',pill),vol=$('.audio-vol',pill),cur=$('.cur',pill),dur=$('.dur',pill),waveEl=$('.audio-wave',pill),canvas=$('canvas',pill),cursor=$('.audio-cursor',pill);
  var voice=pill.classList.contains('voice');var bars=null;var progress=0;var declared=parseFloat(pill.getAttribute('data-duration'))||0;
  function draw(){if(!canvas)return;var ctx=canvas.getContext('2d');var W=canvas.width=canvas.clientWidth*(window.devicePixelRatio||1)||260,H=canvas.height=32*(window.devicePixelRatio||1);var n=Math.max(24,Math.floor(W/(4*(window.devicePixelRatio||1))));if(!bars){var w=decodeWave(pill.getAttribute('data-waveform')||'');bars=resample(w&&w.length?w:synthWave(n),n);}else if(bars.length!==n){bars=resample(bars,n);}
    ctx.clearRect(0,0,W,H);var bw=W/n;var played=Math.floor(progress*n);for(var i=0;i<n;i++){var h=Math.max(2,bars[i]*H);var x=i*bw+bw*0.15,y=(H-h)/2;ctx.fillStyle=i<played?(voice?'#ffffff':getComputedStyle(pill).getPropertyValue('--brand')||'#5865f2'):(voice?'rgba(255,255,255,.45)':'rgba(148,155,164,.55)');ctx.beginPath();ctx.roundRect?ctx.roundRect(x,y,bw*0.7,h,2):ctx.rect(x,y,bw*0.7,h);ctx.fill();}
    if(cursor)cursor.style.left=(progress*100)+'%';}
  function dur2(){return (isFinite(audio.duration)&&audio.duration)||declared||0;}
  function update(){var d=dur2();progress=d?Math.min(1,audio.currentTime/d):0;cur.textContent=fmtT(audio.currentTime);if(d)dur.textContent=fmtT(d);draw();}
  play.addEventListener('click',function(){if(audio.paused){$$('.audio-pill audio').forEach(function(o){if(o!==audio)o.pause()});audio.play().catch(function(){});}else audio.pause();});
  audio.addEventListener('play',function(){play.innerHTML='&#10074;&#10074;';pill.classList.add('playing');});
  audio.addEventListener('pause',function(){play.innerHTML='&#9654;';pill.classList.remove('playing');});
  audio.addEventListener('ended',function(){progress=0;update();});
  audio.addEventListener('timeupdate',update);audio.addEventListener('loadedmetadata',update);audio.addEventListener('durationchange',update);
  vol.addEventListener('click',function(){audio.muted=!audio.muted;vol.innerHTML=audio.muted?'&#128263;':'&#128266;';});
  function seekAt(clientX){var r=waveEl.getBoundingClientRect();var f=Math.min(1,Math.max(0,(clientX-r.left)/r.width));var d=dur2();if(d){audio.currentTime=f*d;}progress=f;draw();}
  var dragging=false;waveEl.addEventListener('mousedown',function(e){dragging=true;seekAt(e.clientX);e.preventDefault();});window.addEventListener('mousemove',function(e){if(dragging)seekAt(e.clientX)});window.addEventListener('mouseup',function(){dragging=false});
  waveEl.addEventListener('touchstart',function(e){seekAt(e.touches[0].clientX)},{passive:true});waveEl.addEventListener('touchmove',function(e){seekAt(e.touches[0].clientX)},{passive:true});
  waveEl.addEventListener('keydown',function(e){var d=dur2();if(!d)return;if(e.key==='ArrowLeft'){audio.currentTime=Math.max(0,audio.currentTime-5);}else if(e.key==='ArrowRight'){audio.currentTime=Math.min(d,audio.currentTime+5);}else if(e.key===' '){e.preventDefault();play.click();}});
  if(declared)dur.textContent=fmtT(declared);
  draw();window.addEventListener('resize',draw);
});
})();`;

  function head(ctx) {
    const title = `#${ctx.channelName || ctx.channelId}${ctx.guildName ? ` — ${ctx.guildName}` : ''}`;
    const range = `${ctx.range?.start ? fmtFullDate(new Date(ctx.range.start)) : 'beginning'} → ${fmtFullDate(new Date(ctx.range?.end || Date.now()))}`;
    return `<!DOCTYPE html>
<html lang="en" data-theme="${attr(ctx.theme)}"${ctx.forPrint ? ' data-print="1"' : ''}>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)} — Discord transcript</title>
<meta name="generator" content="Discord Channel Exporter">
<style>${CSS}</style>
</head>
<body class="theme-${attr(ctx.theme)}">
<header class="topbar"><span class="hash">#</span><h1>${esc(ctx.channelName || ctx.channelId)}</h1><div class="meta">${ctx.guildName ? esc(ctx.guildName) + '<br>' : ''}${esc(range)}</div></header>
${ctx.forPrint ? '' : `<div class="toolbar" id="toolbar">
  <div class="search-wrap"><span class="search-icon">&#128269;</span><input type="search" id="searchInput" placeholder="Search messages, authors, files…  ( / )" autocomplete="off" spellcheck="false"></div>
  <span class="count" id="matchCount"><b>${ctx.messageCount.toLocaleString()}</b> messages</span>
  <button class="pill" data-filter="links" type="button">&#128279; Has Links</button>
  <button class="pill" data-filter="images" type="button">&#128444;&#65039; Has Images</button>
  <button class="pill" data-filter="files" type="button">&#128206; Has Files</button>
  <button class="pill clear" id="clearFilter" type="button">&#10005; Clear Filter</button>
  <button class="pill theme" id="themeToggle" type="button" title="Toggle dark / light theme">${ctx.theme === 'light' ? '&#127769; Dark' : '&#9728;&#65039; Light'}</button>
</div>`}
<section class="info"><b>${ctx.messageCount.toLocaleString()}</b> messages${ctx.guildName ? ` in <b>${esc(ctx.guildName)}</b>` : ''} · ${ctx.channelInfo?.isForum ? 'forum' : ctx.channelInfo?.isDM ? 'DM' : ctx.channelInfo?.isVoice ? 'voice chat' : 'channel'} <b>${esc(ctx.channelInfo?.label || '#' + (ctx.channelName || ctx.channelId))}</b>${ctx.threadCount ? ` · ${ctx.threadCount} posts/threads` : ''} (<code>${esc(ctx.channelId)}</code>) · ${esc(range)} · exported ${esc(new Date().toLocaleString())}${ctx.embedImages ? ' · images embedded' : ' · images linked'}</section>
<main class="log">
`;
  }
  function foot(ctx) {
    return `</main>
${ctx.forPrint ? '' : `<div class="lightbox" id="lightbox" role="dialog" aria-modal="true" aria-label="Image viewer">
  <div class="lb-top"><span class="lb-name"></span><span class="lb-dims"></span><a class="lb-open" href="#" target="_blank" rel="noopener noreferrer">Open Original &#8599;</a><button class="lb-close" type="button" aria-label="Close">&times;</button></div>
  <div class="lb-stage"><button class="lb-nav lb-prev" type="button" aria-label="Previous">&#8249;</button><img class="lb-img" alt=""><button class="lb-nav lb-next" type="button" aria-label="Next">&#8250;</button><span class="lb-counter"></span></div>
</div>`}
<footer class="footer">Exported ${ctx.messageCount.toLocaleString()} messages${ctx.mediaFailed ? ` · ${ctx.mediaFailed} media item(s) could not be embedded and remain linked` : ''} · Discord Channel Exporter</footer>
${ctx.forPrint ? '' : `<script>${SCRIPT}</script>`}
</body>
</html>
`;
  }

  // ------------------------------------------------------------------ main
  async function generate({
    channelName, guildName, channelId, guildId, range, messages, channelInfo = null,
    lookups = {}, options = {}, onProgress, fetchImpl = fetch, isCancelled,
  }) {
    const embedImages = Boolean(options.embedImages);
    const theme = options.theme === 'light' ? 'light' : 'dark';
    const forPrint = Boolean(options.print);
    const ctx = {
      channelName, guildName, channelId, guildId, range, theme, embedImages, forPrint, channelInfo,
      messageCount: messages.length,
      threadCount: new Set(messages.filter((m) => m.thread).map((m) => m.thread.id)).size,
      now: new Date(),
      users: lookups.users || new Map(),
      roles: lookups.roles || new Map(),
      channels: lookups.channels || new Map(),
      media: new Map(),
      mediaFailed: 0,
      // urlMap (ZIP export): remote URL → relative local path; media (embed): URL → data URI.
      urlMap: options.urlMap instanceof Map ? options.urlMap : null,
      resolveUrl: (url) => (ctx.urlMap && ctx.urlMap.get(url)) || ctx.media.get(url) || url,
      // Links: local path in ZIP mode, otherwise the remote URL (never a data: URI).
      resolveHref: (url) => (ctx.urlMap && ctx.urlMap.get(url)) || url,
      // Jump URL to the message on Discord (fallback for messages normalized before links existed).
      msgLink: (m) => m.link || messageLink(guildId, m.thread?.id || channelId, m.id),
    };

    // Users referenced in messages (for <@id> resolution) — seed from authors + mentions.
    for (const m of messages) {
      if (m.author?.id && !ctx.users.has(m.author.id)) ctx.users.set(m.author.id, m.author);
      for (const u of m.mentions || []) if (u?.id && !ctx.users.has(u.id)) ctx.users.set(u.id, u);
    }

    if (embedImages) {
      const { map, failed } = await embedMedia(messages, fetchImpl, onProgress, isCancelled);
      ctx.media = map;
      ctx.mediaFailed = failed;
    }

    // Chunked build: string buffer → Blob per CHUNK_MESSAGES, final Blob of Blobs.
    const blobs = [new Blob([head(ctx)], { type: 'text/html' })];
    let buf = [];
    onProgress?.({ phase: 'build', done: 0, total: messages.length });
    for (let i = 0; i < messages.length; i++) {
      buf.push(renderMessage(messages[i], i > 0 ? messages[i - 1] : null, ctx));
      if (buf.length >= CHUNK_MESSAGES) {
        blobs.push(new Blob([buf.join('\n')], { type: 'text/html' }));
        buf = [];
        onProgress?.({ phase: 'build', done: i + 1, total: messages.length });
        await sleep(0);
      }
    }
    if (buf.length) blobs.push(new Blob([buf.join('\n')], { type: 'text/html' }));
    blobs.push(new Blob([foot(ctx)], { type: 'text/html' }));
    onProgress?.({ phase: 'build', done: messages.length, total: messages.length });
    return new Blob(blobs, { type: 'text/html;charset=utf-8' });
  }

  self.DCEHtmlExport = { generate, renderMarkdown, _internal: { renderMessage, embedMedia } };
})();
