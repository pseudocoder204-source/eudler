// Perception: turns a live page into a compact, structured observation, with no AI involved.
// Three sources: the page's DOM (text, links, controls), the accessibility tree (proper names and
// roles), and a screenshot (only when asked).
//
// Our page script runs in an "isolated world": it sees the page's DOM but none of the page's own
// JavaScript, so a page can't tamper with what we read. Element ids (el_12) stay the same for the
// same element across observations, and must be checked again before acting on them.
const { Cdp } = require('./cdp');
const { findItems } = require('./items');

const WORLD_ID = 1001; // our isolated world (any number the page doesn't use; pages can't see it)
const ID_ATTR = 'data-aiid';

// ---------- the script that runs inside the page ----------
// Written as a normal function so it gets syntax-checked; sent to the page as text.
function pageScript(opts) {
  const S = (window.__agent ??= { next: 1, ids: new WeakMap(), els: new Map(), forms: new WeakMap(), nextForm: 1 });
  const vw = innerWidth;
  const vh = innerHeight;
  const clip = (s, n) => {
    s = String(s ?? '').replace(/\s+/g, ' ').trim();
    return s.length > n ? `${s.slice(0, n - 1)}…` : s;
  };

  const ROLES = new Set(['button', 'link', 'textbox', 'searchbox', 'combobox', 'checkbox', 'radio', 'switch', 'tab',
    'menuitem', 'menuitemcheckbox', 'menuitemradio', 'option', 'treeitem', 'gridcell', 'row', 'listitem', 'slider', 'spinbutton']);
  const INPUT_ROLE = { search: 'searchbox', checkbox: 'checkbox', radio: 'radio', range: 'slider', number: 'spinbutton',
    submit: 'button', button: 'button', reset: 'button', image: 'button' };

  function roleOf(el) {
    const explicit = el.getAttribute('role')?.split(/\s+/)[0];
    if (explicit) return explicit;
    const tag = el.tagName;
    if (tag === 'A' && el.hasAttribute('href')) return 'link';
    if (tag === 'BUTTON' || tag === 'SUMMARY') return 'button';
    if (tag === 'INPUT') return INPUT_ROLE[el.type] ?? 'textbox';
    if (tag === 'TEXTAREA') return 'textbox';
    if (tag === 'SELECT') return 'combobox';
    if (el.isContentEditable) return 'textbox';
    return '';
  }

  function isCandidate(el) {
    if (el.tagName === 'INPUT' && el.type === 'hidden') return false;
    if (el === document.body || el === document.documentElement) return false;
    const role = roleOf(el);
    if (ROLES.has(role)) return true;
    if (el.isContentEditable && !el.parentElement?.isContentEditable) return true;
    // Custom controls that can be focused, like <div tabindex="0">, count too
    return el.tabIndex >= 0 && el.hasAttribute('tabindex') && !!clip(el.getAttribute('aria-label') || el.innerText, 80);
  }

  function nameOf(el) {
    const by = el.getAttribute('aria-labelledby');
    if (by) {
      const t = by.split(/\s+/).map((id) => el.getRootNode().getElementById?.(id)?.innerText ?? document.getElementById(id)?.innerText ?? '').join(' ');
      if (t.trim()) return clip(t, 150);
    }
    const aria = el.getAttribute('aria-label');
    if (aria?.trim()) return clip(aria, 150);
    if (el.labels?.length) return clip([...el.labels].map((l) => l.innerText).join(' '), 150);
    if (el.placeholder) return clip(el.placeholder, 150);
    const text = el.tagName === 'INPUT' ? el.value : el.innerText;
    if (text?.trim() && !['TEXTAREA', 'SELECT'].includes(el.tagName) && !el.isContentEditable) return clip(text, 150);
    const img = el.querySelector?.('img[alt]');
    if (img?.alt) return clip(img.alt, 150);
    return clip(el.getAttribute('title') ?? '', 150);
  }

  function visible(el) {
    const r = el.getBoundingClientRect();
    if (r.width < 2 || r.height < 2) return null;
    if (!el.checkVisibility({ opacityProperty: true, visibilityProperty: true })) return null;
    if (el.closest('[aria-hidden="true"], [inert]')) return null;
    return r;
  }

  // Forms get ids too, so we know what a field belongs to (a search form vs. anything else)
  function formOf(el) {
    const form = el.form ?? el.closest('form, [role="search"]');
    if (!form) return null;
    let id = S.forms.get(form);
    if (!id) {
      id = `form_${S.nextForm++}`;
      S.forms.set(form, id);
    }
    const method = (form.getAttribute?.('method') ?? 'get').toLowerCase();
    const search = form.getAttribute('role') === 'search' || !!form.querySelector('input[type="search"], [role="searchbox"]') ||
      !!form.closest('[role="search"]');
    // How many things you can type into: a lone box is a query box, several make a form to fill in
    const fields = form.querySelectorAll('input:not([type="hidden"]):not([type="submit"]):not([type="button"]):not([type="reset"]), textarea, select, [contenteditable=""], [contenteditable="true"]').length;
    return { id, method, search, fields, name: clip(form.getAttribute('aria-label') ?? form.getAttribute('name') ?? '', 60) };
  }

  // Walk every element, including inside open shadow roots
  function* all(root) {
    for (const el of root.querySelectorAll('*')) {
      yield el;
      if (el.shadowRoot) yield* all(el.shadowRoot);
    }
  }

  const elements = [];
  const forms = new Map();
  let hiddenSkipped = 0;
  for (const el of all(document)) {
    if (!isCandidate(el)) continue;
    const r = visible(el);
    if (!r) {
      hiddenSkipped++;
      continue;
    }
    const role = roleOf(el);
    // A plain wrapper inside a link/button adds nothing: keep only the outer control
    if (!['textbox', 'searchbox', 'combobox', 'checkbox', 'radio'].includes(role) && el.parentElement?.closest('a[href], button, [role="button"], [role="link"]')) continue;

    let id = S.ids.get(el);
    if (!id) {
      id = `el_${S.next++}`;
      S.ids.set(el, id);
    }
    S.els.set(id, new WeakRef(el));
    el.setAttribute('data-aiid', id);

    const e = { id, role, name: nameOf(el), tag: el.tagName.toLowerCase() };
    if (el.href && el.tagName === 'A') e.href = el.href;
    if (el.tagName === 'INPUT') e.type = el.type;
    if (el.tagName === 'TEXTAREA' || el.isContentEditable) e.multiline = true;
    // Offers suggestions as you type (the usual shape of a search or "find" box)
    if (['list', 'both'].includes(el.getAttribute('aria-autocomplete')) || el.getAttribute('role') === 'combobox' || el.list) e.suggests = true;
    if ((role === 'textbox' || role === 'searchbox' || role === 'combobox') && el.type !== 'password') {
      const v = el.isContentEditable ? el.innerText : el.value;
      if (v) e.value = clip(v, 100);
    }
    const st = [];
    if (el.disabled || el.getAttribute('aria-disabled') === 'true') st.push('disabled');
    if (el.checked || el.getAttribute('aria-checked') === 'true') st.push('checked');
    if (el.getAttribute('aria-expanded')) st.push(el.getAttribute('aria-expanded') === 'true' ? 'expanded' : 'collapsed');
    if (el.getAttribute('aria-selected') === 'true') st.push('selected');
    if (el.getAttribute('aria-pressed') === 'true') st.push('pressed');
    if (el.readOnly) st.push('readonly');
    if (document.activeElement === el || el.shadowRoot?.activeElement) st.push('focused');
    if (st.length) e.states = st;
    const f = formOf(el);
    if (f) {
      e.form = f.id;
      forms.set(f.id, f);
    }
    e.box = [Math.round(r.x), Math.round(r.y), Math.round(r.width), Math.round(r.height)];
    e.inView = r.bottom > 0 && r.right > 0 && r.top < vh && r.left < vw;
    elements.push(e);
  }

  // Keep the list short: what's in an open dialog first (that's what you're working in: Gmail's 50
  // inbox rows filled the list before its compose window's boxes), then things on screen, then the
  // rest in page order
  const total = elements.length;
  const inDialog = (e) => !!S.els.get(e.id)?.deref()?.closest('[role="dialog"], [role="alertdialog"], dialog[open], [aria-modal="true"]');
  const first = elements.filter(inDialog);
  for (const e of first) e.dialog = true;
  const rest = elements.filter((e) => !first.includes(e));
  const kept = [...first, ...rest.filter((e) => e.inView), ...rest.filter((e) => !e.inView)].slice(0, opts.maxElements);
  const order = new Map(elements.map((e, i) => [e.id, i]));
  kept.sort((a, b) => order.get(a.id) - order.get(b.id));

  const headings = [];
  for (const h of document.querySelectorAll('h1, h2, h3, h4, h5, h6, [role="heading"]')) {
    if (!visible(h)) continue;
    const level = Number(h.getAttribute('aria-level') ?? h.tagName.slice(1)) || 2;
    const text = clip(h.innerText, 150);
    if (text) headings.push({ level, text });
    if (headings.length >= 40) break;
  }

  const dialogs = [];
  for (const d of document.querySelectorAll('[role="dialog"], [role="alertdialog"], dialog[open], [aria-modal="true"]')) {
    if (visible(d)) dialogs.push(clip(d.getAttribute('aria-label') || d.innerText, 200));
  }

  const main = document.querySelector('main, [role="main"]');
  const fullText = (main && visible(main) ? main : document.body)?.innerText ?? '';
  return {
    url: location.href,
    title: document.title,
    readyState: document.readyState,
    viewport: { width: vw, height: vh, scrollY: Math.round(scrollY), pageHeight: document.documentElement.scrollHeight },
    headings,
    dialogs,
    text: clip(fullText, opts.maxText),
    textLength: fullText.length,
    textFrom: main ? 'main' : 'body',
    forms: [...forms.values()],
    elements: kept,
    counts: { interactive: total, shown: kept.length, hiddenSkipped },
  };
}

// Waits until the page stops changing: no DOM changes for `quietMs`, or `timeoutMs` at most.
// Returns how many changes it saw (0 = the page was already still).
function settleScript({ quietMs, timeoutMs }) {
  return new Promise((resolve) => {
    let changes = 0;
    let timer;
    const done = () => {
      obs.disconnect();
      clearTimeout(timer);
      clearTimeout(cap);
      resolve(changes);
    };
    const obs = new MutationObserver((list) => {
      changes += list.length;
      clearTimeout(timer);
      timer = setTimeout(done, quietMs);
    });
    obs.observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
    timer = setTimeout(done, quietMs);
    const cap = setTimeout(done, timeoutMs);
  });
}

// Scrolls whatever is scrolling in the middle of the screen (often an inner panel, not the page)
function scrollScript({ dir, fraction, toTop }) {
  let el = document.elementFromPoint(innerWidth / 2, innerHeight / 2);
  while (el && el !== document.body) {
    const s = getComputedStyle(el);
    if (/(auto|scroll)/.test(s.overflowY) && el.scrollHeight > el.clientHeight + 4) break;
    el = el.parentElement;
  }
  const target = el && el !== document.body ? el : document.scrollingElement;
  const before = target.scrollTop;
  if (toTop) target.scrollTo({ top: 0, behavior: 'instant' });
  else target.scrollBy({ top: dir * target.clientHeight * fraction, behavior: 'instant' });
  return { moved: Math.round(target.scrollTop - before), atEnd: target.scrollTop + target.clientHeight >= target.scrollHeight - 4 };
}

// Run one of our page scripts. A script that fails to start never answers, so give up after 10s.
// A page in Chrome (helper/remote-page.js) can't take code as text: it runs the same function by
// name from the copy built into the extension (tools/build-extension.js)
const run = (wc, fn, arg, limitMs = 10000) => Promise.race([
  wc.runScript ? wc.runScript(fn.name, arg, limitMs) : wc.executeJavaScriptInIsolatedWorld(WORLD_ID, [{ code: `(${fn.toString()})(${JSON.stringify(arg)})` }]),
  new Promise((_, reject) => setTimeout(() => reject(new Error(`page script ${fn.name || ''} did not answer`)), limitMs)),
]);

// Wait for the page to finish loading and stop changing
// waitLoad: false = don't wait for the full load (pictures, late scripts): only for the page to stop
// changing (an early read; see observePage's `early`)
async function settle(wc, { quietMs = 400, timeoutMs = 4000, waitLoad = true } = {}) {
  const started = Date.now();
  while (waitLoad && wc.isLoading() && Date.now() - started < timeoutMs) await new Promise((r) => setTimeout(r, 100));
  const left = Math.max(quietMs, timeoutMs - (Date.now() - started));
  const changes = await run(wc, settleScript, { quietMs, timeoutMs: left }).catch(() => -1);
  return { ms: Date.now() - started, changes, loading: wc.isLoading() };
}

// The main entry point. Options:
//   settle: wait for the page to stop changing first (default true)
//   screenshot: also capture a picture (default false)
//   items: also split the page into its listed things (default true; see items.js)
//   maxElements, maxText: size limits
//   emptyWaitMs: how long to keep waiting while the page is still nearly empty (default 5000)
//   early: read as soon as the page has stopped changing for a moment, without waiting for the full
//     load. The first look, not the last: see watchPage for what appears later.
async function observePage(wc, { settle: doSettle = true, early = false, screenshot = false, items = true, maxElements = 250, maxText = 3000, emptyWaitMs = 5000, noAx = process.env.BOARD_NO_AX === '1' || !!wc.runScript } = {}) {
  const t0 = Date.now();
  const settled = doSettle ? await settle(wc, early ? { quietMs: 300, timeoutMs: 3000, waitLoad: false } : {}) : null;
  // If the page was swapped out underneath us (a late redirect), wait for the new one and try once more
  const read = () => run(wc, pageScript, { maxElements, maxText }, 5000).catch(async () => {
    await settle(wc);
    return run(wc, pageScript, { maxElements, maxText });
  });
  let dom = await read();
  // A page with almost nothing on it is usually still starting up (a spinner before an app or a
  // sign-in redirect): a quiet moment isn't the end of loading. Give it up to `emptyWaitMs` more.
  let waitedMs = 0;
  while (doSettle && dom.textLength < 50 && dom.counts.interactive < 3 && waitedMs < emptyWaitMs) {
    const w0 = Date.now();
    await new Promise((r) => setTimeout(r, 500));
    await settle(wc, { quietMs: 300, timeoutMs: 2000, waitLoad: !early });
    dom = await read();
    waitedMs += Date.now() - w0;
  }
  const t1 = Date.now();

  // Accessibility names are what screen readers use: usually better than anything we can guess
  let ax = { merged: 0, axOnly: [] };
  let tree = null;
  let backend = null;
  try {
    // noAx: read as an extension's content script would (no DevTools protocol): no accessibility tree
    if (noAx) throw new Error('no accessibility tree (content-script reading)');
    const cdp = Cdp.for(wc);
    [tree, backend] = await Promise.all([cdp.accessibility(), cdp.backendIdsFor(ID_ATTR)]);
    const ours = new Set(backend.values()); // every element our script found, shown or not
    ax.ms = Date.now() - t1;
    for (const e of dom.elements) {
      const b = backend.get(e.id);
      if (b == null) continue;
      e.backendId = b;
      const node = tree.byNode.get(b);
      if (!node) continue;
      if (node.name) e.name = node.name.length > 150 ? `${node.name.slice(0, 149)}…` : node.name;
      if (node.role && !['generic', 'none', 'StaticText', 'LayoutTableCell'].includes(node.role)) e.role = node.role;
      ax.merged++;
    }
    // Controls the accessibility tree knows about that our script couldn't reach (closed shadow
    // roots, some custom widgets). They can still be clicked by position.
    const INTERACTIVE = new Set(['button', 'link', 'textbox', 'searchbox', 'combobox', 'checkbox', 'tab', 'menuitem', 'option']);
    for (const n of tree.all) {
      if (!INTERACTIVE.has(n.role) || !n.name || n.backendId == null || ours.has(n.backendId)) continue;
      if (n.props.hidden || n.props.disabled) continue;
      ax.axOnly.push({ id: `ax_${n.backendId}`, role: n.role, name: n.name.slice(0, 150), backendId: n.backendId });
      if (ax.axOnly.length >= 40) break;
    }
  } catch (err) {
    ax.error = err.message;
  }

  const t2 = Date.now();
  let found = null;
  if (items) {
    found = await findItems(run, wc, { tree, backend, textLength: dom.textLength, elementCount: dom.counts.interactive })
      .catch((err) => ({ list: [], groups: [], refs: [], method: 'none', error: err.message, fallbacks: [], needsVision: false }));
  }
  const t3 = Date.now();
  let shot = null;
  // A page the text can't describe gets its picture taken even if nobody asked
  if (screenshot || found?.needsVision) shot = await takeScreenshot(wc).catch(() => null);

  return {
    page: { url: dom.url, title: dom.title, loading: wc.isLoading(), readyState: dom.readyState },
    viewport: dom.viewport,
    headings: dom.headings,
    dialogs: dom.dialogs,
    text: dom.text,
    textLength: dom.textLength,
    forms: dom.forms,
    elements: [...dom.elements, ...ax.axOnly],
    items: found && { ...found, refs: undefined },
    refs: found?.refs ?? [], // elements that items point at but that didn't fit in the element list
    counts: { ...dom.counts, axMerged: ax.merged, axOnly: ax.axOnly.length, axError: ax.error },
    screenshot: shot,
    timing: { settleMs: settled?.ms ?? 0, emptyWaitMs: waitedMs, domMs: t1 - t0 - (settled?.ms ?? 0) - waitedMs, axMs: t2 - t1, itemsMs: t3 - t2, screenshotMs: Date.now() - t3, totalMs: Date.now() - t0 },
    observedAt: new Date().toISOString(),
  };
}

// Items from a whole list, scrolling down to load more: long lists often only draw what's on screen.
// Stops when a scroll brings nothing new. Scrolls back to the top afterwards.
async function collectItems(wc, { maxScrolls = 5, ...opts } = {}) {
  const byId = new Map();
  const refs = new Map(); // keep what earlier items point at (it may have scrolled out of the page since)
  let obs = null;
  let scrolls = 0;
  for (;;) {
    obs = await observePage(wc, { ...opts, settle: scrolls === 0 || opts.settle });
    for (const r of obs.refs) refs.set(r.id, r);
    let added = 0;
    for (const it of obs.items?.list ?? []) {
      if (byId.has(it.id)) continue;
      byId.set(it.id, it);
      added++;
    }
    if ((scrolls > 0 && added === 0) || scrolls >= maxScrolls) break;
    const r = await run(wc, scrollScript, { dir: 1, fraction: 0.85 }).catch(() => ({ moved: 0 }));
    if (!r.moved) break;
    scrolls++;
    await settle(wc, { quietMs: 300, timeoutMs: 2500 });
  }
  if (scrolls) {
    await run(wc, scrollScript, { toTop: true }).catch(() => {});
    await settle(wc, { quietMs: 300, timeoutMs: 1500 });
  }
  obs.items = { ...obs.items, list: [...byId.values()], scrolls };
  obs.refs = [...refs.values()];
  return obs;
}

// A JPEG of what the page shows, at most 1024px wide (small enough for a vision model).
// Uses DevTools' capture: much faster than Electron's capturePage() for hidden windows.
async function takeScreenshot(wc, { width = 1024, quality = 70 } = {}) {
  const cdp = Cdp.for(wc);
  const { cssLayoutViewport: vp } = await cdp.send('Page.getLayoutMetrics');
  const scale = Math.min(1, width / vp.clientWidth);
  const { data } = await cdp.send('Page.captureScreenshot', {
    format: 'jpeg', quality, captureBeyondViewport: false,
    clip: { x: vp.pageX, y: vp.pageY, width: vp.clientWidth, height: vp.clientHeight, scale },
  });
  return { mime: 'image/jpeg', width: Math.round(vp.clientWidth * scale), height: Math.round(vp.clientHeight * scale), base64: data };
}

// A short text version of an observation, the way a model (or a person reviewing) would read it
function toText(obs, { maxElements = 120, maxItems = 80 } = {}) {
  const lines = [];
  const short = (u) => {
    try {
      const x = new URL(u);
      const s = x.hostname.replace(/^www\./, '') + x.pathname + x.search;
      return s.length > 80 ? `${s.slice(0, 79)}…` : s;
    } catch {
      return u;
    }
  };
  lines.push(`PAGE "${obs.page.title}" — ${short(obs.page.url)}${obs.page.loading ? ' (still loading)' : ''}`);
  for (const d of obs.dialogs) lines.push(`DIALOG OPEN: ${d}`);
  if (obs.headings.length) lines.push(`HEADINGS: ${obs.headings.slice(0, 15).map((h) => `${'#'.repeat(h.level)} ${h.text}`).join(' | ')}`);
  const forms = new Map(obs.forms.map((f) => [f.id, f]));
  for (const e of obs.elements.slice(0, maxElements)) {
    const bits = [`[${e.id}]`, e.role || e.tag, e.name ? `"${e.name}"` : '(no name)'];
    if (e.value) bits.push(`value="${e.value}"`);
    if (e.states) bits.push(`(${e.states.join(', ')})`);
    if (e.form && forms.get(e.form)?.search) bits.push('(search form)');
    if (e.dialog) bits.push('(in dialog)');
    if (e.href) bits.push(`→ ${short(e.href)}`);
    if (e.inView === false) bits.push('[below/off screen]');
    lines.push(bits.join(' '));
  }
  if (obs.elements.length > maxElements) lines.push(`… ${obs.elements.length - maxElements} more elements`);
  if (obs.items) {
    const it = obs.items;
    lines.push(`ITEMS: ${it.list.length} found by ${it.method}, covering ${Math.round((it.coverage ?? 0) * 100)}% of ${it.contentLinks ?? 0} content links${it.fallbacks?.length ? ` (fallbacks: ${it.fallbacks.join(', ')})` : ''}${it.needsVision ? ' — NEEDS A LOOK AT THE SCREENSHOT' : ''}`);
    const groups = new Map((it.groups ?? []).map((g) => [g.id, g]));
    let current = null;
    for (const item of it.list.slice(0, maxItems)) {
      if (item.group !== current) {
        current = item.group;
        const g = groups.get(current);
        lines.push(`  LIST ${current}${g?.label ? ` "${g.label}"` : ''}${g?.landmark ? ` (${g.landmark})` : ''}:`);
      }
      const rest = item.text.startsWith(item.title) ? item.text.slice(item.title.length).replace(/^ · /, '') : item.text;
      const bits = [`    [${item.id}] "${item.title}"`];
      if (item.click) bits.push(`click ${item.click}`);
      if (rest) bits.push(`| ${rest.slice(0, 200)}`);
      if (item.attachments?.length) bits.push(`| attached: ${item.attachments.map((a) => `[${a.id}] "${a.name.slice(0, 50)}"`).join(', ')}`);
      if (item.inView === false) bits.push('[off screen]');
      lines.push(bits.join(' '));
    }
    if (it.list.length > maxItems) lines.push(`  … ${it.list.length - maxItems} more items`);
  }
  lines.push(`TEXT (${obs.textLength} chars on page): ${obs.text.slice(0, 600)}${obs.text.length > 600 ? '…' : ''}`);
  return lines.join('\n');
}

module.exports = { observePage, collectItems, settle, takeScreenshot, toText, scrollScript, pageScript, settleScript, run, WORLD_ID, ID_ATTR };
