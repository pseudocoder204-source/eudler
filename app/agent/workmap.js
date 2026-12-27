// The work map: how your things belong together. This doc is your work for that
// assignment, the assignment is in that class, these readings are attached to it, you always open
// this sheet from that page. It is learned only from evidence, never written for one site:
//
//   in            a live page listed the item in a place (an assignment on a class's Classwork)   seen
//   attached      a live page showed a file attached to an item (a doc on an assignment)          seen
//   opened_from   you opened one page from the other (Chrome's from/opener visit), on N days     your browsing
//   used_together you used both in the same sittings on N days, more often than chance           your browsing
//
// Things are known by their identity (memory.identityOf: the long ID in a link), so a Google Doc
// attached to an assignment and the same doc in your history are one node. Status (assumed /
// observed / confirmed) is set only by context/facts.js (linkStatus, confirmLink, rejectLink).
//
// Meaning ("these two are about the same topic") is not stored here: it's the weakest evidence and is
// looked up when needed from the index's embeddings.
const { identityOf, normalizeUrl, idsOf } = require('../memory');
const { linkStatus } = require('../context/facts');

const DAY = 86400e3;
const SITTING_GAP_MS = 30 * 60e3; // a pause this long ends a sitting
// A file first opened this soon after an item's page was probably opened from it (the gaps seen in
// your history when a doc is opened from an assignment are 3 to 15 seconds)
const FIRST_OPEN_GAP_MS = 30e3;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS links (
  id           INTEGER PRIMARY KEY,
  a            TEXT NOT NULL,            -- identity (pages.ident); 'in'/'attached': the item; 'opened_from': where you came from
  b            TEXT NOT NULL,            -- identity; 'in': the place; 'attached': the file; 'opened_from': where you went
  kind         TEXT NOT NULL CHECK (kind IN ('in', 'attached', 'opened_from', 'used_together')),
  status       TEXT NOT NULL CHECK (status IN ('assumed', 'observed', 'confirmed')),
  days         INTEGER NOT NULL DEFAULT 1, -- days the evidence was seen on
  lift         REAL,                     -- used_together: how many times more often than chance
  a_title TEXT, a_url TEXT, a_info TEXT, -- a_info / b_info: JSON { type, dates } when a page read it
  b_title TEXT, b_url TEXT, b_info TEXT,
  evidence     TEXT,                     -- JSON: where it was seen
  first_seen   INTEGER NOT NULL,
  last_seen    INTEGER NOT NULL,
  confirmed_at INTEGER,
  rejected     INTEGER NOT NULL DEFAULT 0,
  UNIQUE (a, b, kind)
);
CREATE INDEX IF NOT EXISTS links_a ON links(a);
CREATE INDEX IF NOT EXISTS links_b ON links(b);
`;

const identOf = (url) => (url ? identityOf(url, normalizeUrl(url)) : null);

// The same thing under several accounts or views has the same title: shown once
const titleKey = (t) => String(t ?? '').toLowerCase().replace(/\(\d[\d,]*\)/g, '').replace(/\s+/g, ' ').trim();

class WorkMap {
  constructor(memory, { log = () => {} } = {}) {
    this.memory = memory;
    this.db = memory.db;
    this.log = log;
    this.db.exec(SCHEMA);
    this.db.exec(`CREATE TABLE IF NOT EXISTS place_reads (
      url TEXT PRIMARY KEY, ident TEXT, title TEXT, read_at INTEGER NOT NULL, fingerprint TEXT,
      version TEXT, wall INTEGER DEFAULT 0, place TEXT)`);
    this.q = {
      reads: this.db.prepare('SELECT url, ident, title, read_at, wall, place FROM place_reads'),
      nested: this.db.prepare("SELECT DISTINCT ident FROM pages WHERE ident LIKE 'id:%/%'"),
      hasIdent: this.db.prepare('SELECT 1 FROM pages WHERE ident = ? LIMIT 1'),
      openedFrom: this.db.prepare(`SELECT fp.ident AS a, p.ident AS b, COUNT(DISTINCT v.time / ${DAY}) AS days,
          MIN(v.time) AS first, MAX(v.time) AS last
        FROM visits v JOIN pages p ON p.id = v.page_id JOIN pages fp ON fp.id = v.from_page
        WHERE fp.ident != p.ident AND p.title != '' AND fp.title != '' GROUP BY fp.ident, p.ident`),
      visits: this.db.prepare(`SELECT v.time, p.ident FROM visits v JOIN pages p ON p.id = v.page_id
        WHERE p.title != '' ORDER BY v.time`),
      // The link and title to show for an identity: the page of it you used on the most days
      pageOf: this.db.prepare(`SELECT p.raw_url AS url, p.title FROM pages p JOIN visits v ON v.page_id = p.id
        WHERE p.ident = ? AND p.title != '' GROUP BY p.id ORDER BY COUNT(DISTINCT v.time / ${DAY}) DESC, MAX(v.time) DESC LIMIT 1`),
      get: this.db.prepare('SELECT id, status FROM links WHERE a = ? AND b = ? AND kind = ?'),
      insert: this.db.prepare(`INSERT INTO links (a, b, kind, status, days, lift, a_title, a_url, a_info, b_title, b_url, b_info, evidence, first_seen, last_seen)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`),
      update: this.db.prepare(`UPDATE links SET status = ?, days = ?, lift = ?, a_title = COALESCE(?, a_title), a_url = COALESCE(?, a_url),
        a_info = COALESCE(?, a_info), b_title = COALESCE(?, b_title), b_url = COALESCE(?, b_url), b_info = COALESCE(?, b_info),
        evidence = ?, first_seen = MIN(first_seen, ?), last_seen = MAX(last_seen, ?) WHERE id = ?`),
      of: this.db.prepare('SELECT * FROM links WHERE a = ? OR b = ?'),
      info: this.db.prepare("SELECT a_info FROM links WHERE a = ? AND a_info IS NOT NULL AND a_info LIKE '%\"date\"%' ORDER BY last_seen DESC LIMIT 1"),
    };
    this.pages = new Map();
  }

  // An item listed without a link (opened by a click) is a page you visited when that page sits inside
  // the place (its identity starts with the place's IDs, as an assignment's link carries its class's)
  // and its title is the item's whole title (plus the site's own suffix)
  #pageNamed(title, placeIdent) {
    const t = titleKey(title);
    if (t.length < 4 || !placeIdent?.startsWith('id:')) return null;
    this.inside ??= new Map();
    if (!this.inside.has(placeIdent)) {
      this.inside.set(placeIdent, this.db.prepare("SELECT DISTINCT ident, title FROM pages WHERE ident LIKE ? AND title != ''").all(`${placeIdent}/%`));
    }
    const hits = [...new Set(this.inside.get(placeIdent).filter((p) => { const k = titleKey(p.title); return k === t || k.startsWith(`${t} - `); }).map((p) => p.ident))];
    return hits.length === 1 ? hits[0] : null;
  }

  #page(ident) {
    if (!this.pages.has(ident)) this.pages.set(ident, this.q.pageOf.get(ident) ?? null);
    return this.pages.get(ident);
  }

  // Recompute every link from the evidence in Memory (stored page reads and your visits). Takes a
  // few seconds; run it after an import or a round of pre-reading. Returns counts per kind.
  build() {
    const t0 = Date.now();
    const found = new Map(); // "a|b|kind" -> link
    const add = (l) => {
      if (!l.a || !l.b || l.a === l.b) return;
      const k = `${l.a}|${l.b}|${l.kind}`;
      const prev = found.get(k);
      if (!prev) found.set(k, l);
      else {
        // Seen beats guessed: a page showing the link replaces the guess and its evidence
        if (prev.guessed && !l.guessed) Object.assign(prev, { ...l, days: prev.days, first: prev.first, last: prev.last });
        prev.days = Math.max(prev.days, l.days);
        prev.first = Math.min(prev.first, l.first);
        prev.last = Math.max(prev.last, l.last);
      }
    };

    // 1. Seen on pages: items listed in a place, and files attached to items
    for (const r of this.q.reads.all()) {
      let place;
      try {
        place = JSON.parse(r.place);
      } catch {
        continue;
      }
      const placeTitle = place.page?.container || r.title;
      // A page about one item (an assignment's own page): what it lists is attached to that item
      if (place.page?.about) {
        const item = r.ident ?? identOf(r.url);
        for (const c of place.candidates ?? []) {
          const file = c.identity ?? identOf(c.href);
          add({ a: item, b: file, kind: 'attached', days: 1, first: r.read_at, last: r.read_at,
            a_title: place.page.about, a_url: r.url, b_title: c.title, b_url: c.href, b_info: JSON.stringify({ type: c.type, dates: [] }),
            evidence: { seen: r.url, item: place.page.about, file: c.title } });
        }
        continue;
      }
      if (r.wall) continue;
      for (const c of place.candidates ?? []) {
        const item = c.identity ?? identOf(c.href) ?? this.#pageNamed(c.title, r.ident);
        if (!item) continue;
        const info = JSON.stringify({ type: c.type, dates: (c.dates ?? []).filter((d) => d.date).map((d) => ({ meaning: d.meaning, date: d.date, text: d.text })) });
        add({ a: item, b: r.ident, kind: 'in', days: 1, first: r.read_at, last: r.read_at,
          a_title: c.title, a_url: c.href, a_info: info, b_title: placeTitle, b_url: r.url,
          evidence: { seen: r.url, title: c.title } });
        for (const x of c.attachments ?? []) {
          const file = x.identity ?? identOf(x.href);
          add({ a: item, b: file, kind: 'attached', days: 1, first: r.read_at, last: r.read_at,
            a_title: c.title, a_url: c.href, a_info: info, b_title: x.name, b_url: x.href,
            evidence: { seen: r.url, item: c.title, file: x.name } });
        }
      }
    }

    // 1b. A link inside another by its IDs (an assignment's link carries its class's ID, then its own)
    for (const { ident } of this.q.nested.all()) {
      const parent = ident.slice(0, ident.lastIndexOf('/'));
      if (!this.q.hasIdent.get(parent)) continue;
      add({ a: ident, b: parent, kind: 'in', days: 1, first: Date.now(), last: Date.now(), evidence: { ids: 'its link carries the place\'s ID' } });
    }

    // 1c. A file first opened right after an item's page (Classroom opens a file in a new tab, which
    // history records with no source): probably attached to that item. A guess, so it stays assumed.
    const items = new Set([...found.values()].filter((l) => l.kind === 'in').map((l) => l.a));
    const firstSeen = new Set();
    let prevV = null;
    for (const v of this.q.visits.iterate()) {
      const time = Number(v.time);
      if (!firstSeen.has(v.ident)) {
        firstSeen.add(v.ident);
        const from = prevV?.ident;
        if (from && from !== v.ident && time - prevV.time <= FIRST_OPEN_GAP_MS && items.has(from) && v.ident.startsWith('id:') && !idsOf(v.ident).some((x) => idsOf(from).includes(x))) {
          add({ a: from, b: v.ident, kind: 'attached', guessed: true, days: 1, first: time, last: time,
            evidence: { openedAfter: Math.round((time - prevV.time) / 1000), at: new Date(time).toISOString() } });
        }
      }
      prevV = { ident: v.ident, time };
    }

    // 2. You opened one page from the other
    for (const o of this.q.openedFrom.all()) {
      add({ a: o.a, b: o.b, kind: 'opened_from', days: Number(o.days), first: Number(o.first), last: Number(o.last), evidence: { days: Number(o.days) } });
    }

    // 3. Used in the same sittings, on more days than chance would give
    const daysOf = new Map(); //  ident -> days used
    const together = new Map(); // "a|b" -> { days, lastDay, first, last }
    const allDays = new Set();
    let sitting = new Set();
    let lastTime = -Infinity;
    const closeSitting = (day, time) => {
      const ids = [...sitting].sort();
      for (let i = 0; i < ids.length; i++) {
        for (let j = i + 1; j < ids.length; j++) {
          const k = `${ids[i]}|${ids[j]}`;
          const t = together.get(k) ?? { days: 0, lastDay: -1, first: time, last: time };
          if (t.lastDay !== day) {
            t.days++;
            t.lastDay = day;
          }
          t.last = time;
          together.set(k, t);
        }
      }
      sitting = new Set();
    };
    const usedOn = new Map(); // ident -> last day counted
    for (const v of this.q.visits.iterate()) {
      const time = Number(v.time);
      const day = Math.floor(time / DAY);
      if (time - lastTime > SITTING_GAP_MS && sitting.size) closeSitting(Math.floor(lastTime / DAY), lastTime);
      sitting.add(v.ident);
      allDays.add(day);
      if (usedOn.get(v.ident) !== day) {
        usedOn.set(v.ident, day);
        daysOf.set(v.ident, (daysOf.get(v.ident) ?? 0) + 1);
      }
      lastTime = time;
    }
    if (sitting.size) closeSitting(Math.floor(lastTime / DAY), lastTime);
    const total = allDays.size || 1;
    for (const [k, t] of together) {
      if (t.days < 2) continue;
      const [a, b] = k.split('|');
      // Days together vs the days you'd expect if the two were used independently. Kept only when
      // it's well beyond chance (more than two standard deviations above the expected count, as for
      // a count of independent days), so things you use every day don't link to everything.
      const expected = ((daysOf.get(a) ?? 1) * (daysOf.get(b) ?? 1)) / total;
      const lift = t.days / expected;
      if (t.days <= expected + 2 * Math.sqrt(expected)) continue;
      add({ a, b, kind: 'used_together', days: t.days, lift, first: t.first, last: t.last, evidence: { days: t.days, lift: Math.round(lift * 10) / 10 } });
    }

    // Write: new links get their status from facts.js; existing ones keep a confirmed status. Links
    // whose evidence is gone (an identity that changed, a sitting pattern that faded) are dropped,
    // unless you confirmed them.
    const counts = {};
    this.memory.transaction(() => {
      const keep = new Set(found.keys());
      const drop = this.db.prepare('DELETE FROM links WHERE id = ?');
      for (const r of this.db.prepare("SELECT id, a, b, kind FROM links WHERE status != 'confirmed'").all()) {
        if (!keep.has(`${r.a}|${r.b}|${r.kind}`)) drop.run(r.id);
      }
      for (const l of found.values()) {
        const ta = l.a_title ? null : this.#page(l.a);
        const tb = l.b_title ? null : this.#page(l.b);
        const row = [l.a_title ?? ta?.title ?? null, l.a_url ?? ta?.url ?? null, l.a_info ?? null, l.b_title ?? tb?.title ?? null, l.b_url ?? tb?.url ?? null, l.b_info ?? null];
        const prev = this.q.get.get(l.a, l.b, l.kind);
        const status = linkStatus(l.kind, prev?.status, { guessed: !!l.guessed });
        if (prev) this.q.update.run(status, l.days, l.lift ?? null, ...row, JSON.stringify(l.evidence), l.first, l.last, prev.id);
        else this.q.insert.run(l.a, l.b, l.kind, status, l.days, l.lift ?? null, ...row, JSON.stringify(l.evidence), l.first, l.last);
        counts[l.kind] = (counts[l.kind] ?? 0) + 1;
      }
    });
    this.log(`[workmap] built in ${Date.now() - t0}ms: ${Object.entries(counts).map(([k, n]) => `${n} ${k}`).join(', ')}`);
    return counts;
  }

  // Every link touching an identity, each turned to face away from it: { ...link, other, otherTitle, otherUrl, otherInfo, dir }
  // dir: 'out' when the identity is the link's a (the item in a place, the page you came from)
  linksOf(ident) {
    return this.q.of.all(ident, ident).map((l) => {
      const out = l.a === ident;
      return {
        ...l,
        dir: out ? 'out' : 'in',
        other: out ? l.b : l.a,
        otherTitle: out ? l.b_title : l.a_title,
        otherUrl: out ? l.b_url : l.a_url,
        otherInfo: JSON.parse((out ? l.b_info : l.a_info) ?? 'null'),
        evidence: JSON.parse(l.evidence ?? 'null'),
      };
    });
  }

  // What a page read said about a thing (its type and dates), from any link that has it
  infoOf(ident) {
    const r = this.q.info.get(ident);
    return r ? JSON.parse(r.a_info) : null;
  }

  identOf(url) {
    return identOf(url);
  }
}

module.exports = { WorkMap, SITTING_GAP_MS, titleKey };
