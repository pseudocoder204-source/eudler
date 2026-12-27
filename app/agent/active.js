// Active context: what you're working on, and what belongs beside it. Given the page
// in front of you, the work map says what it is part of (the assignment this doc is for, the class
// that assignment is in) and what goes with it (the assignment's other files, what you open from it,
// what you use with it). The floating cards show this list.
//
// Order is by evidence, never by hand-set weights: links a page showed (or you confirmed) before links
// from your browsing; within those, nearer before farther (the assignment before the class); then
// what you did on more days.
const { RANK } = require('../context/facts');
const { titleKey } = require('./workmap');

const SEEN = new Set(['in', 'attached']);

// What a link means, from the side of the page you're on
function roleOf(l) {
  if (l.kind === 'in') return l.dir === 'out' ? 'part of' : 'contains';
  if (l.kind === 'attached') return l.dir === 'in' ? 'attached to' : 'has attached';
  if (l.kind === 'opened_from') return l.dir === 'in' ? 'you open this from' : 'you go from this to';
  return 'used with';
}

function whyOf(l, role) {
  if (l.evidence?.ids) return `${role} · its link is inside that place`;
  if (l.evidence?.openedAfter != null) return `${role} · probably: you first opened it ${l.evidence.openedAfter}s after that page`;
  if (SEEN.has(l.kind)) return `${role} · seen on ${l.evidence?.seen ? new URL(l.evidence.seen).hostname.replace(/^www\./, '') : 'a page'}${l.status === 'confirmed' ? ' · you confirmed it' : ''}`;
  if (l.kind === 'opened_from') return `${role} · on ${l.days} day${l.days === 1 ? '' : 's'}`;
  return `${role} · same sittings on ${l.days} days (${Math.round((l.lift ?? 0) * 10) / 10}× chance)`;
}

class Active {
  constructor(workmap) {
    this.map = workmap;
  }

  // url: the page in front of you. Returns { ident, partOf: [entry], beside: [entry] }, where an
  // entry is { ident, title, url, info, role, why, status, kind, hop, link }.
  // partOf: what this belongs to (its assignment, its class); beside: what goes with it.
  contextFor(url, { limit = 12 } = {}) {
    const ident = this.map.identOf(url);
    if (!ident) return { ident: null, partOf: [], beside: [] };
    const best = new Map(); // other ident -> entry
    const consider = (l, hop, via = null) => {
      if (l.other === ident || !l.otherTitle) return;
      // One step away: what the item this is attached to is part of, and what else is attached to it
      const role = via ? (l.kind === 'attached' ? `also on "${via}"` : `"${via}" is part of`) : roleOf(l);
      const e = { ident: l.other, title: l.otherTitle, url: l.otherUrl, info: l.otherInfo, role, why: whyOf(l, role), status: l.status, kind: l.kind, hop, days: l.days, lift: l.lift ?? 0, linkId: l.id };
      const prev = best.get(l.other);
      if (!prev || order(e, prev) < 0) best.set(l.other, { ...e, info: e.info ?? prev?.info ?? null });
      else if (!prev.info && e.info) prev.info = e.info;
    };
    const first = this.map.linksOf(ident);
    first.forEach((l) => consider(l, 1));
    // One step further, only from the item this is attached to (the assignment a doc is for), and only
    // along links a page showed: the place it's in, and its other attachments. Never a place's whole
    // list, which would drown the rest.
    for (const l of first) {
      if (!(l.kind === 'attached' && l.dir === 'in')) continue;
      for (const m of this.map.linksOf(l.other)) {
        if ((m.kind === 'in' && m.dir === 'out') || (m.kind === 'attached' && m.dir === 'out')) consider(m, 2, l.otherTitle);
      }
    }
    // One entry per title (the same class under two accounts), the best-supported one
    const byTitle = new Map();
    for (const e of [...best.values()].sort(order)) if (!byTitle.has(titleKey(e.title))) byTitle.set(titleKey(e.title), e);
    const all = [...byTitle.values()];
    for (const e of all) if (!e.info?.dates?.length) e.info = this.map.infoOf(e.ident) ?? e.info;
    // The nearest first: the assignment a doc is for, then the class that assignment is in
    const partOf = all.filter((e) => e.role === 'part of' || e.role === 'attached to' || e.role.endsWith('is part of')).sort((x, y) => x.hop - y.hop);
    const beside = all.filter((e) => !partOf.includes(e)).slice(0, limit);
    return { ident, partOf, beside };
  }
}

// For items listed in a place: what's due next comes first, then the newest (code reads the dates)
function dateKey(e, now = Date.now()) {
  const ds = (e.info?.dates ?? []).map((d) => ({ ...d, t: new Date(d.date).getTime() }));
  const due = ds.filter((d) => d.meaning === 'due' && d.t >= now - 86400e3).sort((a, b) => a.t - b.t)[0];
  if (due) return due.t - now; //                                    upcoming: soonest first
  const latest = Math.max(...ds.map((d) => d.t), 0);
  return latest ? 1e13 + (now - latest) : 2e13; //                   then newest first, then undated
}

// Seen or confirmed before learned from browsing; nearer first; items by date; more days first;
// more above chance first
function order(x, y) {
  return (RANK[y.status] - RANK[x.status])
    || ((SEEN.has(y.kind) ? 1 : 0) - (SEEN.has(x.kind) ? 1 : 0))
    || (x.hop - y.hop)
    || (x.role === 'contains' && y.role === 'contains' ? dateKey(x) - dateKey(y) : 0)
    || (y.days - x.days)
    || (y.lift - x.lift);
}

module.exports = { Active };
