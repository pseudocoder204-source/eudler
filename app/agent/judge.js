// Judge (step H): which candidates fit the request, the evidence behind every claim, and which ones
// can be set aside. What to do with the result (open, show choices, keep looking) is decide.js.
//
//   1. Code checks what it can on its own: a clue's words written on the thing or on the page
//      ("APUSH" in "H-APUSH (P2)"), and the time ("due tomorrow") against the dates G computed.
//   2. One model call per page answers, for each clue: does the page as a whole fit it, which TYPES of
//      thing are that kind, which things fit, and which things clearly don't (citing the part that
//      shows it). Numbers only: every quote in the evidence is page text, never the model's words.
//   3. Code turns that into a verdict for each candidate:
//        strong      – every clue they said is backed by something seen, nothing contradicts it
//        possible    – some clue is backed, nothing contradicts it
//        not enough  – nothing on the thing itself is backed
//        contradicts – something on it rules a clue out (cited). The only way a candidate is removed.
//   4. Comparisons set a candidate aside only with a specific, cited difference.
//
// "Seen" vs "assumed" support: a clue's words written on the page, the model judging a clue about
// what kind of thing it is against the page, or a fact a live page or your pick has backed up, are
// seen. A clue that names something (a course, a person, a title) matched only by meaning ("history"
// → "H-APUSH"), by another name, or by an assumed fact is assumed: it can make a candidate possible,
// never strong. Nothing here knows any site or any word list.
const chrono = require('chrono-node');
const { ask, untrusted } = require('./brain');
const { parseDate } = require('./dates');
const { normTerm, shows } = require('../context/facts');
const { CONTEXT_ROLES } = require('../context/resolver');
const { identityOf, normalizeUrl, carriesIds } = require('../memory');

const clip = (s, n) => (String(s ?? '').length > n ? `${String(s).slice(0, n - 1)}…` : String(s ?? ''));
const VERDICTS = ['strong', 'possible', 'not enough', 'contradicts'];
const TIMED = ['posted', 'due', 'modified', 'event', 'visited'];
const MAX_THINGS = 70; // things per model call (~2K tokens of page text)
const MAX_FITS = 8; // things the model may name as fitting one clue, best first, when one thing is wanted

// ── The clues to check ─────────────────────────────────────────────────────────────────────────────
// Only what the person said must be backed. Assumed clues are the model's guesses about the request:
// they may help decide where to look, never what fits. Time is checked by code (see timeTest).
function cluesOf(frame) {
  const out = [];
  for (const c of frame.clues ?? []) {
    if (c.source !== 'said' || c.role === 'time') continue;
    if (!normTerm(c.words || c.value)) continue;
    out.push({ words: c.words, value: c.value || c.words, role: c.role, names: CONTEXT_ROLES.has(c.role) });
  }
  // "Haven't finished" is a status written on the thing, not a date: the model judges it like a clue
  const t = frame.time ?? {};
  if (t.said && t.kind === 'unfinished') out.push({ words: t.words, value: t.words, role: 'status', names: false });
  return out;
}

// Other names the interpreter gave for a clue's words (always assumed)
const otherNamesFor = (clue, frame) =>
  (frame.otherNames ?? []).filter((o) => o.name && (shows(clue.words, o.for) || shows(o.for, clue.words) || shows(clue.value, o.for))).map((o) => o.name);
// Does this text show the clue's own words?
const showsClue = (text, clue) => shows(text, clue.words) || (!!clue.value && shows(text, clue.value));

// ── Time, by code ──────────────────────────────────────────────────────────────────────────────────
// "due tomorrow" → the whole of tomorrow; "posted last week" → that week; "latest" (no date in it)
// → an order: newest first (or soonest first for due dates and events).
function timeTest(time, now) {
  if (!time?.said || !TIMED.includes(time.kind)) return null;
  const ahead = time.kind === 'due' || time.kind === 'event';
  const base = { kind: time.kind, words: time.words };
  const [r] = chrono.parse(String(time.words ?? ''), now, { forwardDate: ahead });
  if (!r) return { ...base, order: ahead ? 'soonest' : 'newest' };
  const at = new Date(parseDate(r.text, ahead ? time.kind : 'posted', now).date ?? r.start.date());
  // How big a span the words name: a week or weekend when they say so, else the most precise part
  // the parser was sure of (a day, a month, a year)
  const unit = /\bweekends?\b/i.test(r.text) ? 'weekend' : /\bweeks?\b/i.test(r.text) ? 'week'
    : r.start.isCertain('day') || r.start.isCertain('weekday') ? 'day' : r.start.isCertain('month') ? 'month' : 'year';
  const from = startOf(at, unit);
  const to = r.end ? endOf(r.end.date(), 'day') : endOf(at, unit);
  return { ...base, from: from.toISOString(), to: to.toISOString(), unit };
}
function startOf(d, unit) {
  const x = new Date(d);
  x.setHours(0, 0, 0, 0);
  if (unit === 'week') x.setDate(x.getDate() - x.getDay());
  if (unit === 'month') x.setDate(1);
  if (unit === 'year') x.setMonth(0, 1);
  return x;
}
function endOf(d, unit) {
  const x = startOf(d, unit);
  if (unit === 'day') x.setDate(x.getDate() + 1);
  else if (unit === 'weekend') x.setDate(x.getDate() + 2);
  else if (unit === 'week') x.setDate(x.getDate() + 7);
  else if (unit === 'month') x.setMonth(x.getMonth() + 1);
  else x.setFullYear(x.getFullYear() + 1);
  return new Date(x - 1);
}
// The dates of a candidate that can answer a time question (an "unknown" date never can)
function datesFor(c, kind) {
  const dates = (c.dates ?? []).filter((d) => d.meaning === kind && d.date);
  // A visit can also be known from the app's own history, not just from the page
  if (kind === 'visited' && c.visited) dates.push({ phrase: 'opened before', meaning: 'visited', date: c.visited });
  return dates;
}
// A day-only date counts for its whole day
const lastMoment = (d) => (d.precision === 'day' ? endOf(new Date(d.date), 'day') : new Date(d.date));
function timeEvidence(c, tt, now) {
  const dates = datesFor(c, tt.kind);
  if (!dates.length) return {};
  if (tt.order) {
    // "what's due" means still to come; a deadline that has passed neither fits nor rules it out
    const ok = tt.order === 'soonest' ? dates.filter((d) => lastMoment(d) >= now) : dates;
    return ok.length ? { support: ok[0] } : {};
  }
  const from = new Date(tt.from);
  const to = new Date(tt.to);
  const inside = dates.find((d) => lastMoment(d) >= from && new Date(d.date) <= to);
  return inside ? { support: inside } : { against: dates[0] };
}

// ── The model's part: one call per page ────────────────────────────────────────────────────────────
const SYSTEM = `You check which things on one web page fit what a person asked for.

You get the request and its clues, numbered; the page; the TYPES of things on it; and the THINGS, each with its parts numbered (a part starting "in:" is the list or section the thing is in). Answer one entry per clue, in order:
- c = the clue's number.
- page = "fits" when the page itself shows the clue for everything on it: its title, or the course, class, folder, channel or account it belongs to, is what the clue names. "against" when the page clearly belongs to a different one of the same sort (another course, another person) than the clue names. "unclear" otherwise, and always for a clue about what kind of thing they want or its status.
- types (only for a clue about what kind of thing they want) = for each TYPE by name, is a thing of that type the kind of thing they asked for? "yes" when it is (the same kind under another name, or what people usually mean by their word), "maybe" when only some of them would be and you'd need its own words to tell (then put those in fits), "no" when it is a different kind of thing. (Asked for a "reading": an article is "yes"; asked for a "book review": an article is "maybe"; a video is "no".)
- fits = the THINGS whose own parts show the clue, best first, when the page and the types don't already cover them. [] when none do.
- against = the THINGS whose own parts clearly show something that rules the clue out, each as [thing, part]: the part that shows it. A title in different words from the request is never a reason on its own: people don't remember titles exactly. [] when none.
Judge only from what is written. When unsure, leave a thing out of both lists.

Example.
REQUEST "find the vocab quiz for spanish"
CLUES: (1) "vocab" (subject) (2) "quiz" (kind) (3) "spanish" (subject)
PAGE "Spanish 2 (Per 3) - Lakeside Learning" · a course's work · in "Spanish 2 (Per 3)"
TYPES: quiz ×3, article ×1, worksheet ×1
THINGS:
[1] quiz: (1) Unit 4 vocabulario quiz (2) Due Apr 9 (3) in: Unit 4
[2] quiz: (1) Preterite verbs check (2) Due Apr 2 (3) in: Unit 3
[3] article: (1) Markets of Oaxaca (2) in: Unit 4
[4] worksheet: (1) Vocab practice 4B (2) Graded (3) in: Unit 4
[5] quiz: (1) Animals vocab quiz (2) Course: French 1 (3) in: Shared
{"clues":[{"c":1,"page":"unclear","fits":[1,4,5],"against":[]},{"c":2,"page":"unclear","types":{"quiz":"yes","article":"no","worksheet":"maybe"},"fits":[],"against":[]},{"c":3,"page":"fits","fits":[],"against":[[5,2]]}]}`;

const num = (n) => ({ enum: [...Array(n).keys()].map((i) => i + 1) });
// A clue about what kind of thing they want gets one forced answer per TYPE (a list to fill in
// was left empty); other clues have no types field at all
const isKind = (clue) => clue.role === 'kind';
function schemaFor(clues, nThings, typeNames, maxFits) {
  const typeAnswer = { enum: ['yes', 'maybe', 'no'] };
  const entry = (clue, k) => {
    const props = {
      c: { const: k },
      page: { enum: ['fits', 'against', 'unclear'] },
      ...(isKind(clue) ? { types: { type: 'object', properties: Object.fromEntries(typeNames.map((t) => [t, typeAnswer])), required: typeNames } } : {}),
      fits: { type: 'array', items: num(nThings), maxItems: Math.min(nThings, maxFits) },
      against: { type: 'array', items: { type: 'array', prefixItems: [num(nThings), { type: 'integer' }], minItems: 2, maxItems: 2 }, maxItems: nThings },
    };
    return { type: 'object', properties: props, required: Object.keys(props) };
  };
  return {
    type: 'object',
    properties: { clues: { type: 'array', prefixItems: clues.map((c, k) => entry(c, k + 1)), minItems: clues.length, maxItems: clues.length } },
    required: ['clues'],
  };
}

// The parts the model sees for a thing: its own parts, then the list it's in
const shownParts = (c) => [...(c.parts?.length ? c.parts : [c.title]), ...(c.section ? [`in: ${c.section}`] : [])];

function pagePrompt(frame, clues, page, things, types) {
  const ids = new Map(things.map((c, i) => [c.id, i + 1]));
  const lines = things.map((c, i) => {
    const owner = c.partOf && ids.get(c.partOf) ? ` ↳ attached to [${ids.get(c.partOf)}]` : '';
    // The title in full (up to 100), the rest shorter: reading the prompt is most of a call's time
    return `[${i + 1}] ${c.type}: ${shownParts(c).map((p, k) => `(${k + 1}) ${clip(p, p === c.title ? 100 : 60)}`).join(' ')}${owner}`;
  });
  const clueText = clues.map((c, k) => `(${k + 1}) "${c.words || c.value}"${c.value && normTerm(c.value) !== normTerm(c.words) ? ` meaning "${c.value}"` : ''} (${c.role})`).join(' ');
  const where = `PAGE "${clip(page.title, 140)}"${page.kind ? ` · ${page.kind}` : ''}${page.container ? ` · in "${page.container}"` : ''}`;
  return `REQUEST "${String(frame.request ?? '').replace(/"/g, "'")}"\nCLUES: ${clueText}\n${untrusted('web page', `${where}\nTYPES: ${types.map(([t, n]) => `${t} ×${n}`).join(', ')}\nTHINGS:\n${lines.join('\n')}`)}`;
}

const answers = new Map(); // request|page|things -> answer (a revisit within a task costs nothing)
async function askPage(frame, clues, page, things, { signal }) {
  const counts = new Map();
  for (const c of things) counts.set(c.type, (counts.get(c.type) ?? 0) + 1);
  const types = [...counts.entries()];
  const key = `${frame.request}|${page.url}|${things.map((c) => c.id).join(',')}`;
  if (answers.has(key)) return { ...answers.get(key), types, cached: true };
  const raw = await ask({
    label: 'judge',
    system: SYSTEM,
    user: pagePrompt(frame, clues, page, things, types),
    // Asked to open one thing, the best few are enough (and a long list says little); a list request
    // may need them all
    schema: schemaFor(clues, things.length, types.map(([t]) => t), frame.action === 'open' ? MAX_FITS : things.length),
    maxTokens: Math.min(1500, 60 + clues.length * (30 + 3 * things.length)),
    signal,
  });
  const out = { clues: raw.clues };
  answers.set(key, out);
  return { ...out, types };
}

// ── Evidence for one page ──────────────────────────────────────────────────────────────────────────
// Where a page sits, compared with a fact's page: the same page, or a page whose path carries the
// fact page's own long ID (a class's classwork page and the class's stream share the class's ID)
function samePlace(factUrl, url) {
  if (!factUrl || !url) return false;
  if (normalizeUrl(factUrl) === normalizeUrl(url)) return true;
  const id = identityOf(factUrl, null);
  if (!id?.startsWith('id:')) return false;
  return carriesIds(url, id);
}

// support / against entries: { clue, level: 'item' | 'page', from, quote, status: 'seen' | 'assumed' }
async function judgePage(frame, place, { now, known = [], signal } = {}) {
  const clues = cluesOf(frame);
  const tt = timeTest(frame.time, now);
  const page = place.page ?? {};
  const notes = [];
  // The page itself is a candidate when it is a list (a class, a folder, an inbox): "open APUSH"
  // wants the class, not one of its assignments. A page showing one thing already has it as a
  // candidate.
  const items = (place.candidates ?? []).slice(0, MAX_THINGS);
  if ((place.candidates ?? []).length > MAX_THINGS) notes.push(`only the first ${MAX_THINGS} things on ${page.url} were judged`);
  const pageCand = page.about
    ? null
    : { id: `page:${page.url}`, isPlace: true, type: page.kind || 'page', title: page.container || page.title, parts: [page.title], href: page.url, identity: identityOf(page.url, normalizeUrl(page.url)), dates: [], attachments: [], from: { url: page.url } };
  const pageText = [page.title, page.container].filter(Boolean);

  // Things whose dates already rule them out on the time said (code, from the page's dates) are
  // contradicted whatever the model says: only the rest are asked about
  const asked = tt ? items.filter((c) => { const t = timeEvidence(c, tt, now); return !(t.against && !t.support); }) : items;
  if (asked.length < items.length) notes.push(`${items.length - asked.length} thing(s) ruled out by their dates before asking`);

  let model = null;
  let calls = 0;
  if (clues.length && asked.length) {
    try {
      model = await askPage(frame, clues, page, asked, { signal });
      if (!model.cached) calls++;
    } catch (err) {
      if (signal?.aborted) throw err;
      calls++;
      notes.push(`the judge question failed on ${page.url} (${err.message.slice(0, 120)}): code checks only`);
    }
  }

  const out = [];
  for (const c of [...items, ...(pageCand ? [pageCand] : [])]) {
    const support = [];
    const against = [];
    const parts = shownParts(c);
    const titleAt = parts.findIndex((p) => p === c.title);
    clues.forEach((clue, k) => {
      const a = model?.clues?.find((x) => x.c === k + 1) ?? model?.clues?.[k];
      const add = (level, from, quote, status) => support.push({ clue: k, level, from, quote, status });
      // 1. Its words written on the thing, or on the page
      const at = c.isPlace ? -1 : parts.findIndex((p) => showsClue(p, clue));
      if (at >= 0) add('item', 'words', parts[at], 'seen');
      if (c.isPlace && pageText.some((t) => showsClue(t, clue))) add('item', 'words', pageText.find((t) => showsClue(t, clue)), 'seen');
      else if (!c.isPlace && pageText.some((t) => showsClue(t, clue))) add('page', 'words', pageText.find((t) => showsClue(t, clue)), 'seen');
      // 2. Another name for its words, written there (assumed: the other name is a guess)
      for (const name of otherNamesFor(clue, frame)) {
        const own = c.isPlace ? null : parts.find((p) => shows(p, name));
        const onPage = pageText.find((t) => shows(t, name));
        if (own) add('item', 'other name', own, 'assumed');
        else if (onPage) add(c.isPlace ? 'item' : 'page', 'other name', onPage, 'assumed');
      }
      // 3. Facts about your words: this page is (or belongs to) the page the fact points at
      if (clue.names) {
        for (const f of known) {
          if (!(shows(clue.value, f.term) || shows(clue.words, f.term) || normTerm(f.term) === normTerm(clue.value))) continue;
          if (!samePlace(f.url, page.url)) continue;
          add(c.isPlace ? 'item' : 'page', 'fact', f.title || f.term, f.status === 'assumed' ? 'assumed' : 'seen');
        }
      }
      // 4. The model's judgment. A clue that names something, matched by meaning only, is assumed; so
      //    is "this one is that kind" from words that don't say so (its type already answered that)
      const judged = clue.names ? 'assumed' : 'seen';
      // (a page as a whole says where things are, never what kind each one is)
      if (a?.page === 'fits' && pageText.length && !isKind(clue)) add(c.isPlace ? 'item' : 'page', 'page', page.container || page.title, judged);
      if (a?.page === 'against' && pageText.length && !isKind(clue)) against.push({ clue: k, level: c.isPlace ? 'item' : 'page', from: 'page', quote: page.container || page.title });
      if (!c.isPlace && a && asked.includes(c)) {
        const n = asked.indexOf(c) + 1;
        // Its type is that kind ("yes"), or a different kind ("no": cited, the type G read from the page)
        const typeSays = a.types?.[c.type];
        if (typeSays === 'yes') add('item', 'type', c.type, 'seen');
        if (typeSays === 'no') against.push({ clue: k, level: 'item', from: 'type', quote: c.type });
        const fitAt = (a.fits ?? []).indexOf(n);
        if (fitAt >= 0) support.push({ clue: k, level: 'item', from: 'judged', quote: c.title, status: isKind(clue) ? 'assumed' : judged, fitAt });
        for (const [m, p] of a.against ?? []) {
          if (m !== n) continue;
          // Must point at a real part, and never only at the title (a title in other words is no reason)
          if (!Number.isInteger(p) || p < 1 || p > parts.length) notes.push(`${c.id}: against clue ${k + 1} cites part ${p}, which doesn't exist: ignored`);
          else if (p - 1 === titleAt) notes.push(`${c.id}: against clue ${k + 1} cites only its title: not a reason`);
          else against.push({ clue: k, level: 'item', from: 'part', quote: parts[p - 1] });
        }
      }
    });
    // Time
    if (tt && !c.isPlace) {
      const t = timeEvidence(c, tt, now);
      if (t.support) support.push({ clue: 'time', level: 'item', from: 'date', quote: t.support.phrase, date: t.support.date, status: 'seen' });
      if (t.against) against.push({ clue: 'time', level: 'item', from: 'date', quote: t.against.phrase, date: t.against.date });
    }
    out.push(verdictOf(c, clues, tt, support, against, isKind));
  }
  return { candidates: out, calls, notes, clues, time: tt };
}

// ── Verdicts ───────────────────────────────────────────────────────────────────────────────────────
function verdictOf(c, clues, tt, support, against, isKind) {
  const keys = [...clues.keys(), ...(tt ? ['time'] : [])];
  const best = (k, level) => {
    const s = support.filter((x) => x.clue === k && (!level || x.level === level));
    return s.some((x) => x.status === 'seen') ? 'seen' : s.length ? 'assumed' : null;
  };
  // A contradiction on the thing stands unless the thing's own words show the clue; one from the
  // page as a whole stands unless the thing itself shows it
  const standing = against.filter((x) => best(x.clue, 'item') !== 'seen');
  const backed = keys.filter((k) => best(k));
  const onThing = keys.filter((k) => best(k, 'item'));
  let verdict;
  if (standing.length) verdict = 'contradicts';
  else if (!keys.length) verdict = 'not enough';
  // Something about the thing itself must be backed: being on the right page says where to look,
  // not which thing (except for the page itself, when it is what they asked for)
  else if (!c.isPlace && !onThing.length) verdict = 'not enough';
  // Being the kind of thing they asked for is not enough when they said more: every message in an
  // inbox is an email, which says nothing about "from my teacher about the lab"
  else if (others(keys, clues, isKind).length && !others(keys, clues, isKind).some((k) => best(k))) verdict = 'not enough';
  else if (keys.every((k) => best(k) === 'seen')) verdict = 'strong';
  else verdict = backed.length ? 'possible' : 'not enough';
  return {
    ...c,
    verdict,
    support,
    against: standing,
    backed: backed.length,
    onThing: onThing.length,
    // How high the model put it among the things fitting a clue (0 = first), for ordering options
    fitAt: Math.min(99, ...support.filter((s) => s.fitAt != null).map((s) => s.fitAt)),
    seen: keys.filter((k) => best(k) === 'seen').length,
    assumedOnly: keys.filter((k) => best(k) === 'assumed'),
    reason: reasonOf(c, support),
  };
}

const others = (keys, clues, isKind) => keys.filter((k) => k === 'time' || !isKind(clues[k]));

// A one-line reason for a faint card: what backs it, in the page's own words
function reasonOf(c, support) {
  const seen = [];
  for (const s of support) {
    const q = s.from === 'type' ? s.quote : s.from === 'date' ? s.quote : s.quote && s.quote !== c.title ? `"${clip(s.quote, 40)}"` : null;
    if (q && !seen.includes(q)) seen.push(q);
  }
  return [c.type, ...seen].slice(0, 4).join(' · ');
}

// ── Comparisons ────────────────────────────────────────────────────────────────────────────────────
const rank = (v) => VERDICTS.indexOf(v);
const quoteFor = (c, k) => c.support.find((s) => s.clue === k && s.status === 'seen')?.quote;
const clueName = (clues, k) => (k === 'time' ? 'the time' : `"${clues[k].words || clues[k].value}"`);

const READINGS_SYSTEM = `You get the ways a person might be choosing one thing among several. For each, say which date it chooses by: "posted" (newest posted, sent, shared or added), "due" (next deadline), "modified" (last edited), "visited" (last opened or watched), "event" (next happening), "unfinished" (not done or handed in yet), "todo" (every one still to do: not handed in and its deadline not passed), "other" (anything else).
Example: ["the most recently uploaded one","the one with the closest deadline","one they have not handed in","the ones still due"] → {"kinds":["posted","due","unfinished","todo"]}`;
const readingsCache = new Map();
async function readingKinds(readings, { signal }) {
  const key = JSON.stringify(readings);
  if (readingsCache.has(key)) return { kinds: readingsCache.get(key), calls: 0 };
  const kinds = ['posted', 'due', 'modified', 'visited', 'event', 'unfinished', 'todo', 'other'];
  const r = await ask({
    label: 'judge (readings)',
    system: READINGS_SYSTEM,
    user: untrusted('request readings', JSON.stringify(readings)),
    schema: { type: 'object', properties: { kinds: { type: 'array', items: { enum: kinds }, minItems: readings.length, maxItems: readings.length } }, required: ['kinds'] },
    maxTokens: 20 + 8 * readings.length,
    signal,
  });
  readingsCache.set(key, r.kinds);
  return { kinds: r.kinds, calls: 1 };
}
// The winner of one way of choosing, among some candidates: newest first, or soonest still to come
function orderWinner(cands, kind, now) {
  const ahead = kind === 'due' || kind === 'event';
  const scored = [];
  for (const c of cands) {
    const ds = datesFor(c, kind).filter((d) => !ahead || lastMoment(d) >= now);
    if (!ds.length) continue;
    const d = ds.sort((a, b) => (ahead ? new Date(a.date) - new Date(b.date) : new Date(b.date) - new Date(a.date)))[0];
    scored.push({ c, d, t: new Date(d.date).getTime() });
  }
  if (!scored.length) return null;
  scored.sort((a, b) => (ahead ? a.t - b.t : b.t - a.t));
  // A tie on the date (same day when only the day is known) picks nobody
  const same = (a, b) => (a.d.precision === 'day' || b.d.precision === 'day' ? startOf(new Date(a.t), 'day').getTime() === startOf(new Date(b.t), 'day').getTime() : a.t === b.t);
  if (scored[1] && same(scored[0], scored[1])) return null;
  return scored[0];
}

// Everything with a date of this kind, first in that order first (newest, or soonest still to come)
function rankBy(cands, kind, now) {
  const ahead = kind === 'due' || kind === 'event';
  return cands
    .map((c) => ({ c, ds: datesFor(c, kind).filter((d) => !ahead || lastMoment(d) >= now).map((d) => new Date(d.date).getTime()) }))
    .filter((x) => x.ds.length)
    .map((x) => ({ id: x.c.id, t: ahead ? Math.min(...x.ds) : Math.max(...x.ds) }))
    .sort((a, b) => (ahead ? a.t - b.t : b.t - a.t))
    .map((x) => x.id);
}

// "Still to do": which of these are shown as already done. One call over the few left; each answer
// must cite a part of that thing, or it doesn't count.
const DONE_SYSTEM = `Some things a person was given to do are listed. Say which ones are shown as already done: handed in, turned in, submitted, completed, finished or graded. For each, the thing's number and the number of the part that shows it. Judge only from what is written; a thing with nothing written about it is not done. None → [].`;
async function doneOnes(cands, { signal }) {
  const lines = cands.map((c, i) => `[${i + 1}] ${c.type}: ${shownParts(c).map((p, k) => `(${k + 1}) ${clip(p, 80)}`).join(' ')}`);
  const r = await ask({
    label: 'judge (done)',
    system: DONE_SYSTEM,
    user: untrusted('web page', `THINGS:\n${lines.join('\n')}`),
    schema: {
      type: 'object',
      properties: { done: { type: 'array', items: { type: 'object', properties: { thing: { type: 'integer' }, part: { type: 'integer' } }, required: ['thing', 'part'] } } },
      required: ['done'],
    },
    maxTokens: 20 + 12 * cands.length,
    signal,
  });
  const out = [];
  for (const d of r.done ?? []) {
    const c = cands[d.thing - 1];
    const part = c && shownParts(c)[d.part - 1];
    if (part) out.push({ c, part });
  }
  return out;
}

const COMPARE_SYSTEM = `Several things fit every clue of a person's request. Say whether one of them fits the request clearly better than all the others, and point at the difference: the clue it is about, and the part of the winning thing that shows it. Judge only from what is written. When none is clearly better, winner = 0, clue = 0, part = 0.`;
async function compare(frame, clues, cands, { signal }) {
  const lines = cands.map((c, i) => `[${i + 1}] ${c.type}: ${shownParts(c).map((p, k) => `(${k + 1}) ${clip(p, 100)}`).join(' ')}`);
  const clueText = clues.map((c, k) => `(${k + 1}) "${c.words || c.value}" (${c.role})`).join(' ');
  const r = await ask({
    label: 'judge (compare)',
    system: COMPARE_SYSTEM,
    user: `REQUEST "${String(frame.request ?? '').replace(/"/g, "'")}"\nCLUES: ${clueText}\n${untrusted('web page', `THINGS:\n${lines.join('\n')}`)}`,
    schema: {
      type: 'object',
      properties: { winner: { enum: [...Array(cands.length + 1).keys()] }, clue: { enum: [...Array(clues.length + 1).keys()] }, part: { type: 'integer' } },
      required: ['winner', 'clue', 'part'],
    },
    maxTokens: 40,
    signal,
  });
  const w = cands[r.winner - 1];
  if (!w || !r.clue) return { winner: null };
  const parts = shownParts(w);
  const cited = parts[r.part - 1];
  // The difference must be real: the cited part exists, and no other candidate has that same text
  if (!cited) return { winner: null, note: `compare cited part ${r.part} of "${w.title}", which doesn't exist` };
  if (cands.some((c) => c !== w && shownParts(c).some((p) => normTerm(p) === normTerm(cited)))) return { winner: null, note: `compare cited "${clip(cited, 60)}", which the others have too` };
  return { winner: w, why: `${clueName(clues, r.clue - 1)}: "${clip(cited, 60)}"` };
}

// Merge what different pages said about the same thing (same identity): a contradiction anywhere
// stands; otherwise the best-backed version is kept, remembering where else it was seen
function mergeJudged(lists) {
  const out = [];
  const byKey = new Map();
  for (const c of lists.flat()) {
    const key = c.identity || c.id;
    const same = byKey.get(key);
    if (!same) {
      byKey.set(key, out.length);
      out.push({ ...c, seenIn: [c.from?.url].filter(Boolean) });
      continue;
    }
    const kept = out[same];
    const better = (rank(c.verdict) === 3) !== (rank(kept.verdict) === 3) ? rank(c.verdict) === 3 : rank(c.verdict) < rank(kept.verdict) || (c.verdict === kept.verdict && c.seen > kept.seen);
    const seenIn = [...kept.seenIn, c.from?.url].filter(Boolean);
    out[same] = better ? { ...c, seenIn } : { ...kept, seenIn };
  }
  return out;
}

// frame: the intent frame (E) with .request. places: [{ page, candidates }] from understand() (G).
// known: facts from the resolver (F), flattened: [{ term, status, url, title }].
// Returns { candidates (with verdict, support, against, reason), remaining (ids not set aside),
//           dropped: [{ id, by, why }], readings, readingsAgree, time, clues, calls, notes, ms }
async function judge(frame, places, { now = new Date(), known = [], signal } = {}) {
  const t0 = Date.now();
  const notes = [];
  let calls = 0;
  const lists = [];
  let clues = cluesOf(frame);
  let time = null;
  for (const place of places) {
    const r = await judgePage(frame, place, { now, known, signal });
    lists.push(r.candidates);
    calls += r.calls;
    notes.push(...r.notes);
    clues = r.clues;
    time = r.time;
  }
  const all = mergeJudged(lists);
  const dropped = [];
  const remaining = new Set(all.filter((c) => c.verdict === 'strong' || c.verdict === 'possible').map((c) => c.id));
  const drop = (c, by, why) => {
    if (!remaining.has(c.id)) return;
    remaining.delete(c.id);
    dropped.push({ id: c.id, title: c.title, by: by?.id ?? null, why });
  };
  const alive = () => all.filter((c) => remaining.has(c.id));
  const strong = () => alive().filter((c) => c.verdict === 'strong');

  // 1. A strong candidate sets aside one that isn't, when a clue is seen on the strong one and nothing
  //    at all backs it on the other (the difference is cited: the strong one's words for that clue).
  //    A clue backed only by an assumption is not missing: it may still be true.
  const keys = [...clues.keys(), ...(time ? ['time'] : [])];
  //    What still counts on the other one: something seen, a fact, or another name for the words,
  //    but not support it only shares with the strong one through being on the same page, and not
  //    the model's guess by meaning against words actually written on the strong one.
  const backs = (b, k, a) =>
    b.support.some(
      (s) =>
        s.clue === k &&
        (s.status === 'seen' || s.from === 'fact' || s.from === 'other name') &&
        !(s.level === 'page' && a.support.some((t) => t.clue === k && t.level === 'page' && t.quote === s.quote)),
    );
  for (const b of alive().filter((c) => c.verdict !== 'strong')) {
    for (const a of strong()) {
      const k = keys.find((x) => quoteFor(a, x) && !backs(b, x, a));
      if (k == null) continue;
      drop(b, a, `${clueName(clues, k)} is shown on "${clip(a.title, 50)}" ("${clip(quoteFor(a, k), 50)}"), not on this one`);
      break;
    }
  }

  // 2. A time they said that is an order ("the latest", "what's due next"): the first in that order
  if (time?.order && strong().length > 1) {
    const w = orderWinner(strong(), time.kind, now);
    if (w) for (const c of strong()) if (c !== w.c) drop(c, w.c, `"${w.d.phrase}" on "${clip(w.c.title, 50)}" comes first (${time.words || time.kind})`);
  }

  // 3. No time said, several fit equally: the ways the request could be read (newest posted, next
  //    due...). If every reading picks the same one, the others are set aside, each reading cited.
  //    Each reading also ranks everything still in the running, to order the faint options.
  let readings = [];
  let readingsAgree = null;
  let todo = null;
  if (!time && alive().length && (frame.readings ?? []).length) {
    try {
      const r = await readingKinds(frame.readings, { signal });
      calls += r.calls;
      // 3a. "The ones still due": a reading that asks for a group, not one thing. Code sets aside what
      //     is past its deadline; the model says which of the rest are shown as done (citing the part).
      //     What's left is shown as the options; the other readings only order them.
      const t = r.kinds.indexOf('todo');
      if (t >= 0) {
        todo = { text: frame.readings[t], before: alive().length };
        // "Due" means a deadline still ahead: past ones and ones that show none go (an old post with
        // no deadline isn't due). Pages that show no deadline at all can't tell: then nothing here is
        // known to be due, and the finder keeps looking rather than saying nothing is (todo.undated).
        todo.undated = !all.some((c) => datesFor(c, 'due').length);
        for (const c of alive()) {
          const due = datesFor(c, 'due');
          if (!due.length) drop(c, null, `${todo.text}: it shows no deadline`);
          else if (due.every((d) => lastMoment(d) < now)) drop(c, null, `${todo.text}: its deadline has passed ("${clip(due[0].phrase, 40)}")`);
        }
        if (alive().length) {
          const done = await doneOnes(alive(), { signal });
          calls++;
          for (const d of done) drop(d.c, null, `${todo.text}: shown as done ("${clip(d.part, 40)}")`);
        }
        todo.left = alive().length;
      }
      const tied = strong().length > 1;
      readings = frame.readings.map((text, i) => {
        if (r.kinds[i] === 'todo') return { text, kind: 'todo', winner: null, phrase: null, ranking: [] };
        const kind = r.kinds[i];
        const w = tied && TIMED.includes(kind) ? orderWinner(strong(), kind, now) : null;
        return { text, kind, winner: w?.c.id ?? null, phrase: w?.d.phrase ?? null, ranking: TIMED.includes(kind) ? rankBy(alive(), kind, now) : [] };
      });
      const ids = new Set(readings.filter((x) => x.kind !== 'todo').map((x) => x.winner));
      if (todo) readingsAgree = false;
      else if (tied) readingsAgree = !ids.has(null) && ids.size === 1;
      if (readingsAgree) {
        const w = all.find((c) => c.id === readings[0].winner);
        const why = readings.map((x) => `${x.text}: "${x.phrase}"`).join('; ');
        for (const c of strong()) if (c !== w) drop(c, w, `every reading picks "${clip(w.title, 50)}" (${why})`);
      }
    } catch (err) {
      if (signal?.aborted) throw err;
      readingsAgree = false;
      notes.push(`readings question failed (${err.message.slice(0, 100)})`);
    }
  }

  // 4. A request that says nothing about what kind of thing it wants, whose words name a page itself
  //    ("open APUSH" on the APUSH class page): the page is what they named, the things on it only
  //    carry its name
  if (strong().length > 1 && !clues.some(isKind) && !time) {
    const place = strong().find((c) => c.isPlace && clues.every((cl, k) => c.support.some((s) => s.clue === k && s.status === 'seen' && s.from === 'words')));
    if (place) for (const c of strong()) if (c !== place) drop(c, place, `the request names the page itself ("${clip(place.title, 50)}"), not something on it`);
  }

  // 5. Still a few that fit equally and nothing else to tell them apart: compare them head to head
  //    (only when the request has one sensible meaning; otherwise the person chooses)
  if (strong().length > 1 && strong().length <= 6 && readingsAgree === null && clues.length) {
    try {
      const r = await compare(frame, clues, strong(), { signal });
      calls++;
      if (r.note) notes.push(r.note);
      if (r.winner) for (const c of strong()) if (c !== r.winner) drop(c, r.winner, `"${clip(r.winner.title, 50)}" fits better: ${r.why}`);
    } catch (err) {
      if (signal?.aborted) throw err;
      notes.push(`compare question failed (${err.message.slice(0, 100)})`);
    }
  }

  // A time they said also orders what's left ("what's due this week": soonest first)
  const timeRanking = time ? rankBy(alive(), time.kind, now) : [];
  return { candidates: all, remaining, dropped, readings, readingsAgree, todo, time, timeRanking, clues, calls, notes, ms: Date.now() - t0 };
}

const clearCache = () => {
  answers.clear();
  readingsCache.clear();
};

module.exports = { judge, judgePage, doneOnes, timeTest, timeEvidence, cluesOf, orderWinner, clearCache, VERDICTS };
