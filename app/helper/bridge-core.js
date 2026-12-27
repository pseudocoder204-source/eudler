// The brain's side of its connection to Chrome, whatever carries it: requests either way carry an id
// and get a reply { reply: id, result | error }; events carry no id. post(msg) sends one message;
// whoever owns the connection calls receive(msg) for each that arrives.
class BridgeCore {
  constructor(post) {
    this.send = post;
    this.seq = 1;
    this.pending = new Map(); // id -> { resolve, reject, timer }
    this.pages = new Map(); // pageId -> RemotePage
    this.handlers = new Map(); // op -> async (msg) => result
    this.listeners = new Set(); // (event) => void
    this.call = this.call.bind(this);
  }

  // Ask the extension to do something; rejects after timeoutMs
  call(op, args = {}, timeoutMs = 30000) {
    const id = `h${this.seq++}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${op}: no answer from Chrome in ${Math.round(timeoutMs / 1000)}s`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.send({ id, op, ...args });
    });
  }

  handle(op, fn) {
    this.handlers.set(op, fn);
  }
  onEvent(fn) {
    this.listeners.add(fn);
  }
  track(page) {
    this.pages.set(page.pageId, page);
    return page;
  }
  untrack(page) {
    this.pages.delete(page.pageId);
  }

  async receive(m) {
    if (m.reply) {
      const p = this.pending.get(m.reply);
      if (!p) return;
      this.pending.delete(m.reply);
      clearTimeout(p.timer);
      return m.error ? p.reject(new Error(m.error)) : p.resolve(m.result);
    }
    if (m.id && m.op) {
      const fn = this.handlers.get(m.op);
      try {
        if (!fn) throw new Error(`unknown op ${m.op}`);
        this.send({ reply: m.id, result: (await fn(m)) ?? null });
      } catch (err) {
        this.send({ reply: m.id, error: String(err?.message ?? err) });
      }
      return;
    }
    if (m.event) {
      if (m.pageId && this.pages.has(m.pageId)) this.pages.get(m.pageId).onEvent(m);
      for (const fn of this.listeners) fn(m);
    }
  }
}

module.exports = { BridgeCore };
