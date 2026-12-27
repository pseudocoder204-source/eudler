// Context facts: what *your* words mean in *your* stuff ("APUSH" → your H-APUSH class page).
// Facts are only ever learned (from your history, the model, live pages and your picks), never
// written into code. Each one keeps its evidence: the exact text that supports it and where it was.
//
// Status, and the ONLY ways it changes (all of them live in this file):
//   assumed   – learned from history or guessed by the model. The model can only ever create this.
//   observed  – a live page showed it: code checked that the words really are on the target page.
//   confirmed – you picked a result that depended on it.
//   back to assumed – a live page contradicts it, or you reject a result that depended on it.
// There is no time cutoff: a fact only loses trust when something actually contradicts it.
//
// An assumed fact can decide WHERE TO LOOK. It can never be the reason something opens on its own:
// see canAutoOpen().
const { normalizeUrl, identityOf } = require('../memory');

const SCHEMA = `
CREATE TABLE IF NOT EXISTS facts (
  id            INTEGER PRIMARY KEY,
  term          TEXT NOT NULL,      -- your words, normalized ("apush", "history class")
  relation      TEXT NOT NULL,      -- 'names': the term names a page / 'alias': the term may mean another term
  target        TEXT NOT NULL,      -- 'names': the page's identity (pages.ident) / 'alias': the other term
  page_id       INTEGER REFERENCES pages(id),
  status        TEXT NOT NULL CHECK (status IN ('assumed', 'observed', 'confirmed')),
  source        TEXT NOT NULL,      -- how it was first learned: history, model, speech, board
  stable        INTEGER,            -- 1 lasting, 0 temporary, NULL not known
  first_seen    INTEGER NOT NULL,
  last_verified INTEGER,            -- last time a live page or your pick backed it up
  confirmations INTEGER NOT NULL DEFAULT 0,
  UNIQUE (term, relation, target)
);
-- Every piece of support (or contradiction) for a fact
CREATE TABLE IF NOT EXISTS fact_evidence (
  fact_id  INTEGER NOT NULL REFERENCES facts(id),
  kind     TEXT NOT NULL,           -- title, search, bookmark, model, speech, live, not-shown, elsewhere, contradiction, pick, rejected
  page_id  INTEGER REFERENCES pages(id),
  quote    TEXT NOT NULL DEFAULT '', -- the exact text that supports it, as written where it was found
  detail   TEXT,
  time     INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS fact_evidence_fact ON fact_evidence(fact_id);
CREATE INDEX IF NOT EXISTS facts_term ON facts(term);
`;

// Lowercase, letters and digits only, single spaces: "H-APUSH (P2)" → "h apush p2"
const normTerm = (s) => String(s ?? '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
// Does `text` contain the term as whole words? ("H-APUSH" contains "apush"; "Pushkin" doesn't contain "push")
const shows = (text, term) => !!term && ` ${normTerm(text)} `.includes(` ${normTerm(term)} `);

const RANK = { assumed: 0, observed: 1, confirmed: 2 };
// How far a candidate can be trusted: a page reached through an alias ("history" → "apush" → page)
// is only as trusted as the weaker of the two links
const trustOf = (c) => (c.via && RANK[c.via.status] < RANK[c.status] ? c.via.status : c.status);
const canAutoOpen = (c) => !!c && trustOf(c) !== 'assumed';

class Facts {
  constructor(memory) {
    this.memory = memory;
    this.db = memory.db;
    this.db.exec(SCHEMA);
    this.q = {
      get: this.db.prepare('SELECT * FROM facts WHERE id = ?'),
      key: this.db.prepare('SELECT * FROM facts WHERE term = ? AND relation = ? AND target = ?'),
      byTerm: this.db.prepare('SELECT * FROM facts WHERE term = ?'),
      insert: this.db.prepare(`INSERT INTO facts (term, relation, target, page_id, status, source, stable, first_seen)
        VALUES (?, ?, ?, ?, 'assumed', ?, ?, ?)`),
      setStatus: this.db.prepare('UPDATE facts SET status = ?, last_verified = COALESCE(?, last_verified) WHERE id = ?'),
      bumpConfirm: this.db.prepare("UPDATE facts SET status = 'confirmed', confirmations = confirmations + 1, last_verified = ? WHERE id = ?"),
      addEvidence: this.db.prepare('INSERT INTO fact_evidence (fact_id, kind, page_id, quote, detail, time) VALUES (?, ?, ?, ?, ?, ?)'),
      evidence: this.db.prepare('SELECT * FROM fact_evidence WHERE fact_id = ? ORDER BY time'),
      hasEvidence: this.db.prepare('SELECT 1 FROM fact_evidence WHERE fact_id = ? AND kind = ? AND quote = ? AND COALESCE(page_id, 0) = COALESCE(?, 0)'),
      page: this.db.prepare('SELECT * FROM pages WHERE id = ?'),
    };
  }

  get(id) {
    const row = this.q.get.get(id);
    return row && { ...row, evidence: this.q.evidence.all(id) };
  }

  // Stored facts for a term (any relation)
  forTerm(term) {
    return this.q.byTerm.all(normTerm(term)).map((r) => ({ ...r, evidence: this.q.evidence.all(r.id) }));
  }

  all() {
    return this.db.prepare('SELECT * FROM facts ORDER BY term, status DESC').all();
  }

  // Record a fact as assumed, or add evidence to it if it already exists. Never raises or lowers a
  // status: this is the only thing the model's guesses and history mining can do.
  // fact: { term, relation, target, page_id?, source, stable?, evidence: [{ kind, page_id?, quote, detail? }] }
  propose(fact) {
    const term = normTerm(fact.term);
    const target = fact.relation === 'alias' ? normTerm(fact.target) : fact.target;
    if (!term || !target || !['names', 'alias'].includes(fact.relation)) throw new Error('a fact needs a term, a relation (names/alias) and a target');
    if (fact.relation === 'alias' && term === target) throw new Error('a term is not an alias of itself');
    const now = Date.now();
    let row = this.q.key.get(term, fact.relation, target);
    if (!row) {
      const { lastInsertRowid } = this.q.insert.run(term, fact.relation, target, fact.page_id ?? null, fact.source ?? 'model',
        fact.stable == null ? null : fact.stable ? 1 : 0, now);
      row = this.q.get.get(Number(lastInsertRowid));
    }
    for (const e of fact.evidence ?? []) this.#evidence(row.id, e, now);
    return this.get(row.id);
  }

  // A live page was read (an observation from observePage()) while looking at this fact's target.
  // Code, not the model, decides what it shows:
  //   - landed somewhere else (sign-in page, other account, removed): recorded, status unchanged
  //   - the page shows the term                → observed
  //   - it doesn't, but it did before          → contradiction: back to assumed
  //   - it doesn't, and never did              → recorded, stays assumed
  // For a page found through an alias ("history" → "apush"), pass `via`: if the page shows both
  // words, the alias is observed too.
  observe(fact, obs, { via } = {}) {
    if (fact.relation !== 'names') throw new Error('only page facts can be checked against a page');
    const stored = fact.id ? this.get(fact.id) : this.propose(fact);
    const now = Date.now();
    const url = obs.page?.url ?? '';
    const n = normalizeUrl(url);
    const page = stored.page_id ? this.q.page.get(stored.page_id) : null;
    const onTarget = !!n && (identityOf(url, n) === stored.target || n === page?.url);
    if (!onTarget) {
      this.#evidence(stored.id, { kind: 'elsewhere', quote: obs.page?.title ?? '', detail: url }, now);
      return { outcome: 'elsewhere', fact: this.get(stored.id), landed: url };
    }
    const quote = findQuote(obs, stored.term);
    let outcome;
    if (quote) {
      this.#evidence(stored.id, { kind: 'live', page_id: stored.page_id, quote, detail: url }, now);
      if (RANK[stored.status] < RANK.observed) this.q.setStatus.run('observed', now, stored.id);
      else this.q.setStatus.run(stored.status, now, stored.id);
      outcome = 'shown';
    } else if (stored.evidence.some((e) => e.kind === 'live')) {
      this.#evidence(stored.id, { kind: 'contradiction', page_id: stored.page_id, quote: obs.page?.title ?? '', detail: `"${stored.term}" no longer appears on the page` }, now);
      this.q.setStatus.run('assumed', null, stored.id);
      outcome = 'contradicted';
    } else {
      this.#evidence(stored.id, { kind: 'not-shown', page_id: stored.page_id, quote: obs.page?.title ?? '', detail: url }, now);
      outcome = 'not-shown';
    }
    let alias = null;
    if (via) {
      const a = via.id ? this.get(via.id) : this.propose(via);
      const aq = findQuote(obs, a.term);
      if (aq && quote) {
        this.#evidence(a.id, { kind: 'live', page_id: stored.page_id, quote: `${aq} … ${quote}`, detail: url }, now);
        if (RANK[a.status] < RANK.observed) this.q.setStatus.run('observed', now, a.id);
      }
      alias = this.get(a.id);
    }
    return { outcome, fact: this.get(stored.id), alias, quote };
  }

  // You picked or accepted a result that depended on this fact (and on `via`, the alias that led to it)
  confirm(fact, { via, detail } = {}) {
    const now = Date.now();
    const out = [];
    for (const f of [fact, via].filter(Boolean)) {
      const stored = f.id ? this.get(f.id) : this.propose(f);
      this.#evidence(stored.id, { kind: 'pick', page_id: fact.page_id, quote: '', detail: detail ?? null }, now);
      this.q.bumpConfirm.run(now, stored.id);
      out.push(this.get(stored.id));
    }
    return out;
  }

  // You rejected a result that depended on this fact ("no, the other one")
  reject(fact, { via, detail } = {}) {
    const now = Date.now();
    const out = [];
    for (const f of [fact, via].filter(Boolean)) {
      const stored = f.id ? this.get(f.id) : this.propose(f);
      this.#evidence(stored.id, { kind: 'rejected', page_id: fact.page_id, quote: '', detail: detail ?? null }, now);
      this.q.setStatus.run('assumed', null, stored.id);
      out.push(this.get(stored.id));
    }
    return out;
  }

  #evidence(factId, e, time) {
    const quote = e.quote ?? '';
    const pageId = e.page_id ?? null;
    // History evidence is re-found on every lookup: keep one copy of each
    if (['title', 'search', 'bookmark', 'model', 'speech'].includes(e.kind) && this.q.hasEvidence.get(factId, e.kind, quote, pageId)) return;
    this.q.addEvidence.run(factId, e.kind, pageId, quote, e.detail ?? null, time);
  }
}

// The exact text on the page that shows the term (title, a heading, a control's name, or the page
// text around it), or null
function findQuote(obs, term) {
  const t = normTerm(term);
  const places = [obs.page?.title, ...(obs.headings ?? []).map((h) => h.text), ...(obs.elements ?? []).map((e) => e.name ?? e.text)];
  for (const p of places) if (p && shows(p, t)) return p.length > 200 ? `${p.slice(0, 199)}…` : p;
  for (const line of String(obs.text ?? '').split('\n')) if (shows(line, t)) return line.length > 200 ? `${line.slice(0, 199)}…` : line;
  return null;
}

// --- Links between your things (the work map, agent/workmap.js) ---------------------------------
// The same three statuses, and like facts they only change here:
//   observed  – a live page showed the link: an item listed in a place ('in'), a file attached to an
//               item ('attached')
//   assumed   – learned from how you browse: you opened one from the other ('opened_from'), you use
//               them in the same sittings ('used_together'), or you first opened a file seconds after
//               an item's page (an 'attached' link that was guessed, not seen)
//   confirmed – you opened a card the link put beside your work (confirmLink)
//   back to assumed – you dismissed that card (rejectLink)
// A rebuild sets the status from the evidence it found, except that what you confirmed stays confirmed.
const LINK_SEEN = new Set(['in', 'attached']);
function linkStatus(kind, previous = null, { guessed = false } = {}) {
  const fresh = LINK_SEEN.has(kind) && !guessed ? 'observed' : 'assumed';
  return previous === 'confirmed' ? previous : fresh;
}
const confirmLink = (db, id) => db.prepare("UPDATE links SET status = 'confirmed', confirmed_at = ? WHERE id = ?").run(Date.now(), id);
const rejectLink = (db, id) => db.prepare("UPDATE links SET status = 'assumed', rejected = rejected + 1 WHERE id = ?").run(id);

module.exports = { Facts, normTerm, shows, canAutoOpen, trustOf, findQuote, RANK, linkStatus, confirmLink, rejectLink };
