// Built by app/tools/build-extension.js from app/browser/page-scripts.js: don't edit here.
self.PAGE_SCRIPTS = {
  "pageScript": function pageScript(opts) {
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
},
  "settleScript": function settleScript({ quietMs, timeoutMs }) {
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
},
  "scrollScript": function scrollScript({ dir, fraction, toTop }) {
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
},
  "itemsScript": function itemsScript(opts) {
  const S = window.__agent;
  if (!S) return { items: [], groups: [], refs: [], contentLinks: 0, covered: [], canvas: 0 };
  S.itemIds ??= new Map();
  S.nextItem ??= 1;
  S.groupIds ??= new WeakMap();
  S.nextGroup ??= 1;
  S.given ??= new WeakSet(); // entries we gave an id to ourselves (they aren't controls on their own)
  const vw = innerWidth;
  const vh = innerHeight;
  const clip = (s, n) => {
    s = String(s ?? '').replace(/\s+/g, ' ').trim();
    return s.length > n ? `${s.slice(0, n - 1)}…` : s;
  };
  // Keep line breaks as " · " so separate bits ("Unit 7 DBQ", "Due tomorrow") stay apart
  const flat = (s, n) => clip(String(s ?? '').split(/\n+/).map((x) => x.replace(/\s+/g, ' ').trim()).filter(Boolean).join(' · '), n);
  // Visible text of an element as separate bits ("Unit 7 DBQ", "Due tomorrow"), skipping text that
  // screen readers skip too (icon names like "more_vert"). Bits in the same block stay one phrase.
  const BLOCKY = /^(block|flex|grid|list-item|table|flow-root)/;
  const displays = new Map();
  const blockOf = (el, stop) => {
    for (let b = el; b && b !== stop; b = b.parentElement) {
      if (!displays.has(b)) displays.set(b, getComputedStyle(b).display);
      if (BLOCKY.test(displays.get(b))) return b;
    }
    return stop;
  };
  function segments(m, max = 400) {
    const out = [];
    let cur = '';
    let curBlock = null;
    let len = 0;
    const labelled = new Set();
    const w = document.createTreeWalker(m, NodeFilter.SHOW_TEXT);
    for (let t = w.nextNode(); t && len < max; t = w.nextNode()) {
      const str = t.data.replace(/\s+/g, ' ').trim();
      const p = t.parentElement;
      if (!str || !p || p.closest('[aria-hidden="true"]') || !p.checkVisibility({ visibilityProperty: true })) continue;
      // An element whose label says more than its visible text (label "Date opened by me Dec 19",
      // visible "Dec 19"; label "test Google Docs", visible "test"): the label's extra words are
      // what a screen reader would say about it, and often the only words saying what an item is.
      // They become a part of their own next to it.
      const lab = closestDeep(p, '[aria-label]');
      if (lab && lab !== m && m.contains(lab) && !labelled.has(lab)) {
        labelled.add(lab);
        const L = lab.getAttribute('aria-label').replace(/\s+/g, ' ').trim();
        const V = String(lab.innerText ?? '').replace(/\s+/g, ' ').trim();
        // The visible text at the start or end of the label: the rest is extra words. In the middle
        // ("Sat, Dec 19, 2026, 6:23 PM" around "Dec 19"): the whole label says it better.
        const at = V && L.length <= 100 ? L.indexOf(V) : -1;
        const extra = at < 0 ? '' : at === 0 || at + V.length === L.length ? L.replace(V, ' ').replace(/\s+/g, ' ').replace(/^[\s,:·•-]+|[\s,:·•-]+$/g, '') : L;
        if (extra && /\p{L}/u.test(extra) && extra.length <= 50 && !String(m.innerText ?? '').includes(extra)) {
          if (cur) out.push(cur);
          out.push(extra);
          cur = '';
          curBlock = null;
        }
      }
      const b = blockOf(p, m);
      if (b === curBlock) cur += ` ${str}`;
      else {
        if (cur) out.push(cur);
        cur = str;
        curBlock = b;
      }
      len += str.length;
    }
    if (cur) out.push(cur);
    // Content inside shadow roots isn't reached by the walker: fall back to the rendered text
    return out.length ? out : String(m.innerText ?? '').split(/\n+/).map((x) => x.replace(/\s+/g, ' ').trim()).filter(Boolean);
  }
  const above = (n) => n.parentElement ?? n.parentNode?.host ?? null; // steps out of shadow roots too
  const closestDeep = (el, sel) => {
    for (let x = el; x; x = above(x)) if (x.matches?.(sel)) return x;
    return null;
  };
  // innerText can come back empty in a background tab (a hidden Gmail inbox: 50 laid-out rows,
  // innerText "" while their text nodes are there); a box with text inside then gives its text
  const textOf = (el) => {
    const t = el.innerText ?? '';
    if (t.trim() || !el.textContent?.trim()) return t || el.textContent || '';
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0 ? el.textContent.replace(/\s+/g, ' ') : t;
  };
  const HEADING = 'h1, h2, h3, h4, h5, h6, [role="heading"]';
  const LISTY_ROLES = new Set(['listitem', 'row', 'article', 'option', 'treeitem']);
  const LISTY_TAGS = new Set(['LI', 'TR', 'ARTICLE']);
  const CHROME = 'nav, [role="navigation"], [role="banner"], [role="contentinfo"], body > header, body > footer';
  const INPUT_ROLE = { search: 'searchbox', checkbox: 'checkbox', radio: 'radio', submit: 'button', button: 'button' };
  const roleOf = (el) => {
    const r = el.getAttribute('role')?.split(/\s+/)[0];
    if (r) return r;
    if (el.tagName === 'A' && el.hasAttribute('href')) return 'link';
    if (el.tagName === 'BUTTON') return 'button';
    if (el.tagName === 'INPUT') return INPUT_ROLE[el.type] ?? 'textbox';
    return { LI: 'listitem', TR: 'row', ARTICLE: 'article' }[el.tagName] ?? el.tagName.toLowerCase();
  };
  const nameOf = (el) => clip(el.getAttribute('aria-label') || textOf(el) || el.getAttribute('title') || el.querySelector?.('img[alt]')?.alt || '', 150);
  const isLink = (el) => el.tagName === 'A' && !!el.href && /^https?:/i.test(el.href);

  // Everything perception gave an id to, still on the page and with a size
  const anchors = [];
  for (const [id, ref] of S.els) {
    const el = ref.deref();
    if (!el || !el.isConnected) {
      S.els.delete(id);
      continue;
    }
    const r = el.getBoundingClientRect();
    if (r.width < 2 || r.height < 2) continue;
    anchors.push({ id, el });
  }

  // ---- main path: repeated siblings ----
  const classes = (c) => new Set([...c.classList].map((k) => k.replace(/\d+/g, '#')));
  function buildGroups(p) {
    const buckets = new Map();
    for (const c of p.children) {
      const key = `${c.tagName}|${c.getAttribute('role') ?? ''}`;
      if (!buckets.has(key)) buckets.set(key, []);
      buckets.get(key).push(c);
    }
    const out = new Map();
    for (const [key, list] of buckets) {
      if (list.length < 2) continue;
      // Classes most siblings share; one "selected" or "unread" class shouldn't split a list
      const freq = new Map();
      const sets = list.map(classes);
      for (const s of sets) for (const k of s) freq.set(k, (freq.get(k) ?? 0) + 1);
      const core = [...freq].filter(([, n]) => n >= list.length * 0.6).map(([k]) => k);
      // A sibling may miss one of them: a state class most entries have (32 of 50 emails unread) is
      // still only a state
      const need = core.length >= 2 ? core.length - 1 : core.length;
      const members = list.filter((_, i) => core.filter((k) => sets[i].has(k)).length >= need);
      if (members.length < 2) continue;
      const g = { container: p, key, members, live: new Map() };
      for (const c of members) out.set(c, g);
    }
    return out;
  }
  const groupsAt = new Map();
  const groupFor = (x) => {
    const p = x.parentNode;
    if (!p?.children) return null;
    if (!groupsAt.has(p)) groupsAt.set(p, buildGroups(p));
    return groupsAt.get(p).get(x) ?? null;
  };
  const touched = new Set();
  for (const a of anchors) {
    let depth = 0;
    for (let x = a.el; x && x !== document.body && x !== document.documentElement && depth < 30; x = above(x), depth++) {
      const g = groupFor(x);
      if (!g) continue;
      if (!g.live.has(x)) g.live.set(x, []);
      g.live.get(x).push(a);
      touched.add(g);
    }
  }

  const median = (arr) => {
    const s = [...arr].sort((a, b) => a - b);
    return s[Math.floor(s.length / 2)] ?? 0;
  };
  // Item-sized: something you'd scan in a list, not a whole panel. Judged per member, because one
  // panel can sit among small siblings (an inbox's message list next to its tab buttons).
  const vlimit = Math.max(0.6 * vh, 300);
  const sized = new Map();
  const itemSized = (m) => {
    if (!sized.has(m)) {
      const t = textOf(m).trim().length;
      sized.set(m, t >= 3 && t <= 800 && m.getBoundingClientRect().height <= vlimit);
    }
    return sized.get(m);
  };
  const small = [];
  for (const g of touched) {
    for (const m of [...g.live.keys()]) if (!itemSized(m)) g.live.delete(m);
    const [tag, role] = g.key.split('|');
    const need = LISTY_ROLES.has(role) || LISTY_TAGS.has(tag) ? 2 : 3;
    if (g.live.size < need) continue;
    const ms = [...g.live.keys()].slice(0, 60);
    g.text = median(ms.map((m) => textOf(m).trim().length));
    g.height = median(ms.map((m) => m.getBoundingClientRect().height));
    // An item is something small you'd scan in a list, not a whole page section; icon-only toolbars don't count
    if (g.text >= 3 && g.text <= 800 && g.height <= vlimit) small.push(g);
  }
  const memberOf = new Map(); // element -> its small group
  for (const g of small) for (const m of g.live.keys()) memberOf.set(m, g);
  const enclosing = (g, ok) => { // nearest small-group member around g's container
    for (let x = g.container.host ?? g.container; x; x = above(x)) {
      const h = memberOf.get(x);
      if (h && h !== g && ok(h, x)) return { group: h, member: x };
    }
    return null;
  };

  // A wrapper: most of its text sits inside an inner list of separate entries (a row of video
  // cards, a topic holding its assignments). Then the inner entries are the items.
  const selfClickable = (m) => !!m.getAttribute('data-aiid') && !S.given.has(m);
  const inner = new Map(); // member -> inner groups
  for (const g of small) {
    const e = enclosing(g, () => true);
    if (!e) continue;
    if (!inner.has(e.member)) inner.set(e.member, []);
    inner.get(e.member).push(g);
  }
  // Decided per entry: one expanded section among collapsed ones is a wrapper on its own
  const wrapperMembers = new Set();
  for (const g of small) {
    for (const m of g.live.keys()) {
      const mt = textOf(m).trim().length || 1;
      const clickable = selfClickable(m);
      const hit = (inner.get(m) ?? []).some((ig) => {
        const ims = [...ig.live.keys()];
        if (ims.length < 2) return false;
        // Entries side by side on one line are the cells of a row (an inbox row), not separate
        // entries, when the row is clickable itself or only a line or two tall (a shelf of cards
        // side by side is much taller)
        const tops = ims.map((im) => im.getBoundingClientRect().top);
        if (Math.max(...tops) - Math.min(...tops) < 8 && (clickable || m.getBoundingClientRect().height <= 64)) return false;
        // One card whose pieces sit in an inner list (title line, channel, description) shares its
        // links with them: the picture outside the pieces opens the same page as the title inside.
        // Separate entries in a wrapper each have their own links.
        const inside = new Set();
        for (const im of ims) for (const a of im.querySelectorAll('a[href]')) inside.add(a.getAttribute('href'));
        for (const a of m.querySelectorAll('a[href]')) {
          if (inside.has(a.getAttribute('href')) && !ims.some((im) => im.contains(a))) return false;
        }
        let t = 0;
        for (const im of ims) t += textOf(im).trim().length;
        return t >= 0.6 * mt;
      });
      if (hit) wrapperMembers.add(m);
    }
    g.wrappers = [...g.live.keys()].filter((m) => wrapperMembers.has(m)).length;
  }
  const chosen = small.filter((g) => g.wrappers < g.live.size && !enclosing(g, (h, x) => !wrapperMembers.has(x)));

  // ---- turn chosen groups into items ----
  const refs = new Map();
  const ref = (el, id) => {
    if (!id || refs.has(id)) return id;
    const r = el.getBoundingClientRect();
    const e = { id, role: roleOf(el), name: nameOf(el), tag: el.tagName.toLowerCase() };
    if (isLink(el)) e.href = el.href;
    e.box = [Math.round(r.x), Math.round(r.y), Math.round(r.width), Math.round(r.height)];
    e.inView = r.bottom > 0 && r.right > 0 && r.top < vh && r.left < vw;
    refs.set(id, e);
    return id;
  };
  const idOf = (el) => el.getAttribute?.('data-aiid');
  const giveId = (el) => {
    let id = S.ids.get(el);
    if (!id) {
      id = `el_${S.next++}`;
      S.ids.set(el, id);
    }
    S.els.set(id, new WeakRef(el));
    S.given.add(el);
    el.setAttribute('data-aiid', id);
    return id;
  };
  const itemId = (key) => {
    if (!S.itemIds.has(key)) S.itemIds.set(key, `it_${S.nextItem++}`);
    return S.itemIds.get(key);
  };
  function labelOf(c) {
    const x = c.host ?? c;
    for (let n = x, up = 0; n && up < 5; n = above(n), up++) {
      const a = n.getAttribute?.('aria-label');
      if (a?.trim()) return clip(a, 60);
      let s = n.previousElementSibling;
      for (let k = 0; s && k < 3; k++, s = s.previousElementSibling) {
        const h = s.matches(HEADING) ? s : [...s.querySelectorAll(HEADING)].pop();
        if (h && textOf(h).trim()) return clip(textOf(h), 60);
      }
    }
    return '';
  }
  const landmarkOf = (el) => {
    const l = closestDeep(el, 'nav, [role="navigation"], [role="banner"], [role="contentinfo"], aside, [role="complementary"], main, [role="main"], [role="dialog"]');
    if (!l) return '';
    const r = l.getAttribute('role');
    return r ?? ({ NAV: 'navigation', ASIDE: 'complementary', MAIN: 'main' }[l.tagName] ?? l.tagName.toLowerCase());
  };

  // What the DOM says about each text part of an item (D's field extraction reads this: browser/fields.js).
  // // Runs in the page: each text part of an item (text in one block), with what the DOM says about it
  function featuresOf(m, clickEl) {
    const BLOCKY = /^(block|flex|grid|list-item|table|flow-root)/;
    const blockOf = (el) => {
      for (let b = el; b && b !== m; b = b.parentElement) if (BLOCKY.test(getComputedStyle(b).display)) return b;
      return m;
    };
    const pathOf = (el) => {
      const bits = [];
      for (let x = el; x && x !== m; x = x.parentElement) {
        bits.unshift(`${x.tagName.toLowerCase()}${x.getAttribute('role') ? `[${x.getAttribute('role')}]` : ''}${[...x.classList].slice(0, 2).map((c) => `.${c.replace(/\d+/g, '#')}`).join('')}`);
      }
      return bits.join('>');
    };
    const inside = (el) => (el && m.contains(el) ? el : null);
    const mr = m.getBoundingClientRect();
    const parts = [];
    let cur = null;
    const w = document.createTreeWalker(m, NodeFilter.SHOW_TEXT);
    for (let t = w.nextNode(); t; t = w.nextNode()) {
      const s = t.data.replace(/\s+/g, ' ').trim();
      const p = t.parentElement;
      if (!s || !p || p.closest('[aria-hidden="true"]') || !p.checkVisibility({ visibilityProperty: true })) continue;
      const b = blockOf(p);
      if (cur && cur.block === b) {
        cur.text += ` ${s}`;
        continue;
      }
      const cs = getComputedStyle(p);
      const r = p.getBoundingClientRect();
      const a = inside(p.closest('a[href]'));
      const timeEl = inside(p.closest('time, [datetime]'));
      const titled = inside(p.closest('[title]'));
      const lab = inside(p.closest('[aria-label]'));
      const roleEl = inside(p.closest('[role]'));
      cur = {
        block: b,
        text: s,
        link: a ? a.href : null,
        inClick: !!clickEl && clickEl.contains(p),
        heading: !!p.closest('h1,h2,h3,h4,h5,h6,[role="heading"]'),
        role: roleEl ? roleEl.getAttribute('role') : null,
        weight: Number(cs.fontWeight),
        size: parseFloat(cs.fontSize),
        box: [Math.round(r.left - mr.left), Math.round(r.top - mr.top), Math.round(r.width), Math.round(r.height)],
        datetime: timeEl ? timeEl.getAttribute('datetime') : null,
        titleAttr: titled ? titled.getAttribute('title') : null,
        aria: lab ? lab.getAttribute('aria-label') : null,
        path: pathOf(p),
      };
      parts.push(cur);
    }
    return {
      role: m.getAttribute('role'),
      aria: m.getAttribute('aria-label'),
      tag: m.tagName.toLowerCase(),
      box: [Math.round(mr.left), Math.round(mr.top + scrollY), Math.round(mr.width), Math.round(mr.height)],
      parts: parts.map(({ block, ...p }) => p),
    };
  }

  function makeItem(m, as, groupId, method) {
    // A button that opens a menu ("options", "more") is never what the item is
    const opener = (el) => !!el.getAttribute('aria-haspopup') && el.getAttribute('aria-haspopup') !== 'false';
    const named = as.map((a) => ({ ...a, name: nameOf(a.el) })).filter((a) => a.name && !opener(a.el));
    const segs = segments(m);
    const links = named.filter((a) => isLink(a.el));
    // The first heading you can actually see (screen-reader-only headings like "Web results" are 1px boxes)
    const seeable = (h) => {
      const r = h.getBoundingClientRect();
      return r.width > 4 && r.height > 4 && h.checkVisibility({ opacityProperty: true, visibilityProperty: true });
    };
    const heading = m.matches(HEADING) && seeable(m) ? m : [...m.querySelectorAll(HEADING)].find(seeable);
    let title = '';
    let click = null;
    if (heading && textOf(heading).trim()) {
      title = clip(textOf(heading), 150);
      click = named.find((a) => a.el.contains(heading) || heading.contains(a.el)) ?? null;
    }
    const longest = (list) => list.reduce((b, a) => (a.name.length > (b?.name.length ?? -1) ? a : b), null);
    click ??= longest(links);
    // A small control inside a long entry (an attachment or an "add comment" button on a post) isn't the entry
    const total = segs.join(' ').length;
    const minor = (c) => c && c.el !== m && total > 150 && textOf(c.el).trim().length < 0.25 * total;
    if (!heading && minor(click)) click = null;
    if (!click) {
      // No link: the entry itself is what you click (an inbox row, an assignment in a list), not the
      // first small button inside it (often its "options" menu)
      if (idOf(m)) click = { id: idOf(m), el: m, name: nameOf(m) };
      else if (LISTY_ROLES.has(roleOf(m))) click = { id: giveId(m), el: m, name: '' };
      else {
        click = longest(named.filter((a) => !isLink(a.el)));
        if (!heading && minor(click)) click = null;
      }
    }
    if (!title && click && click.el !== m) title = clip(segments(click.el).join(' · '), 150) || click.name;
    if (!title) {
      // The whole entry is the clickable thing (an inbox row): its first few bits make the title
      const parts = segs;
      title = parts[0] ?? '';
      for (const p of parts.slice(1)) {
        if (title.length + p.length > 100) break;
        title += ` · ${p}`;
      }
      title = clip(title || click?.name || '', 150);
    }
    const r = m.getBoundingClientRect();
    const seen = new Set(click && isLink(click.el) ? [click.el.href] : []);
    const attachments = [];
    for (const a of links) {
      if (a === click || seen.has(a.el.href)) continue;
      seen.add(a.el.href);
      attachments.push({ id: ref(a.el, a.id), name: a.name, href: a.el.href });
      if (attachments.length >= 6) break;
    }
    // Same entry seen again (after a scroll) gets the same id; different entries with the same title don't
    const key = `${click && isLink(click.el) ? click.el.href : ''}|${title}|${segs.join(' ').slice(0, 160)}|${groupId}`;
    return {
      id: itemId(key),
      group: groupId,
      method,
      title,
      click: click ? ref(click.el, click.id) : null,
      href: click && isLink(click.el) ? click.el.href : undefined,
      text: clip(segs.join(' · '), 400),
      dom: featuresOf(m, click?.el),
      attachments,
      inView: r.bottom > 0 && r.top < vh,
      y: Math.round(r.y + scrollY),
    };
  }

  const items = [];
  const groups = [];
  const covered = new Set();
  if (opts.mode === 'structure') {
    chosen.sort((a, b) => [...a.live.keys()][0].getBoundingClientRect().y - [...b.live.keys()][0].getBoundingClientRect().y);
    for (const g of chosen) {
      if (!S.groupIds.has(g.container)) S.groupIds.set(g.container, `g_${S.nextGroup++}`);
      const gid = S.groupIds.get(g.container);
      groups.push({ id: gid, label: labelOf(g.container), landmark: landmarkOf(g.container.host ?? g.container), count: g.live.size, method: 'structure' });
      for (const m of g.members) {
        if (!g.live.has(m) || wrapperMembers.has(m)) continue;
        items.push(makeItem(m, g.live.get(m), gid, 'structure'));
        for (const a of g.live.get(m)) covered.add(a.id);
        if (items.length >= opts.maxItems) break;
      }
      if (items.length >= opts.maxItems) break;
    }
  } else if (opts.mode === 'loose') {
    // Last resort: every leftover link or list entry becomes its own item, with the text around it
    for (const id of opts.covered) covered.add(id);
    const gid = 'g_loose';
    for (const a of anchors) {
      if (covered.has(a.id) || closestDeep(a.el, CHROME)) continue;
      const role = roleOf(a.el);
      if (!isLink(a.el) && !LISTY_ROLES.has(role)) continue;
      const name = nameOf(a.el);
      if (name.length < 3) continue;
      let box = a.el;
      for (let x = above(a.el), up = 0; x && up < 4; x = above(x), up++) {
        if (textOf(x).trim().length > 300) break;
        if (!/^inline/.test(getComputedStyle(x).display)) box = x;
      }
      items.push(makeItem(box, [a], gid, 'loose'));
      covered.add(a.id);
      if (items.length >= opts.maxItems) break;
    }
    if (items.length) groups.push({ id: gid, label: 'other links', landmark: '', count: items.length, method: 'loose' });
  } else if (opts.mode === 'roles') {
    // What the accessibility tree gives (see axItems), read from the page itself: lists the page
    // marks as lists (by role or tag) and their entries, looking through layout-only wrappers.
    // For pages read without the tree (in Chrome).
    for (const id of opts.covered) covered.add(id);
    const LIST_ROLES = new Set(['list', 'grid', 'treegrid', 'table', 'feed', 'tree', 'listbox']);
    const WRAPPERS = new Set(['div', 'span', 'none', 'presentation', 'generic', 'group', 'rowgroup', 'tbody', 'thead']);
    const shown = (el) => {
      const r = el.getBoundingClientRect();
      return r.width > 4 && r.height > 4 && el.checkVisibility({ visibilityProperty: true });
    };
    const entriesOf = (n, depth = 0) => {
      const found = [];
      for (const c of n.children) {
        const role = roleOf(c);
        if (LISTY_ROLES.has(role)) found.push(c);
        else if (depth < 3 && WRAPPERS.has(role)) found.push(...entriesOf(c, depth + 1));
      }
      return found;
    };
    const lists = [...document.querySelectorAll('ul, ol, table, [role]')].filter((l) => LIST_ROLES.has(roleOf(l)) || ({ UL: 1, OL: 1, TABLE: 1 }[l.tagName] && !l.getAttribute('role')));
    const anchorsOf = new Map();
    for (const a of anchors) anchorsOf.set(a.el, a);
    let n = 0;
    for (const list of lists) {
      if (closestDeep(list, CHROME) || !shown(list)) continue;
      const es = entriesOf(list).filter((e) => shown(e) && textOf(e).trim().length >= 3);
      if (es.length < 2) continue;
      const gid = `g_roles${n++}`;
      let made = 0;
      for (const e of es) {
        const inside = anchors.filter((a) => e.contains(a.el));
        if (inside.some((a) => covered.has(a.id))) continue;
        items.push(makeItem(e, inside, gid, 'roles'));
        for (const a of inside) covered.add(a.id);
        made++;
        if (items.length >= opts.maxItems) break;
      }
      if (made) groups.push({ id: gid, label: labelOf(list), landmark: landmarkOf(list), count: made, method: 'roles' });
      if (items.length >= opts.maxItems) break;
    }
  }

  // How much of the page's content (outside menus and headers) the items cover
  // (links, and list entries like an inbox's rows, which are often clickable without being links)
  const content = anchors.filter((a) => (isLink(a.el) || LISTY_ROLES.has(roleOf(a.el))) && !closestDeep(a.el, CHROME));
  // ...and how much of the main text: pages built from plain list entries have few links to count
  let textCoverage = null;
  if (opts.mode === 'structure') {
    const region = document.querySelector('main, [role="main"]') ?? document.body;
    const total = textOf(region).trim().length;
    let inItems = 0;
    for (const g of chosen) for (const m of g.live.keys()) if (!wrapperMembers.has(m) && region.contains(m)) inItems += textOf(m).trim().length;
    textCoverage = total ? Math.min(1, inItems / total) : 1;
  }
  let canvas = 0;
  for (const c of document.querySelectorAll('canvas')) {
    const r = c.getBoundingClientRect();
    const w = Math.max(0, Math.min(r.right, vw) - Math.max(r.left, 0));
    const h = Math.max(0, Math.min(r.bottom, vh) - Math.max(r.top, 0));
    canvas += (w * h) / (vw * vh);
  }
  // For tests: how every candidate list was judged
  let debug;
  if (opts.debug) {
    const path = (el) => {
      const bits = [];
      for (let x = el.host ?? el, i = 0; x && i < 4; x = above(x), i++) bits.unshift(x.tagName?.toLowerCase() + (x.getAttribute?.('role') ? `[${x.getAttribute('role')}]` : ''));
      return bits.join('>');
    };
    for (const g of touched) {
      if (small.includes(g) || !closestDeep(g.container, 'main, [role="main"]')) continue;
      const ms = [...g.members];
      (debug ??= []).push({ rejected: path(g.container), key: g.key, members: ms.length, live: g.live.size, sizes: ms.slice(0, 8).map((m) => `${textOf(m).trim().length}t/${Math.round(m.getBoundingClientRect().height)}h`).join(' '), vh });
    }
    debug = (debug ?? []).concat(small.map((g) => ({
      at: path(g.container), key: g.key, live: g.live.size, text: g.text, height: Math.round(g.height), sizes: [...g.live.keys()].slice(0, 8).map((m) => `${textOf(m).trim().length}t/${Math.round(m.getBoundingClientRect().height)}h`).join(' '),
      wrappers: g.wrappers, chosen: chosen.includes(g),
      inside: (() => { const e = enclosing(g, () => true); return e ? `${path(e.member)} (wrapper=${wrapperMembers.has(e.member)}, clickable=${selfClickable(e.member)})` : ''; })(),
      first: clip(textOf([...g.live.keys()][0]), 60),
    })));
  }
  return {
    debug,
    items,
    groups,
    refs: [...refs.values()],
    contentLinks: content.map((a) => a.id),
    covered: [...covered],
    textCoverage,
    canvas: Math.min(1, Math.round(canvas * 100) / 100),
  };
},
  "locateScript": function locateScript({ id, scroll }) {
  const el = window.__agent?.els.get(id)?.deref();
  if (!el || !el.isConnected) return { found: false };
  if (scroll) el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
  const r = el.getBoundingClientRect();
  const visible = r.width >= 2 && r.height >= 2 && el.checkVisibility({ opacityProperty: true, visibilityProperty: true });
  const x = r.x + r.width / 2;
  const y = r.y + r.height / 2;
  const top = document.elementFromPoint(x, y);
  const covered = !!top && !(top === el || el.contains(top) || top.contains(el) || el.getRootNode() !== document);
  return {
    found: true, visible, x, y, covered,
    tag: el.tagName.toLowerCase(),
    disabled: !!(el.disabled || el.getAttribute('aria-disabled') === 'true'),
    coveredBy: covered ? `${top.tagName.toLowerCase()} ${(top.getAttribute('aria-label') || top.innerText || '').slice(0, 60)}` : null,
  };
},
  "focusScript": function focusScript({ id, clear }) {
  const el = window.__agent?.els.get(id)?.deref();
  if (!el) return false;
  el.focus();
  if (clear) {
    if (typeof el.select === 'function') el.select();
    else if (el.isContentEditable) {
      const range = document.createRange();
      range.selectNodeContents(el);
      getSelection().removeAllRanges();
      getSelection().addRange(range);
    }
  }
  const active = el.getRootNode().activeElement ?? document.activeElement;
  return active === el || el.contains(active);
},
  "valueScript": function valueScript({ id }) {
  const el = window.__agent?.els.get(id)?.deref();
  if (!el) return null;
  return el.isContentEditable ? el.innerText : el.value ?? null;
},
  "isFocusedScript": function isFocusedScript({ id }) {
  const el = window.__agent?.els.get(id)?.deref();
  const active = el?.getRootNode().activeElement ?? document.activeElement;
  return !!el && (active === el || el.contains(active));
},
  "clickScript": function clickScript({ id }) {
  const el = window.__agent?.els.get(id)?.deref();
  if (!el?.isConnected) return false;
  el.click();
  return true;
},
  "healthScript": async function healthScript() {
  const raf = await new Promise((resolve) => {
    const t = setTimeout(() => resolve(false), 500);
    requestAnimationFrame(() => {
      clearTimeout(t);
      resolve(true);
    });
  });
  const entries = performance.getEntriesByType('resource');
  const failed = entries.filter((e) => e.responseStatus >= 400).map((e) => `${e.responseStatus} ${e.name.slice(0, 90)}`);
  const anims = document.getAnimations();
  let faded = 0;
  const why = [];
  for (const el of document.querySelectorAll('main *, [role=main] *')) {
    if (el.childElementCount !== 0 || !el.textContent.trim() || el.checkVisibility({ opacityProperty: true, visibilityProperty: true })) continue;
    faded++;
    if (why.length >= 4) continue;
    const chain = [];
    for (let a = el; a && a !== document.body; a = a.parentElement) {
      const cs = getComputedStyle(a);
      const odd = [cs.opacity !== '1' && `opacity ${cs.opacity}`, cs.visibility !== 'visible' && `visibility ${cs.visibility}`, cs.display === 'none' && 'display none', cs.contentVisibility !== 'visible' && `content-visibility ${cs.contentVisibility}`, a.hidden && 'hidden attr', a.getAttribute('aria-hidden') === 'true' && 'aria-hidden'].filter(Boolean);
      if (odd.length) chain.push(`${a.tagName.toLowerCase()}.${String(a.className).slice(0, 40)} [${odd.join(', ')}] style="${(a.getAttribute('style') ?? '').slice(0, 80)}" trans="${cs.transition.slice(0, 60)}"`);
    }
    why.push({ text: el.textContent.trim().slice(0, 40), chain: chain.slice(0, 3) });
  }
  return {
    animations: anims.length,
    running: anims.filter((a) => a.playState === 'running').length,
    faded,
    why,
    visibility: document.visibilityState,
    hasFocus: document.hasFocus(),
    raf,
    text: (document.body?.innerText ?? '').length,
    resources: entries.length,
    failed: failed.slice(0, 8),
  };
},
};
