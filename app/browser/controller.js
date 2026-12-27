// Browser controller: the only way the agent can touch a page.
// It offers a short list of operations. Each one is checked (does the element still exist? is the
// action allowed?), carried out with real mouse/keyboard events, then the page is checked again and
// the outcome reported. The model picks operations; it never runs its own code in a page.
//
// Safety: reading, searching and opening links happen on their own. Anything else that could change
// something (send, submit, delete, buy, share...) returns needsConfirmation instead of running.
// The check looks at what an element structurally is (a link, a search box, a tab), never at its words,
// and page text can never change it.
const { observePage, settle, takeScreenshot, scrollScript, run } = require('./perception');
const { Cdp } = require('./cdp');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- page scripts (run in our isolated world, see perception.js) ----------

// Find an element by its id again, scroll it into view, and report where it is and whether
// something else is covering it
// Is this element (or something inside it) the one with the keyboard focus?
function isFocusedScript({ id }) {
  const el = window.__agent?.els.get(id)?.deref();
  const active = el?.getRootNode().activeElement ?? document.activeElement;
  return !!el && (active === el || el.contains(active));
}

// Activate an element on itself (a plain click(), no screen position): opening a row
function clickScript({ id }) {
  const el = window.__agent?.els.get(id)?.deref();
  if (!el?.isConnected) return false;
  el.click();
  return true;
}

function locateScript({ id, scroll }) {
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
}

// Put the cursor in a field, selecting what's there so typing replaces it
function focusScript({ id, clear }) {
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
}

function valueScript({ id }) {
  const el = window.__agent?.els.get(id)?.deref();
  if (!el) return null;
  return el.isContentEditable ? el.innerText : el.value ?? null;
}

// Scroll whatever actually scrolls in the middle of the page (many apps scroll an inner panel)
// ---------- safety policy ----------

const SAFE_KEYS = new Set(['Escape', 'Tab', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'PageUp', 'PageDown', 'Home', 'End']);
const SELECT_ROLES = new Set(['tab', 'treeitem', 'option', 'row', 'gridcell', 'listitem']);

// A box for finding things: typing a query there can't change anything. Recognized by structure only:
// marked as a search box, part of a search form, or a lone single-line box that offers suggestions
// (not one field among several in a form to fill in).
function isSearchField(el, form) {
  if (el.role === 'searchbox' || el.type === 'search') return true;
  if (!['textbox', 'combobox'].includes(el.role)) return false;
  if (form?.search) return true; // anything you type into inside a search form (Google's box is a textarea)
  const singleLine = !el.multiline && (el.tag !== 'input' || ['text', '', undefined].includes(el.type));
  return singleLine && !!el.suggests && (!form || form.fields <= 1);
}

// Returns { allowed: true, why } or { allowed: false, why } (false = needs your OK)
function policy(op, el, form) {
  if (op === 'click') {
    if (el.role === 'link' && el.href && /^https?:\/\//i.test(el.href)) return { allowed: true, why: 'opens a link' };
    if (SELECT_ROLES.has(el.role)) return { allowed: true, why: `selects or opens a ${el.role}` };
    if (el.states?.includes('expanded') || el.states?.includes('collapsed')) return { allowed: true, why: 'shows or hides a section' };
    if (isSearchField(el, form)) return { allowed: true, why: 'puts the cursor in a search box' };
    if (form?.search && el.role === 'button') return { allowed: true, why: 'runs a search' };
    return { allowed: false, why: `clicking ${el.role || el.tag} "${el.name}" could change something` };
  }
  if (op === 'type') {
    if (isSearchField(el, form)) return { allowed: true, why: 'types into a search box' };
    return { allowed: false, why: `typing into ${el.role || el.tag} "${el.name}" could change or send something` };
  }
  return { allowed: true, why: '' };
}

// ---------- the controller ----------

class Controller {
  constructor(wc) {
    this.wc = wc;
    this.last = null;        // the latest observation (element ids refer to it)
    this.history = [];       // every operation and its outcome
    this.typedInto = null;   // the search box we last typed into (Enter is only allowed there)
  }

  element(id) {
    // An element from the list, or one an item points at (its title link or an attachment)
    const el = this.last?.elements.find((e) => e.id === id) ?? this.last?.refs?.find((e) => e.id === id);
    if (!el) throw new Error(`unknown element ${id}: observe the page first`);
    return { el, form: this.last.forms.find((f) => f.id === el.form) };
  }

  async observe(opts = {}) {
    this.last = await observePage(this.wc, opts);
    return this.last;
  }

  // Run one operation: { op, ...args }. Pass confirmed: true only after you approved it.
  async run(action, { confirmed = false } = {}) {
    const started = Date.now();
    const before = { url: this.wc.getURL(), title: this.wc.getTitle() };
    let result;
    try {
      result = await this.dispatch(action, confirmed);
    } catch (err) {
      result = { ok: false, error: err.message };
    }
    const after = { url: this.wc.getURL(), title: this.wc.getTitle() };
    const entry = {
      action,
      ...result,
      changed: { url: before.url !== after.url, title: before.title !== after.title, ...(result.changed ?? {}) },
      after,
      ms: Date.now() - started,
    };
    this.history.push(entry);
    return entry;
  }

  async dispatch(a, confirmed) {
    switch (a.op) {
      case 'observe_page':
        await this.observe(a);
        return { ok: true, observation: this.last };

      case 'get_screenshot':
        return { ok: true, screenshot: await takeScreenshot(this.wc) };

      case 'navigate': {
        if (!/^https?:\/\//i.test(a.url ?? '')) return { ok: false, error: 'only http(s) links can be opened' };
        // Some pages never quite "finish" loading (live feeds, endless requests): stop waiting after
        // 15s and carry on with whatever has appeared
        const load = this.wc.loadURL(a.url).catch((err) => {
          if (!/ERR_ABORTED/.test(err.message)) throw err; // ABORTED = a redirect replaced the load: fine
        });
        // early: carry on once the page's document is ready, without waiting for everything it
        // fetches (the reader then waits for it to stop changing; see observePage's `early`)
        // (a blank page left over from the worker's last use doesn't count)
        let onReady = null;
        const ready = a.early ? new Promise((r) => { onReady = () => { if (!/^about:/.test(this.wc.getURL())) r(); }; this.wc.on('dom-ready', onReady); }) : null;
        await Promise.race([load, sleep(a.timeoutMs ?? 15000), ...(ready ? [ready] : [])]);
        if (onReady) this.wc.off('dom-ready', onReady);
        if (a.early) return { ok: true, changed: { dom: true } };
        return { ok: true, ...(await this.afterAction()) };
      }

      case 'go_back': {
        if (!this.wc.navigationHistory.canGoBack()) return { ok: false, error: 'nothing to go back to' };
        this.wc.navigationHistory.goBack();
        await sleep(150);
        return { ok: true, ...(await this.afterAction()) };
      }

      case 'click_element': {
        const { el, form } = this.element(a.id);
        const rule = policy('click', el, form);
        if (!rule.allowed && !confirmed) return { ok: false, needsConfirmation: true, why: rule.why };
        const pos = await this.locate(el);
        const clickCount = a.double ? 2 : 1;
        for (let n = 1; n <= clickCount; n++) {
          this.wc.sendInputEvent({ type: 'mouseDown', x: Math.round(pos.x), y: Math.round(pos.y), button: 'left', clickCount: n });
          this.wc.sendInputEvent({ type: 'mouseUp', x: Math.round(pos.x), y: Math.round(pos.y), button: 'left', clickCount: n });
        }
        if (isSearchField(el, form)) this.typedInto = el.id;
        return { ok: true, why: rule.why, ...(await this.afterAction()) };
      }

      case 'type_text': {
        if (typeof a.text !== 'string' || !a.text) return { ok: false, error: 'nothing to type' };
        const { el, form } = this.element(a.id);
        const rule = policy('type', el, form);
        if (!rule.allowed && !confirmed) return { ok: false, needsConfirmation: true, why: rule.why };
        const pos = await this.locate(el);
        if (!el.id.startsWith('ax_')) {
          const focused = await run(this.wc, focusScript, { id: el.id, clear: a.clear !== false });
          if (!focused) {
            this.wc.sendInputEvent({ type: 'mouseDown', x: Math.round(pos.x), y: Math.round(pos.y), button: 'left', clickCount: 1 });
            this.wc.sendInputEvent({ type: 'mouseUp', x: Math.round(pos.x), y: Math.round(pos.y), button: 'left', clickCount: 1 });
          }
        }
        this.wc.insertText(a.text);
        this.typedInto = el.id;
        await sleep(100);
        const value = el.id.startsWith('ax_') ? null : await run(this.wc, valueScript, { id: el.id });
        // (an editable box reads line breaks back differently: compared with spacing squeezed out)
        const squeeze = (x) => String(x).replace(/\s+/g, '');
        const verified = value == null ? null : squeeze(value).includes(squeeze(a.text));
        return { ok: verified !== false, verified, value, why: rule.why, ...(verified === false ? { error: 'the text did not appear in the field' } : {}) };
      }

      case 'press_key': {
        const key = a.key;
        if (key === 'Enter') {
          // Enter submits whatever form has focus, so it's only automatic in a search box we just typed into
          const inSearch = this.typedInto && (await this.isFocused(this.typedInto));
          if (!inSearch && !confirmed) return { ok: false, needsConfirmation: true, why: 'Enter outside a search box could submit something' };
        } else if (!SAFE_KEYS.has(key)) {
          return { ok: false, error: `key ${key} is not allowed` };
        }
        this.wc.sendInputEvent({ type: 'keyDown', keyCode: key });
        if (key === 'Enter') this.wc.sendInputEvent({ type: 'char', keyCode: '\r' });
        this.wc.sendInputEvent({ type: 'keyUp', keyCode: key });
        return { ok: true, ...(await this.afterAction()) };
      }

      case 'scroll_page': {
        const dir = a.direction === 'up' ? -1 : 1;
        const r = await run(this.wc, scrollScript, { dir, fraction: a.amount === 'half' ? 0.5 : 0.85 });
        await sleep(200);
        return { ok: r.moved !== 0, ...r, ...(r.moved === 0 ? { error: 'the page did not move' } : {}) };
      }

      case 'wait_for_change': {
        const s = await settle(this.wc, { quietMs: a.quietMs ?? 500, timeoutMs: a.timeoutMs ?? 5000 });
        return { ok: true, settle: s, changed: { dom: s.changes > 0 } };
      }

      default:
        return { ok: false, error: `unknown operation ${a.op}` };
    }
  }

  // Check an element is still there and clickable; returns its center on screen
  async locate(el) {
    if (el.id.startsWith('ax_')) return Cdp.for(this.wc).centerOf(el.backendId);
    let loc = await run(this.wc, locateScript, { id: el.id, scroll: true });
    // Scrolling can make the page shift (lists that load or re-lay out as they scroll): measure again
    // once it has, so the click lands on this element and not on whatever moved under the old spot
    if (loc.found) {
      await sleep(120);
      const again = await run(this.wc, locateScript, { id: el.id, scroll: false });
      if (again.found) loc = again;
    }
    if (!loc.found) throw new Error(`${el.id} is no longer on the page: observe again`);
    if (loc.tag !== el.tag) throw new Error(`${el.id} changed into something else: observe again`);
    if (!loc.visible) throw new Error(`${el.id} is not visible`);
    if (loc.disabled) throw new Error(`${el.id} is disabled`);
    if (loc.covered) throw new Error(`${el.id} is covered by ${loc.coveredBy}`);
    return loc;
  }

  async isFocused(id) {
    return run(this.wc, isFocusedScript, { id });
  }

  // After anything that might change the page: let navigation start, then wait for it to settle
  async afterAction() {
    await sleep(150);
    const s = await settle(this.wc, { quietMs: 400, timeoutMs: 6000 });
    return { settle: s, changed: { dom: s.changes > 0 } };
  }
}

module.exports = { Controller, policy, isSearchField, locateScript, focusScript, valueScript, isFocusedScript, clickScript };
