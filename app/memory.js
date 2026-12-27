// Memory: every page you've seen (board + imported browser history), stored only on this laptop.
// One row per page. Links that differ only in view mode or tracking junk count as the same page.
// Runs in the main process (or plain Node via ELECTRON_RUN_AS_NODE, for the debug tool).
const { DatabaseSync } = require('node:sqlite');

const SCHEMA = `
CREATE TABLE IF NOT EXISTS pages (
  id          INTEGER PRIMARY KEY,
  url         TEXT NOT NULL UNIQUE,   -- normalized link (see normalizeUrl)
  raw_url     TEXT NOT NULL,          -- the most recent real link, used to open it
  title       TEXT NOT NULL DEFAULT '',
  site        TEXT NOT NULL,          -- host without "www."
  visits      INTEGER NOT NULL DEFAULT 0,
  typed       INTEGER NOT NULL DEFAULT 0, -- times you typed the address yourself
  first_seen  INTEGER NOT NULL,       -- ms since 1970
  last_seen   INTEGER NOT NULL,
  board       TEXT,                   -- board it was last used on (named boards come later)
  ident       TEXT NOT NULL           -- what makes it one thing: its long ID if it has one (see identityOf)
);
CREATE INDEX IF NOT EXISTS pages_ident ON pages(ident);
CREATE INDEX IF NOT EXISTS pages_last_seen ON pages(last_seen);

-- Every visit, with when and where it came from (needed later for routines, e.g. "APUSH around 7pm")
CREATE TABLE IF NOT EXISTS visits (
  page_id  INTEGER NOT NULL REFERENCES pages(id),
  time     INTEGER NOT NULL,
  source   TEXT NOT NULL,             -- "board" or e.g. "chrome:Default"
  UNIQUE(page_id, time, source)
);
CREATE INDEX IF NOT EXISTS visits_time ON visits(time);

-- Words you typed into a search, and the page you opened from those results (if any)
CREATE TABLE IF NOT EXISTS searches (
  term        TEXT NOT NULL,
  site        TEXT NOT NULL,          -- where you searched (google.com, youtube.com, ...)
  time        INTEGER NOT NULL,
  opened_id   INTEGER REFERENCES pages(id),
  source      TEXT NOT NULL,
  UNIQUE(term, site, time, source)
);
CREATE INDEX IF NOT EXISTS searches_opened ON searches(opened_id);

-- How to search a site directly, learned by the browser (a link with {searchTerms} in it)
CREATE TABLE IF NOT EXISTS site_searches (
  template   TEXT PRIMARY KEY,
  site       TEXT NOT NULL,
  name       TEXT NOT NULL,
  uses       INTEGER NOT NULL DEFAULT 0,
  last_used  INTEGER,
  source     TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS bookmarks (
  page_id  INTEGER NOT NULL REFERENCES pages(id),
  name     TEXT NOT NULL,
  folder   TEXT NOT NULL,             -- e.g. "Bookmarks bar / School"
  added    INTEGER,
  source   TEXT NOT NULL,
  UNIQUE(page_id, source)
);

CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);

-- Full-text index over titles, links and the words you searched before opening a page.
-- Trigram = matches any 3+ letter piece, so "push" finds "APUSH" and "dbq" finds "DBQ".
CREATE VIRTUAL TABLE IF NOT EXISTS pages_fts USING fts5(title, url, searched, tokenize = 'trigram');
`;

// Query parameters that only track where a click came from; they never change which page it is.
const TRACKING = /^(utm_\w+|fbclid|gclid|dclid|msclkid|mc_eid|usp|ref_src|si)$/i;
// Trailing path parts that only pick how a page is shown, not which page it is.
const VIEW_MODES = /\/(edit|view|preview|present|htmlview)$/i;

function normalizeUrl(raw) {
  let u;
  try {
    u = new URL(raw);
  } catch {
    return null;
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
  u.hash = '';
  for (const key of [...u.searchParams.keys()]) if (TRACKING.test(key)) u.searchParams.delete(key);
  u.searchParams.sort();
  let path = u.pathname.replace(VIEW_MODES, '').replace(/\/+$/, '');
  const host = u.hostname.toLowerCase().replace(/^www\./, '');
  const query = u.searchParams.toString();
  return `${host}${path}${query ? `?${query}` : ''}`;
}

// Many links point to the same thing: one doc opened at different slides, under /u/2/, or wrapped in
// a mail redirect. Most apps name things with a long random ID (mixed letters and digits), so links
// sharing such an ID are the same thing, whatever the site. Links without one stay separate.
// A path can carry several IDs, outer to inner (a class's ID, then one assignment's in it): the
// identity is all of them in path order ("id:CLASS/ASSIGNMENT"), so an item is never merged into the
// place that lists it. (Before 2026-12-23 only the longest ID counted, which merged every assignment
// into its class; Memory re-computes stored identities once, see IDENT_VERSION.)
const ID_LIKE = /[A-Za-z0-9_-]{16,}/g;
function identityOf(raw, normalized) {
  let text = raw;
  try {
    text = decodeURIComponent(raw);
  } catch {}
  const ids = (text.match(ID_LIKE) ?? []).filter((t) => /\d/.test(t) && /[a-z]/.test(t) && /[A-Z]/.test(t));
  // Tracking values are ID-like too, so only trust an ID that also appears in the link's path
  // (or in the path of a link wrapped inside it)
  let pathText = '';
  try {
    const u = new URL(raw);
    const inner = [...u.searchParams.values()].filter((v) => /^https?:\/\//.test(v)).map((v) => new URL(v).pathname);
    pathText = [u.pathname, ...inner].join(' ');
  } catch {}
  const inPath = [...new Set(ids.filter((t) => pathText.includes(t)))].sort((a, b) => pathText.indexOf(a) - pathText.indexOf(b));
  return inPath.length ? `id:${inPath.join('/')}` : normalized;
}

// The IDs an identity is made of (none for a link without IDs)
const idsOf = (ident) => (ident?.startsWith('id:') ? ident.slice(3).split('/') : []);
// Does a link's path carry every ID of an identity? (the class's Classwork page carries the class's ID)
function carriesIds(url, ident) {
  const ids = idsOf(ident);
  if (!ids.length) return false;
  try {
    const p = new URL(url).pathname;
    return ids.every((x) => p.includes(x));
  } catch {
    return false;
  }
}
const IDENT_VERSION = '2';

const siteOf = (raw) => {
  try {
    return new URL(raw).hostname.toLowerCase().replace(/^www\./, '');
  } catch {
    return '';
  }
};

class Memory {
  constructor(file) {
    this.db = new DatabaseSync(file);
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;');
    this.db.exec(SCHEMA);
    // The page a visit came from (a link you followed, or the tab that opened it): evidence for the
    // work map (agent/workmap.js). Added after the first release, so older files get the column here.
    if (!this.db.prepare('PRAGMA table_info(visits)').all().some((c) => c.name === 'from_page')) {
      this.db.exec('ALTER TABLE visits ADD COLUMN from_page INTEGER REFERENCES pages(id)');
    }
    this.#migrateIdents();
    this.q = {
      getPage: this.db.prepare('SELECT * FROM pages WHERE url = ?'),
      insertPage: this.db.prepare(`INSERT INTO pages (url, raw_url, title, site, visits, typed, first_seen, last_seen, board, ident)
        VALUES (?, ?, ?, ?, 0, 0, ?, ?, ?, ?)`),
      insertVisit: this.db.prepare('INSERT OR IGNORE INTO visits (page_id, time, source, from_page) VALUES (?, ?, ?, ?)'),
      setVisitFrom: this.db.prepare('UPDATE visits SET from_page = ? WHERE page_id = ? AND time = ? AND source = ? AND from_page IS NULL'),
      bumpPage: this.db.prepare(`UPDATE pages SET visits = visits + 1, typed = typed + ?,
        first_seen = MIN(first_seen, ?), last_seen = MAX(last_seen, ?),
        raw_url = CASE WHEN ? >= last_seen THEN ? ELSE raw_url END,
        title = CASE WHEN ? != '' AND (? >= last_seen OR title = '') THEN ? ELSE title END,
        board = COALESCE(?, board) WHERE id = ?`),
      setTitle: this.db.prepare("UPDATE pages SET title = ? WHERE id = ? AND ? != ''"),
      getMeta: this.db.prepare('SELECT value FROM meta WHERE key = ?'),
      setMeta: this.db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)'),
    };
    this.ftsDirty = new Set();
  }

  // Find or create the row for a link. Returns its id, or null for links we don't keep (chrome://, etc.)
  pageId(rawUrl, title = '', time = Date.now(), board = null) {
    const url = normalizeUrl(rawUrl);
    if (!url) return null;
    const row = this.q.getPage.get(url);
    if (row) return row.id;
    const { lastInsertRowid } = this.q.insertPage.run(url, rawUrl, title ?? '', siteOf(rawUrl), time, time, board, identityOf(rawUrl, url));
    this.ftsDirty.add(Number(lastInsertRowid));
    return Number(lastInsertRowid);
  }

  // Record one visit. Visits already recorded (same page, time and source) are ignored.
  // fromUrl: the page this visit came from, if known.
  addVisit({ url, title = '', time = Date.now(), source, typed = false, board = null, fromUrl = null }) {
    const id = this.pageId(url, title, time, board);
    if (id == null) return null;
    const fromId = this.fromPage(fromUrl, id, time);
    const { changes } = this.q.insertVisit.run(id, time, source, fromId);
    if (changes) {
      this.q.bumpPage.run(typed ? 1 : 0, time, time, time, url, title ?? '', time, title ?? '', board, id);
      this.ftsDirty.add(id);
    }
    return id;
  }

  // When identityOf changes, stored identities are re-computed, and so is everything keyed by them:
  // facts' targets (from their page) and stored page reads. The work map is rebuilt by its owner.
  #migrateIdents() {
    const getMeta = this.db.prepare('SELECT value FROM meta WHERE key = ?');
    if (getMeta.get('ident_version')?.value === IDENT_VERSION) return;
    const tables = new Set(this.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((t) => t.name));
    this.db.exec('BEGIN');
    try {
      const set = this.db.prepare('UPDATE pages SET ident = ? WHERE id = ?');
      let changed = 0;
      for (const p of this.db.prepare('SELECT id, url, raw_url, ident FROM pages').all()) {
        const ident = identityOf(p.raw_url, p.url);
        if (ident !== p.ident) {
          set.run(ident, p.id);
          changed++;
        }
      }
      if (tables.has('facts')) this.db.exec(`UPDATE facts SET target = (SELECT ident FROM pages WHERE pages.id = facts.page_id)
        WHERE relation = 'names' AND page_id IS NOT NULL`);
      if (tables.has('place_reads')) {
        const setRead = this.db.prepare('UPDATE place_reads SET ident = ? WHERE url = ?');
        for (const r of this.db.prepare('SELECT url FROM place_reads').all()) setRead.run(identityOf(r.url, normalizeUrl(r.url)), r.url);
      }
      this.db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)').run('ident_version', IDENT_VERSION);
      this.db.exec('COMMIT');
      if (changed) console.log(`[memory] identities re-computed: ${changed} pages changed`);
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  // The page id a visit came from: none for itself (a reload) or a link we don't keep
  fromPage(fromUrl, id, time) {
    if (!fromUrl) return null;
    const fromId = this.pageId(fromUrl, '', time);
    return fromId === id ? null : fromId;
  }

  // Fill in where an already recorded visit came from (catching up older imports)
  setVisitFrom({ url, time, source, fromUrl }) {
    const url2 = normalizeUrl(url);
    const row = url2 && this.q.getPage.get(url2);
    if (!row) return 0;
    const fromId = this.fromPage(fromUrl, row.id, time);
    return fromId == null ? 0 : Number(this.q.setVisitFrom.run(fromId, row.id, time, source).changes);
  }

  // A page told us its real title after loading
  setTitle(rawUrl, title) {
    const url = normalizeUrl(rawUrl);
    const row = url && this.q.getPage.get(url);
    if (!row || !title) return;
    this.q.setTitle.run(title, row.id, title);
    this.ftsDirty.add(row.id);
  }

  addSearch({ term, site, time, openedUrl, source }) {
    const openedId = openedUrl ? this.pageId(openedUrl, '', time) : null;
    this.db.prepare('INSERT OR IGNORE INTO searches (term, site, time, opened_id, source) VALUES (?, ?, ?, ?, ?)')
      .run(term, site, time, openedId, source);
    if (openedId != null) this.ftsDirty.add(openedId);
  }

  addSiteSearch({ template, name, uses = 0, lastUsed = null, source }) {
    this.db.prepare(`INSERT INTO site_searches (template, site, name, uses, last_used, source) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(template) DO UPDATE SET uses = MAX(uses, excluded.uses), last_used = MAX(COALESCE(last_used, 0), COALESCE(excluded.last_used, 0))`)
      .run(template, siteOf(template.replace(/\{[^}]*\}/g, 'x')), name, uses, lastUsed, source);
  }

  addBookmark({ url, name, folder, added, source }) {
    const id = this.pageId(url, name, added ?? Date.now());
    if (id == null) return;
    this.db.prepare('INSERT OR IGNORE INTO bookmarks (page_id, name, folder, added, source) VALUES (?, ?, ?, ?, ?)')
      .run(id, name, folder, added, source);
    this.ftsDirty.add(id);
  }

  getMeta(key) {
    return this.q.getMeta.get(key)?.value ?? null;
  }

  setMeta(key, value) {
    this.q.setMeta.run(key, String(value));
  }

  // Run fn inside one transaction (fast bulk imports, and all-or-nothing)
  transaction(fn) {
    this.db.exec('BEGIN');
    try {
      const result = fn();
      this.flushIndex();
      this.db.exec('COMMIT');
      return result;
    } catch (err) {
      this.db.exec('ROLLBACK');
      this.ftsDirty.clear();
      throw err;
    }
  }

  // Bring the full-text index up to date for pages that changed
  flushIndex() {
    if (!this.ftsDirty.size) return;
    const del = this.db.prepare('DELETE FROM pages_fts WHERE rowid = ?');
    const ins = this.db.prepare(`INSERT INTO pages_fts (rowid, title, url, searched)
      SELECT p.id, p.title || COALESCE(' · ' || (SELECT group_concat(name, ' · ') FROM bookmarks WHERE page_id = p.id), ''),
             p.url,
             COALESCE((SELECT group_concat(DISTINCT term) FROM searches WHERE opened_id = p.id), '')
      FROM pages p WHERE p.id = ?`);
    for (const id of this.ftsDirty) {
      del.run(id);
      ins.run(id);
    }
    this.ftsDirty.clear();
  }

  // The shortlist: up to `limit` pages that mention any of the clue words.
  // This only decides what the judge gets to read; it does not pick the answer.
  // Order: pages matching more of the clues first, then by how recently you used them.
  shortlist(clues, { limit = 30 } = {}) {
    this.flushIndex();
    const terms = [...new Set(clues.flatMap((c) => String(c).toLowerCase().split(/\s+/)).filter((t) => t.length >= 3))];
    if (!terms.length) return [];
    const hits = new Map(); // page id -> set of matched terms
    const stmt = this.db.prepare('SELECT rowid AS id FROM pages_fts WHERE pages_fts MATCH ?');
    for (const term of terms) {
      const phrase = `"${term.replace(/"/g, '""')}"`;
      for (const { id } of stmt.all(phrase)) {
        if (!hits.has(id)) hits.set(id, new Set());
        hits.get(id).add(term);
      }
    }
    if (!hits.size) return [];
    const ids = [...hits.keys()];
    const rows = this.db.prepare(`SELECT p.*,
        (SELECT group_concat(DISTINCT term) FROM searches WHERE opened_id = p.id) AS searched_for,
        (SELECT folder FROM bookmarks WHERE page_id = p.id LIMIT 1) AS bookmark_folder
      FROM pages p WHERE p.id IN (${ids.map(() => '?').join(',')})`).all(...ids);

    // Merge links that are the same thing into one candidate
    const own = (x) => x.ident.startsWith('id:') && new URL(x.raw_url).pathname.includes(x.ident.slice(3));
    const groups = new Map();
    // Links without an ID (search results, articles) merge when they have the same site and title
    const key = (r) => (r.ident.startsWith('id:') || !r.title ? r.ident : `title:${r.site}|${r.title}`);
    for (const r of rows) {
      const g = groups.get(key(r));
      if (!g) {
        groups.set(key(r), { ...r, matched: new Set(hits.get(r.id)), links: 1, best: r });
        continue;
      }
      for (const t of hits.get(r.id)) g.matched.add(t);
      g.visits += r.visits;
      g.typed += r.typed;
      g.first_seen = Math.min(g.first_seen, r.first_seen);
      g.last_seen = Math.max(g.last_seen, r.last_seen);
      g.searched_for = [...new Set([g.searched_for, r.searched_for].filter(Boolean).join(',').split(','))].join(',') || null;
      g.bookmark_folder ??= r.bookmark_folder;
      g.links++;
      // Show and open the version you visit most on the thing's own site (not a redirect wrapper)
      if ((own(r) && !own(g.best)) || (own(r) === own(g.best) && r.visits > g.best.visits)) g.best = r;
    }
    const out = [...groups.values()].map(({ best, matched, ...g }) => ({
      ...g,
      id: best.id,
      title: best.title || g.title,
      site: best.site,
      raw_url: best.raw_url,
      url: best.url,
      matched: [...matched],
    }));
    out.sort((a, b) => b.matched.length - a.matched.length || b.last_seen - a.last_seen);
    return out.slice(0, limit);
  }

  stats() {
    const one = (sql) => this.db.prepare(sql).get().n;
    return {
      pages: one('SELECT COUNT(*) AS n FROM pages'),
      visits: one('SELECT COUNT(*) AS n FROM visits'),
      searches: one('SELECT COUNT(*) AS n FROM searches'),
      siteSearches: one('SELECT COUNT(*) AS n FROM site_searches'),
      bookmarks: one('SELECT COUNT(*) AS n FROM bookmarks'),
      fromBoard: one("SELECT COUNT(DISTINCT page_id) AS n FROM visits WHERE source = 'board'"),
    };
  }

  close() {
    this.flushIndex();
    this.db.close();
  }
}

module.exports = { Memory, normalizeUrl, identityOf, idsOf, carriesIds, siteOf };
