// node:sqlite's DatabaseSync, over SQLite's own WebAssembly build, so memory.js and everything on
// top of it runs unchanged. Files live in the extension's private storage (OPFS), which only a worker
// can use synchronously. Call open() once before the first DatabaseSync.
import init from '@sqlite.org/sqlite-wasm';

const MAX_STATEMENTS = 300;
let pool = null;

export async function open(wasmUrl) {
  if (pool) return;
  // Its other two storage kinds need files the extension doesn't have, and fill Chrome's Errors list
  globalThis.sqlite3ApiConfig = { disable: { vfs: { opfs: true, 'opfs-wl': true } } };
  const sqlite3 = await init({ locateFile: () => wasmUrl });
  pool = await sqlite3.installOpfsSAHPoolVfs({ name: 'eudler', initialCapacity: 8 });
}

const bindable = (v) => {
  if (v === undefined) return null;
  // Times in ms don't fit in 32 bits: as BigInt they're stored as integers, never as fractions
  if (typeof v === 'number' && Number.isInteger(v) && Math.abs(v) > 0x7fffffff) return BigInt(v);
  return v;
};

// Prepared statements are kept by their text and closed when too many: Node frees them by itself,
// here nobody would. One that was closed is prepared again when next used.
class Statement {
  constructor(owner, sql) {
    this.owner = owner;
    this.sql = sql;
  }
  #with(args, fn) {
    const s = this.owner.statement(this.sql);
    try {
      if (args.length) s.bind(args.map(bindable));
      return fn(s);
    } finally {
      s.reset(true);
    }
  }
  get(...args) {
    return this.#with(args, (s) => (s.step() ? s.get({}) : undefined));
  }
  all(...args) {
    return this.#with(args, (s) => {
      const rows = [];
      while (s.step()) rows.push(s.get({}));
      return rows;
    });
  }
  iterate(...args) {
    return this.all(...args)[Symbol.iterator]();
  }
  run(...args) {
    return this.#with(args, (s) => {
      const before = this.owner.db.changes(true);
      while (s.step());
      return { changes: this.owner.db.changes(true) - before, lastInsertRowid: this.owner.lastId() };
    });
  }
}

export class DatabaseSync {
  constructor(file) {
    this.db = new pool.OpfsSAHPoolDb(file);
    this.cache = new Map();
  }
  statement(sql) {
    let s = this.cache.get(sql);
    if (s) this.cache.delete(sql); // put back last: the first ones are the least recently used
    else s = this.db.prepare(sql);
    this.cache.set(sql, s);
    if (this.cache.size > MAX_STATEMENTS) {
      const [old, stmt] = this.cache.entries().next().value;
      this.cache.delete(old);
      stmt.finalize();
    }
    return s;
  }
  lastId() {
    return this.db.selectValue('SELECT last_insert_rowid()');
  }
  prepare(sql) {
    return new Statement(this, sql);
  }
  exec(sql) {
    this.db.exec(sql);
  }
  close() {
    for (const s of this.cache.values()) s.finalize();
    this.cache.clear();
    this.db.close();
  }
}
