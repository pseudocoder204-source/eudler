// The brain itself, wherever it runs: in the helper (helper/host.js, Node) or inside the extension
// (extension/brain/main.js, a worker). Memory, the finder, the index, reading ahead, the work map,
// acting and suggestions are the same; what differs comes in as `platform`:
//   bridge          call / send / handle / onEvent / track / untrack (bridge.js, or its twin there)
//   memory, ears, mouth, log
//   importHistory({ memory, skip, log }) -> how many new visits
//   keepRecording(pcm)   optional: keep the last recording, for checking the mic
//   readAhead            false: nothing is read ahead of time
const { RemotePage, RemotePool } = require('./remote-page');
const workers = require('../browser/workers');
const { Facts } = require('../context/facts');
const { Resolver } = require('../context/resolver');
const { namesInYourThings } = require('../context/meaning');
const { Finder } = require('../agent/finder');
const { Preread } = require('../agent/preread');
const { Index } = require('../agent/index');
const { Accounts } = require('./accounts');
const { Groups } = require('../agent/groups');
const { Cards } = require('../agent/cards');
const { Suggest } = require('../agent/suggest');
const { act } = require('../agent/act');
const { answerFromPage } = require('../agent/page-answer');
const { WorkMap } = require('../agent/workmap');

function startBrain(platform) {
  const { bridge, memory, ears, mouth, log } = platform;
  workers.setRemote(new RemotePool(bridge));

  // ---------- the brain ----------
  // Links stored before the move to Chrome may number accounts as Electron did: fixed on the way out
  const accounts = new Accounts(memory);
  const rawCall = bridge.call.bind(bridge);
  bridge.call = (op, args = {}, ...rest) => {
    if ((op === 'page.load' || op === 'tab.open') && args.url) {
      const fixed = accounts.fix(args.url);
      if (fixed !== args.url) log(`[accounts] ${args.url} → account ${new URL(fixed).pathname.match(/\/u\/(\d+)/)?.[1] ?? new URL(fixed).searchParams.get('authuser')}`);
      args = { ...args, url: fixed };
    }
    return rawCall(op, args, ...rest);
  };
  const facts = new Facts(memory);
  const cards = new Cards(new WorkMap(memory));
  const groups = new Groups(memory, { log }); // (after the work map, which makes the tables it reads)
  const finder = new Finder({ memory, facts, resolver: new Resolver(memory, facts, { meaning: namesInYourThings }), log });
  finder.preread = new Preread({ memory, finder, log });
  finder.index = new Index(memory);
  let indexing = null;
  const reindex = () => {
    if (indexing) return;
    indexing = setTimeout(async () => {
      try {
        const r = finder.index.build();
        const n = await finder.index.embedMissing();
        log(`[index] ${r.places} places, ${r.things} things${n ? `, ${n} new meanings` : ''}`);
      } catch (err) {
        log('[index]', err.message);
      } finally {
        indexing = null;
      }
    }, 3000);
  };
  finder.preread.onRead = reindex;
  reindex();
  // Reading ahead starts once Chrome is connected (it reads through Chrome)
  let started = false;
  bridge.onEvent((m) => {
    if (m.event === 'hello' && !started) {
      started = true;
      log(`[helper] Chrome connected (extension ${m.version})`);
      if (platform.readAhead !== false) finder.preread.start();
      // The speech model loads once (~0.3s) and stays ready
      ears.start().catch((err) => log('[ears]', err.message));
      mouth.start();
    }
  });

  // Pages the board loaded in tabs, so the history import can leave them out (not your visits). Kept
  // in Memory for a while, so a restart between loading and importing doesn't lose them.
  const BOARD_VISITS_MS = 3600e3;
  const boardVisits = (() => {
    try {
      return JSON.parse(memory.getMeta('board:visits') ?? '[]').filter((v) => Date.now() - v.at < BOARD_VISITS_MS);
    } catch {
      return [];
    }
  })();
  bridge.onEvent((m) => {
    if (m.event !== 'visitByBoard') return;
    boardVisits.push({ url: m.url, at: m.at });
    while (boardVisits.length && Date.now() - boardVisits[0].at > BOARD_VISITS_MS) boardVisits.shift();
    memory.setMeta('board:visits', JSON.stringify(boardVisits));
  });

  // ---------- your history: caught up from Chrome every few minutes ----------
  // Only new visits each time. How it's read depends on where the brain runs (platform.importHistory:
  // Chrome's files from the helper, chrome.history in the extension); resolves how many were new.
  const IMPORT_EVERY_MS = 5 * 60_000;
  let importing = null;
  let firstImport = null;
  function importHistory() {
    importing ??= (async () => {
      const t0 = Date.now();
      try {
        const added = await platform.importHistory({ memory, skip: boardVisits, log });
        if (added) {
          log(`[memory] ${added} new visits from Chrome in ${Date.now() - t0}ms`);
          reindex();
        }
        return added;
      } catch (err) {
        log('[memory] import failed:', err.message);
        return 0;
      } finally {
        importing = null;
      }
    })();
    return importing;
  }
  bridge.onEvent((m) => {
    if (m.event !== 'hello' || importHistory.timer) return;
    // The first time there is nothing to look in yet: read at once, and a request waits for it (find)
    if (memory.db.prepare('SELECT 1 FROM visits LIMIT 1').get()) setTimeout(importHistory, 20_000);
    else firstImport = importHistory();
    importHistory.timer = setInterval(importHistory, IMPORT_EVERY_MS);
  });

  // ---------- suggestions: the board speaks up on its own, quietly ----------
  // Looked for every few minutes; shown on the tab in front of you, never while you're asking for
  // something. Urgent ones (an exact deadline under 2 hours away) chime.
  const SUGGEST_EVERY_MS = 5 * 60_000;
  const suggest = new Suggest(memory, finder.index, { log });
  let lastAsked = 0; // when you last asked for something (a suggestion doesn't cut in right after)
  async function suggestNow(sample = null, tabId = null) {
    if (finding || Date.now() - lastAsked < 60_000) return;
    try {
      const s = sample ?? (await suggest.next());
      if (!s || finding) return;
      const tab = tabId ? { tabId, url: 'https://' } : await activeTab();
      if (!tab?.tabId || !/^https?:/.test(tab.url ?? '')) return;
      const id = suggest.shown(s);
      ui(tab.tabId, { suggest: { id, title: s.title, why: s.why, urgent: s.urgent } });
      if (s.urgent) bridge.call('chime', {}).catch(() => {});
      suggestNow.pending.set(id, s);
    } catch (err) {
      log('[suggest] failed:', err.message);
    }
  }
  suggestNow.pending = new Map(); // id -> the suggestion, for opening it
  bridge.onEvent((m) => {
    if (m.event !== 'hello' || suggestNow.timer) return;
    setTimeout(suggestNow, 90_000);
    suggestNow.timer = setInterval(suggestNow, SUGGEST_EVERY_MS);
  });

  // ---------- requests ----------
  let finding = null;
  const ui = (tabId, msg) => tabId != null && bridge.send({ event: 'ui', tabId, ui: msg });
  const activeTab = () => bridge.call('tab.active', {}, 5000).catch(() => null);

  async function pageForTab(tabId) {
    const { pageId } = await bridge.call('tab.page', { tabId });
    const page = bridge.track(new RemotePage(bridge.call, pageId, { userTab: tabId }));
    const s = await bridge.call('page.state', { pageId }).catch(() => null);
    if (s) page.state = s;
    return page;
  }

  // Open what the finder chose, as a tab; then the check on that tab, the item's row clicked when
  // it has no link of its own
  async function groupOpened(tabId, open) {
    try {
      const { names } = await bridge.call('tab.groups', { tabId });
      const name = await groups.nameFor(open, names);
      if (!name) return;
      await bridge.call('tab.group', { tabId, name });
      log(`[groups] "${open.title}" → group "${name}"`);
    } catch (err) {
      log(`[groups] failed: ${err.message}`);
    }
  }

  let lastOpened = null; // the tab the last request opened: { tabId, switched }

  // "Name this group email", "close the APUSH group", "take this out of its group": done in Chrome
  async function tabsCommand(r, tabId) {
    const { do: what, name } = r.tabs;
    try {
      const done = await bridge.call('tab.groupCommand', { tabId, what, name });
      log(`[groups] ${what} "${name}": ${done.say}`);
      return { ...r, say: done.say };
    } catch (err) {
      return { ...r, say: `I couldn't do that: ${err.message}` };
    }
  }

  // ---------- the voice (helper/mouth.js) ----------
  // Spoken only when you asked by voice: answers, what it couldn't do, choices to make, what acting
  // did or needs from you. A plain open isn't said (the tab opening says it). A new request hushes it.
  let replyByVoice = false;
  async function say(text) {
    if (!replyByVoice) return;
    const asked = lastAsked; // a newer request hushes the rest
    await mouth.speak(text, (p) => {
      if (replyByVoice && asked === lastAsked) bridge.call('speak', { audio: p.audio, first: p.part === 0 }).catch((e) => log('[mouth] play:', e.message));
    });
  }
  function sayResult(r) {
    if (!r?.say || ['open', 'tabs', 'stopped'].includes(r.outcome) && !r.answer) return;
    say(r.say);
  }

  // ---------- doing things on a page (agent/act.js) ----------
  // In your tab, step by step, captions in the panel; a step that could send, submit, delete… waits
  // for "Do it" in the panel. Esc there (or a new request) stops it.
  let acting = null; // { ctl, tabId }
  const confirms = new Map(); // id -> resolve(yes)
  let confirmSeq = 0;
  async function actResult(r, from) {
    acting?.ctl.abort();
    const ctl = new AbortController();
    let tabId = from;
    if (r.open) {
      const o = await bridge.call('tab.open', { url: r.open.url });
      tabId = o.tabId;
      lastOpened = { tabId, switched: o.switched };
      if (!o.switched) groupOpened(tabId, r.open);
    }
    if (tabId == null) tabId = (await activeTab())?.tabId;
    if (tabId == null) return { ...r, say: "I don't know which page to do that on." };
    acting = { ctl, tabId };
    const page = await pageForTab(tabId);
    // The thing it's about may be a row on that page (an email in an inbox): opened first. When it isn't
    // listed there (it may already be open), the steps start from the page as it is.
    if (r.open?.item) {
      ui(tabId, { caption: 'Opening it…' });
      const o = await finder.openItem(page, r.open.item).catch((e) => ({ ok: false, why: e.message }));
      log(`[act] row "${r.open.item.title}": ${o.ok ? 'opened' : o.why}`);
      if (ctl.signal.aborted) return { outcome: 'stopped', say: 'Stopped.' };
    }
    await bridge.call('debugger.hold', { tabId, on: true }).catch((e) => log('[act] debugger:', e.message));
    ui(tabId, { caption: 'Working on it…' });
    const t0 = Date.now();
    try {
      const out = await act(r.goal, page, {
        signal: ctl.signal,
        log,
        progress: (caption) => ui(tabId, { caption }),
        confirm: ({ what, element }) => new Promise((resolve) => {
          const id = ++confirmSeq;
          confirms.set(id, resolve);
          ctl.signal.addEventListener('abort', () => confirms.delete(id) && resolve(false));
          ui(tabId, { confirm: { id, what, element } });
          say(`This one needs your OK: ${what}.`);
        }),
      });
      log(`[act] "${r.goal}" → ${out.outcome} in ${((Date.now() - t0) / 1000).toFixed(1)}s, ${out.steps.length} steps`);
      if (tabId !== from) ui(tabId, { result: { outcome: 'done', say: out.say } });
      return { outcome: out.outcome === 'done' ? 'done' : 'none', say: out.say, tabId };
    } catch (err) {
      if (ctl.signal.aborted) return { outcome: 'stopped', say: 'Stopped.' };
      log('[act] failed:', err.stack ?? err.message);
      return { outcome: 'failed', say: err.cause ? err.message : `Something went wrong: ${err.message.slice(0, 120)}` };
    } finally {
      bridge.call('debugger.hold', { tabId, on: false }).catch(() => {});
      if (acting?.ctl === ctl) acting = null;
    }
  }

  // A question about the tab you're on: read it now, answer from it
  async function pageResult(r, from, signal) {
    const tabId = from ?? (await activeTab())?.tabId;
    if (tabId == null) return { outcome: 'none', say: "I don't know which page you mean." };
    ui(tabId, { caption: 'Reading this page…' });
    const t0 = Date.now();
    const a = await answerFromPage(r.question, await pageForTab(tabId), { signal });
    log(`[page] "${r.question}" on "${a.title}" (${a.chars} chars) → "${a.say.slice(0, 100)}" in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
    return { outcome: 'none', answer: true, say: a.say || "I couldn't read this page." };
  }

  async function openResult(r, { request, signal, from = null } = {}) {
    if (r?.outcome === 'tabs') return tabsCommand(r, from);
    if (r?.outcome === 'page') return pageResult(r, from, signal);
    if (r?.outcome === 'act') return actResult(r, from);
    // "Close that": the tab the last request opened or switched to
    if (r?.outcome === 'close') {
      const t = lastOpened;
      lastOpened = null;
      if (!t) return { ...r, say: 'There was nothing to close.' };
      await bridge.call('tab.close', { tabId: t.tabId }).catch(() => {});
      log('[open] closed the tab you asked to close');
      return r;
    }
    if (!r?.open) return r;
    const t0 = Date.now();
    const { tabId, switched } = await bridge.call('tab.open', { url: r.open.url });
    log(`[open] ${switched ? 'switched to' : 'opened'} "${r.open.title}" in ${Date.now() - t0}ms`);
    // A correction ("no, the one for math") takes the place of the tab it turned down, if the board
    // opened that tab (one you already had open stays)
    const before = lastOpened;
    lastOpened = { tabId, switched };
    if (r.replaces && before && !before.switched && before.tabId !== tabId) {
      bridge.call('tab.close', { tabId: before.tabId }).then(() => log('[open] closed the tab it replaces'), () => {});
    }
    // A new tab goes into its class's group, without holding up the rest (a tab you switched to stays
    // where you keep it)
    if (!switched) groupOpened(tabId, r.open);
    const page = await pageForTab(tabId);
    try {
      let rowOpened = false;
      if (r.open.item) {
        const o = await finder.openItem(page, r.open.item);
        rowOpened = o.ok;
        log(`[open] row "${r.open.item.title}": ${o.ok ? 'opened' : o.why} → ${page.getURL()}`);
      }
      if (!r.provisional) return { ...r, tabId };
      // Checked on the tab itself; the orb there shows the outcome
      (async () => {
        const c = await finder.checkOpened(page, { signal, rowOpened }).catch((err) => ({ ok: false, why: err.message }));
        if (c.ok) return ui(tabId, { caption: `✓ ${r.open.title}`, hide: true });
        if (c.keep) return ui(tabId, { result: c }); // the only thing that fit: left open
        if (!switched) await bridge.call('tab.close', { tabId }).catch(() => {});
        const back = (await activeTab())?.tabId ?? tabId;
        if (c.retry) {
          ui(back, { heard: request });
          const again = await find({ text: request, tabId: back, noFast: true, noIndex: true });
          return ui(back, { result: again });
        }
        ui(back, { result: c });
      })().finally(() => bridge.untrack(page));
      return { ...r, tabId };
    } catch (err) {
      bridge.untrack(page);
      throw err;
    }
  }

  const CAPTION_MS = 2000;
  // Holds captions back until ms after the start, then shows the latest and each new one
  function captionsAfter(ms, show) {
    let latest = null;
    let open = false;
    const timer = setTimeout(() => {
      open = true;
      if (latest) show(latest);
    }, ms);
    return {
      say(c) {
        latest = c;
        if (open) show(c);
      },
      stop() {
        clearTimeout(timer);
        open = false;
      },
    };
  }

  async function find({ text, tabId, noFast = false, noIndex = false, voice = false }) {
    lastAsked = Date.now();
    replyByVoice = voice;
    bridge.call('hush', {}).catch(() => {});
    acting?.ctl.abort(); // a new request stops what's being done
    finding?.abort();
    const ctl = new AbortController();
    finding = ctl;
    if (firstImport) {
      ui(tabId, { caption: 'Reading your history for the first time…' });
      await firstImport;
      if (firstImport) finder.index.build(); // (its meanings follow, from importHistory)
      firstImport = null;
    }
    // What it's doing is shown only once it takes longer than 2s (until then, just "Thinking…")
    const captions = captionsAfter(CAPTION_MS, (caption) => !ctl.signal.aborted && ui(tabId, { caption }));
    try {
      // "Your board" here is your open tabs
      // The tab you're on, so "when is this due" or a question about it can be about that page
      const tab = await bridge.call('tab.get', { tabId }, 3000).catch(() => null) ?? (tabId == null ? await activeTab() : null);
      const r = await finder.find(String(text).trim(), {
        board: [],
        looking: tab?.title ? { title: tab.title, url: tab.url } : null,
        signal: ctl.signal,
        noFast,
        noIndex,
        progress: (caption) => !ctl.signal.aborted && captions.say(caption),
        update: (result) => !ctl.signal.aborted && ui(tabId, { result }),
      });
      log(`[finder] "${text}" → ${r.outcome} in ${((r.ms ?? 0) / 1000).toFixed(1)}s`);
      return await openResult(r, { request: text, signal: ctl.signal, from: tabId });
    } catch (err) {
      if (ctl.signal.aborted) return { outcome: 'stopped' };
      log('[finder] failed:', err.stack ?? err.message);
      return { outcome: 'failed', say: err.cause ? err.message : `Something went wrong: ${err.message.slice(0, 120)}` };
    } finally {
      captions.stop();
      if (finding === ctl) finding = null;
    }
  }

  const groupsOf = (obs, i) => (obs.items?.groups ?? []).find((g) => g.id === i.group)?.landmark ?? '-';
  const OPS = {
    find: async (m) => {
      const r = await find({ text: m.text, tabId: m.tabId, noIndex: !!m.noIndex, voice: !!m.voice });
      if (m.voice) sayResult(r);
      return r;
    },
    pick: async (m) => {
      const o = finder.pick(m.key);
      if (!o) return null;
      const home = { where: o.where ?? null, foundOn: o.foundOn ?? null };
      const open = o.href ? { url: o.href, title: o.title, ...home } : { url: o.foundOn, title: o.title, item: o.item, ...home };
      // Chosen as the place to do something: done there
      if (o.goal) {
        const r = await actResult({ goal: o.goal, open }, null);
        sayResult(r);
        return r;
      }
      return openResult({ outcome: 'open', open, say: `Here's ${o.title}.` });
    },
    // A suggestion: opened (as a tab, like a card) or dismissed (never shown again); let go = ignored
    suggestOpen: (m) => {
      const about = m.ref ?? m.id;
      const s = suggestNow.pending.get(about);
      suggestNow.pending.delete(about);
      suggest.outcome(about, 'opened');
      if (!s) return null;
      const open = s.url ? { url: s.url, title: s.title } : { url: s.item.url, title: s.title, item: { id: s.iteabout, title: s.item.title }, foundOn: s.item.url };
      return openResult({ outcome: 'open', open, say: '' });
    },
    suggestDismiss: (m) => {
      const about = m.ref ?? m.id;
      suggestNow.pending.delete(about);
      suggest.outcome(about, 'dismissed');
      return { ok: true };
    },
    // For testing: look for a suggestion now
    suggestNow: async (m) => {
      lastAsked = 0;
      // The sample is one of your real assignments (latest deadline), opened as a real one would be
      const due = (e) => Math.max(0, ...(e.dates ?? []).filter((d) => d.meaning === 'due' && d.date).map((d) => new Date(d.date).getTime()));
      const e = m.test ? [...(finder.index.entries ?? [])].filter((x) => x.kind === 'thing' && due(x)).sort((a, b) => due(b) - due(a))[0] : null;
      const sample = e && { key: `test:${Date.now()}`, kind: 'test', urgent: !!m.urgent, title: e.title, why: `${m.urgent ? 'a test: as if due in an hour (it chimes)' : 'a test of the quiet card'} · ${e.where}`, url: e.href ?? null, item: e.href ? null : { url: e.from?.url, id: e.from?.itemId, title: e.title } };
      await suggestNow(sample, m.tabId ?? null);
      return { ok: true };
    },
    // Your answer to "Do it / Stop" for a step that could send or change something
    actConfirm: (m) => {
      const about = m.ref ?? m.id;
      const resolve = confirms.get(about);
      confirms.delete(about);
      log(`[act] you said ${m.yes ? 'do it' : 'stop'}`);
      resolve?.(!!m.yes);
      return { ok: true };
    },
    // For testing: a tab's buttons and boxes as the acting step sees them
    observeTab: async (m) => {
      const { observePage, toText } = require('../browser/perception');
      const page = await pageForTab(m.tabId);
      return { text: toText(await observePage(page, { items: false, maxElements: 300 }), { maxElements: 300 }) };
    },
    // For testing: do something on a given tab ({ goal, tabId })
    act: (m) => actResult({ outcome: 'act', goal: m.goal, open: null }, m.tabId),
    actStop: () => {
      acting?.ctl.abort();
      return { ok: true };
    },
    peekLog: (m) => {
      log(`[peek] ${m.ok ? 'showing' : "didn't show"} after ${((m.ms ?? 0) / 1000).toFixed(1)}s: ${String(m.url).slice(0, 100)}${m.title != null ? ` → "${String(m.title).slice(0, 80)}" at ${String(m.at).slice(0, 100)}` : ''}`);
      return { ok: true };
    },
    // The cards beside a page: what belongs with it (from the work map; a few ms)
    // (links on the account they belong to, so a peek shows the right one: it doesn't go through tab.open)
    cards: (m) => ({ cards: cards.for(m.url, m.title).map((c) => ({ ...c, url: accounts.fix(c.url) })) }),
    // A card opened as a tab
    tabs: () => bridge.call('tab.list', {}),
    closeTab: (m) => bridge.call('tab.close', { tabId: m.tabId }),
    openUrl: (m) => (!m.url ? { error: 'no url' } : openResult({ outcome: 'open', open: { url: m.url, title: m.title ?? m.url }, say: '' })),
    dismiss: () => {
      finder.dismiss();
      return { ok: true };
    },
    // You held Right Alt and talked: the recording (16-bit, 16kHz, base64) → your words → the request
    hear: async (m) => {
      const bytes = Uint8Array.from(atob(String(m.audio ?? '')), (c) => c.charCodeAt(0));
      const view = new DataView(bytes.buffer);
      const n = Math.min(bytes.length >> 1, 16000 * 60);
      if (n < 1600) return { heard: '' }; // under 0.1s: nothing said
      const samples = new Float32Array(n);
      for (let i = 0; i < n; i++) samples[i] = view.getInt16(i * 2, true) / 32768;
      const t0 = Date.now();
      const { text = '', ms } = await ears.transcribe(samples);
      const heard = text.trim();
      log(`[ears] heard "${heard}" (${(n / 16000).toFixed(1)}s of audio${m.heldMs ? `, key held ${(m.heldMs / 1000).toFixed(1)}s` : ''}${m.rate ? `, mic at ${m.rate}Hz` : ''}; Parakeet ${ms}ms, ${Date.now() - t0}ms here)`);
      // The last recording, kept on this computer only, to check what the mic gave when words go wrong
      if (!m.dry) platform.keepRecording?.(bytes.subarray(0, n * 2));
      if (!heard || m.dry) return { heard, ms }; // dry: a test, words only
      ui(m.tabId, { heard });
      const result = await find({ text: heard, tabId: m.tabId, voice: true });
      sayResult(result);
      return { heard, result };
    },
    // For testing: read one page through Chrome, as reading ahead would
    read: async (m) => {
      const t0 = Date.now();
      const r = await finder.readPage(m.url);
      return { ms: Date.now() - t0, error: r.error, wall: r.wall, title: r.obs?.page?.title, url: r.obs?.page?.url, items: r.obs?.items?.list?.length, things: r.place?.candidates?.length, sample: (r.place?.candidates ?? []).slice(0, 5).map((c) => `${c.type}: ${c.title}`), ...(m.dump ? { list: (r.obs?.items?.list ?? []).filter((i) => !(i.fields?.entry === "control" && groupsOf(r.obs, i) === "navigation")).map((i) => `${i.method} ${i.fields?.entry ?? "nofields"} | ${groupsOf(r.obs, i)} | ${String(i.title).slice(0, 60)}${i.fields?.dates?.length ? ` | dates(${i.fields.dates.length}): ${i.fields.dates.map((d) => d.text).join(" ; ").slice(0, 160)}` : ""}`), text: String(r.obs?.text ?? r.obs?.page?.text ?? '').slice(0, 1500), fallbacks: r.obs?.items?.fallbacks, textLength: r.obs?.textLength, counts: r.obs?.counts } : {}) };
    },
    // For testing: how a page fills in over time in the hidden frame
    probe: async (m) => {
      const { wc, release } = await workers.acquire();
      try {
        const t0 = Date.now();
        const r = await wc.loadURL(m.url, { via: m.via });
        const out = [{ at: Date.now() - t0, via: r.via }];
        if (m.scroll) for (let i = 0; i < m.scroll; i++) {
          await new Promise((res) => setTimeout(res, 800));
          out.push({ scrolled: await wc.runScript('scrollScript', { dir: 1, fraction: 0.85 }) });
        }
        for (const at of m.at ?? [500, 2000, 5000, 9000]) {
          await new Promise((res) => setTimeout(res, Math.max(0, at - (Date.now() - t0))));
          const d = await wc.runScript('pageScript', { maxElements: 250, maxText: 3000 });
          const dbg = m.all ? await wc.runScript('itemsScript', { mode: 'structure', maxItems: 150, debug: true }).then((r) => ({ debug: r.debug, n: r.items.length, textCoverage: r.textCoverage })).catch((e) => String(e.message)) : undefined;
          const h = await wc.runScript('healthScript').catch((e) => ({ error: String(e.message) }));
          out.push({ at: Date.now() - t0, dbg, health: h, title: d.page?.title, textLength: d.textLength, counts: d.counts, w: d.viewport, text: String(d.text ?? '').slice(0, 160), headings: d.headings, dialogs: d.dialogs, els: (d.elements ?? []).slice(0, m.all ? 400 : 15).map((e) => `${e.role ?? e.tag}:${(e.name ?? e.text ?? '').slice(0, 30)} ${JSON.stringify(e.box)}`) });
        }
        return out;
      } finally {
        release();
      }
    },
    // For testing: read one of your open tabs as it is (by Chrome tab id)
    readtab: async (m) => {
      const { RemotePage } = require('./remote-page');
      const { observePage } = require('../browser/perception');
      const { pageId } = await bridge.call('tab.page', { tabId: m.tab });
      const wc = bridge.track(new RemotePage(bridge.call, pageId, { userTab: m.tab }));
      try {
        wc.state = await bridge.call('page.state', { pageId });
        const obs = await observePage(wc, {});
        const dbg = await wc.runScript('itemsScript', { mode: 'structure', maxItems: 150, debug: true }).then((r) => r.debug);
        return { dbg, fallbacks: obs.items.fallbacks, list: obs.items.list.filter((i) => i.fields?.entry === 'item').map((i) => `${i.method} | ${String(i.title).slice(0, 60)}`) };
      } finally {
        bridge.untrack(wc);
      }
    },
    reload: () => bridge.call('ext.reload', {}),
    import: async (m) => (m.wait ? { added: await importHistory() } : (importHistory(), { ok: true })),
    status: () => ({ pid: platform.pid, chrome: started, boardVisits: boardVisits.length }),
  };
  for (const [op, fn] of Object.entries(OPS)) bridge.handle(op, fn);

  return { OPS, finder, importHistory, activeTab };
}

module.exports = { startBrain };
