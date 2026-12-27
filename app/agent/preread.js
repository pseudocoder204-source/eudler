// Pre-reading: while the board sits idle, the places you use most are read ahead of time
// (D + G, the same reading the finder does live) and kept in Memory, so a request about them needs no
// page load and no G call: only the judge.
//
//   - Which places: the ones you come back to on the most days (Finder.things()), the pages your words
//     named that a live page or your pick backed (trusted facts), and pages that helped before (a
//     task step that made progress). About 15, each read again after a time learned per place: half
//     the average time between the changes seen in it (see refreshOf), so an inbox is read often and
//     a class page that changes once a week is not.
//   - When: only after IDLE_MS with nothing else going on, one page at a time. Any request stops it at
//     once (its AbortController; aborting the model call makes Ollama stop too).
//   - What's kept (place_reads): G's reading of the page, a fingerprint of the page's items (a read
//     that finds the same fingerprint just refreshes the time), and when it was read. G's own caches
//     (agent/meaning.js) are filled along the way, which also makes live reads of these places fast.
//   - A page that asked to sign in is skipped for WALL_MS.
const crypto = require('crypto');
const { G_VERSION } = require('./meaning');
const { identityOf, normalizeUrl, idsOf, carriesIds } = require('../memory');

const IDLE_MS = 20_000;
const REFRESH_MS = 15 * 60_000; // until a place has been read for a while
const REFRESH_RANGE = [5 * 60_000, 6 * 3600_000];
const WALL_MS = 6 * 3600_000;
const MAX_PLACES = 30;
const INSIDE_MAX = 3; // a place's own tabs read along with it (a class's Classwork, People...)
// Items read ahead too (the work map sees what's attached to an assignment only on
// its own page). Only items you have opened yourself before: opening a page can change it (an email
// becomes read), and one you already opened changes nothing new. Only what's current: due in the
// window around today, or posted recently.
const ITEMS_MAX = 12;
const ITEM_DUE_WINDOW = [-3 * 86400e3, 14 * 86400e3];
const ITEM_POSTED_WITHIN = 14 * 86400e3;
const ITEM_REFRESH_MS = 24 * 3600_000; // an item's own page changes rarely
// An opaque ID in a path: a long token with digits or mixed case (not a word like "sort-last-name")
const isOpaque = (x) => x.length >= 10 && /^[\w-]+$/.test(x) && (/\d/.test(x) || (/[a-z]/.test(x) && /[A-Z]/.test(x.slice(1))));

class Preread {
  // finder: reads a page (Finder.readPage); log: (line) => void
  constructor({ memory, finder, log = console.log }) {
    this.memory = memory;
    this.finder = finder;
    this.log = log;
    this.emptyOnce = new Map(); // url -> when it showed nothing, after having things
    memory.db.exec(`CREATE TABLE IF NOT EXISTS place_reads (
      url TEXT PRIMARY KEY, ident TEXT, title TEXT, read_at INTEGER NOT NULL, fingerprint TEXT,
      version TEXT, wall INTEGER DEFAULT 0, place TEXT)`);
    // How often a place changes: when it was first read, and how many reads found its items changed
    const cols = new Set(memory.db.prepare('PRAGMA table_info(place_reads)').all().map((c) => c.name));
    if (!cols.has('first_read')) memory.db.exec('ALTER TABLE place_reads ADD COLUMN first_read INTEGER');
    if (!cols.has('changes')) memory.db.exec('ALTER TABLE place_reads ADD COLUMN changes INTEGER DEFAULT 0');
    this.q = {
      get: memory.db.prepare('SELECT * FROM place_reads WHERE url = ?'),
      put: memory.db.prepare(`INSERT OR REPLACE INTO place_reads (url, ident, title, read_at, fingerprint, version, wall, place, first_read, changes)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`),
      since: memory.db.prepare('SELECT * FROM place_reads WHERE read_at > ? AND version = ? AND wall = 0 ORDER BY read_at DESC'),
      itemPages: memory.db.prepare(`SELECT p.raw_url AS url, p.title, COUNT(DISTINCT v.time / 86400000) AS days FROM pages p
        JOIN visits v ON v.page_id = p.id WHERE p.ident = ? AND p.title != '' GROUP BY p.id ORDER BY days DESC, MAX(v.time) DESC`),
      reads: memory.db.prepare("SELECT url, ident, place FROM place_reads WHERE wall = 0 AND place LIKE '%\"candidates\":[{%'"),
      sameThing: memory.db.prepare(`SELECT p.raw_url AS url, p.title, COUNT(DISTINCT v.time / 86400000) AS days FROM pages p
        JOIN visits v ON v.page_id = p.id WHERE p.ident = ? AND p.title != '' GROUP BY p.id ORDER BY days DESC LIMIT 60`),
      helped: memory.db.prepare(`SELECT state FROM tasks WHERE updated > ? ORDER BY updated DESC LIMIT 40`),
    };
    this.lastActivity = Date.now();
    this.running = null;
    this.timer = null;
  }

  // Something happened (a request, a click on the board): stop reading now, wait for quiet again
  touch() {
    this.lastActivity = Date.now();
    this.running?.abort();
  }

  start() {
    if (this.timer) return;
    this.timer = setInterval(() => this.#tick().catch((err) => this.log(`[preread] ${err.message}`)), 5000);
  }

  stop() {
    clearInterval(this.timer);
    this.timer = null;
    this.running?.abort();
  }

  // The places worth reading ahead: pages your words named that were backed (trusted facts), pages
  // that helped before, and the places you use most, all ranked by how many days you use them (a
  // chat that once mentioned a class is no place to read ahead; your inbox is)
  places() {
    const out = [];
    const add = (url, title, why) => {
      if (url && /^https?:/i.test(url) && !out.some((p) => p.url === url)) out.push({ url, title, why, days: this.finder.daysOf(url) });
    };
    for (const t of this.finder.trustedPlaces()) add(t.url, t.title, 'your words named it');
    for (const url of this.#helped()) add(url, '', 'it helped before');
    for (const t of this.finder.things()) add(t.url, t.title, 'you use it often');
    // A place that showed nothing or asked to sign in last time gives its slot to the next one for a while
    const dead = (p) => {
      const r = this.q.get.get(p.url);
      if (!r || Date.now() - r.read_at > WALL_MS) return false;
      if (r.wall) return true;
      try {
        return !(JSON.parse(r.place).candidates ?? []).length;
      } catch {
        return true;
      }
    };
    return out.filter((p) => !dead(p)).sort((a, b) => b.days - a.days).slice(0, MAX_PLACES).map((p) => ({ ...p, why: `${p.why}, used on ${p.days} days` }));
  }

  // Items to read ahead (see ITEMS_MAX): from the places already read, the ones you opened yourself,
  // due soon or posted recently, soonest first. Each comes with the link you used, preferring the one
  // on the same account as the place that listed it (the same short numbers in the path, like /u/1/).
  items(now = Date.now()) {
    const out = new Map();
    const nums = (u) => {
      try {
        return new URL(u).pathname.split('/').filter((x) => /^\d{1,2}$/.test(x)).join('/');
      } catch {
        return '';
      }
    };
    for (const r of this.q.reads.all()) {
      let place;
      try {
        place = JSON.parse(r.place);
      } catch {
        continue;
      }
      for (const c of place.candidates ?? []) {
        const ts = (c.dates ?? []).filter((d) => d.date).map((d) => ({ m: d.meaning, t: new Date(d.date).getTime() }));
        const due = ts.find((d) => d.m === 'due' && d.t - now >= ITEM_DUE_WINDOW[0] && d.t - now <= ITEM_DUE_WINDOW[1]);
        const posted = ts.find((d) => d.m === 'posted' && now - d.t <= ITEM_POSTED_WITHIN);
        if (!due && !posted) continue;
        // Its identity: its own link, or (a row opened by a click) a visited page inside the place with its title
        const ident = c.identity ?? (c.href ? identityOf(c.href, normalizeUrl(c.href)) : this.#visitedInside(c.title, r.ident));
        if (!ident || out.has(ident) || ident === r.ident) continue;
        const pages = this.q.itemPages.all(ident);
        if (!pages.length) continue; // never opened by you: not read ahead
        // No visited link on the place's account (your browser numbers its accounts differently from
        // the board): the visited link with the place's short numbers put in their places
        let page = pages.find((p) => nums(p.url) === nums(r.url));
        if (!page) {
          const want = nums(r.url).split('/');
          let i = 0;
          try {
            const u = new URL(pages[0].url);
            if (want[0] && u.pathname.split('/').filter((x) => /^\d{1,2}$/.test(x)).length === want.length) {
              u.pathname = u.pathname.split('/').map((x) => (/^\d{1,2}$/.test(x) ? want[i++] : x)).join('/');
              page = { ...pages[0], url: u.toString() };
            }
          } catch {}
          page ??= pages[0];
        }
        out.set(ident, { url: page.url, title: page.title, why: `an item in "${(place.page?.container || r.url).slice(0, 40)}"`, item: true, soon: due ? Math.abs(due.t - now) : posted ? now - posted.t + ITEM_DUE_WINDOW[1] : Infinity });
      }
    }
    return [...out.values()].sort((a, b) => a.soon - b.soon).slice(0, ITEMS_MAX);
  }

  // A visited page inside a place (its identity carries the place's IDs) whose title is the item's
  #visitedInside(title, placeIdent) {
    const t = String(title ?? '').toLowerCase().trim();
    if (t.length < 4 || !placeIdent?.startsWith('id:')) return null;
    const rows = this.memory.db.prepare("SELECT DISTINCT ident, title FROM pages WHERE ident LIKE ? AND title != ''").all(`${placeIdent}/%`);
    const hits = [...new Set(rows.filter((p) => { const k = p.title.toLowerCase().trim(); return k === t || k.startsWith(`${t} - `); }).map((p) => p.ident))];
    return hits.length === 1 ? hits[0] : null;
  }

  // Pages that made progress in recent tasks (inside pages that held what was asked)
  #helped() {
    const urls = [];
    for (const r of this.q.helped.all(Date.now() - 14 * 86400e3)) {
      let st;
      try {
        st = JSON.parse(r.state);
      } catch {
        continue;
      }
      for (const s of st.steps ?? []) if (s.progress && s.url) urls.push(s.url);
    }
    return urls;
  }

  // Read every place that's due now, one after another (the benchmark's --preread; normally one
  // place is read per quiet moment)
  async readAll({ signal, force = false } = {}) {
    for (const p of this.places()) {
      if (signal?.aborted) return;
      if (force || this.#due(p)) await this.#readOne(p, signal ?? new AbortController().signal);
      for (const t of this.#insideDue(p)) {
        if (signal?.aborted) return;
        await this.#readOne(t, signal ?? new AbortController().signal);
      }
    }
    for (const it of this.items()) {
      if (signal?.aborted) return;
      if (force || this.#due(it)) await this.#readOne(it, signal ?? new AbortController().signal);
    }
  }

  // Other views of the same place you've opened before (a class's Classwork and People pages share the
  // class's ID): ones whose path carries no second long ID (that would be one item in it, like one
  // assignment), most used first, on the same account as the place itself where there's a choice
  #insideFromHistory(url) {
    const id = identityOf(url, normalizeUrl(url));
    if (!id?.startsWith('id:')) return [];
    const own = idsOf(id);
    const nums = (u) => new URL(u).pathname.split('/').filter((x) => /^\d{1,2}$/.test(x)).join('/');
    let mine;
    try {
      mine = nums(url);
    } catch {
      return [];
    }
    const views = new Map(); // path without short numbers -> best variant
    for (const r of this.q.sameThing.all(id)) {
      let u;
      try {
        u = new URL(r.url);
      } catch {
        continue;
      }
      const segs = u.pathname.split('/').filter(Boolean);
      if (u.host !== new URL(url).host || normalizeUrl(r.url) === normalizeUrl(url) || segs.some((x) => !own.includes(x) && isOpaque(x))) continue;
      const key = `${u.host}/${segs.filter((x) => !/^\d{1,2}$/.test(x)).join('/')}`;
      const v = views.get(key) ?? { url: r.url, title: r.title, days: 0 };
      v.days += r.days;
      if (nums(r.url) === mine) Object.assign(v, { url: r.url, title: r.title });
      views.set(key, v);
    }
    const parentKey = (() => {
      const u = new URL(url);
      return `${u.host}/${u.pathname.split('/').filter((x) => x && !/^\d{1,2}$/.test(x)).join('/')}`;
    })();
    views.delete(parentKey);
    return [...views.values()].sort((a, b) => b.days - a.days).map(({ url: u, title }) => ({ url: u, title }));
  }

  // A place's own tabs that are due (found when the place itself was read, kept with its read)
  #insideDue(p) {
    if (p.parent) return [];
    let inside = [];
    try {
      inside = JSON.parse(this.q.get.get(p.url)?.place ?? '{}').inside ?? [];
    } catch {}
    return inside.map((t) => ({ ...t, parent: p.url, days: p.days, why: `inside "${(p.title ?? '').slice(0, 40)}"` })).filter((t) => this.#due(t));
  }

  #due(p) {
    const r = this.q.get.get(p.url);
    if (!r) return true;
    // Showed nothing once: the second look waits a full refresh, so one bad moment isn't seen twice
    const empty = this.emptyOnce.get(p.url);
    if (empty) return Date.now() - empty > this.refreshOf(r);
    if (p.item) return Date.now() - r.read_at > ITEM_REFRESH_MS || r.version !== G_VERSION;
    if (r.wall || r.place?.includes('"candidates":[]')) return Date.now() - r.read_at > WALL_MS;
    return Date.now() - r.read_at > this.refreshOf(r) || r.version !== G_VERSION;
  }

  // What's stored and fresh enough (maxAgeMs), as places ready to judge: [{ page, candidates, readAt }]
  stored(maxAgeMs) {
    return this.q.since.all(Date.now() - maxAgeMs, G_VERSION).map((r) => {
      const place = JSON.parse(r.place);
      return { ...place, readAt: r.read_at, url: r.url, ident: r.ident, stored: true };
    });
  }

  // Keep a live read (the finder calls this for pages it reads during a request, too). Returns true
  // when the page's items differ from what was stored.
  keep(url, place, obs, { wall = false } = {}) {
    const fingerprint = fingerprintOf(obs);
    const before = this.q.get.get(url);
    const inside = [...insideTabs(obs), ...this.#insideFromHistory(url)];
    const lean = { page: place.page, candidates: place.candidates, inside: inside.filter((t, i) => inside.findIndex((o) => normalizeUrl(o.url) === normalizeUrl(t.url)) === i).slice(0, INSIDE_MAX) };
    const changed = !before || before.fingerprint !== fingerprint || before.version !== G_VERSION;
    // A change counts only between two readings of the same kind (a new G version isn't the page changing)
    const moved = !!before?.fingerprint && before.version === G_VERSION && before.fingerprint !== fingerprint;
    this.q.put.run(url, identityOf(url, normalizeUrl(url)), obs?.page?.title ?? '', Date.now(), fingerprint, G_VERSION, wall ? 1 : 0, JSON.stringify(lean), before?.first_read ?? before?.read_at ?? Date.now(), (before?.changes ?? 0) + (moved ? 1 : 0));
    return changed;
  }

  // How long to wait before reading a place again: half the average time between its changes, so
  // most changes are caught within half a gap. The changes are counted from its first reading, with
  // one more assumed (a place never seen changing still gets read now and then, less often the longer
  // it stays the same). Until it has been watched for that long, REFRESH_MS.
  refreshOf(r) {
    if (!r?.first_read) return REFRESH_MS;
    const span = r.read_at - r.first_read;
    if (span < REFRESH_RANGE[1]) return REFRESH_MS;
    const gap = span / ((r.changes ?? 0) + 1) / 2;
    return Math.min(REFRESH_RANGE[1], Math.max(REFRESH_RANGE[0], gap));
  }

  async #tick() {
    if (this.running || Date.now() - this.lastActivity < IDLE_MS) return;
    if (this.mayRead && !this.mayRead()) return; // (the extension: today's limit for reading ahead)
    let p = null;
    for (const x of this.places()) {
      p = this.#due(x) ? x : this.#insideDue(x)[0];
      if (p) break;
    }
    p ??= this.items().find((it) => this.#due(it));
    if (!p) return;
    const ctl = new AbortController();
    this.running = ctl;
    try {
      await this.#readOne(p, ctl.signal);
    } finally {
      if (this.running === ctl) this.running = null;
    }
  }

  async #readOne(p, signal) {
    const t0 = Date.now();
    try {
      const r = await this.finder.readPage(p.url, { signal });
      if (signal.aborted) return;
      if (!r.place) {
        // Couldn't be read: try again at the next refresh, not every tick
        const before = this.q.get.get(p.url);
        this.q.put.run(p.url, null, p.title ?? '', Date.now(), null, G_VERSION, r.wall ? 1 : 0, JSON.stringify({ page: { url: p.url, title: p.title }, candidates: [] }), before?.first_read ?? null, before?.changes ?? 0);
        this.log(`[preread] ${p.url}: ${r.wall ? 'asks to sign in' : r.error ?? 'nothing read'}`);
        return;
      }
      // A page showing one thing (one email, one document) isn't a place to read ahead: opening it
      // can change it (an email becomes read), and a list it's in will show it anyway
      if (r.place.page?.about) {
        this.keep(p.url, r.place, r.obs, { wall: true });
        // An item read on purpose: its materials are what the work map wanted
        if (p.item) {
          this.log(`[preread] item "${r.place.page.about.slice(0, 60)}": ${r.place.candidates.length} materials in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
          return;
        }
        this.log(`[preread] "${(r.obs.page?.title ?? p.url).slice(0, 60)}" shows one thing, not a list: not read ahead again`);
        return;
      }
      // A place that had things and now shows none was usually not read right (still loading, the
      // wrong account): believed only when it happens twice in a row
      const before = this.q.get.get(p.url);
      const had = before?.place ? (JSON.parse(before.place).candidates?.length ?? 0) : 0;
      if (had > 0 && r.place.candidates.length === 0) {
        if (!this.emptyOnce.has(p.url)) {
          this.emptyOnce.set(p.url, Date.now());
          this.log(`[preread] nothing on "${(r.obs.page?.title ?? p.url).slice(0, 60)}" (had ${had}): kept the last reading until it's seen twice`);
          return;
        }
      }
      this.emptyOnce.delete(p.url);
      const changed = this.keep(p.url, r.place, r.obs);
      this.onRead?.(p.url);
      this.log(`[preread] ${r.place.candidates.length} things on "${(r.obs.page?.title ?? p.url).slice(0, 60)}" (${p.why}) in ${((Date.now() - t0) / 1000).toFixed(1)}s${changed ? '' : ', unchanged'}`);
    } catch (err) {
      if (!signal.aborted) this.log(`[preread] ${p.url}: ${err.message}`);
    }
  }
}

// A place's own tabs: links whose path carries the page's own ID (a class's Classwork carries the
// class's ID: the same test as "the same place" in planner.js and judge.js), not the links of the
// items listed on it, shortest paths first (tabs sit above the items they list)
function insideTabs(obs) {
  const here = obs?.page?.url ?? '';
  const id = identityOf(here, normalizeUrl(here));
  if (!id?.startsWith('id:')) return [];
  const itemLinks = new Set((obs.items?.list ?? []).flatMap((i) => [i.href, ...(i.attachments ?? []).map((a) => a.href)]).filter(Boolean));
  const out = [];
  for (const e of obs.elements ?? []) {
    if (!e.href || !e.name || !/^https?:/i.test(e.href) || itemLinks.has(e.href)) continue;
    let u;
    try {
      u = new URL(e.href);
    } catch {
      continue;
    }
    if (!carriesIds(e.href, id) || normalizeUrl(e.href) === normalizeUrl(here) || out.some((o) => normalizeUrl(o.url) === normalizeUrl(e.href))) continue;
    out.push({ url: e.href, title: e.name, depth: u.pathname.split('/').filter(Boolean).length });
  }
  return out.sort((a, b) => a.depth - b.depth).slice(0, INSIDE_MAX);
}

// What the page's items say, hashed: a changed title, date or new item gives a new fingerprint
function fingerprintOf(obs) {
  const items = (obs?.items?.list ?? []).map((i) => `${i.id}|${i.text}`).sort();
  return crypto.createHash('sha1').update(items.join('\n')).digest('base64url');
}

module.exports = { Preread, fingerprintOf, insideTabs, IDLE_MS, REFRESH_MS };
