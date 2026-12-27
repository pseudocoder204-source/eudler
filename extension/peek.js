// A page inside a card (peek), loaded from the extension's own page so the frame rules in
// background.js apply to it alone. The page inside says when it's ready (content.js); a site that
// won't show inside a frame never does, and then the card says so (Open still works).
const pass = new URLSearchParams(location.search).get('pass');
let url = null; // from background.js, for a pass it gave out
const note = document.getElementById('note');
const frame = document.getElementById('f');
let ready = false;
const t0 = Date.now();
const report = (ok, page = {}) => url && chrome.runtime.sendMessage({ board: 'ask', op: 'peekLog', args: { url, ok, ms: Date.now() - t0, ...page } }).catch(() => {});
window.addEventListener('message', (e) => {
  if (e.source !== frame.contentWindow || e.data?.board !== 'peekReady') return;
  ready = true;
  note.style.display = 'none';
  report(true, { title: e.data.title, at: e.data.at });
});
setTimeout(() => {
  if (ready) return;
  note.textContent = "This page doesn't show inside a card. Use Open to see it in a tab.";
  note.style.display = 'flex';
  parent.postMessage({ board: 'peekFailed' }, '*');
  report(false);
}, 10000);
chrome.runtime.sendMessage({ board: 'peekRules', pass }).then((r) => {
  if (r?.ok) frame.src = url = r.url;
}, () => {});
