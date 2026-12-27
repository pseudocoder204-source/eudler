'use strict';
// The cards beside your page: from the work map's active context (agent/active.js),
// only what isn't already in front of you. For a doc: the assignment it's for, the class, the
// assignment's other files. A class page doesn't get its own assignments back (they're on it).
// Hubs (a home page or calendar that holds every class) aren't what a page is "part of" in any
// useful sense: a place that holds several places is left out. Links learned only from browsing come
// after links a page showed, and fewer of them.

const { Active } = require('./active');

const MAX_PART_OF = 2;
const MAX_SEEN = 4;
const MAX_LEARNED = 2;

const sq = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();
const fmt = (d) => new Date(d).toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' });

// The short reason shown on a card, from the link's role
function label(e) {
  if (e.role === 'part of') return 'this is part of it';
  if (e.role === 'attached to') return e.status === 'assumed' ? 'probably what this is for' : 'what this is for';
  if (e.role.endsWith('is part of')) return 'the class';
  if (e.role === 'has attached') return 'attached here';
  if (e.role.startsWith('also on')) return 'also on the assignment';
  if (e.role === 'you open this from') return 'you open this from it';
  if (e.role === 'you go from this to') return 'you often go there next';
  return 'you often use it with this';
}

function dateOf(e) {
  const ds = (e.info?.dates ?? []).filter((d) => d.date);
  const due = ds.find((d) => d.meaning === 'due');
  if (due) return `due ${fmt(due.date)}`;
  const posted = ds.find((d) => d.meaning === 'posted');
  return posted ? `posted ${fmt(posted.date)}` : '';
}

class Cards {
  constructor(workmap) {
    this.map = workmap;
    this.active = new Active(workmap);
  }

  // A hub (a home page holding every class, a calendar of everything): most of what it holds is
  // a place itself, or also lives in some other place
  #isHub(ident) {
    const held = this.map.linksOf(ident).filter((l) => l.kind === 'in' && l.dir === 'in').slice(0, 60);
    if (!held.length) return false;
    const elsewhere = held.filter((l) => {
      const ls = this.map.linksOf(l.other);
      return ls.some((m) => m.kind === 'in' && m.dir === 'in') || ls.filter((m) => m.kind === 'in' && m.dir === 'out').length > 1;
    });
    return elsewhere.length * 2 > held.length;
  }

  // url: the page in front of you. Returns [{ title, url, why, date, learned }]
  // title: the page's own title (the same page under another link isn't a card for it)
  for(url, title = '') {
    if (!/^https?:/i.test(url ?? '')) return [];
    const ctx = this.active.contextFor(url, { limit: 30 });
    if (!ctx.ident) return [];
    const partOf = ctx.partOf.filter((e) => e.url && !this.#isHub(e.ident)).slice(0, MAX_PART_OF);
    const beside = ctx.beside.filter((e) => e.url && e.role !== 'contains');
    const seen = beside.filter((e) => e.kind === 'in' || e.kind === 'attached').slice(0, MAX_SEEN);
    const learned = beside.filter((e) => !seen.includes(e) && e.kind !== 'in' && e.kind !== 'attached').slice(0, MAX_LEARNED);
    const self = sq(title).toLowerCase();
    return [...partOf, ...seen, ...learned].filter((e) => !self || sq(e.title).toLowerCase() !== self).map((e) => ({
      title: sq(e.title),
      url: e.url,
      why: label(e),
      date: dateOf(e),
      learned: e.status === 'assumed',
    }));
  }
}

module.exports = { Cards };
