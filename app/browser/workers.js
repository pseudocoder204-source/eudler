// Hidden worker windows: where the agent browses, using your own logins (the same saved session
// the board cards use). They're muted, can't download anything, and links that would open a new
// tab open in the same window instead. At most MAX run at once; idle ones are reused.
// In the Chrome shell the helper sets a remote pool instead (helper/remote-page.js): tabs in Chrome.
let remote = null;
const setRemote = (pool) => { remote = pool; };
const { BrowserWindow } = require('electron');
const { Cdp } = require('./cdp');

const PARTITION = 'persist:main';
const MAX = 3;
const IDLE_CLOSE_MS = 60_000;

const idle = [];     // windows ready to reuse
const waiting = [];  // callers waiting for a free window
let busy = 0;
const workerPages = new WeakSet();
const workerIds = new Set();
const SKIPPED = new Set(['image', 'media', 'font']);
let downloadGuard = false;

function create() {
  const win = new BrowserWindow({
    show: false,
    width: 1280,
    height: 900,
    webPreferences: {
      offscreen: true, // drawn into memory, never on screen: screenshots take ~0.2s instead of 4s+
      partition: PARTITION,
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false, // hidden pages run at full speed
    },
  });
  const wc = win.webContents;
  wc.setAudioMuted(true);
  wc.setFrameRate(10); // nobody watches these pages live, so draw them slowly to save the CPU
  wc.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) setImmediate(() => wc.loadURL(url).catch(() => {}));
    return { action: 'deny' };
  });
  workerPages.add(wc);
  workerIds.add(wc.id);
  wc.once('destroyed', () => workerIds.delete(wc.id));
  if (!downloadGuard) {
    downloadGuard = true; // one listener for the shared session; it only blocks downloads started by workers
    wc.session.on('will-download', (event, _item, source) => {
      if (workerPages.has(source)) event.preventDefault();
    });
    // Nobody looks at worker pages: they don't fetch pictures, video or fonts (the page's text and
    // structure load as usual). Board cards share the session and are left alone.
    wc.session.webRequest.onBeforeRequest((details, cb) => {
      cb({ cancel: workerIds.has(details.webContentsId) && SKIPPED.has(details.resourceType) });
    });
  }
  Cdp.for(wc).dismissDialogs().catch(() => {});
  return win;
}

// Get a worker window. Call release() when done (in a finally block).
async function acquire() {
  if (remote) return remote.acquire();
  if (busy >= MAX) await new Promise((resolve) => waiting.push(resolve));
  busy++;
  let win = idle.pop();
  while (win && win.isDestroyed()) win = idle.pop();
  if (win) clearTimeout(win.closeTimer);
  else win = create();
  let released = false;
  return {
    win,
    wc: win.webContents,
    release() {
      if (released) return;
      released = true;
      busy--;
      if (!win.isDestroyed()) {
        win.webContents.loadURL('about:blank').catch(() => {});
        win.closeTimer = setTimeout(() => {
          const i = idle.indexOf(win);
          if (i >= 0) idle.splice(i, 1);
          if (!win.isDestroyed()) win.destroy();
        }, IDLE_CLOSE_MS);
        idle.push(win);
      }
      waiting.shift()?.();
    },
  };
}

function closeAll() {
  remote?.closeAll();
  for (const win of idle.splice(0)) if (!win.isDestroyed()) win.destroy();
}

module.exports = { acquire, closeAll, setRemote, PARTITION };
