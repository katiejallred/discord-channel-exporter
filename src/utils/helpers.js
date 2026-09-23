/**
 * helpers.js — shared utilities for every module (content script, exporters,
 * filter engine, batch manager). Exposed as `self.DCEUtils`.
 *
 * Must be loaded before any other src/ module (see manifest content_scripts).
 * Pure: no DOM, no chrome.* — safe to load in Node for tests.
 */
(() => {
  if (self.DCEUtils) return;

  // ------------------------------------------------------------- errors
  /** Descriptive error with a machine-readable code; `status` set for HTTP failures. */
  class DCEError extends Error {
    constructor(message, code = 'GENERIC', details = {}) {
      super(message);
      this.name = 'DCEError';
      this.code = code;
      Object.assign(this, details);
    }
  }

  // ---------------------------------------------------------- snowflakes
  const DISCORD_EPOCH = 1420070400000;
  const DISCORD_EPOCH_BIG = 1420070400000n;
  /** Unix ms → snowflake (string). Clamped to the Discord epoch so pre-2015 dates never go negative. */
  const snowflakeFromMs = (ms) => {
    const clamped = Math.max(DISCORD_EPOCH, Math.floor(Number(ms) || DISCORD_EPOCH));
    return ((BigInt(clamped) - DISCORD_EPOCH_BIG) << 22n).toString();
  };
  /** Snowflake (string|bigint) → Unix ms. Returns NaN for junk. */
  const msFromSnowflake = (id) => {
    try { return Number((BigInt(id) >> 22n) + DISCORD_EPOCH_BIG); } catch (_) { return NaN; }
  };
  const isSnowflake = (s) => /^\d{15,22}$/.test(String(s));
  /** Compare two snowflake strings numerically (for sorting). */
  const compareSnowflakes = (a, b) => { const x = BigInt(a), y = BigInt(b); return x < y ? -1 : x > y ? 1 : 0; };

  // ---------------------------------------------------------------- time
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const jitter = (min = 200, max = 500) => min + Math.floor(Math.random() * (max - min + 1));
  const pad2 = (n) => String(n).padStart(2, '0');
  /** Local YYYY-MM-DD */
  const fmtDateISO = (d) => { const x = d instanceof Date ? d : new Date(d); return `${x.getFullYear()}-${pad2(x.getMonth() + 1)}-${pad2(x.getDate())}`; };
  /** Local YYYY-MM-DD HH:mm[:ss] */
  const fmtDateTime = (d, seconds = false) => { const x = d instanceof Date ? d : new Date(d); return `${fmtDateISO(x)} ${pad2(x.getHours())}:${pad2(x.getMinutes())}${seconds ? ':' + pad2(x.getSeconds()) : ''}`; };
  /** Seconds → m:ss */
  const fmtClock = (secs) => { const s = Math.max(0, Math.round(Number(secs) || 0)); return `${Math.floor(s / 60)}:${pad2(s % 60)}`; };
  const sameDay = (a, b) => a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();

  // --------------------------------------------------------------- sizes
  function fmtBytes(n) {
    if (!Number.isFinite(n)) return '';
    if (n < 1024) return `${n} B`;
    if (n < 1024 ** 2) return `${(n / 1024).toFixed(1)} KB`;
    if (n < 1024 ** 3) return `${(n / 1024 ** 2).toFixed(2)} MB`;
    return `${(n / 1024 ** 3).toFixed(2)} GB`;
  }

  // ------------------------------------------------------------ escaping
  /** HTML-escape for text nodes AND attribute values (quotes included). */
  const escapeHtml = (s) => String(s ?? '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  const escapeRegExp = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

  /**
   * Only allow URLs that are safe to put in href/src of an exported document:
   * http(s), data:image/*, and relative asset paths ("assets/…"). Everything
   * else (javascript:, vbscript:, data:text/html, …) becomes "#".
   */
  function safeUrl(url) {
    const u = String(url ?? '').trim();
    if (!u) return '#';
    if (/^https?:\/\//i.test(u)) return u;
    if (/^data:image\/[a-z0-9.+-]+;base64,/i.test(u)) return u;
    if (/^assets\/[^\s]*$/i.test(u)) return u;
    if (/^#[\w-]*$/.test(u)) return u;
    return '#';
  }

  /**
   * Filesystem-safe name. Replaces path separators, control chars, Windows-
   * reserved punctuation and whitespace with "_", collapses runs, trims.
   * `asciiOnly` additionally folds every non [A-Za-z0-9_-] char (download names).
   */
  function safeFilename(s, max = 80, asciiOnly = false) {
    let out = String(s ?? '');
    out = asciiOnly
      ? out.replace(/[^a-z0-9_-]+/gi, '_')
      : out.replace(/[\\/:*?"<>|\u0000-\u001f\s]+/g, '_');
    out = out.replace(/_+/g, '_').replace(/^_+|_+$/g, '').slice(0, max);
    return out || 'untitled';
  }

  // ---------------------------------------------------- media detection
  const IMAGE_EXT = /\.(png|jpe?g|gif|webp|avif|bmp|svg|heic)(\?|$)/i;
  const VIDEO_EXT = /\.(mp4|mov|webm|mkv|avi|m4v)(\?|$)/i;
  const AUDIO_EXT = /\.(mp3|ogg|oga|wav|flac|m4a|aac|opus|weba)(\?|$)/i;
  const VOICE_MESSAGE_FLAG = 1 << 13; // 8192
  const ct = (a) => String(a?.content_type || '').toLowerCase();
  const isImageAttachment = (a) => Boolean(a) && (ct(a).startsWith('image/') || IMAGE_EXT.test(a.filename || '') || IMAGE_EXT.test(a.url || ''));
  const isVideoAttachment = (a) => Boolean(a) && (ct(a).startsWith('video/') || VIDEO_EXT.test(a.filename || '') || VIDEO_EXT.test(a.url || ''));
  const isAudioAttachment = (a) => Boolean(a) && (ct(a).startsWith('audio/') || AUDIO_EXT.test(a.filename || '') || AUDIO_EXT.test(a.url || '') || Boolean(a.waveform));

  // ------------------------------------------------------------ Discord CDN
  const CDN = 'https://cdn.discordapp.com';
  const defaultAvatarIndex = (userId) => { try { return Number((BigInt(userId) >> 22n) % 6n); } catch (_) { return 0; } };
  const defaultAvatarUrl = (userId) => `${CDN}/embed/avatars/${defaultAvatarIndex(userId || '0')}.png`;
  function avatarUrl(user) {
    if (user?.avatar && user.id) {
      const ext = String(user.avatar).startsWith('a_') ? 'gif' : 'png';
      return `${CDN}/avatars/${user.id}/${user.avatar}.${ext}?size=80`;
    }
    return defaultAvatarUrl(user?.id);
  }
  /** Local path used inside ZIP archives for an avatar. */
  function avatarPath(user) {
    if (user?.avatar && user.id) return `assets/avatars/${user.id}_${user.avatar}.${String(user.avatar).startsWith('a_') ? 'gif' : 'png'}`;
    return `assets/avatars/default_${defaultAvatarIndex(user?.id || '0')}.png`;
  }
  const customEmojiUrl = (id, animated) => animated
    ? `${CDN}/emojis/${id}.gif?size=48`
    : `${CDN}/emojis/${id}.webp?size=48&quality=lossless`;
  const customEmojiPath = (id, animated) => `assets/emojis/${id}.${animated ? 'gif' : 'webp'}`;
  const stickerUrl = (st) => `https://media.discordapp.net/stickers/${st.id}.png?size=160`;
  const stickerPath = (st) => `assets/stickers/${st.id}.png`;
  const CUSTOM_EMOJI_RE = /<(a?):(\w+):(\d+)>/g;
  /** Jump URL for a message. guildId is '@me' for DMs; channelId is the thread id for thread messages. */
  const messageLink = (guildId, channelId, messageId) =>
    channelId && messageId ? `https://discord.com/channels/${guildId || '@me'}/${channelId}/${messageId}` : null;

  // ------------------------------------------------------------------ users
  const displayName = (u) => (u && (u.global_name || u.username)) || 'Unknown';

  // ------------------------------------------------------ message types
  // https://discord.com/developers/docs/resources/message#message-object-message-types
  const SYSTEM_MESSAGE_TEXT = Object.freeze({
    1: 'added someone to the group', 2: 'removed someone from the group', 3: 'started a call',
    4: 'changed the channel name', 5: 'changed the channel icon', 6: 'pinned a message to this channel',
    7: 'joined the server', 8: 'just boosted the server', 9: 'just boosted the server (tier 1!)',
    10: 'just boosted the server (tier 2!)', 11: 'just boosted the server (tier 3!)',
    12: 'added a news channel follow', 14: 'started a discovery disqualification', 15: 'is discovery-requalified',
    18: 'started a thread', 22: 'added a server reminder', 24: 'set up an AutoMod action', 25: 'updated the role subscription',
    32: 'upgraded the stage', 36: 'sent a guild incident alert',
  });
  // Types whose content renders like a normal message (default, reply, chat input, context menu, thread starter).
  const NORMAL_MESSAGE_TYPES = new Set([0, 19, 20, 21, 23]);
  const isSystemMessage = (type) => type !== undefined && type !== null && !NORMAL_MESSAGE_TYPES.has(Number(type));

  self.DCEUtils = Object.freeze({
    DCEError,
    DISCORD_EPOCH, snowflakeFromMs, msFromSnowflake, isSnowflake, compareSnowflakes,
    sleep, jitter, pad2, fmtDateISO, fmtDateTime, fmtClock, sameDay, fmtBytes,
    escapeHtml, escapeRegExp, safeUrl, safeFilename,
    IMAGE_EXT, VIDEO_EXT, AUDIO_EXT, VOICE_MESSAGE_FLAG, isImageAttachment, isVideoAttachment, isAudioAttachment,
    CDN, defaultAvatarIndex, defaultAvatarUrl, avatarUrl, avatarPath, customEmojiUrl, customEmojiPath, stickerUrl, stickerPath, CUSTOM_EMOJI_RE, messageLink,
    displayName, SYSTEM_MESSAGE_TEXT, NORMAL_MESSAGE_TYPES, isSystemMessage,
  });
})();
