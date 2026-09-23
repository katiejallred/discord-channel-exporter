/**
 * batchManager.js — channel-tree enumeration + sequential batch queue.
 *
 * Exposed as `self.DCEBatch`. Pure orchestration: the caller supplies the
 * scraping / exporting callbacks (content.js owns the API + state), so this
 * module stays unit-testable.
 *
 *   const { guild, tree } = await DCEBatch.listChannels(guildId, apiFetch);
 *
 *   const { blob, results } = await DCEBatch.runBatch({
 *     guildName, channels: [{ id, name, categoryName, isForum, kind }],
 *     scrapeChannel: async (ch, report) => messages,          // sequential, one at a time
 *     exportChannel: async (ch, messages) => ({ ext, data }),  // Blob | string
 *     onProgress: ({ index, total, channel, percent, phase }) => {},
 *     isCancelled: () => bool,
 *     zipEntries: DCEZipExport.zipEntries,
 *   });
 *
 * Output layout:  server_export_<guild>/<category>/<channel>.<ext>  (+ manifest.json)
 */
(() => {
  if (self.DCEBatch) return;
  const U = self.DCEUtils;
  if (!U) throw new Error('DCEUtils (src/utils/helpers.js) must load before batchManager.js');
  const { DCEError } = U;
  const safe = (s, max = 80) => U.safeFilename(s, max);

  /** Enumerate a guild's channels into a category tree for the selector. */
  async function listChannels(guildId, apiFetch) {
    const ctx = self.DCEContext;
    if (!ctx) throw new DCEError('contextDetector not loaded', 'DEPENDENCY');
    let guild = { id: guildId, name: null };
    try {
      const g = await apiFetch(`/guilds/${guildId}?with_counts=false`);
      guild = { id: guildId, name: g.name || null, icon: g.icon || null };
    } catch (_) {}
    const channels = await apiFetch(`/guilds/${guildId}/channels`);
    if (!Array.isArray(channels)) throw new DCEError('Unexpected channel list response from Discord.', 'BAD_RESPONSE');
    const tree = ctx.buildChannelTree(channels);
    const counts = { text: 0, announcement: 0, forum: 0, voice: 0, total: 0 };
    for (const cat of tree) for (const c of cat.channels) {
      counts.total++;
      if (c.isForum) counts.forum++;
      else if (c.isVoice) counts.voice++;
      else if (c.isAnnouncement) counts.announcement++;
      else counts.text++;
    }
    return { guild, tree, counts };
  }

  /** Dedupe file paths inside a category folder (e.g. two channels named "general"). */
  function makePathAllocator() {
    const used = new Set();
    return (path) => {
      let p = path, n = 1;
      while (used.has(p.toLowerCase())) {
        const dot = path.lastIndexOf('.');
        p = dot > path.lastIndexOf('/') ? `${path.slice(0, dot)}_${n}${path.slice(dot)}` : `${path}_${n}`;
        n++;
      }
      used.add(p.toLowerCase());
      return p;
    };
  }

  /**
   * Run the queue sequentially and bundle results into one ZIP.
   * Never throws for a single channel failure — it's recorded and the queue continues.
   */
  async function runBatch({ guildName, guildId, channels, scrapeChannel, exportChannel, onProgress, isCancelled, zipEntries, extraEntries = [] }) {
    const root = `server_export_${safe(guildName || guildId || 'guild', 60)}`;
    const alloc = makePathAllocator();
    const entries = [];
    const results = [];
    const total = channels.length;
    let cancelled = false;

    for (let i = 0; i < total; i++) {
      const ch = channels[i];
      if (isCancelled?.()) { cancelled = true; break; }
      const base = { index: i, total, channel: ch };
      onProgress?.({ ...base, phase: 'scrape', percent: 0 });
      const started = Date.now();
      let messages = null, error = null, ext = null, path = null;
      try {
        messages = await scrapeChannel(ch, (p) => onProgress?.({ ...base, phase: 'scrape', ...p }));
        onProgress?.({ ...base, phase: 'export', percent: 100 });
        const out = await exportChannel(ch, messages);
        ext = out.ext;
        const folder = ch.categoryName ? `${root}/${safe(ch.categoryName)}` : root;
        path = alloc(`${folder}/${safe(ch.name)}.${ext}`);
        entries.push({ path, data: out.data });
      } catch (e) {
        error = e?.message || String(e);
      }
      results.push({
        id: ch.id, name: ch.name, category: ch.categoryName || null, kind: ch.kind,
        messages: messages ? messages.length : 0, path: path ? path.slice(root.length + 1) : null,
        error, seconds: Math.round((Date.now() - started) / 1000),
        partial: Boolean(isCancelled?.()) && !error,
      });
      if (isCancelled?.() && i < total - 1) { cancelled = true; break; }
    }

    const manifest = {
      guild: { id: guildId || null, name: guildName || null },
      exported_at: new Date().toISOString(),
      cancelled,
      channels_requested: total,
      channels_exported: results.filter((r) => !r.error).length,
      total_messages: results.reduce((n, r) => n + r.messages, 0),
      channels: results,
    };
    entries.push({ path: `${root}/manifest.json`, data: JSON.stringify(manifest, null, 2) });
    for (const e of extraEntries) entries.push({ path: `${root}/${e.path}`, data: e.data });

    onProgress?.({ index: total, total, channel: null, phase: 'zip', percent: 0 });
    const { blob, usedWorker } = await zipEntries(entries, (p) => onProgress?.({ index: total, total, channel: null, phase: 'zip', percent: p.percent || 0 }));
    return { blob, results, manifest, root, usedWorker, cancelled };
  }

  self.DCEBatch = { listChannels, runBatch, safe };
})();
