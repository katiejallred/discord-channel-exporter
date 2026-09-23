/**
 * contextDetector.js — URL + channel-object context detection.
 *
 * Pure module exposed as `self.DCEContext` (no DOM / chrome.*), shared by the
 * content script and the popup.
 *
 *   parseUrl('https://discord.com/channels/@me/123')        → { kind:'dm',     guildId:null,  channelId:'123', threadId:null, scrapeId:'123' }
 *   parseUrl('https://discord.com/channels/999/123')        → { kind:'guild',  guildId:'999', channelId:'123', threadId:null, scrapeId:'123' }
 *   parseUrl('https://discord.com/channels/999/123/456')    → { kind:'thread', guildId:'999', channelId:'123', threadId:'456', scrapeId:'456' }
 *
 *   describeChannel(apiChannelObject) → { type, kind, name, label, isDM, isGroupDM, isForum, isVoice,
 *                                         isThread, isCategory, scrapable, recipients[], parentId }
 */
(() => {
  if (self.DCEContext) return;

  // https://discord.com/developers/docs/resources/channel#channel-object-channel-types
  const TYPES = Object.freeze({
    GUILD_TEXT: 0, DM: 1, GUILD_VOICE: 2, GROUP_DM: 3, GUILD_CATEGORY: 4, GUILD_ANNOUNCEMENT: 5,
    ANNOUNCEMENT_THREAD: 10, PUBLIC_THREAD: 11, PRIVATE_THREAD: 12, GUILD_STAGE_VOICE: 13,
    GUILD_DIRECTORY: 14, GUILD_FORUM: 15, GUILD_MEDIA: 16,
  });
  const TYPE_NAMES = Object.freeze({
    0: 'text', 1: 'dm', 2: 'voice', 3: 'group_dm', 4: 'category', 5: 'announcement',
    10: 'thread', 11: 'thread', 12: 'thread', 13: 'stage', 14: 'directory', 15: 'forum', 16: 'media',
  });
  const THREAD_TYPES = new Set([10, 11, 12]);
  const FORUM_TYPES = new Set([15, 16]);
  const VOICE_TYPES = new Set([2, 13]);
  // Channel types whose own ID can be passed to /channels/{id}/messages
  const MESSAGE_TYPES = new Set([0, 1, 2, 3, 5, 10, 11, 12, 13]);

  const URL_RE = /\/channels\/(@me|\d+)\/(\d+)(?:\/(\d+))?/;

  /** Parse a discord.com URL (or pathname). Returns null when not on a channel route. */
  function parseUrl(url) {
    const m = String(url || '').match(URL_RE);
    if (!m) return null;
    const [, g, channelId, threadId] = m;
    const guildId = g === '@me' ? null : g;
    const kind = guildId === null ? 'dm' : threadId ? 'thread' : 'guild';
    return {
      kind,
      guildId,
      channelId,
      threadId: threadId || null,
      // The ID whose messages we actually fetch (thread if present).
      scrapeId: threadId || channelId,
      isDM: guildId === null,
    };
  }

  const recipientName = (u) => (u && (u.global_name || u.username)) || 'Unknown';

  /** Normalize a Discord channel object into what the UI/engine need. */
  function describeChannel(ch) {
    if (!ch || typeof ch !== 'object') return null;
    const type = Number(ch.type);
    const kind = TYPE_NAMES[type] || 'unknown';
    const recipients = Array.isArray(ch.recipients) ? ch.recipients.map((r) => ({
      id: r.id, username: r.username, global_name: r.global_name ?? null, avatar: r.avatar ?? null, bot: Boolean(r.bot),
    })) : [];
    let name = ch.name || null;
    if (!name) {
      if (type === TYPES.DM) name = recipients.map(recipientName).join(', ') || `dm-${ch.id}`;
      else if (type === TYPES.GROUP_DM) name = recipients.map(recipientName).join(', ') || `group-dm-${ch.id}`;
      else name = String(ch.id);
    }
    const isDM = type === TYPES.DM;
    const isGroupDM = type === TYPES.GROUP_DM;
    const isForum = FORUM_TYPES.has(type);
    const isVoice = VOICE_TYPES.has(type);
    const isThread = THREAD_TYPES.has(type);
    const label = isDM ? `@${name}` : isGroupDM ? `👥 ${name}` : isForum ? `🗂 ${name}` : isVoice ? `🔊 ${name}` : isThread ? `🧵 ${name}` : `#${name}`;
    return {
      id: ch.id,
      type,
      kind,
      name,
      label,
      guildId: ch.guild_id ?? null,
      parentId: ch.parent_id ?? null,
      position: ch.position ?? 0,
      topic: ch.topic ?? null,
      isDM, isGroupDM, isForum, isVoice, isThread,
      isCategory: type === TYPES.GUILD_CATEGORY,
      isAnnouncement: type === TYPES.GUILD_ANNOUNCEMENT,
      // Can we call /channels/{id}/messages directly? (forums need their threads enumerated)
      scrapable: MESSAGE_TYPES.has(type),
      recipients,
      threadMeta: ch.thread_metadata ? {
        archived: Boolean(ch.thread_metadata.archived),
        archiveTimestamp: ch.thread_metadata.archive_timestamp ?? null,
        createTimestamp: ch.thread_metadata.create_timestamp ?? null,
        locked: Boolean(ch.thread_metadata.locked),
      } : null,
      messageCount: ch.message_count ?? null,
      lastMessageId: ch.last_message_id ?? null,
    };
  }

  /**
   * Build a category → channels tree from /guilds/{id}/channels for the batch
   * selector. Only message-bearing channels (text/announcement/voice/stage/forum)
   * are included; categories keep guild ordering.
   */
  function buildChannelTree(channels) {
    const all = (channels || []).map(describeChannel).filter(Boolean);
    const cats = all.filter((c) => c.isCategory).sort((a, b) => a.position - b.position);
    const byCat = new Map(cats.map((c) => [c.id, { id: c.id, name: c.name, channels: [] }]));
    const uncategorized = { id: null, name: 'Uncategorized', channels: [] };
    const wanted = all
      .filter((c) => !c.isCategory && !c.isThread && (c.scrapable || c.isForum))
      .sort((a, b) => a.position - b.position || (a.isVoice === b.isVoice ? 0 : a.isVoice ? 1 : -1));
    for (const c of wanted) {
      const bucket = (c.parentId && byCat.get(c.parentId)) || uncategorized;
      bucket.channels.push(c);
    }
    const tree = [...byCat.values()].filter((c) => c.channels.length);
    if (uncategorized.channels.length) tree.unshift(uncategorized);
    return tree;
  }

  self.DCEContext = { TYPES, TYPE_NAMES, parseUrl, describeChannel, buildChannelTree, recipientName };
})();
