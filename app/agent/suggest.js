'use strict';
// Suggestions: the board speaks up on its own, quietly. Two kinds:
//   due:     work still to do whose deadline is within a day (read from your classes; anything
//            shown as turned in or done is left out by the same model check the finder uses).
//            Urgent, with a soft chime, only when an exact deadline is under 2 hours away.
//   routine: a page you open around this time on most days like today (weekday or weekend) and
//            haven't opened yet today. Never urgent.
// Not annoying: one at a time; each shown at most once a day (a due one may come back once more
// when it turns urgent); one you dismissed never comes back; a quiet one waits at least 30 minutes
// after the last. What you do with each (opened, dismissed, ignored) is kept for test 3.

const { doneOnes } = require('./judge');

const HOUR = 3600e3;
const DAY = 24 * HOUR;
const DUE_WITHIN = DAY; //            a deadline this close is worth mentioning
const URGENT_WITHIN = 2 * HOUR; //    an exact deadline this close chimes
const READ_WITHIN = 12 * HOUR; //     what was read longer ago than this may be out of date
const QUIET_GAP = 30 * 60e3; //       between two quiet suggestions
const ROUTINE_WEEKS = 4; //           how far back a routine is looked for
const ROUTINE_SHARE = 0.6; //         on at least this share of days like today…
const ROUTINE_MIN_DAYS = 3; //        …and on at least this many of them
const ROUTINE_WINDOW = 45 * 60e3; //  "around this time": within this of now's time of day

const SCHEMA = `CREATE TABLE IF NOT EXISTS suggestions (
  id       INTEGER PRIMARY KEY,
  key      TEXT NOT NULL,      -- what it was about (a thing's key, or place:<ident>)
  kind     TEXT NOT NULL,      -- due, routine
  urgent   INTEGER NOT NULL,
  title    TEXT NOT NULL,
  url      TEXT,
  shown    INTEGER NOT NULL,   -- ms
  outcome  TEXT,               -- opened, dismissed, ignored (NULL while showing)
  at       INTEGER
)`;

const sq = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();
const dayStart = (t) => new Date(new Date(t).toDateString()).getTime();
const weekend = (t) => [0, 6].includes(new Date(t).getDay());
const timeText = (t) => new Date(t).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });

// When a deadline ends: a day-only date runs to the end of that day
function endOf(d) {
  const t = new Date(d.date).getTime();
  return d.precision === 'day' ? dayStart(t) + DAY - 1 : t;
}

function dueText(d, now) {
  const end = endOf(d);
  const day = dayStart(end) === dayStart(now) ? 'today' : dayStart(end) === dayStart(now) + DAY ? 'tomorrow' : new Date(end).toLocaleDateString('en-US', { weekday: 'long' });
  return d.precision === 'day' ? `due ${day}` : `due ${day} at ${timeText(end)}`;
}

class Suggest {
  constructor(memory, index, { log = () => {} } = {}) {
    this.memory = memory;
    this.index = index;
    this.log = log;
    this.db = memory.db;
    this.db.exec(SCHEMA);
    this.q = {
      add: this.db.prepare('INSERT INTO suggestions (key, kind, urgent, title, url, shown) VALUES (?, ?, ?, ?, ?, ?)'),
      end: this.db.prepare('UPDATE suggestions SET outcome = ?, at = ? WHERE id = ? AND outcome IS NULL'),
      history: this.db.prepare('SELECT key, urgent, shown, outcome FROM suggestions WHERE key = ?'),
      lastQuiet: this.db.prepare('SELECT MAX(shown) AS t FROM suggestions WHERE urgent = 0'),
      visits: this.db.prepare(`SELECT p.ident, p.raw_url AS url, p.title, v.time FROM visits v JOIN pages p ON p.id = v.page_id
        WHERE v.time > ? AND v.time < ? AND v.source != 'board'`),
    };
    this.done = new Map(); // thing key + what it shows -> done or not (one model call each)
    this.showing = null; //  { id, key }
  }

  // The one suggestion worth making now, or null
  async next({ now = Date.now(), signal } = {}) {
    const all = [...(await this.#due(now, { signal })), ...this.#routine(now)];
    const lastQuiet = this.q.lastQuiet.get()?.t ?? 0;
    for (const s of all) {
      const past = this.q.history.all(s.key);
      if (past.some((p) => p.outcome === 'dismissed' || p.outcome === 'opened')) continue;
      const today = past.filter((p) => p.shown >= dayStart(now));
      // Once a day; a due one once more when it turns urgent
      if (today.length && !(s.urgent && !today.some((p) => p.urgent))) continue;
      if (!s.urgent && now - lastQuiet < QUIET_GAP) continue;
      return s;
    }
    return null;
  }

  // Work still to do, due within a day: soonest first, urgent ones first of all
  async #due(now, { signal }) {
    const cands = [];
    for (const e of this.index.entries ?? []) {
      if (e.kind !== 'thing' || now - (e.readAt ?? 0) > READ_WITHIN) continue;
      const d = (e.dates ?? []).filter((x) => x.meaning === 'due' && x.date).sort((a, b) => endOf(a) - endOf(b)).find((x) => endOf(x) >= now);
      if (!d || endOf(d) - now > DUE_WITHIN) continue;
      cands.push({ e, d });
    }
    if (!cands.length) return [];
    // Shown as turned in or done: asked once per thing (and again if what it shows changes)
    const k = (c) => `${c.e.key}|${(c.e.shows ?? []).join('|')}`;
    const ask = cands.filter((c) => !this.done.has(k(c)));
    if (ask.length) {
      const done = await doneOnes(ask.map((c) => ({ type: c.e.type, parts: [c.e.title, ...(c.e.shows ?? [])], ref: c })), { signal });
      const doneSet = new Set(done.map((x) => x.c.ref));
      for (const c of ask) this.done.set(k(c), doneSet.has(c));
    }
    return cands
      .filter((c) => !this.done.get(k(c)))
      .map(({ e, d }) => {
        const urgent = d.precision !== 'day' && endOf(d) - now <= URGENT_WITHIN;
        return { key: e.key, kind: 'due', urgent, title: sq(e.title), url: e.href ?? null, item: e.href ? null : { url: e.from?.url, id: e.from?.itemId, title: e.title }, why: `${dueText(d, now)} · ${sq(e.where)}`, at: endOf(d) };
      })
      .sort((a, b) => b.urgent - a.urgent || a.at - b.at);
  }

  // Pages you open around now on most days like today, not opened yet today
  #routine(now) {
    const since = dayStart(now) - ROUTINE_WEEKS * 7 * DAY;
    const sameKind = (t) => weekend(t) === weekend(now);
    const tod = (t) => t - dayStart(t);
    const days = new Set(); // days like today in the window (that you used the browser at all)
    const near = new Map(); // ident -> { url, title, days: Set, today }
    for (const v of this.q.visits.all(since, now)) {
      if (!sameKind(v.time)) continue;
      const day = dayStart(v.time);
      if (day < dayStart(now)) days.add(day);
      const g = near.get(v.ident) ?? { url: v.url, title: v.title, days: new Set(), today: false };
      if (day === dayStart(now)) g.today = true;
      else if (Math.abs(tod(v.time) - tod(now)) <= ROUTINE_WINDOW) g.days.add(day);
      if (v.title) g.title = v.title;
      near.set(v.ident, g);
    }
    if (!days.size) return [];
    // Only places the index knows (a page you use, not a one-off link)
    const places = new Map((this.index.entries ?? []).filter((e) => e.kind === 'place').map((e) => [e.ident, e]));
    const out = [];
    for (const [ident, g] of near) {
      const place = places.get(ident);
      if (!place || g.today || g.days.size < ROUTINE_MIN_DAYS || g.days.size / days.size < ROUTINE_SHARE) continue;
      const title = place.where ? `${place.where} (${place.title})` : place.title;
      out.push({ key: `place:${ident}`, kind: 'routine', urgent: false, title: sq(title), url: place.url, why: `you usually open it around ${timeText(now)} (${g.days.size} of the last ${days.size} ${weekend(now) ? 'weekend days' : 'weekdays'})`, share: g.days.size / days.size });
    }
    return out.sort((a, b) => b.share - a.share);
  }

  // It was shown: kept, and what happened to the one before it is "ignored" if nothing else
  shown(s, now = Date.now()) {
    if (this.showing) this.q.end.run('ignored', now, this.showing.id);
    const id = Number(this.q.add.run(s.key, s.kind, s.urgent ? 1 : 0, s.title, s.url ?? null, now).lastInsertRowid);
    this.showing = { id, key: s.key };
    this.log(`[suggest] ${s.urgent ? 'urgent' : 'quiet'}: "${s.title}" (${s.why})`);
    return id;
  }

  // You opened it, dismissed it, or let it go
  outcome(id, what, now = Date.now()) {
    this.q.end.run(what, now, id);
    if (this.showing?.id === id) this.showing = null;
    this.log(`[suggest] ${what}`);
  }
}

module.exports = { Suggest };
