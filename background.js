/**
 * background.js — MV3 service worker.
 * Handles file downloads (chrome.downloads) on behalf of the content script
 * and relays popup <-> content-script messages when needed.
 */
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg?.type === 'DOWNLOAD') {
    if (typeof msg.url !== 'string' || !/^(blob:|data:)/.test(msg.url)) { sendResponse({ ok: false, error: 'refused: only blob:/data: URLs' }); return; }
    chrome.downloads.download(
      { url: msg.url, filename: msg.filename, saveAs: false, conflictAction: 'uniquify' },
      (downloadId) => {
        if (chrome.runtime.lastError || downloadId === undefined) {
          sendResponse({ ok: false, error: chrome.runtime.lastError?.message || 'download failed' });
        } else {
          sendResponse({ ok: true, downloadId });
        }
      }
    );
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
