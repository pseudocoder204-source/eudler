// Context resolver: turns the words of a request into YOUR things: every page your words could
// mean, each as a fact with its status and evidence. It returns every fit, not a best guess: choosing
// between them is the judge's job (step H), and the decision rule decides what may open by itself.
//
// For each term it looks at:
//   1. facts already learned for the term (assumed / observed / confirmed)
//   2. your history: pages whose title, bookmark or the words you searched before opening them
//      contain the term as whole words (assumed, with that exact text as evidence)
//   3. other names for the term: learned aliases, speech-recognition alternatives from the
//      interpreter, and (when nothing is trusted yet) the model's suggestions. An alias is only kept
//      if Memory really has pages under that name; it's stored as assumed.
// Looking things up stores nothing except new aliases: history facts are stored once a live page
// or your pick backs them up (see facts.js).
const { normTerm, shows, trustOf, RANK } = require('./facts');

// Clue roles (from the interpreter) that name your stuff. Kinds ("doc"), times and status say
// what to pick among your stuff, not which stuff.
const CONTEXT_ROLES = new Set(['name', 'subject', 'person', 'place', 'other']);

class Resolver {
  // meaning: async (terms, { request, signal }) -> [{ term, name, why }]   (context/meaning.js)
  constructor(memory, facts, { meaning = null } = {}) {
    this.memory = memory;
    this.facts = facts;
    this.meaning = meaning;
    this.q = {
      page: memory.db.prepare('SELECT * FROM pages WHERE id = ?'),
      // Every link that is the same thing (same identity) counts
      bookmarks: memory.db.prepare('SELECT b.name, b.folder FROM bookmarks b JOIN pages p ON p.id = b.page_id WHERE p.ident = ?'),
      searches: memory.db.prepare('SELECT DISTINCT s.term FROM searches s JOIN pages p ON p.id = s.opened_id WHERE p.ident = ?'),
      siteSearch: memory.db.prepare('SELECT template, uses FROM site_searches WHERE site = ? ORDER BY uses DESC LIMIT 1'),
    };
  }

  // clues: interpreter clues ({ words, value, role, source }) or plain strings
  // otherNames: the interpreter's [{ for, name }] (abbreviations, likely mishearings)
  async resolve(clues, { request = '', otherNames = [], useModel = true, signal } = {}) {
    const t0 = Date.now();
    const terms = termsFrom(clues);
    const results = [];
    for (const t of terms) {
      const direct = this.#candidates(t.term);
      const aliases = new Map(); // alias term -> alias fact (stored or proposal)
      for (const f of this.facts.forTerm(t.term)) if (f.relation === 'alias') aliases.set(f.target, f);
      // The interpreter's other names for these words (e.g. "a push" → "APUSH")
      for (const o of otherNames) {
        if (!(shows(t.words, o.for) || shows(o.for, t.words) || shows(t.term, o.for))) continue;
        const name = normTerm(o.name);
        if (name && name !== t.term && !aliases.has(name)) aliases.set(name, { term: t.term, relation: 'alias', target: name, source: 'speech', evidence: [{ kind: 'speech', quote: o.name, detail: `the interpreter's other name for "${o.for}"` }] });
      }
      results.push({ ...t, direct, aliases });
    }
    // A phrase of several words that finds nothing as a whole ("my history class") is also tried word
    // by word: each word of 3+ letters becomes its own term, remembering the phrase it came from.
    // (By length, not a list of words to skip.)
    for (const r of [...results]) {
      const words = r.term.split(' ').filter((w) => w.length >= 3);
      if (words.length < 2 || r.direct.length || r.aliases.size) continue;
      for (const w of words) {
        if (results.some((x) => x.term === w)) continue;
        results.push({ term: w, words: w, clue: r.clue, fromPhrase: r.term, direct: this.#candidates(w), aliases: new Map() });
      }
    }

    // Ask the model only for terms where nothing is trusted yet (the slow lane), all in one call. It
    // points at your own things; the words it copies from a title become an assumed alias.
    let modelMs = 0;
    let modelError = null;
    const unsure = results.filter((r) => !r.direct.some((c) => RANK[c.status] > 0) && ![...r.aliases.values()].some((a) => RANK[a.status] > 0));
    if (useModel && this.meaning && unsure.length) {
      const m0 = Date.now();
      try {
        for (const n of await this.meaning(unsure.map((r) => r.term), { request, things: this.yourThings(), signal })) {
          const r = unsure.find((x) => x.term === normTerm(n.term));
          const name = normTerm(n.name);
          if (!r || !name || name === r.term) continue;
          const ev = { kind: 'model', page_id: n.pageId, quote: n.title, detail: n.why };
          const known = r.aliases.get(name);
          if (known) (known.evidence ??= []).push(ev);
          else r.aliases.set(name, { term: r.term, relation: 'alias', target: name, source: 'model', evidence: [ev] });
        }
      } catch (err) {
        if (signal?.aborted) throw err;
        modelError = err.message;
      }
      modelMs = Date.now() - m0;
    }

    const out = [];
    for (const r of results) {
      const candidates = [...r.direct];
      const seen = new Set(candidates.map((c) => c.target));
      const aliasesKept = [];
      for (const [name, alias] of r.aliases) {
        const found = this.#candidates(name).filter((c) => !seen.has(c.target));
        // An alias guess with nothing behind it in Memory is dropped, never stored
        if (!found.length && !alias.id) continue;
        const stored = alias.id && !alias.evidence?.some((e) => !e.time) ? alias : this.facts.propose(alias);
        aliasesKept.push(stored);
        for (const c of found) {
          seen.add(c.target);
          candidates.push({ ...c, via: stored });
        }
      }
      for (const c of candidates) c.trust = trustOf(c);
      candidates.sort((a, b) => RANK[b.trust] - RANK[a.trust] || (b.page?.last_seen ?? 0) - (a.page?.last_seen ?? 0));
      out.push({ term: r.term, words: r.words, clue: r.clue, fromPhrase: r.fromPhrase ?? null, aliases: aliasesKept, candidates, sites: this.#sites(candidates) });
    }
    return { terms: out, ms: Date.now() - t0, modelMs, modelError };
  }

  // Page facts for one term: learned ones, plus pages from your history that carry the term
  #candidates(term) {
    const out = [];
    const byTarget = new Map();
    for (const f of this.facts.forTerm(term)) {
      if (f.relation !== 'names') continue;
      const c = { ...f, page: f.page_id ? this.#page(f.page_id) : null, via: null };
      byTarget.set(f.target, c);
      out.push(c);
    }
    for (const c of this.#history(term)) if (!byTarget.has(c.target)) out.push(c);
    return out;
  }

  // Pages in Memory whose title, bookmark, or the words you searched before opening them contain
  // the term as whole words. Each comes back as an assumed fact with that exact text as evidence.
  #history(term) {
    const words = term.split(' ').filter((w) => w.length >= 3);
    if (!words.length) return [];
    const out = [];
    for (const g of this.memory.shortlist(words, { limit: 1e6 })) {
      const evidence = [];
      const page = this.#page(g.id);
      if (shows(g.title, term)) evidence.push({ kind: 'title', page_id: g.id, quote: g.title });
      for (const { term: s } of this.q.searches.all(page.ident)) if (shows(s, term)) evidence.push({ kind: 'search', page_id: g.id, quote: s, detail: 'you searched this, then opened the page' });
      for (const b of this.q.bookmarks.all(page.ident)) {
        if (shows(b.name, term)) evidence.push({ kind: 'bookmark', page_id: g.id, quote: b.name, detail: `bookmarked in "${b.folder}"` });
        else if (shows(b.folder, term)) evidence.push({ kind: 'bookmark', page_id: g.id, quote: b.folder, detail: 'bookmark folder' });
      }
      if (!evidence.length) continue; // matched only part of a word, or only the link
      out.push({
        id: null, term, relation: 'names', target: page.ident, page_id: g.id, status: 'assumed', source: 'history',
        confirmations: 0, evidence, via: null,
        page: { ...page, visits: g.visits, links: g.links, last_seen: g.last_seen, first_seen: g.first_seen },
      });
    }
    return out;
  }

  // The things you come back to most: pages visited on the most different days, one per title.
  // This is what the model chooses from; it never names things on its own.
  // Rebuilt only when Memory has new visits.
  // (Tried 2026-12-20: skipping titles shared by 5+ pages, like "Home - Classroom", made the model's
  // matches worse on 3 of 8 test words, so every title stays.)
  yourThings(limit = 80) {
    const visits = this.memory.db.prepare('SELECT MAX(rowid) AS n FROM visits').get().n;
    if (this.thingsCache?.visits === visits && this.thingsCache.limit === limit) return this.thingsCache.list;
    const rows = this.memory.db.prepare(`SELECT MAX(p.id) AS id, MAX(p.title) AS title,
        COUNT(DISTINCT v.time / 86400000) AS days
      FROM visits v JOIN pages p ON p.id = v.page_id WHERE p.title != ''
      GROUP BY p.ident ORDER BY days DESC LIMIT ?`).all(limit * 3);
    const seen = new Set();
    const list = [];
    for (const r of rows) {
      const key = normTerm(r.title);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      list.push({ id: r.id, title: r.title.length > 120 ? `${r.title.slice(0, 119)}…` : r.title, days: r.days });
      if (list.length >= limit) break;
    }
    this.thingsCache = { visits, limit, list };
    return list;
  }

  #page(id) {
    const p = this.q.page.get(id);
    return p && { id: p.id, title: p.title, url: p.raw_url, site: p.site, ident: p.ident, visits: p.visits, last_seen: p.last_seen, first_seen: p.first_seen };
  }

  // Where to look: the sites these pages are on, and how to search each one if the browser learned it
  #sites(candidates) {
    const sites = new Map();
    for (const c of candidates) {
      const site = c.page?.site;
      if (!site) continue;
      if (!sites.has(site)) sites.set(site, { site, pages: 0, search: this.q.siteSearch.get(site)?.template ?? null });
      sites.get(site).pages++;
    }
    return [...sites.values()];
  }
}

// One entry per distinct term: interpreter clues with a context role, or plain strings
function termsFrom(clues) {
  const out = [];
  const seen = new Set();
  const add = (text, clue) => {
    const term = normTerm(text);
    if (term && !seen.has(term)) {
      seen.add(term);
      out.push({ term, words: clue?.words || text, clue: clue ?? null });
    }
  };
  for (const c of clues) {
    if (typeof c === 'string') add(c);
    else if (CONTEXT_ROLES.has(c.role)) {
      if (c.source === 'said' && c.words) add(c.words, c);
      if (c.value && normTerm(c.value) !== normTerm(c.words)) add(c.value, c);
    }
  }
  return out;
}

module.exports = { Resolver, termsFrom, CONTEXT_ROLES };
