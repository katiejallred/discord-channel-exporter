/**
 * zipExport.js — builds a complete offline archive:
 *
 *   discord_export_<channel>_<range>/
 *   ├── index.html            offline transcript (assets referenced relatively)
 *   ├── messages.json         structured payload (same schema as JSON export)
 *   ├── messages.csv          tabular summary
 *   └── assets/
 *       ├── avatars/<user_id>_<hash>.png|gif  (default_<n>.png for users without one)
 *       ├── emojis/<emoji_id>.webp|gif
 *       ├── stickers/<sticker_id>.png
 *       └── attachments/<message_id>_<filename>
 *
 * Exposed as `self.DCEZipExport.generate(opts)` → Blob.
 *
 * Threading: content scripts can't spawn extension-URL workers directly, so we
 * try a blob-URL Worker that importScripts() JSZip (web_accessible_resources)
 * and does the compression off the main thread. If the page CSP blocks that,
 * we fall back to JSZip's async streaming generator on the main thread, which
 * yields between chunks (no long tasks). All media is held as Blobs, which
 * Chrome can page to disk, so large archives don't balloon JS heap.
 */
(() => {
  if (self.DCEZipExport) return;
  const U = self.DCEUtils;
  if (!U) throw new Error('DCEUtils (src/utils/helpers.js) must load before zipExport.js');

  const MEDIA_CONCURRENCY = 4;
  const MAX_ASSET_BYTES = 512 * 1024 * 1024; // per-file guard (512 MB)
  const WORKER_READY_TIMEOUT_MS = 5000;

  const { sleep, avatarUrl, avatarPath, customEmojiUrl: emojiUrl, customEmojiPath: emojiPath, stickerUrl, stickerPath, CUSTOM_EMOJI_RE, DCEError } = U;
  const safeName = (s, max = 120) => U.safeFilename(s, max);

  /** Walk messages and produce a deduped asset manifest: [{ url, path, kind }]. */
  function collectAssets(messages) {
    const byUrl = new Map();
    const usedPaths = new Set();
    const add = (url, path, kind) => {
      if (!url || byUrl.has(url)) return;
      let p = path, n = 1;
      while (usedPaths.has(p)) { // collision on path (e.g. same filename twice in one message)
        const dot = path.lastIndexOf('.');
        p = dot > path.lastIndexOf('/') ? `${path.slice(0, dot)}_${n}${path.slice(dot)}` : `${path}_${n}`;
        n++;
      }
      usedPaths.add(p);
      byUrl.set(url, { url, path: p, kind });
    };
    for (const m of messages) {
      add(avatarUrl(m.author), avatarPath(m.author), 'avatar');
      if (m.reply_author) add(avatarUrl(m.reply_author), avatarPath(m.reply_author), 'avatar');
      for (const x of (m.content || '').matchAll(CUSTOM_EMOJI_RE)) add(emojiUrl(x[3], x[1] === 'a'), emojiPath(x[3], x[1] === 'a'), 'emoji');
      for (const r of m.reactions || []) if (r.emoji_id) add(emojiUrl(r.emoji_id, r.animated), emojiPath(r.emoji_id, r.animated), 'emoji');
      for (const st of m.sticker_items || []) add(stickerUrl(st), stickerPath(st), 'sticker');
      for (const e of m.embeds || []) { if (e.image) add(e.image, `assets/attachments/${m.id}_embed_${safeName(e.image.split('/').pop().split('?')[0] || 'image')}`, 'embed'); if (e.thumbnail && !e.image) add(e.thumbnail, `assets/attachments/${m.id}_thumb_${safeName(e.thumbnail.split('/').pop().split('?')[0] || 'image')}`, 'embed'); }
      for (const a of m.attachments || []) add(a.url, `assets/attachments/${m.id}_${safeName(a.filename)}`, 'attachment');
    }
    return [...byUrl.values()];
  }

  async function fetchBlob(url, fetchImpl) {
    const res = await fetchImpl(url, { mode: 'cors', credentials: 'omit' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const len = Number(res.headers.get('content-length') || 0);
    if (len > MAX_ASSET_BYTES) throw new Error('too large');
    const blob = await res.blob();
    if (blob.size > MAX_ASSET_BYTES) throw new Error('too large');
    return blob;
  }

  /** Download every asset with bounded concurrency. Returns { files: Map(path → Blob), urlMap: Map(url → path), failed, bytes }. */
  async function downloadAssets(assets, fetchImpl, onProgress, isCancelled) {
    const files = new Map();
    const urlMap = new Map();
    let done = 0, failed = 0, bytes = 0, idx = 0;
    const report = () => onProgress?.({ phase: 'media', done, total: assets.length, failed, bytes });
    report();
    async function worker() {
      while (idx < assets.length) {
        if (isCancelled?.()) return;
        const a = assets[idx++];
        try {
          const blob = await fetchBlob(a.url, fetchImpl);
          files.set(a.path, blob);
          urlMap.set(a.url, a.path);
          bytes += blob.size;
        } catch (_) {
          failed++; // stays as a remote link in the transcript
        }
        done++;
        if (done % 2 === 0 || done === assets.length) report();
      }
    }
    await Promise.all(Array.from({ length: Math.min(MEDIA_CONCURRENCY, assets.length) }, worker));
    return { files, urlMap, failed, bytes };
  }

  // ------------------------------------------------------------ zipping
  /**
   * Try to zip in a Worker (off main thread). `entries` = [{ path, data: Blob|string }].
   * Resolves to Blob, or rejects if a worker can't be created (caller falls back).
   */
  function zipInWorker(entries, onProgress) {
    return new Promise((resolve, reject) => {
      let worker, url;
      try {
        const jszipUrl = chrome.runtime.getURL('lib/jszip.min.js');
        const src = `
          importScripts(${JSON.stringify(jszipUrl)});
          self.postMessage({ type: 'ready' });
          self.onmessage = async (e) => {
            try {
              const zip = new JSZip();
              for (const f of e.data.entries) zip.file(f.path, f.data, { binary: typeof f.data !== 'string' });
              const blob = await zip.generateAsync(
                { type: 'blob', compression: 'DEFLATE', compressionOptions: { level: 6 }, streamFiles: true },
                (meta) => self.postMessage({ type: 'progress', percent: meta.percent, currentFile: meta.currentFile })
              );
              self.postMessage({ type: 'done', blob });
            } catch (err) { self.postMessage({ type: 'error', message: String(err && err.message || err) }); }
          };`;
        url = URL.createObjectURL(new Blob([src], { type: 'application/javascript' }));
        worker = new Worker(url);
      } catch (err) {
        if (url) URL.revokeObjectURL(url);
        reject(new DCEError(`Worker unavailable: ${err?.message || err}`, 'WORKER'));
        return;
      }
      let settled = false;
      const cleanup = () => { try { worker.terminate(); } catch (_) {} if (url) URL.revokeObjectURL(url); };
      const fail = (msg) => { if (settled) return; settled = true; cleanup(); reject(new DCEError(msg, 'WORKER')); };
      // If the page CSP blocks importScripts the worker may error *or* silently never answer → both fall back.
      const readyTimer = setTimeout(() => fail('Zip worker did not become ready (CSP?)'), WORKER_READY_TIMEOUT_MS);
      worker.onerror = (e) => { clearTimeout(readyTimer); fail(e?.message || 'worker error'); };
      worker.onmessage = (e) => {
        const d = e.data || {};
        if (d.type === 'ready') { clearTimeout(readyTimer); worker.postMessage({ entries }); }
        else if (d.type === 'progress') onProgress?.({ phase: 'zip', percent: d.percent, currentFile: d.currentFile });
        else if (d.type === 'done') { if (!settled) { settled = true; cleanup(); resolve(d.blob); } }
        else if (d.type === 'error') fail(d.message);
      };
    });
  }

  /** Main-thread fallback: JSZip's async generator yields between chunks. */
  async function zipOnMainThread(entries, onProgress) {
    const JSZipCtor = self.JSZip;
    if (!JSZipCtor) throw new DCEError('JSZip not loaded — reload the Discord tab.', 'DEPENDENCY');
    const zip = new JSZipCtor();
    for (const f of entries) zip.file(f.path, f.data, { binary: typeof f.data !== 'string' });
    let lastTick = 0;
    return zip.generateAsync(
      { type: 'blob', compression: 'DEFLATE', compressionOptions: { level: 6 }, streamFiles: true },
      (meta) => {
        const now = Date.now();
        if (now - lastTick > 100) { lastTick = now; onProgress?.({ phase: 'zip', percent: meta.percent, currentFile: meta.currentFile }); }
      }
    );
  }

  // --------------------------------------------------------------- main
  /**
   * @param {object} o
   * @param {string} o.rootName        folder name inside the archive (no trailing slash)
   * @param {Array}  o.messages        normalized, oldest → newest
   * @param {object} o.transcript      args forwarded to DCEHtmlExport.generate (channelName, guildName, ids, range, lookups, options.theme)
   * @param {string} o.jsonText        messages.json content
   * @param {string} o.csvText         messages.csv content
   * @param {function} o.onProgress    ({phase:'media'|'build'|'zip', ...})
   * @param {function} o.isCancelled
   * @param {function} o.fetchImpl
   * @returns {Promise<{ blob: Blob, stats: { assets, failed, bytes, usedWorker } }>}
   */
  async function generate({ rootName, messages, transcript, jsonText, csvText, onProgress, isCancelled, fetchImpl = fetch }) {
    const html = self.DCEHtmlExport;
    if (!html) throw new DCEError('HTML exporter not loaded', 'DEPENDENCY');

    // 1. Media
    const assets = collectAssets(messages);
    const { files, urlMap, failed, bytes } = await downloadAssets(assets, fetchImpl, onProgress, isCancelled);

    // 2. Transcript with local asset paths (unresolved URLs stay remote).
    const indexHtml = await html.generate({
      ...transcript,
      messages,
      options: { ...(transcript.options || {}), embedImages: false, urlMap },
      onProgress,
      isCancelled,
    });

    // 3. Assemble entries
    const root = rootName.replace(/\/+$/, '');
    const entries = [
      { path: `${root}/index.html`, data: indexHtml },
      { path: `${root}/messages.json`, data: jsonText },
      { path: `${root}/messages.csv`, data: csvText },
    ];
    // Create the folder skeleton even when empty so the structure is predictable.
    for (const dir of ['avatars', 'emojis', 'stickers', 'attachments']) entries.push({ path: `${root}/assets/${dir}/.keep`, data: '' });
    for (const [path, blob] of files) entries.push({ path: `${root}/${path}`, data: blob });

    // 4. Zip (worker → main-thread fallback)
    onProgress?.({ phase: 'zip', percent: 0 });
    let blob, usedWorker = true;
    try {
      blob = await zipInWorker(entries, onProgress);
    } catch (_) {
      usedWorker = false;
      await sleep(0);
      blob = await zipOnMainThread(entries, onProgress);
    }
    onProgress?.({ phase: 'zip', percent: 100 });
    return { blob, stats: { assets: assets.length, failed, bytes, usedWorker } };
  }

  /** Generic: zip arbitrary entries [{ path, data: Blob|string }] → Blob (worker → main-thread fallback). */
  async function zipEntries(entries, onProgress) {
    onProgress?.({ phase: 'zip', percent: 0 });
    let blob, usedWorker = true;
    try { blob = await zipInWorker(entries, onProgress); }
    catch (_) { usedWorker = false; await sleep(0); blob = await zipOnMainThread(entries, onProgress); }
    onProgress?.({ phase: 'zip', percent: 100 });
    return { blob, usedWorker };
  }

  self.DCEZipExport = { generate, zipEntries, _internal: { collectAssets, downloadAssets } };
})();
