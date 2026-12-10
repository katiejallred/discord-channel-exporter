/**
 * background.js — MV3 service worker.
 * Handles file downloads (chrome.downloads) on behalf of the content script
 * and relays popup <-> content-script messages when needed.
 */

// Revoke a blob: URL we minted once its download has finished either way.
function revokeWhenDone(downloadId, url) {
  const onChanged = (delta) => {
    if (delta.id !== downloadId || !delta.state || delta.state.current === 'in_progress') return;
    chrome.downloads.onChanged.removeListener(onChanged);
    URL.revokeObjectURL(url);
  };
  chrome.downloads.onChanged.addListener(onChanged);
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg?.type === 'DOWNLOAD') {
    // Firefox passes the Blob itself and denies downloads of a content-script blob: URL,
    // so create our own URL. In Chrome the Blob arrives as {} and the page's URL is used.
    let url = msg.url;
    let ownUrl = null;
    if (typeof Blob !== 'undefined' && msg.blob instanceof Blob && typeof URL.createObjectURL === 'function') {
      url = ownUrl = URL.createObjectURL(msg.blob);
    }
    if (typeof url !== 'string' || !/^(blob:|data:)/.test(url)) { sendResponse({ ok: false, error: 'refused: only blob:/data: URLs' }); return; }
    try {
      chrome.downloads.download(
        { url, filename: msg.filename, saveAs: false, conflictAction: 'uniquify' },
        (downloadId) => {
          if (chrome.runtime.lastError || downloadId === undefined) {
            if (ownUrl) URL.revokeObjectURL(ownUrl);
            sendResponse({ ok: false, error: chrome.runtime.lastError?.message || 'download failed' });
          } else {
            if (ownUrl) revokeWhenDone(downloadId, ownUrl);
            sendResponse({ ok: true, downloadId });
          }
        }
      );
    } catch (err) {
      // Firefox validates the options synchronously and throws instead of setting lastError.
      if (ownUrl) URL.revokeObjectURL(ownUrl);
      sendResponse({ ok: false, error: err?.message || String(err) });
      return;
    }
    return true;
  }

  // Content script asks us to open the Print / PDF view for its own tab.
  if (msg?.type === 'OPEN_PRINT_VIEW') {
    const srcTabId = sender?.tab?.id;
    if (srcTabId === undefined) { sendResponse({ ok: false, error: 'no source tab' }); return; }
    const url = chrome.runtime.getURL(`print.html?src=${srcTabId}&auto=${msg.autoPrint ? '1' : '0'}`);
    chrome.tabs.create({ url, index: (sender.tab.index ?? 0) + 1 }, (tab) => {
      sendResponse({ ok: !chrome.runtime.lastError, tabId: tab?.id, error: chrome.runtime.lastError?.message });
    });
    return true;
  }

  // Print view asks for the rendered HTML held by the content script in the Discord tab.
  if (msg?.type === 'FETCH_PRINT_HTML') {
    chrome.tabs.sendMessage(msg.tabId, { type: 'GET_PRINT_HTML' }, (resp) => {
      if (chrome.runtime.lastError) sendResponse({ ok: false, error: chrome.runtime.lastError.message });
      else sendResponse(resp || { ok: false, error: 'empty response' });
    });
    return true;
  }

  if (msg?.type === 'ENSURE_CONTENT') {
    // Inject content script into an already-open Discord tab if the extension
    // was (re)loaded after the tab, so the popup can talk to it.
    const tabId = msg.tabId;
    if (typeof tabId !== 'number') { sendResponse({ ok: false, error: 'no tabId' }); return; }
    chrome.scripting.executeScript(
      { target: { tabId }, files: ['token-bridge.js'], world: 'MAIN' },
      () => {
        void chrome.runtime.lastError; // MAIN-world injection can fail on restricted pages; the isolated step reports
        chrome.scripting.executeScript(
          { target: { tabId }, files: ['lib/jszip.min.js', 'src/utils/helpers.js', 'src/contextDetector.js', 'src/filterEngine.js', 'src/exporters/htmlExport.js', 'src/exporters/markdownExport.js', 'src/exporters/textExport.js', 'src/exporters/zipExport.js', 'src/batchManager.js', 'content.js'] },
          () => sendResponse({ ok: !chrome.runtime.lastError, error: chrome.runtime.lastError?.message })
        );
      }
    );
    return true;
  }
});

chrome.runtime.onInstalled.addListener(() => {
  chrome.storage.local.get(['settings'], ({ settings }) => {
    if (!settings) {
      chrome.storage.local.set({ settings: { preset: '30d', format: 'json' } });
    }
  });
});
