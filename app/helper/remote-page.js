// A page in Chrome, driven from the helper, standing in for Electron's webContents so the agent
// code (perception, controller, finder) runs unchanged. Only what that code uses is here:
// loadURL, getURL, getTitle, isLoading, on/off('dom-ready'), navigationHistory, sendInputEvent,
// insertText, and runScript (page scripts by name; see browser/page-scripts.js).
// getURL/getTitle are synchronous in Electron, so the page's state is kept here, updated by the
// extension's events.
const { EventEmitter } = require('events');

class RemotePage extends EventEmitter {
  // call: (op, args) => Promise (the bridge to the extension)
  constructor(call, pageId, { userTab = null } = {}) {
    super();
    this.call = call;
    this.pageId = pageId;
    this.userTab = userTab;
    this.state = { url: 'about:blank', title: '', loading: false };
    this.destroyed = false;
    const self = this;
    this.navigationHistory = {
      canGoBack: () => !/^about:/.test(self.state.url),
      goBack: () => self.call('page.back', { pageId }).catch(() => {}),
    };
  }

  // From the extension: { url, title, loading } changed, or the document is ready
  onEvent(m) {
    if (m.event === 'page') this.state = { url: m.url ?? this.state.url, title: m.title ?? this.state.title, loading: !!m.loading };
    if (m.event === 'dom-ready') {
      if (m.url) this.state.url = m.url;
      this.emit('dom-ready');
    }
  }

  async loadURL(url, { via } = {}) {
    this.state = { url, title: '', loading: true };
    const r = await this.call('page.load', { pageId: this.pageId, url, via });
    this.via = r.via;
    this.state = { url: r.url || url, title: r.title ?? '', loading: !!r.loading };
    if (!r.ok) throw new Error(r.error ?? 'did not load');
    // A frame is ready when it answers: let early readers carry on
    if (r.via === 'frame') setTimeout(() => this.emit('dom-ready'), 0);
    return r;
  }

  getURL() {
    return this.state.url;
  }
  getTitle() {
    return this.state.title;
  }
  isLoading() {
    return this.state.loading;
  }
  isDestroyed() {
    return this.destroyed;
  }

  async runScript(name, arg, limitMs = 10000) {
    const r = await this.call('page.run', { pageId: this.pageId, name, arg }, limitMs);
    // Each run also tells us where the page is now (an app can move without loading)
    this.call('page.state', { pageId: this.pageId }).then((s) => s && (this.state = s)).catch(() => {});
    return r;
  }

  // Electron's input events, translated (only in tabs: the extension uses the debugger for these)
  sendInputEvent(e) {
    if (e.type === 'mouseDown') return this.call('page.input', { pageId: this.pageId, events: [{ type: 'mouse', x: e.x, y: e.y, clickCount: e.clickCount }] });
    if (e.type === 'keyDown') return this.call('page.input', { pageId: this.pageId, events: [{ type: 'key', key: e.keyCode }] });
    return Promise.resolve(); // mouseUp, char and keyUp are part of the events above
  }
  insertText(text) {
    return this.call('page.input', { pageId: this.pageId, events: [{ type: 'text', text }] });
  }

  executeJavaScriptInIsolatedWorld() {
    return Promise.reject(new Error('pages in Chrome run page scripts by name (runScript)'));
  }

  close() {
    this.destroyed = true;
    return this.call('page.close', { pageId: this.pageId }).catch(() => {});
  }
}

// The worker pool over Chrome: same shape as browser/workers.js ({ wc, release }). A page is kept
// for reuse a while after release, like Electron's idle windows.
class RemotePool {
  constructor(bridge, { max = 3, idleCloseMs = 60_000 } = {}) {
    this.bridge = bridge;
    this.max = max;
    this.idleCloseMs = idleCloseMs;
    this.idle = [];
    this.waiting = [];
    this.busy = 0;
  }

  async acquire() {
    if (this.busy >= this.max) await new Promise((r) => this.waiting.push(r));
    this.busy++;
    let page = this.idle.pop();
    if (page) clearTimeout(page.closeTimer);
    else {
      const { pageId } = await this.bridge.call('page.open', {});
      page = this.bridge.track(new RemotePage(this.bridge.call, pageId));
    }
    let released = false;
    return {
      wc: page,
      win: null,
      release: () => {
        if (released) return;
        released = true;
        this.busy--;
        page.closeTimer = setTimeout(() => {
          const i = this.idle.indexOf(page);
          if (i >= 0) this.idle.splice(i, 1);
          page.close();
          this.bridge.untrack(page);
        }, this.idleCloseMs);
        this.idle.push(page);
        this.waiting.shift()?.();
      },
    };
  }

  closeAll() {
    for (const p of this.idle.splice(0)) {
      clearTimeout(p.closeTimer);
      p.close();
      this.bridge.untrack(p);
    }
  }
}

module.exports = { RemotePage, RemotePool };
