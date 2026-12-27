// What today's model calls cost, and the caps that stop them. Kept in Memory by day.
import { costOf } from './settings.js';

const day = () => new Date().toLocaleDateString('en-CA'); // yours, not UTC's
export class Spend {
  constructor(memory, caps) {
    this.memory = memory;
    this.caps = caps;
  }
  today() {
    try {
      return { total: 0, background: 0, calls: 0, ...JSON.parse(this.memory.getMeta(`spend:${day()}`) ?? '{}') };
    } catch {
      return { total: 0, background: 0, calls: 0 };
    }
  }
  // Before a call: throws once the cap is reached (a call already running may pass it by its own cost)
  gate() {
    if (this.today().total < this.caps.dailyCap) return;
    // (cause: marks a message that's already in plain words)
    throw Object.assign(new Error("Today's spending limit is reached. You can raise it in Eudler's settings."), { cause: 'cap' });
  }
  // Asked before each page that's read ahead, not during it: a page stopped halfway would be
  // remembered as empty
  mayReadAhead() {
    const t = this.today();
    return t.background < this.caps.backgroundCap && t.total < this.caps.dailyCap;
  }
  add(entry, background) {
    if (!entry.promptTokens && !entry.outTokens) return;
    const t = this.today();
    const cost = costOf(entry);
    t.total += cost;
    if (background) t.background += cost;
    t.calls++;
    this.memory.setMeta(`spend:${day()}`, JSON.stringify(t));
  }
}
