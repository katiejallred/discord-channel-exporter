/* print.js — extension page that hosts the transcript in an iframe and drives window.print(). */
(() => {
  const params = new URLSearchParams(location.search);
  const srcTabId = params.has('src') ? Number(params.get('src')) : NaN;
  if (!Number.isInteger(srcTabId)) { document.getElementById('error').style.display = 'block'; document.getElementById('error').textContent = 'Missing source tab.'; }
  const autoPrint = params.get('auto') === '1';
  const frame = document.getElementById('frame');
  const status = document.getElementById('status');
  const btnPrint = document.getElementById('btnPrint');
  const btnDownload = document.getElementById('btnDownload');
  const errorBox = document.getElementById('error');
  let html = '';
  let filename = 'discord_transcript.html';

  function fail(msg) {
    status.textContent = '';
    errorBox.style.display = 'block';
    errorBox.textContent = msg;
  }

  function waitForImages(doc, timeoutMs = 4000) {
    const imgs = [...doc.images].filter((i) => !i.complete);
    if (!imgs.length) return Promise.resolve();
    return new Promise((resolve) => {
      let left = imgs.length;
      const done = () => { if (--left <= 0) resolve(); };
      imgs.forEach((i) => { i.addEventListener('load', done, { once: true }); i.addEventListener('error', done, { once: true }); });
      setTimeout(resolve, timeoutMs);
    });
  }

  function doPrint() {
    try {
      frame.contentWindow.focus();
      frame.contentWindow.print();
    } catch (_) {
      window.print();
    }
  }

  btnPrint.addEventListener('click', doPrint);
  btnDownload.addEventListener('click', () => {
    const url = URL.createObjectURL(new Blob([html], { type: 'text/html;charset=utf-8' }));
    chrome.downloads.download({ url, filename, saveAs: false, conflictAction: 'uniquify' }, () => setTimeout(() => URL.revokeObjectURL(url), 60_000));
  });

  chrome.runtime.sendMessage({ type: 'FETCH_PRINT_HTML', tabId: srcTabId }, async (resp) => {
    if (chrome.runtime.lastError || !resp?.ok) {
      fail(`Could not load the transcript from the Discord tab (${chrome.runtime.lastError?.message || resp?.error || 'unknown error'}). Keep the Discord tab open and try the export again.`);
      return;
    }
    html = resp.html;
    filename = resp.filename || filename;
    document.title = `${resp.title || 'Discord transcript'} — Print / PDF`;
    frame.addEventListener('load', async () => {
      status.textContent = 'Waiting for images…';
      await waitForImages(frame.contentDocument);
      status.textContent = `${(resp.count ?? 0).toLocaleString()} messages ready`;
      btnPrint.disabled = false;
      btnDownload.disabled = false;
      if (autoPrint) setTimeout(doPrint, 150);
    }, { once: true });
    frame.srcdoc = html;
  });
})();
