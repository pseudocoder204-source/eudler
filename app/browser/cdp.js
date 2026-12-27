// Small wrapper around the Chrome DevTools Protocol (CDP) for one page.
// Everything that talks CDP goes through here, so an Electron upgrade that changes CDP only
// needs fixes in this file.
const attached = new WeakMap(); // webContents -> Cdp

class Cdp {
  constructor(wc) {
    this.wc = wc;
    this.listeners = new Map(); // event name -> Set of handlers
    wc.debugger.on('message', (_e, method, params) => {
      for (const fn of this.listeners.get(method) ?? []) fn(params);
    });
    wc.debugger.on('detach', () => attached.delete(wc));
  }

  static for(wc) {
    let cdp = attached.get(wc);
    if (!cdp) {
      cdp = new Cdp(wc);
      attached.set(wc, cdp);
    }
    if (!wc.debugger.isAttached()) wc.debugger.attach('1.3');
    return cdp;
  }

  send(method, params = {}) {
    if (!this.wc.debugger.isAttached()) this.wc.debugger.attach('1.3');
    return this.wc.debugger.sendCommand(method, params);
  }

  on(method, fn) {
    if (!this.listeners.has(method)) this.listeners.set(method, new Set());
    this.listeners.get(method).add(fn);
    return () => this.listeners.get(method)?.delete(fn);
  }

  // Accessibility tree: backend DOM node id -> { role, name, props }, plus every node by AX id (nodes)
  async accessibility() {
    const { nodes } = await this.send('Accessibility.getFullAXTree');
    const byNode = new Map();
    const all = [];
    const tree = new Map(); // AX node id -> node, ignored ones too (they still link parents to children)
    for (const n of nodes) {
      const props = {};
      for (const p of n.properties ?? []) props[p.name] = p.value?.value;
      const entry = { nodeId: n.nodeId, role: n.role?.value ?? '', name: (n.name?.value ?? '').trim(), props, backendId: n.backendDOMNodeId, childIds: n.childIds, ignored: !!n.ignored };
      tree.set(n.nodeId, entry);
      if (n.ignored) continue;
      all.push(entry);
      if (n.backendDOMNodeId != null) byNode.set(n.backendDOMNodeId, entry);
    }
    return { byNode, all, nodes: tree };
  }

  // Map our element ids (the data-aiid attribute) to CDP backend node ids, using one DOM snapshot
  async backendIdsFor(attribute) {
    const { documents, strings } = await this.send('DOMSnapshot.captureSnapshot', { computedStyles: [] });
    const out = new Map();
    const doc = documents[0];
    if (!doc) return out;
    const { attributes, backendNodeId } = doc.nodes;
    for (let i = 0; i < attributes.length; i++) {
      const attrs = attributes[i];
      for (let j = 0; j < attrs.length; j += 2) {
        if (strings[attrs[j]] === attribute) out.set(strings[attrs[j + 1]], backendNodeId[i]);
      }
    }
    return out;
  }

  // Center of an element on screen, by backend node id (for elements our page script can't reach,
  // e.g. inside closed shadow roots). Scrolls it into view first.
  async centerOf(backendNodeId) {
    await this.send('DOM.scrollIntoViewIfNeeded', { backendNodeId }).catch(() => {});
    const { model } = await this.send('DOM.getBoxModel', { backendNodeId });
    const q = model.border; // [x1,y1, x2,y2, x3,y3, x4,y4]
    return { x: (q[0] + q[2] + q[4] + q[6]) / 4, y: (q[1] + q[3] + q[5] + q[7]) / 4 };
  }

  // Pages must never get stuck on alert()/confirm()/"leave this page?" boxes. Dismiss them all.
  async dismissDialogs() {
    if (this.dialogsHandled) return;
    this.dialogsHandled = true;
    await this.send('Page.enable');
    this.on('Page.javascriptDialogOpening', (p) => {
      console.log(`[browser] dismissed a page dialog (${p.type}): ${String(p.message).slice(0, 80)}`);
      this.send('Page.handleJavaScriptDialog', { accept: p.type === 'beforeunload' }).catch(() => {});
    });
  }
}

module.exports = { Cdp };
