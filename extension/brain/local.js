// The brain's side of the model workers (models.js): started when first needed, and let go after a
// while unused, since the speech model alone takes about a gigabyte of memory.
const IDLE_MS = 10 * 60_000;

class Local {
  constructor(set, onProgress) {
    this.set = set;
    this.onProgress = onProgress;
    this.waiting = new Map();
    this.next = 1;
  }
  call(op, args = {}) {
    if (!this.worker) {
      this.worker = new Worker(new URL('models.js', self.location.href), { type: 'module' });
      this.worker.onmessage = ({ data: m }) => {
        if (m.progress) return this.onProgress?.(m.progress);
        const w = this.waiting.get(m.id);
        this.waiting.delete(m.id);
        m.error ? w?.reject(new Error(m.error)) : w?.resolve(m.result);
        if (!this.waiting.size) this.idle = setTimeout(() => this.stop(), IDLE_MS);
      };
      this.worker.onerror = (e) => this.stop(e.message || 'the model stopped');
    }
    clearTimeout(this.idle);
    const id = this.next++;
    return new Promise((resolve, reject) => {
      this.waiting.set(id, { resolve, reject });
      this.worker.postMessage({ id, op, set: this.set, ...args });
    });
  }
  stop(why) {
    clearTimeout(this.idle);
    this.worker?.terminate();
    this.worker = null;
    for (const w of this.waiting.values()) w.reject(new Error(why ?? 'stopped'));
    this.waiting.clear();
  }
}

export class Ears extends Local {
  constructor(onProgress) {
    super('ears', onProgress);
  }
  // Loaded when you start talking (warm), not when Chrome starts
  start() {
    return Promise.resolve();
  }
  // Words can only be heard once the model is here: a long download never starts from the talk key
  async warm() {
    if (await this.call('ready')) await this.call('load');
  }
  async transcribe(samples) {
    if (!(await this.call('ready'))) throw new Error("the speech model isn't downloaded yet. Click Eudler's button to type instead.");
    return this.call('transcribe', { samples });
  }
}

export class Meaning extends Local {
  constructor(onProgress) {
    super('meaning', onProgress);
  }
  async embed(texts) {
    if (!(await this.call('ready'))) throw new Error("the lookup model isn't downloaded yet");
    return this.call('embed', { texts });
  }
}
