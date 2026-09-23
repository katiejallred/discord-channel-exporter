/**
 * token-bridge.js — runs in the page's MAIN world (document_start).
 *
 * Discord's web app deletes `window.localStorage` to discourage token theft,
 * but an extension needs the user's own session token to call /api/v9 on their
 * behalf. We recover it from a throw-away iframe's localStorage (same origin),
 * falling back to Discord's webpack module registry.
 *
 * The token never leaves the page: the isolated-world content script asks for
 * it via window.postMessage and uses it only for fetch() calls to discord.com.
 */
(() => {
  const CHANNEL = '__dce_token_bridge__';

  function iframeCandidates() {
    const out = [];
    try {
      const iframe = document.createElement('iframe');
      iframe.style.display = 'none';
      (document.head || document.documentElement).appendChild(iframe);
      const ls = iframe.contentWindow.localStorage;
      const rawToken = ls.getItem('token');
      // Accounts that have used the account switcher keep live tokens under
      // 'tokens' (keyed by user id); the legacy 'token' key can then be stale.
      const rawTokens = ls.getItem('tokens');
      const rawUserId = ls.getItem('user_id_cache');
      iframe.remove();
      if (rawTokens && rawUserId) {
        try {
          const tokens = JSON.parse(rawTokens);
          const userId = JSON.parse(rawUserId);
          if (tokens && userId && tokens[userId]) out.push(tokens[userId]);
        } catch (_) {}
      }
      if (rawToken) {
        try { out.push(JSON.parse(rawToken)); } catch (_) { out.push(rawToken); }
      }
    } catch (_) {}
    return out;
  }

  function webpackCandidates() {
    const out = [];
    try {
      const chunk = window.webpackChunkdiscord_app;
      if (!chunk) return out;
      chunk.push([
        [Symbol('dce')],
        {},
        (req) => {
          for (const id in req.c) {
            const mod = req.c[id]?.exports;
            const candidates = [mod, mod?.default, mod?.Z, mod?.ZP];
            for (const c of candidates) {
              // Several modules expose getToken(); not all return the auth
              // token, so collect every result and let the caller validate.
              if (c && typeof c.getToken === 'function') {
                try {
                  const t = c.getToken();
                  if (t) out.push(t);
                } catch (_) {}
              }
            }
          }
        },
      ]);
    } catch (_) {}
    return out;
  }

  function getTokenCandidates() {
    // Every plausible token from every source, deduped, live app store first.
    // The content script validates each against /users/@me and keeps the
    // first one Discord accepts.
    const all = [...webpackCandidates(), ...iframeCandidates()];
    return [...new Set(all)].filter((t) => typeof t === 'string' && t.length >= 20);
  }

  window.addEventListener('message', (ev) => {
    if (ev.source !== window) return;
    const data = ev.data;
    if (!data || data.channel !== CHANNEL || data.type !== 'GET_TOKEN') return;
    const candidates = getTokenCandidates();
    window.postMessage(
      { channel: CHANNEL, type: 'TOKEN', requestId: data.requestId, token: candidates[0] || null, candidates },
      window.location.origin
    );
  });
})();
