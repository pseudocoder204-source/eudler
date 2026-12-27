// The part of Node's EventEmitter that remote-page.js and its users need
export class EventEmitter {
  #on = new Map();
  on(name, fn) {
    this.#on.set(name, [...(this.#on.get(name) ?? []), fn]);
    return this;
  }
  once(name, fn) {
    const one = (...a) => {
      this.off(name, one);
      fn(...a);
    };
    one.fn = fn;
    return this.on(name, one);
  }
  off(name, fn) {
    this.#on.set(name, (this.#on.get(name) ?? []).filter((f) => f !== fn && f.fn !== fn));
    return this;
  }
  removeListener(name, fn) {
    return this.off(name, fn);
  }
  emit(name, ...args) {
    const list = this.#on.get(name) ?? [];
    for (const f of list) f(...args);
    return list.length > 0;
  }
}
export default { EventEmitter };
