// Eudler: the shell. The brain runs in a worker of the offscreen document (brain/main.js, built into
// dist/); this script is its hands in the browser:
//   - pages the brain reads: frames in the offscreen document (nothing on screen, nothing in your
//     history), or for a site that won't load in a frame, tabs in a minimized window
//   - your tabs: opening or switching to what you asked for; your history and bookmarks
//   - the talk key and the panel, from every tab (content.js), passed to the brain
// Every message to the brain is { id?, op, ... }; replies carry the same id. Events have no id.
importScripts('page-scripts.js');

const FRAME_TIMEOUT_MS = 6000; // a frame that shows nothing readable by then goes to a tab instead
const LOAD_TIMEOUT_MS = 15000;
let port = null;
const outbox = []; // messages for the brain while it's connecting
const pending = new Map(); // id -> { resolve, reject } for requests this script sent the brain
let nextId = 1;

// A build for the maker's own computer asks Claude Code there, through a small program Chrome starts,
// and needs no key. Only that build has the permission for it.
const CLAUDE_CODE = chrome.runtime.getManifest().permissions.includes('nativeMessaging');

// ---------- settings: only for the extension's own pages (your key is in there) ----------
chrome.storage.local.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' });
const getSettings = async () => (await chrome.storage.local.get('settings')).settings ?? {};
// Nothing starts, and nothing of yours is read, until you've agreed and given a key
const isSetUp = (s) => !!(s.agreed && (s.apiKey || CLAUDE_CODE));
chrome.storage.onChanged.addListener(async (c) => {
  if (!c.settings) return;
  if (isSetUp(c.settings.newValue ?? {})) {
    if (port) port.postMessage({ event: 'settings', settings: c.settings.newValue });
    else connect();
  }
});

// ---------- the brain's connection ----------
// The offscreen document opens it (so it can again when Chrome has stopped this script), and says
// something every 20s, which keeps this script running: it holds which pages are open.
chrome.runtime.onConnect.addListener(async (p) => {
  // Only the offscreen document itself: this connection is given your key. Not our script in a tab, and
  // not the one in the hidden frames there, which are websites (they have no tab, but their own address)
  if (p.name !== 'brain' || p.sender?.id !== chrome.runtime.id || p.sender.tab || p.sender.url !== chrome.runtime.getURL('offscreen.html')) return p.disconnect();
  const settings = await getSettings();
  if (!isSetUp(settings)) return p.disconnect();
  port = p;
  p.onMessage.addListener((m) => m.event !== 'alive' && onHelperMessage(m));
  p.onDisconnect.addListener(() => {
    if (port !== p) return;
    port = null;
    for (const q of pending.values()) q.reject(new Error('Eudler restarted: try again'));
    pending.clear();
  });
  p.postMessage({ event: 'settings', settings });
  p.postMessage({ event: 'hello', version: chrome.runtime.getManifest().version });
  for (const m of outbox.splice(0)) p.postMessage(m);
});
async function connect() {
  if (port || !isSetUp(await getSettings())) return;
  await toOffscreen({ op: 'brain' }).catch((e) => console.warn(`[eudler] the brain didn't start: ${e.message}`));
}
const send = (msg) => {
  if (port) return port.postMessage(msg);
  outbox.push(msg);
  if (outbox.length > 50) outbox.shift();
  connect();
};
// A request to the brain (the panel asking it to find something)
async function ask(op, args = {}) {
  if (!isSetUp(await getSettings())) {
    if (op === 'cards') return { cards: [] };
    openSetup();
    throw new Error('finish setting up first, in the tab that just opened');
  }
  const id = `x${nextId++}`;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    // (ref: what it's about, like a confirm card's number, which mustn't replace the message's own)
    send({ ...args, ref: args.id, id, op });
  });
}
const openSetup = () => chrome.runtime.openOptionsPage();

async function onHelperMessage(m) {
  // A reply to something this script asked
  if (m.reply && pending.has(m.reply)) {
    const p = pending.get(m.reply);
    pending.delete(m.reply);
    return m.error ? p.reject(new Error(m.error)) : p.resolve(m.result);
  }
  // A request from the helper
  if (m.id && OPS[m.op]) {
    try {
      const result = await OPS[m.op](m);
      send({ reply: m.id, result });
    } catch (e) {
      send({ reply: m.id, error: String(e?.message ?? e) });
    }
  } else if (m.id) send({ reply: m.id, error: `unknown op ${m.op}` });
  if (m.event === 'download' || m.event === 'failed') chrome.runtime.sendMessage({ to: 'settings', ...m }).catch(() => {});
  // Something for the orb in a tab
  if (m.event === 'ui' && m.tabId != null) chrome.tabs.sendMessage(m.tabId, { board: 'ui', ...m.ui }, { frameId: 0 }).catch(() => {});
}

chrome.runtime.onStartup.addListener(connect);
chrome.runtime.onInstalled.addListener(({ reason }) => (reason === 'install' ? openSetup() : connect()));
connect();
// After a reset the extension starts again: show the first page
chrome.storage.local.get('justReset').then((r) => r.justReset && openSetup());
// The first half of a reset (settings.js does the rest): stop everything that has files open
async function stopAll() {
  outbox.length = 0;
  if (await chrome.offscreen.hasDocument()) await chrome.offscreen.closeDocument();
  offscreenReady = null;
}

// Your history since a moment, oldest first, each visit with the page it came from; and bookmarks
const DAY_MS = 86400e3;
async function readHistory(since) {
  // A day earlier too, only to know where the new visits came from
  const items = await chrome.history.search({ text: '', startTime: Math.max(0, since - DAY_MS), maxResults: 1_000_000 });
  const urls = new Map(); // visit id -> link
  const visits = [];
  const web = items.filter((i) => /^https?:/.test(i.url ?? ''));
  for (let at = 0; at < web.length; at += 200) {
    await Promise.all(web.slice(at, at + 200).map(async (i) => {
      for (const v of await chrome.history.getVisits({ url: i.url })) {
        urls.set(v.visitId, i.url);
        if (v.visitTime > since) visits.push({ url: i.url, title: i.title ?? '', time: Math.round(v.visitTime), typed: v.transition === 'typed', ref: v.referringVisitId });
      }
    }));
  }
  visits.sort((a, b) => a.time - b.time);
  const bookmarks = [];
  const walk = (n, folder) => {
    if (n.url && /^https?:/.test(n.url)) bookmarks.push({ url: n.url, name: n.title ?? '', folder, added: n.dateAdded ?? null });
    for (const c of n.children ?? []) walk(c, n.title ? (folder ? `${folder} / ${n.title}` : n.title) : folder);
  };
  for (const root of await chrome.bookmarks.getTree()) walk(root, '');
  return { visits: visits.map(({ ref, ...v }) => ({ ...v, from: urls.get(ref) ?? null })), bookmarks };
}

// ---------- pages the helper reads ----------
// A page is { kind: 'frame', key } (offscreen iframe) or { kind: 'tab', tabId }. The helper names
// them by a page id we give out.
const pages = new Map(); // pageId -> page
let pageSeq = 1;
let offscreenReady = null;
let workerWindow = null;

function ensureOffscreen() {
  offscreenReady ??= (async () => {
    // Frames there may show any site: the two headers that forbid it are dropped for requests that
    // come from no tab (only the offscreen document's), and those requests are asked as pages
    const rules = await chrome.declarativeNetRequest.getSessionRules();
    if (!rules.some((r) => r.id === 1)) {
      await chrome.declarativeNetRequest.updateSessionRules({
        addRules: [{
          id: 1,
          priority: 1,
          action: {
            type: 'modifyHeaders',
            responseHeaders: [{ header: 'x-frame-options', operation: 'remove' }, { header: 'content-security-policy', operation: 'remove' }],
            requestHeaders: [{ header: 'sec-fetch-dest', operation: 'set', value: 'document' }, { header: 'sec-fetch-site', operation: 'set', value: 'none' }],
          },
          condition: { resourceTypes: ['sub_frame'], tabIds: [chrome.tabs.TAB_ID_NONE] },
        }],
      });
    }
    if (!(await chrome.offscreen.hasDocument())) {
      await chrome.offscreen.createDocument({ url: 'offscreen.html', reasons: ['DOM_SCRAPING', 'USER_MEDIA', 'WORKERS'], justification: 'Read your pages ahead of time; hear you while you hold the talk key' });
    }
  })().catch((e) => {
    offscreenReady = null;
    throw e;
  });
  return offscreenReady;
}
const toOffscreen = async (msg) => {
  await ensureOffscreen();
  const r = await chrome.runtime.sendMessage({ to: 'offscreen', ...msg });
  if (r?.error) throw new Error(r.error);
  return r;
};

async function ensureWorkerWindow() {
  if (workerWindow != null) {
    try {
      await chrome.windows.get(workerWindow);
      return workerWindow;
    } catch {
      workerWindow = null;
    }
  }
  const w = await chrome.windows.create({ url: 'about:blank', state: 'minimized', focused: false });
  workerWindow = w.id;
  return w.id;
}

// Sites learned to need a tab: TAB_AFTER frame failures in a row (one can be a slow moment, and a
// hidden tab reads many pages worse than a frame: some never get past "Loading"), kept across
// restarts for TAB_FOR, then frames are tried again. host -> until (ms)
const TAB_AFTER = 3;
const TAB_FOR = 24 * 3600e3;
const tabOnlyUntil = new Map();
const frameFails = new Map();
chrome.storage.local.remove('tabOnly'); // the old list (any one failure, forever)
chrome.storage.local.get('tabOnlyUntil').then(({ tabOnlyUntil: t }) => Object.entries(t ?? {}).forEach(([h, u]) => tabOnlyUntil.set(h, u)));
const tabOnly = { has: (host) => (tabOnlyUntil.get(host) ?? 0) > Date.now() };
const saveTabOnly = () => chrome.storage.local.set({ tabOnlyUntil: Object.fromEntries(tabOnlyUntil) });
const frameWorked = (host) => frameFails.delete(host);
const rememberTabOnly = (host) => {
  const n = (frameFails.get(host) ?? 0) + 1;
  frameFails.set(host, n);
  if (n < TAB_AFTER) return;
  frameFails.delete(host);
  tabOnlyUntil.set(host, Date.now() + TAB_FOR);
  saveTabOnly();
};

function waitTabLoad(tabId, timeoutMs = LOAD_TIMEOUT_MS) {
  return new Promise((resolve) => {
    const done = (r) => {
      chrome.webNavigation.onCompleted.removeListener(ok);
      chrome.webNavigation.onErrorOccurred.removeListener(bad);
      clearTimeout(timer);
      resolve(r);
    };
    const ok = (d) => d.tabId === tabId && d.frameId === 0 && !d.url.startsWith('about:') && done({ ok: true, url: d.url });
    const bad = (d) => d.tabId === tabId && d.frameId === 0 && !/ERR_ABORTED/.test(d.error) && done({ ok: false, error: d.error });
    const timer = setTimeout(() => done({ ok: true, slow: true }), timeoutMs);
    chrome.webNavigation.onCompleted.addListener(ok);
    chrome.webNavigation.onErrorOccurred.addListener(bad);
  });
}

async function tabState(tabId) {
  const t = await chrome.tabs.get(tabId);
  return { url: t.url ?? t.pendingUrl ?? '', title: t.title ?? '', loading: t.status === 'loading' };
}

// Claude Code on this computer (CLAUDE_CODE builds): one connection, answers matched by number
let claudeCode = null;
const asked = new Map();
function askClaudeCode(m, onPart) {
  if (!CLAUDE_CODE) throw new Error('not in this build');
  if (!claudeCode) {
    const p = (claudeCode = chrome.runtime.connectNative('com.eudler.claude_code'));
    p.onMessage.addListener(({ part, reply, result, error, ...rest }) => {
      if (part) return asked.get(part)?.onPart?.(rest);
      const q = asked.get(reply);
      asked.delete(reply);
      error ? q?.reject(new Error(error)) : q?.resolve(result);
    });
    p.onDisconnect.addListener(() => {
      const why = chrome.runtime.lastError?.message ?? 'it stopped';
      claudeCode = null;
      for (const q of asked.values()) q.reject(new Error(`Claude Code didn't answer: ${why}`));
      asked.clear();
    });
  }
  return new Promise((resolve, reject) => {
    asked.set(m.id, { resolve, reject, onPart });
    claudeCode.postMessage(m);
  });
}

// ---------- the voice: the browser's own, or in a CLAUDE_CODE build the one on this computer ----------
let saying = 0; // the latest thing to say; whatever is older is dropped
async function sayAloud(text) {
  if (talking) return { ok: true }; // not while you hold the talk key: the panel shows it
  const mine = ++saying;
  if (CLAUDE_CODE) {
    let first = true;
    const r = await askClaudeCode({ id: `voice${mine}`, op: 'voice', text }, ({ audio, rate }) => {
      if (mine !== saying) return;
      toOffscreen({ op: 'play', audio, rate, first }).catch((e) => console.warn(`[eudler] voice: ${e.message}`));
      first = false;
    }).catch(() => null);
    if (r?.ok || !first || mine !== saying) return { ok: true };
  }
  return toOffscreen({ op: 'say', text });
}
async function hush() {
  saying++;
  claudeCode?.postMessage({ op: 'voice.stop' });
  return offscreenReady ? toOffscreen({ op: 'hush' }) : { ok: true };
}

const OPS = {
  claude: askClaudeCode,
  'claude.warm': askClaudeCode,

  // A fresh page for reading. The helper releases it with page.close.
  'page.open': async () => {
    const pageId = `p${pageSeq++}`;
    pages.set(pageId, { kind: null });
    return { pageId };
  },

  // Load a link: in a frame unless the site is known to need a tab, or the frame shows nothing
  'page.load': async ({ pageId, url, via }) => {
    const p = pages.get(pageId);
    if (!p) throw new Error('no such page');
    const host = new URL(url).host;
    // Sites you said never to read
    const never = (await getSettings()).neverRead ?? [];
    const site = new URL(url).hostname;
    if (never.some((d) => site === d || site.endsWith(`.${d}`))) throw new Error('you chose never to read this site');
    if (via !== 'tab' && !tabOnly.has(host) && p.kind !== 'tab') {
      p.kind = 'frame';
      p.key ??= pageId;
      // toOffscreen throws on the frame's "nothing readable": that is the case the tab is for
      const r = await toOffscreen({ op: 'load', key: p.key, url, timeoutMs: FRAME_TIMEOUT_MS }).catch((err) => ({ ok: false, error: err.message }));
      if (r.ok) {
        frameWorked(host);
        p.state = r.state;
        return { ok: true, via: 'frame', ...r.state };
      }
      // Nothing readable in a frame: a tab this time; after TAB_AFTER in a row, for a day
      rememberTabOnly(host);
      await toOffscreen({ op: 'close', key: p.key }).catch(() => {});
      p.kind = null;
    }
    if (p.kind !== 'tab') {
      const windowId = await ensureWorkerWindow();
      const t = await chrome.tabs.create({ windowId, url: 'about:blank', active: false });
      p.kind = 'tab';
      p.tabId = t.id;
    }
    const waiting = waitTabLoad(p.tabId);
    await chrome.tabs.update(p.tabId, { url });
    send({ event: 'visitByBoard', url, at: Date.now() }); // so history import can leave it out
    const r = await waiting;
    return { ...r, via: 'tab', ...(await tabState(p.tabId)) };
  },

  'page.state': async ({ pageId }) => {
    const p = pages.get(pageId);
    if (!p) throw new Error('no such page');
    if (p.kind === 'tab') return tabState(p.tabId);
    if (p.kind === 'frame') return (await toOffscreen({ op: 'state', key: p.key })).state;
    return { url: 'about:blank', title: '', loading: false };
  },

  // Run one of the page scripts by name (page-scripts.js), in the extension's own world
  'page.run': async ({ pageId, name, arg }) => {
    const p = pages.get(pageId);
    if (!p) throw new Error('no such page');
    if (!self.PAGE_SCRIPTS[name]) throw new Error(`no page script ${name}`);
    if (p.kind === 'frame') return (await toOffscreen({ op: 'run', key: p.key, name, arg })).result;
    if (p.kind !== 'tab') throw new Error('nothing loaded');
    const [r] = await chrome.scripting.executeScript({ target: { tabId: p.tabId }, world: 'ISOLATED', func: self.PAGE_SCRIPTS[name], args: [arg ?? null] });
    return r?.result;
  },

  'page.back': async ({ pageId }) => {
    const p = pages.get(pageId);
    if (p?.kind === 'tab') {
      await chrome.tabs.goBack(p.tabId);
      return { ok: true };
    }
    if (p?.kind === 'frame') return toOffscreen({ op: 'back', key: p.key });
    return { ok: false, error: 'nothing to go back to' };
  },

  // Real input (clicks by position, keys, typed text): only tabs, through the debugger, attached
  // just for the moment it takes
  'tab.list': async () => (await chrome.tabs.query({})).map((t) => ({ id: t.id, url: t.url, title: t.title, windowId: t.windowId })),
  'debugger.hold': ({ tabId, on }) => holdDebugger(tabId, on),
  'page.input': async ({ pageId, events }) => {
    const p = pages.get(pageId);
    const tabId = p?.kind === 'tab' ? p.tabId : p?.userTab;
    if (tabId == null) throw new Error('typing and clicking by position need a tab');
    return withDebugger(tabId, events);
  },

  'page.close': async ({ pageId }) => {
    const p = pages.get(pageId);
    pages.delete(pageId);
    if (p?.kind === 'frame') await toOffscreen({ op: 'close', key: p.key }).catch(() => {});
    if (p?.kind === 'tab') await chrome.tabs.remove(p.tabId).catch(() => {});
    return { ok: true };
  },

  // ---------- your tabs ----------
  // Open what you asked for: switch to it if it's already open, else a new tab next to yours.
  'tab.open': async ({ url, group }) => {
    const [cur] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    const norm = (u) => String(u ?? '').replace(/#.*$/, '').replace(/\/$/, '');
    const open = (await chrome.tabs.query({})).find((t) => t.windowId !== workerWindow && norm(t.url) === norm(url));
    let tab;
    if (open) {
      tab = await chrome.tabs.update(open.id, { active: true });
      await chrome.windows.update(open.windowId, { focused: true });
    } else {
      tab = await chrome.tabs.create({ url, active: true, ...(cur && cur.windowId !== workerWindow ? { windowId: cur.windowId, index: cur.index + 1 } : {}) });
    }
    if (group) await groupTab(tab.id, group).catch(() => {});
    return { tabId: tab.id, switched: !!open };
  },
  // The tab groups in a tab's window, by name (so a class keeps one group)
  'tab.groups': async ({ tabId }) => {
    const tab = await chrome.tabs.get(tabId);
    return { names: (await chrome.tabGroups.query({ windowId: tab.windowId })).map((g) => g.title).filter(Boolean) };
  },
  'tab.group': async ({ tabId, name }) => {
    await groupTab(tabId, name);
    return { ok: true };
  },
  'tab.close': async ({ tabId }) => {
    await chrome.tabs.remove(tabId);
    return { ok: true };
  },
  // A page id for one of your tabs, so the helper can read it (the check after opening)
  'tab.page': async ({ tabId }) => {
    const pageId = `p${pageSeq++}`;
    pages.set(pageId, { kind: 'tab', tabId, user: true, userTab: tabId });
    return { pageId };
  },
  'history.read': ({ since }) => readHistory(since),
  chime: async () => toOffscreen({ op: 'chime' }),
  say: ({ text }) => sayAloud(text),
  hush,
  // Tab groups by voice. name: the new name (rename), or which group (close; "" = the tab's own)
  'tab.groupCommand': async ({ tabId, what, name }) => {
    const tab = tabId != null ? await chrome.tabs.get(tabId) : (await chrome.tabs.query({ active: true, lastFocusedWindow: true }))[0];
    const own = tab.groupId !== chrome.tabGroups.TAB_GROUP_ID_NONE ? await chrome.tabGroups.get(tab.groupId) : null;
    const norm = (s) => String(s ?? '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
    if (what === 'ungroup') {
      if (!own) return { say: "This tab isn't in a group." };
      await chrome.tabs.ungroup(tab.id);
      return { say: `Took it out of "${own.title}".` };
    }
    if (what === 'rename group') {
      if (!own) return { say: "This tab isn't in a group." };
      await chrome.tabGroups.update(own.id, { title: name });
      return { say: `Renamed "${own.title}" to "${name}".` };
    }
    if (what === 'close group') {
      let g = own;
      if (norm(name)) {
        const all = await chrome.tabGroups.query({ windowId: tab.windowId });
        g = all.find((x) => norm(x.title) === norm(name)) ?? all.find((x) => norm(x.title).includes(norm(name)) || norm(name).includes(norm(x.title)));
      }
      if (!g) return { say: name ? `There's no group called "${name}" here.` : "This tab isn't in a group." };
      const tabs = await chrome.tabs.query({ groupId: g.id });
      await chrome.tabs.remove(tabs.map((t) => t.id));
      return { say: `Closed "${g.title}" (${tabs.length} tab${tabs.length === 1 ? '' : 's'}).` };
    }
    throw new Error(`unknown tab group instruction "${what}"`);
  },
  'tab.get': async ({ tabId }) => {
    const t = tabId == null ? null : await chrome.tabs.get(tabId).catch(() => null);
    return t ? { tabId: t.id, url: t.url, title: t.title } : null;
  },
  'tab.active': async () => {
    const [t] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    return t ? { tabId: t.id, url: t.url, title: t.title } : null;
  },
};

// Your tab goes into a group named for what it belongs to (made if missing)
async function groupTab(tabId, name) {
  const tab = await chrome.tabs.get(tabId);
  const groups = await chrome.tabGroups.query({ windowId: tab.windowId, title: name });
  if (groups[0]) await chrome.tabs.group({ tabIds: [tabId], groupId: groups[0].id });
  else {
    const groupId = await chrome.tabs.group({ tabIds: [tabId], createProperties: { windowId: tab.windowId } });
    await chrome.tabGroups.update(groupId, { title: name });
  }
}

// Tabs the debugger stays attached to while the board acts on them. Attaching shows Chrome's
// "is debugging this browser" bar, which moves the page: attaching once for the whole task (and
// measuring after) keeps clicks where they were aimed.
const held = new Set();
chrome.debugger.onDetach.addListener((src) => held.delete(src.tabId));
async function holdDebugger(tabId, on) {
  const target = { tabId };
  if (on && !held.has(tabId)) {
    await chrome.debugger.attach(target, '1.3');
    held.add(tabId);
    await new Promise((r) => setTimeout(r, 400)); // let the bar appear and the page settle
  } else if (!on && held.has(tabId)) {
    held.delete(tabId);
    await chrome.debugger.detach(target).catch(() => {});
  }
  return { ok: true };
}

async function withDebugger(tabId, events) {
  const target = { tabId };
  const mine = !held.has(tabId);
  if (mine) await chrome.debugger.attach(target, '1.3');
  try {
    for (const e of events) {
      if (e.type === 'text') await chrome.debugger.sendCommand(target, 'Input.insertText', { text: e.text });
      else if (e.type === 'mouse') {
        for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) {
          await chrome.debugger.sendCommand(target, 'Input.dispatchMouseEvent', { type, x: e.x, y: e.y, button: 'left', clickCount: e.clickCount ?? 1 });
        }
      } else if (e.type === 'key') {
        const text = e.key === 'Enter' ? '\r' : undefined;
        await chrome.debugger.sendCommand(target, 'Input.dispatchKeyEvent', { type: text ? 'keyDown' : 'rawKeyDown', key: e.key, code: e.key, windowsVirtualKeyCode: VK[e.key] ?? 0, text });
        await chrome.debugger.sendCommand(target, 'Input.dispatchKeyEvent', { type: 'keyUp', key: e.key, code: e.key, windowsVirtualKeyCode: VK[e.key] ?? 0 });
      }
    }
  } finally {
    if (mine) await chrome.debugger.detach(target).catch(() => {});
  }
  return { ok: true };
}
const VK = { Enter: 13, Escape: 27, Tab: 9, Backspace: 8, ArrowDown: 40, ArrowUp: 38, ArrowLeft: 37, ArrowRight: 39 };

// Pages in a tab report their address and title as they change (the helper keeps them for the
// synchronous getURL/getTitle the agent code uses), and when their document is ready
chrome.tabs.onUpdated.addListener((tabId, info, tab) => {
  for (const [pageId, p] of pages) {
    if (p.kind === 'tab' && p.tabId === tabId && (info.url || info.title || info.status)) {
      send({ event: 'page', pageId, url: tab.url, title: tab.title, loading: tab.status === 'loading' });
    }
  }
});
chrome.webNavigation.onDOMContentLoaded.addListener((d) => {
  if (d.frameId !== 0) return;
  for (const [pageId, p] of pages) if (p.kind === 'tab' && p.tabId === d.tabId) send({ event: 'dom-ready', pageId, url: d.url });
});
chrome.tabs.onRemoved.addListener((tabId) => {
  for (const [pageId, p] of pages) if (p.kind === 'tab' && p.tabId === tabId) pages.delete(pageId);
});

// ---------- talking: the mic in the offscreen document, the words from the helper ----------
const toTab = (tabId, ui) => chrome.tabs.sendMessage(tabId, { board: 'ui', ...ui }, { frameId: 0 }).catch(() => {});
let talking = null; // the start's promise, so an end waits for it
let micAsked = 0;
function talk(phase, tabId) {
  if (phase === 'start') {
    // The key itself stops the voice, before anything is heard: a tap is enough to quiet it
    hush().catch(() => {});
    if (CLAUDE_CODE) getSettings().then((s) => s.voice !== false && askClaudeCode({ id: 'voiceWarm', op: 'voice.warm' })).catch(() => {}); // ready by the answer
    talking = toOffscreen({ op: 'micStart' }).catch((e) => ({ ok: false, error: e.message }));
    talking.then((r) => {
      if (r.ok) return;
      if (r.error === 'not allowed') {
        toTab(tabId, { caption: 'Eudler needs the microphone: allow it in the tab that just opened.', hide: true });
        // Chrome asks for the mic only on a page you can see; once is enough
        if (Date.now() - micAsked > 60000) {
          micAsked = Date.now();
          openSetup();
        }
      } else toTab(tabId, { caption: `No microphone (${r.error})`, hide: true });
    });
    return;
  }
  const started = talking;
  talking = null;
  if (!started) return;
  if (phase === 'cancel') return void started.then(async () => toOffscreen({ op: 'micCancel', keep: (await getSettings()).keepMic }).catch(() => {}));
  // End: the recording goes to the helper, which hears it, shows your words, and finds what you asked
  started.then(async (s) => {
    if (!s.ok) return;
    const rec = await toOffscreen({ op: 'micEnd', keep: (await getSettings()).keepMic }).catch((e) => ({ ok: false, error: e.message }));
    if (!rec.ok) return toTab(tabId, { hide: true });
    try {
      const r = await ask('hear', { audio: rec.audio, samples: rec.samples, heldMs: rec.heldMs, rate: rec.rate, tabId });
      toTab(tabId, r?.heard ? { result: r.result } : { caption: "I didn't catch that.", hide: true });
    } catch (e) {
      toTab(tabId, { caption: `Something went wrong: ${e.message}`, hide: true });
    }
  });
}

// ---------- the panel and the talk key, from tabs ----------
// What the panel in a page may ask of the brain; everything else is for the settings page
const passes = new Map(); // pass -> the page it opens in a card
const PASS_MS = 10_000;
const FROM_PAGES = new Set(['find', 'pick', 'dismiss', 'cards', 'openUrl', 'suggestOpen', 'suggestDismiss', 'actConfirm', 'actStop', 'peekLog']);
chrome.runtime.onMessage.addListener((m, sender, reply) => {
  if (m.to === 'offscreen') return false;
  // Frames in the offscreen document report their pages' state
  if (m.board === 'frameState') {
    for (const [pageId, p] of pages) if (p.kind === 'frame' && p.key === m.key) send({ event: 'page', pageId, ...m.state });
    if (m.ready) for (const [pageId, p] of pages) if (p.kind === 'frame' && p.key === m.key) send({ event: 'dom-ready', pageId, url: m.state.url });
    return false;
  }
  if (m.board === 'talk') {
    send({ event: 'talk', phase: m.phase, tabId: sender.tab?.id, url: sender.tab?.url, at: m.at });
    // The orb answers at once, in the tab's top frame (the key may have been pressed in an inner one)
    if (sender.tab?.id != null) toTab(sender.tab.id, m.phase === 'start' ? { listening: true } : m.phase === 'cancel' ? { hide: true } : { caption: 'Thinking…' });
    talk(m.phase, sender.tab?.id);
    return false;
  }
  // A peek (a page inside a card) is loaded by the extension's own page: frames it starts are asked
  // for as pages, with the headers that keep sites out of frames removed (the same as reading
  // ahead), and only those frames
  // It takes a pass, given to a card on a page and good once: without it a website could put any
  // page you're signed in to inside itself through peek.html
  if (m.board === 'peekPass') {
    if (sender.frameId !== 0 || !sender.tab || !/^https?:/i.test(m.url ?? '')) return false;
    const pass = crypto.randomUUID();
    passes.set(pass, m.url);
    setTimeout(() => passes.delete(pass), PASS_MS);
    reply({ pass });
    return false;
  }
  if (m.board === 'peekRules') {
    const url = passes.get(m.pass);
    passes.delete(m.pass);
    if (!url || !sender.url?.startsWith(chrome.runtime.getURL('peek.html'))) {
      reply({ ok: false });
      return false;
    }
    chrome.declarativeNetRequest.getSessionRules().then(async (rules) => {
      if (!rules.some((r) => r.id === 2)) {
        await chrome.declarativeNetRequest.updateSessionRules({
          addRules: [{
            id: 2,
            priority: 1,
            action: {
              type: 'modifyHeaders',
              responseHeaders: [{ header: 'x-frame-options', operation: 'remove' }, { header: 'content-security-policy', operation: 'remove' }],
              requestHeaders: [{ header: 'sec-fetch-dest', operation: 'set', value: 'document' }, { header: 'sec-fetch-site', operation: 'set', value: 'none' }],
            },
            condition: { resourceTypes: ['sub_frame'], initiatorDomains: [chrome.runtime.id] },
          }],
        });
      }
    }).then(() => reply({ ok: true, url }), (e) => reply({ ok: false, error: e.message }));
    return true;
  }
  if (m.board === 'talkKey') {
    getSettings().then((s) => reply({ key: s.talkKey }));
    return true;
  }
  // The settings page (one of our own, never a web page's script)
  if (m.board === 'settings') {
    if (!sender.url?.startsWith(chrome.runtime.getURL('settings.html'))) return false;
    if (m.op === 'reset') {
      stopAll().then(() => reply({ ok: true }), (e) => reply({ ok: false, error: e.message }));
      return true;
    }
    ask(m.op, m.args).then((r) => reply({ ok: true, r }), (e) => reply({ ok: false, error: e.message }));
    return true;
  }
  // The orb's typed request, a pick, a dismiss: passed to the helper, its answer back to the tab
  if (m.board === 'ask') {
    if (!FROM_PAGES.has(m.op)) return false;
    ask(m.op, { ...m.args, tabId: sender.tab?.id }).then((r) => reply({ ok: true, r }), (e) => reply({ ok: false, error: e.message }));
    return true;
  }
  return false;
});
