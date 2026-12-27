// The index: everything of yours the finder can point at, ready to look
// up in a few milliseconds, so a request needs one model call that picks by number.
//
//   - places: pages from your history (one per identity: the same thing under several links), with
//     how many days you used them. Kept: used on 2+ days, or in the last 14 days (up to MAX_PLACES).
//   - things: what G read on your places ahead of time (place_reads, see agent/preread.js): an
//     assignment, an email, a file, with its type, where it is, and its dates.
//
// Each entry has one line of text ("title · type · where · site"). Its embedding (lookup by meaning)
// is computed in the background and kept in index_vec, keyed by a hash of the text, so it's computed
// once. A request is matched by meaning (cosine against the stored vectors) and by words (the
// entry's own text), and nudged by how much you use it and by what you picked before.
const crypto = require('crypto');
const { embed } = require('./brain');
const { normTerm, shows } = require('../context/facts');
const { identityOf, normalizeUrl } = require('../memory');

const MAX_PLACES = 4000;
const RECENT_MS = 14 * 86400e3;
const THINGS_MAX_AGE = 3 * 86400e3; // things read longer ago than this aren't offered
const FRESH_MS = 2 * 3600e3; //        older than this: shown, but provisional until re-read live
const EMBED_BATCH = 64;
const MAX_ALTS = 6;
const NEWEST_SLOTS = 5; // the best-matching places' newest items
const DUE_SLOTS = 4; //    what's due soonest anywhere (still to come)
const WORD_SLOTS = 4; //   the best match for each word of the request on its own

// When an item was posted (or, with no posted date, when it's due): for "newest first"
function latestDate(e) {
  const d = (e.dates ?? []).find((x) => x.meaning === 'posted' && x.date) ?? (e.dates ?? []).find((x) => x.meaning === 'due' && x.date);
  return d ? new Date(d.date).getTime() : 0;
}

const sq = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();
const clip = (s, n) => (sq(s).length > n ? `${sq(s).slice(0, n - 1)}…` : sq(s));
const hash = (s) => crypto.createHash('sha1').update(s).digest('base64url');

class Index {
  constructor(memory, { log = console.log } = {}) {
    this.memory = memory;
    this.log = log;
    memory.db.exec('CREATE TABLE IF NOT EXISTS index_vec (key TEXT PRIMARY KEY, vec BLOB NOT NULL)');
    this.q = {
      vec: memory.db.prepare('SELECT vec FROM index_vec WHERE key = ?'),
      putVec: memory.db.prepare('INSERT OR REPLACE INTO index_vec (key, vec) VALUES (?, ?)'),
      places: memory.db.prepare(`SELECT p.ident, COUNT(DISTINCT v.time / 86400000) AS days, MAX(v.time) AS last
        FROM visits v JOIN pages p ON p.id = v.page_id WHERE p.title != '' GROUP BY p.ident
        HAVING days >= 2 OR last > ? ORDER BY days DESC, last DESC LIMIT ?`),
      // The link to open for an identity: the one used on the most days (a sign-in redirect is used
      // once), then the latest
      pagesOf: memory.db.prepare(`SELECT p.raw_url AS url, p.title, p.site, v.time / 86400000 AS day, COUNT(*) AS n,
          MAX(v.source = 'board') AS board
        FROM pages p JOIN visits v ON v.page_id = p.id WHERE p.ident = ? AND p.title != ''
        GROUP BY p.id, day`),
      walls: memory.db.prepare(`SELECT url FROM place_reads WHERE wall = 1 AND place NOT LIKE '%"about"%'`),
      reads: memory.db.prepare('SELECT url, ident, title, read_at, place FROM place_reads WHERE wall = 0 AND read_at > ? ORDER BY read_at DESC'),
      picks: memory.db.prepare(`SELECT request, picked FROM selections WHERE picked IS NOT NULL ORDER BY time DESC LIMIT 300`),
    };
    this.entries = [];
    this.vecs = new Map(); // text hash -> Float32Array (unit length)
    this.builtAt = 0;
  }

  // Rebuild the list of entries (places + things); cheap, no model. Vectors already computed are
  // loaded from index_vec; the rest are filled by embedMissing().
  build() {
    const t0 = Date.now();
    const out = [];
    const titles = new Map(); // title (counts aside) + site -> its entry
    // Pages that asked to sign in when read ahead aren't places of yours
    const walls = new Set(this.q.walls.all().map((r) => normalizeUrl(r.url)));
    // What each place belongs to, from its newest reading ("Geometry B" for a class page
    // whose tab only says "Stream")
    const reads = this.q.reads.all(Date.now() - THINGS_MAX_AGE);
    const containerOf = new Map();
    for (const r of reads) {
      if (containerOf.has(r.ident)) continue;
      try {
        containerOf.set(r.ident, sq(JSON.parse(r.place).page?.container));
      } catch {}
    }
    for (const r of this.q.places.all(Date.now() - RECENT_MS, MAX_PLACES)) {
      const b = this.#titleOf(r.ident);
      if (!b?.url || !/^https?:/i.test(b.url) || walls.has(normalizeUrl(b.url))) continue;
      // The same title under several identities (one per signed-in account): the most used one
      const tkey = `${normTerm(b.title).replace(/\d+/g, '')}|${b.site}`;
      // Seen already: this link is another way to it (another signed-in account), tried if the first fails
      if (titles.has(tkey)) {
        const first = titles.get(tkey);
        if (first.alts.length < MAX_ALTS && !first.alts.includes(b.url) && b.url !== first.url) first.alts.push(b.url);
        continue;
      }
      // The class (or folder, project…) it's in, when its title doesn't already say
      const inside = containerOf.get(r.ident);
      const where = inside && !normTerm(b.title).includes(normTerm(inside)) ? inside : null;
      const text = `${clip(b.title, 160)}${where ? ` · ${clip(where, 70)}` : ''} · ${b.site}`;
      // A link that worked in the board before comes first
      const works = this.memory.getMeta(`works:place:${tkey}`);
      const e = { kind: 'place', key: `place:${r.ident}`, tkey, title: b.title, where, url: works ?? b.url, site: b.site, ident: r.ident, days: r.days, last: r.last, text, alts: works && works !== b.url ? [b.url] : [] };
      titles.set(tkey, e);
      out.push(e);
    }
    const now = Date.now();
    const placeIdents = new Set(out.map((e) => e.ident));
    const placeDays = new Map(out.map((e) => [e.ident, e.days]));
    const seenThings = new Set(); // the same item read again (or on another link to the same place): newest read wins
    for (const r of reads) {
      let place;
      try {
        place = JSON.parse(r.place);
      } catch {
        continue;
      }
      const where = place.page?.container || clip(r.title, 80);
      const site = siteOf(r.url);
      for (const c of place.candidates ?? []) {
        const title = c.title || (c.parts ?? []).find(Boolean) || '';
        // The same item seen again (another read, another link to the same place): newest read wins
        // (same title and same day: "Due Tomorrow" in one list is "Due Dec 23" in another)
        const days = (c.dates ?? []).filter((d) => d.date).map((d) => `${d.meaning}:${new Date(d.date).toDateString()}`).join(',');
        const same = `${normTerm(title)}|${days || normTerm(where).replace(/\d+/g, '')}`;
        // A tile that leads to one of your places (a class on the home page) is that place itself
        if (c.href && placeIdents.has(identityOf(c.href, normalizeUrl(c.href))) && normalizeUrl(c.href) !== normalizeUrl(r.url)) continue;
        if (!title || (!/\p{L}/u.test(title) && title.trim().length < 3) || seenThings.has(same)) continue;
        seenThings.add(same);
        // A type is a short name; anything else is a broken answer from G
        const type = /^[\p{L}\p{N} '&/-]{1,30}$/u.test(c.type ?? '') ? c.type : 'item';
        const text = `${clip(title, 140)} · ${type} · ${clip(where, 70)} · ${site}`;
        out.push({
          kind: 'thing',
          key: `thing:${r.url}#${c.id}`,
          title,
          type,
          where,
          site,
          href: c.href ?? null,
          from: { url: r.url, itemId: c.from?.itemId ?? null },
          identity: c.identity ?? null,
          dates: c.dates ?? [],
          // Its other short words, not its title or a date ("Completed Assignment", "Missing")
          shows: (c.parts ?? []).filter((x) => x && x !== title && x.length <= 40 && !(c.dates ?? []).some((d) => d.phrase && (x.includes(d.phrase) || d.phrase.includes(x)))).slice(0, 3),
          // Its preview (an email's first line, a post's start): often what a question is about
          preview: c.fields?.fields?.preview && c.fields.fields.preview !== title ? clip(c.fields.fields.preview, 120) : '',
          readAt: r.read_at,
          fresh: now - r.read_at < FRESH_MS,
          placeIdent: r.ident,
          placeDays: placeDays.get(r.ident) ?? 0,
          text,
        });
      }
    }
    for (const e of out) {
      const k = hash(e.text);
      e.vkey = k;
      if (!this.vecs.has(k)) {
        const row = this.q.vec.get(k);
        if (row) this.vecs.set(k, new Float32Array(row.vec.buffer, row.vec.byteOffset, row.vec.byteLength / 4));
      }
    }
    this.entries = out;
    this.builtAt = Date.now();
    this.#learnPicks();
    return { places: out.filter((e) => e.kind === 'place').length, things: out.filter((e) => e.kind === 'thing').length, missing: out.filter((e) => !this.vecs.has(e.vkey)).length, ms: Date.now() - t0 };
  }

  // What a place is called: the title its pages share on the most days, counts aside ("Inbox (1,664)"
  // and "Inbox (1,666)" are one title; one email opened on many days in a mailbox isn't its name)
  #titleOf(ident) {
    const groups = new Map(); // title without numbers -> { days: Set, pages: url -> days }
    for (const p of this.q.pagesOf.all(ident)) {
      const k = normTerm(p.title).replace(/\d+/g, '');
      const g = groups.get(k) ?? { days: new Set(), pages: new Map() };
      g.days.add(p.day);
      const pg = g.pages.get(p.url) ?? { url: p.url, title: p.title, site: p.site, days: 0, board: 0 };
      pg.days++;
      pg.board = Math.max(pg.board, p.board);
      g.pages.set(p.url, pg);
      groups.set(k, g);
    }
    let top = null;
    for (const g of groups.values()) if (!top || g.days.size > top.days.size) top = g;
    if (!top) return null;
    // The link to open: one that worked in the board's own browser first (links from another browser
    // can point at a different signed-in account), then the most used
    let best = null;
    for (const pg of top.pages.values()) if (!best || pg.board > best.board || (pg.board === best.board && pg.days > best.days)) best = pg;
    return best;
  }

  // Compute the vectors still missing, in batches (background work; stops when signal aborts)
  async embedMissing({ signal, max = Infinity } = {}) {
    const missing = [...new Map(this.entries.filter((e) => !this.vecs.has(e.vkey)).map((e) => [e.vkey, e.text])).entries()].slice(0, max);
    let done = 0;
    for (let i = 0; i < missing.length; i += EMBED_BATCH) {
      if (signal?.aborted) break;
      const batch = missing.slice(i, i + EMBED_BATCH);
      const vs = await embed(batch.map(([, t]) => t), { kind: 'document', signal });
      batch.forEach(([k], j) => {
        const v = unit(vs[j]);
        this.vecs.set(k, v);
        this.q.putVec.run(k, new Uint8Array(v.buffer));
      });
      done += batch.length;
    }
    return done;
  }

  // A place opened fine on this link: next time it's the one opened first. Only one of the place's
  // own known links counts: the tab may still be on a sign-in hop when it's checked (a one-time
  // link that gives "400 Bad Request" when opened again, 2026-12-24).
  works(entry, url) {
    if (!entry?.tkey || !url) return;
    const known = [entry.url, ...(entry.alts ?? [])].map((u) => normalizeUrl(u));
    if (known.includes(normalizeUrl(url))) this.memory.setMeta(`works:place:${entry.tkey}`, url);
  }

  // Your past picks: the request words that led to each picked link (lifts it for similar requests)
  #learnPicks() {
    this.picked = new Map();
    for (const r of this.q.picks.all()) {
      const words = normTerm(r.request).split(' ').filter((w) => w.length >= 3);
      const list = this.picked.get(r.picked) ?? [];
      list.push(new Set(words));
      this.picked.set(r.picked, list);
    }
  }

  // The best ~n entries for a request: meaning + words + use, a mix of places and things
  async lookup(request, { n = 20, signal } = {}) {
    const t0 = Date.now();
    if (!this.entries.length) this.build();
    const words = [...new Set(normTerm(request).split(' ').filter((w) => w.length >= 3))];
    // The request as a whole, and each word on its own: in "open precalc" the whole leans on "open"
    // (open-source projects) and the class only comes up for "precalc" alone
    let qv = null;
    let wv = [];
    try {
      const vs = await embed([request, ...(words.length > 1 ? words : [])], { kind: 'query', signal });
      qv = unit(vs[0]);
      wv = vs.slice(1).map(unit);
    } catch (err) {
      if (signal?.aborted) throw err;
    }
    const tEmbed = Date.now() - t0;
    const scored = [];
    for (const e of this.entries) {
      const v = this.vecs.get(e.vkey);
      const sim = qv && v ? dot(qv, v) : 0;
      // words of the request written in the entry (whole words)
      const hits = words.filter((w) => shows(e.text, w)).length;
      const lexical = words.length ? hits / words.length : 0;
      const use = e.kind === 'place' ? Math.log1p(e.days) / 25 : 0.04; // things: G already chose them
      const pickedBefore = this.#pickedBoost(words, e);
      scored.push({ e, score: sim + 0.25 * lexical + use + pickedBefore, sim, lexical });
    }
    scored.sort((a, b) => b.score - a.score);
    // Not too many from one place, so a long inbox doesn't crowd out the class you meant
    const perPlace = new Map();
    const out = [];
    const take = (s, capped = true) => {
      if (out.includes(s)) return false;
      const pk = s.e.kind === 'thing' ? s.e.from.url : 'places';
      const k = perPlace.get(pk) ?? 0;
      if (capped && s.e.kind === 'thing' && k >= 8) return false;
      perPlace.set(pk, k + 1);
      out.push(s);
      return true;
    };
    const firstPart = n - NEWEST_SLOTS - DUE_SLOTS;
    for (const s of scored) if (out.length < firstPart) take(s);
    // Each word's own best matches (places and things alike), so one strong word isn't drowned out
    for (const v of wv) {
      const best = scored.map((s) => ({ s, sim: this.vecs.has(s.e.vkey) ? dot(v, this.vecs.get(s.e.vkey)) : 0 })).sort((a, b) => b.sim - a.sim);
      let added = 0;
      for (const { s } of best) if (added < WORD_SLOTS && take(s, false)) added++;
    }
    // Meaning doesn't know time: the places that match best also bring their newest items (by date
    // posted, else by due date), so "my latest X" has them to choose from
    const idents = [...new Set(out.slice(0, 10).map((s) => (s.e.kind === 'thing' ? s.e.placeIdent : s.e.ident)).filter(Boolean))].slice(0, 2);
    const newest = scored
      .filter((s) => s.e.kind === 'thing' && idents.includes(s.e.placeIdent) && latestDate(s.e))
      .sort((a, b) => latestDate(b.e) - latestDate(a.e));
    let added = 0;
    for (const s of newest) if (added < NEWEST_SLOTS && take(s, false)) added++;
    // ...and what's due next anywhere, so "what's due this week" has the work to choose from
    const today = new Date(new Date().toDateString()).getTime();
    const dueAt = (e) => (e.dates ?? []).filter((d) => d.meaning === 'due' && d.date && new Date(d.date).getTime() >= today).map((d) => new Date(d.date).getTime())[0];
    const soon = scored.filter((s) => s.e.kind === 'thing' && dueAt(s.e)).sort((a, b) => dueAt(a.e) - dueAt(b.e) || b.score - a.score);
    added = 0;
    for (const s of soon) if (added < DUE_SLOTS && take(s, false)) added++;
    for (const s of scored) if (out.length < n) take(s);
    return { list: out.map((s) => ({ ...s.e, score: s.score, sim: s.sim })), ms: Date.now() - t0, embedMs: tEmbed };
  }

  #pickedBoost(words, e) {
    const link = e.href ?? e.url;
    const past = link && this.picked?.get(link);
    if (!past) return 0;
    const best = Math.max(...past.map((set) => (words.length ? words.filter((w) => set.has(w)).length / words.length : 0)));
    return 0.2 * best;
  }
}

function unit(a) {
  const v = Float32Array.from(a);
  let n = 0;
  for (const x of v) n += x * x;
  n = Math.sqrt(n) || 1;
  for (let i = 0; i < v.length; i++) v[i] /= n;
  return v;
}
function dot(a, b) {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i] * b[i];
  return s;
}
function siteOf(url) {
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return '';
  }
}

module.exports = { Index, FRESH_MS };
