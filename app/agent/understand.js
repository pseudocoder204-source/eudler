// Page understanding: turns the items D found on a page into candidates, meaning things a person might
// open, each with a type, a title, dates and attachments, and says what the page itself is.
//
// The model never copies page text. Code splits each item into numbered parts and marks the parts
// that contain a date. The model answers with numbers only: which part is the title, what each date
// part means, which item an attachment belongs to. So every title and date phrase is page text by
// construction, answers stay short (the model writes ~40 tokens/s), and dates are computed by code
// (dates.js), never written by the model.
//
// Works the same on every site: nothing here knows any site's layout or words.
const { ask, untrusted } = require('./brain');
const { parseDate, hasDate, dateWords, MEANINGS } = require('./dates');

const SEP = ' · '; // how D joins the separate text parts of an item
const MAX_PART = 160;
const SAMPLE_FROM = 6; // a list of this many items built alike is sampled (see understand())
const CHUNK_CHARS = 9000; // item text per model call (~3K tokens), leaves room for the answer in 8K

// The answer's shape is built for each call, one row per item, in order, so the model can't skip
// an item or a field (Ollama enforces the shape while it writes; without it the model stops early
// and leaves fields out). Each row may only use that item's own part numbers, and has exactly one
// meaning per date part: the model only decides the meanings.
// Entries are kept short: the model writes every character one token at a time, even ones the
// shape forces. The item number is a fixed field and dates are a plain list of meanings, one per date
// part in order. (Bare arrays without field names were shorter still, but the model lost track of
// which number was the title.)
//   a thing:   {"i":k,"type":..,"kind":..,"title":..,"dates":[..],"of":..}
//   a control: {"i":k,"type":"control"}
const MEANS = { enum: [...MEANINGS, 'not a date'] };
const upTo = (n) => ({ enum: [...Array(n + 1).keys()] }); // 0 = none
function entrySchema(k, e, count) {
  const dates = e.dateParts.size;
  const thing = {
    type: 'object',
    properties: {
      i: { const: k },
      type: { type: 'string' },
      kind: upTo(e.parts.length),
      title: upTo(e.parts.length),
      dates: { type: 'array', items: MEANS, minItems: dates, maxItems: dates },
      of: upTo(count),
    },
    required: ['i', 'type', 'kind', 'title', 'dates', 'of'],
  };
  const control = { type: 'object', properties: { i: { const: k }, type: { const: 'control' } }, required: ['i', 'type'] };
  return { anyOf: [thing, control] };
}
// The rest of a list whose samples were all things (not controls): a short row
// [i, type, title part, [date meanings]], ~10 tokens instead of ~30. (With one number per row the
// model doesn't mix up which number is the title, as it did with longer rows.)
function lightSchema(asked) {
  const row = ([k, e]) => ({
    type: 'array',
    prefixItems: [{ const: k }, { type: 'string' }, upTo(e.parts.length), { type: 'array', items: MEANS, minItems: e.dateParts.size, maxItems: e.dateParts.size }],
    minItems: 4,
    maxItems: 4,
  });
  return { type: 'object', properties: { items: { type: 'array', prefixItems: asked.map(row), minItems: asked.length, maxItems: asked.length } }, required: ['items'] };
}
// asked: [[number shown, entry]] in order; count: how many items the list shows
function schemaFor(asked, count) {
  return {
    type: 'object',
    properties: { items: { type: 'array', prefixItems: asked.map(([k, e]) => entrySchema(k, e, count)), minItems: asked.length, maxItems: asked.length } },
    required: ['items'],
  };
}
const SCHEMA = { type: 'object', properties: { items: { type: 'array' } }, required: ['items'] };

const SYSTEM = `You read the items found on one web page and say what each one is.

Each item is shown as [number] followed by its parts: (1) text (2) text ... A part marked "date" contains a date or time.

items: one entry for every item, in order, from the first to the last.
A page control is {"i":number,"type":"control"}: navigation tabs, menus, buttons, filters, sorting, settings, account and sign-in links, "show more", ads.
Anything else is a thing a person might open, read, watch or work on (a document, file, assignment, reading, message, video, event, class, course, folder, post, search result, product):
- i = the item's number.
- type = the general kind of thing it is, one or two lowercase words, singular: the word you'd use for every item of that kind on any site (video, document, assignment, email...). It is the form the thing takes, not what it says: every message in an inbox is "email" whatever it is about. Never its status (done, late, new, unread), its topic, its title or who it is from.
- kind = the number of the part that says what kind of thing it is, when one does: a label like "Video", "Assignment", "PDF", also with words around it ("Finished Quiz"). Never a part that is a status, a date, a person or a title. 0 when no part says so.
- title = the number of the part that is its name, title or subject: not its kind, date, author, a count, a separator, or the start of its text shown as a preview. 0 when the item has one part.
- dates = what each part marked "date" means, in order, one word each: "posted" (posted, sent, shared, created, added), "due" (a deadline), "modified" (edited or updated), "visited" (when the user last opened, viewed or watched it), "event" (when something happens: a meeting, a test, a class), "unknown" (a date whose meaning the item doesn't make clear), "not a date" (only looks like a date, or is a date mentioned inside a title or text). Judge only from the words shown. A date with no word next to it on a message or a file is when it was sent or last changed ("posted" or "modified"), never "due". [] when the item has no date parts.
- of = when the item is attached to, or part of, another item in the list (a file attached to an assignment, an attachment of a message), that item's number. 0 otherwise.

An item followed by "(+N more like it)" stands for N more items built the same way: describe it once.


Example.
PAGE "Week 3 reading — Intro to Botany — Oakfield Library"
LIST "Week 3" (main):
  [1] (1) Article (2) Leaf structure and photosynthesis (3 date) Added Mar 4
  [2] (1) Lab report: seed germination (2 date) Due Mar 12 (3) 2 files
  [3] (1) Attached (2) Germination data sheet (3) Spreadsheet
  [4] Show more
  [5] (1) Field trip to the greenhouse (2 date) Thursday 10 AM
  [6] (1) Finished Quiz (2) Chapter 2 check-in (3) Not graded yet
{"items":[{"i":1,"type":"article","kind":1,"title":2,"dates":["posted"],"of":0},{"i":2,"type":"lab report","kind":0,"title":1,"dates":["due"],"of":0},{"i":3,"type":"spreadsheet","kind":3,"title":2,"dates":[],"of":2},{"i":4,"type":"control"},{"i":5,"type":"event","kind":0,"title":1,"dates":["event"],"of":0},{"i":6,"type":"quiz","kind":1,"title":2,"dates":[],"of":0}]}`;

// What the page itself is, asked separately: a small question on its own is answered far more
// reliably than one tacked onto the end of a long list of items.
const PAGE_SCHEMA = {
  type: 'object',
  properties: { kind: { type: 'string' }, about: { type: 'string' }, container: { type: 'string' } },
  required: ['kind', 'about', 'container'],
};
const PAGE_SYSTEM = `You say what one web page is, from its title, its headings and the things found on it.

kind = what this page is, in a few words.
about = when the page shows one thing (one assignment, one document, one message, one video), that thing's title copied from the page; "" when it shows a list.
container = the name of the course, class, folder, project, channel or account the page belongs to, copied exactly from the title or headings: just the name, without the words around it that describe the page or name the site (a heading can hold the site's name and the container together: keep just the container); "" if there is none. On a page that shows one thing, the container is where that thing belongs, never the thing itself: look for it in the headings.

Examples.
PAGE "Grades for Intro to Botany (Sec 2) - Oakfield Portal"
HEADINGS: # Oakfield Portal Intro to Botany (Sec 2) | ## Quarter 1 | ## Quarter 2
THINGS: 12 (grade 12): "Lab 1: leaves", "Lab 2: roots", "Midterm"
{"kind":"grades of one course","about":"","container":"Intro to Botany (Sec 2)"}
PAGE "Seed germination lab - Oakfield Portal"
HEADINGS: # Oakfield Portal Intro to Botany (Sec 2) | # Seed germination lab | ## Comments
THINGS: 3 (lab report 1, spreadsheet 1, photo 1): "Seed germination lab", "Germination data", "Sprout photos"
{"kind":"one lab assignment","about":"Seed germination lab","container":"Intro to Botany (Sec 2)"}`;

async function askPage(obs, candidates, { signal }) {
  const types = {};
  for (const c of candidates) types[c.type] = (types[c.type] ?? 0) + 1;
  const summary = Object.entries(types).sort((a, b) => b[1] - a[1]).map(([t, n]) => `${t} ${n}`).join(', ');
  const titles = candidates.slice(0, 5).map((c) => `"${clip(c.title, 80)}"`).join(', ');
  const user = `${untrusted('web page', `${pageHeader(obs)}\nTHINGS: ${candidates.length}${summary ? ` (${summary})` : ''}${titles ? `: ${titles}` : ''}`)}`;
  return ask({ label: 'understand page', system: PAGE_SYSTEM, user, schema: PAGE_SCHEMA, maxTokens: 120, signal });
}

// A type that is another type on the same page with words in front ("completed assignment" next to
// "assignment") is that type
function mergeTypes(candidates) {
  const types = new Set(candidates.map((c) => c.type));
  for (const c of candidates) {
    const words = c.type.split(' ');
    for (let k = 1; k < words.length; k++) {
      const tail = words.slice(k).join(' ');
      if (types.has(tail)) {
        c.type = tail;
        break;
      }
    }
  }
}

const norm = (s) => ` ${String(s ?? '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()} `;
const clip = (s, n) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const hostOf = (url) => {
  try {
    return new URL(url).hostname;
  } catch {
    return '';
  }
};

// An item's separate text parts, in page order, without repeats
function partsOf(item) {
  const parts = [];
  const seen = new Set();
  for (const p of [...String(item.title ?? '').split(SEP), ...String(item.text ?? '').split(SEP)]) {
    const t = p.trim();
    // A part with no words ("-", "7", "·") can't be a title or say anything about the item: left out,
    // unless it is a date ("12/05/2026")
    if (!t || seen.has(norm(t)) || (!/\p{L}/u.test(t) && !hasDate(t))) continue;
    seen.add(norm(t));
    parts.push(clip(t, MAX_PART));
  }
  return parts;
}

// What a model answer about an item depends on: same parts and link means same answer
const signature = (item, parts) => JSON.stringify([parts, item.href ?? '', item.attachments?.map((a) => a.name) ?? []]);

// Answers are kept by part position ({ thing, type, titlePart, means: {part: meaning}, of }), so one
// answer fits every item built the same way.
//   byItem:    answers we've had, by item signature: revisiting a page asks only about what's new
//   byPattern: answers by site + item pattern: a new entry in a known list needs no model call
const byItem = new Map();
const byPattern = new Map();
const CACHE_MAX = 5000;
function remember(map, key, value) {
  if (map.size >= CACHE_MAX) map.delete(map.keys().next().value);
  map.set(key, value);
}

let identityOf = null; // loaded on first use: memory.js needs Electron's Node (node:sqlite)
function identity(href) {
  if (!href) return null;
  if (!identityOf) {
    const m = require('../memory');
    identityOf = (u) => m.identityOf(u, m.normalizeUrl(u));
  }
  try {
    return identityOf(href);
  } catch {
    return href;
  }
}

// A list repeats a template: "Assignment · <title> · Due <date>". An item's pattern keeps the words
// that repeat at the same position across the page's items, and the words next to each date, and
// blanks out the rest. Items with the same pattern get the same answer, so the model is asked about
// one of them. Items with no repeated words or dates have no pattern and are asked about one by one.
function patterns(entries, groups, now) {
  // A position holds template words when, among items with the same number of parts, it has only a
  // few different texts ("Assignment", "Material" across 50 items), not one per item (senders,
  // titles). Only such a word, repeated, is kept in the pattern.
  const cols = new Map(); // `${length}|${position}` -> { n, texts: Map(text -> count) }
  for (const e of entries) {
    e.parts.forEach((p, k) => {
      if (e.dateParts.has(k + 1)) return;
      const key = `${e.parts.length}|${k}`;
      if (!cols.has(key)) cols.set(key, { n: 0, texts: new Map() });
      const c = cols.get(key);
      c.n++;
      c.texts.set(norm(p), (c.texts.get(norm(p)) ?? 0) + 1);
    });
  }
  const fixed = (e, k, p) => {
    const c = cols.get(`${e.parts.length}|${k}`);
    return !!c && c.texts.get(norm(p)) >= 2 && c.texts.size <= Math.max(1, c.n / 3);
  };
  for (const e of entries) {
    if (e.parts.length < 2) continue;
    let anchors = 0;
    const segs = e.parts.map((p, k) => {
      if (e.dateParts.has(k + 1)) {
        anchors++;
        return `D:${norm(p.replace(dateWords(p, now) ?? '', ' ')).trim()}`;
      }
      if (fixed(e, k, p)) {
        anchors++;
        return `L:${norm(p).trim()}`;
      }
      return 'T';
    });
    if (anchors) e.pattern = `${groups.get(e.item.group)?.landmark ?? ''}|${segs.join('|')}`;
  }
}

function itemLine(n, parts, dateParts) {
  if (parts.length === 1 && !dateParts.has(1)) return `[${n}] ${parts[0]}`;
  return `[${n}] ${parts.map((p, k) => `(${k + 1}${dateParts.has(k + 1) ? ' date' : ''}) ${p}`).join(' ')}`;
}

function pageHeader(obs) {
  const heads = (obs.headings ?? []).slice(0, 12).map((h) => `${'#'.repeat(h.level ?? 1)} ${h.text}`).join(' | ');
  return `PAGE "${obs.page?.title ?? ''}" — ${obs.page?.url ?? ''}${heads ? `\nHEADINGS: ${heads}` : ''}`;
}

// Splits the questions into model calls, keeping each group's items together (an attachment sits
// next to its owner), at most CHUNK_CHARS of item text per call.
function plan(asked, groups) {
  const byGroup = new Map();
  for (const e of asked) {
    const g = e.item.group ?? '';
    if (!byGroup.has(g)) byGroup.set(g, []);
    byGroup.get(g).push(e);
  }
  const chunks = [];
  let cur = [];
  let size = 0;
  for (const [g, list] of byGroup) {
    const len = list.reduce((s, e) => s + e.parts.join(' ').length + 12, 0);
    if (cur.length && size + len > CHUNK_CHARS) {
      chunks.push(cur);
      cur = [];
      size = 0;
    }
    cur.push({ group: groups.get(g), entries: list });
    size += len;
  }
  if (cur.length) chunks.push(cur);
  return chunks;
}

// only: the items still to describe (a second round shows the whole list again, so an attachment
// still sits next to its owner, and asks only about these)
// light: true for items in lists whose samples were all things: asked for a short row
async function askChunk(obs, chunk, { signal, alike, only, light }) {
  const numbered = [];
  const lines = [];
  for (const { group, entries } of chunk) {
    lines.push(`LIST${group?.label ? ` "${group.label}"` : ''}${group?.landmark ? ` (${group.landmark})` : ''}:`);
    for (const e of entries) {
      numbered.push(e);
      let line = `  ${itemLine(numbered.length, e.parts, e.dateParts)}`;
      if (e.item.attachments?.length) line += ` | attached: ${e.item.attachments.map((a) => `"${a.name}"`).join(', ')}`;
      const more = alike.get(e) ?? 0;
      if (more) line += `   (+${more} more like it)`;
      lines.push(line);
    }
  }
  const wanted = only ? numbered.map((e, k) => (only.has(e) ? k + 1 : 0)).filter(Boolean) : null;
  if (light) {
    const ks = wanted ?? numbered.map((_, k) => k + 1);
    const user = `${untrusted('web page', `${pageHeader(obs)}\n${lines.join('\n')}`)}\n\nEvery item${wanted ? ` asked about (${wanted.join(', ')})` : ''} gets only a short row [i, type, title, dates]: i = its number, type = the general kind of thing it is ("control" for a page control), title = the number of its title part, dates = the meaning of each part marked "date", in order. Example: [7,"recipe",2,["posted"]]`;
    const raw = await ask({
      label: 'understand (titles)',
      system: SYSTEM,
      user,
      schema: lightSchema(ks.map((k) => [k, numbered[k - 1]])),
      maxTokens: Math.min(3000, 100 + ks.length * 18),
      signal,
    });
    // As full answers
    raw.items = (raw.items ?? []).map((r) => ({ i: r?.[0], type: r?.[1], kind: 0, title: r?.[2], dates: r?.[3], of: 0 }));
    return { raw, numbered, wanted };
  }
  const task = wanted
    ? `Items ${wanted.join(', ')} were not described yet. Describe only those ${wanted.length} (other items are shown only for context).`
    : `There are ${numbered.length} items: describe every one, from 1 to ${numbered.length}.`;
  const user = `${untrusted('web page', `${pageHeader(obs)}\n${lines.join('\n')}`)}\n\n${task}`;
  const fix = (v) => {
    const errs = [];
    for (const t of v.items ?? []) if (!numbered[t?.i - 1]) errs.push(`there is no item ${t?.i}`);
    return errs;
  };
  const raw = await ask({
    label: 'understand',
    system: SYSTEM,
    user,
    schema: schemaFor((wanted ?? numbered.map((_, k) => k + 1)).map((k) => [k, numbered[k - 1]]), numbered.length),
    maxTokens: Math.min(4000, 150 + (wanted ?? numbered).length * 35),
    fix,
    signal,
  });
  return { raw, numbered, wanted };
}

// A part that names a kind of thing is a few plain words ("Assignment", "Google Docs"), never a size,
// a count, an address or a link
const KIND_WORDS = /^\p{L}[\p{L}' &-]{0,38}$/u;

// Applies the rules the model must not get wrong. Returns an answer for every item asked about.
function enforce(raw, numbered, notes, only) {
  const out = new Map(); // entry -> answer
  const list = Array.isArray(raw.items) ? raw.items : [];
  // Entries are matched by their number; one with a missing or repeated number takes the next item
  // still unanswered, in order (the model writes them in order).
  const pending = numbered.filter((e) => !only || only.has(e));
  for (const row of list) {
    const t = fromRow(row);
    let e = numbered[t?.i - 1];
    if (!e || out.has(e) || (only && !only.has(e))) e = pending.find((x) => !out.has(x));
    if (!e) continue;
    if (String(t.type ?? '').trim().toLowerCase() === 'control') {
      out.set(e, { thing: false });
      continue;
    }
    const ok = (n) => Number.isInteger(n) && n >= 1 && n <= e.parts.length;
    const titlePart = ok(t.title) ? t.title : null;
    if (t.title != null && !titlePart && e.parts.length > 1) notes.push(`item ${e.item.id}: title part ${t.title} doesn't exist, used its first part`);
    const said = String(t.type ?? '').toLowerCase().trim().split(/\s+/).slice(0, 3).join(' ');
    // The page's own label for the kind ("Completed Assignment", "Google Slides") is used only when
    // the model's type agrees with it (shares a word). A status, date, title or name the model
    // pointed at by mistake doesn't, so it is never taken as the kind.
    const label = ok(t.kind) && t.kind !== titlePart && !e.dateParts.has(t.kind) && KIND_WORDS.test(e.parts[t.kind - 1]) ? e.parts[t.kind - 1] : null;
    const agrees = label && said && sharesWord(label, said);
    if (label && !agrees) notes.push(`item ${e.item.id}: kind part "${label}" doesn't fit type "${said}", ignored`);
    // The k-th meaning is for the k-th date part
    const means = {};
    const dateParts = [...e.dateParts].sort((a, b) => a - b);
    (Array.isArray(t.dates) ? t.dates : []).forEach((m, k) => {
      if (k < dateParts.length && (MEANINGS.includes(m) || m === 'not a date')) means[dateParts[k]] = m;
    });
    // The model's own general word when the page's label contains it ("Completed Assignment" →
    // assignment); the page's label otherwise ("Google Docs")
    const type = (agrees && !norm(label).includes(norm(said)) ? label.toLowerCase().trim() : said) || 'unknown';
    const of = t.of && t.of !== t.i ? numbered[t.of - 1] ?? null : null;
    out.set(e, { thing: true, type, typeFrom: agrees ? 'page' : 'model', titlePart, means, of });
  }
  const missing = pending.filter((e) => !out.has(e));
  return { out, missing };
}

// A compact row as named fields
function fromRow(row) {
  if (!Array.isArray(row)) return row ?? null;
  const [i, type, kind, title, dates, of] = row;
  return { i, type, kind, title, dates, of };
}

// Two texts share a word, allowing a plural ("files" / "file")
function sharesWord(a, b) {
  const stem = (w) => w.replace(/(es|s)$/, '');
  const wa = new Set(norm(a).trim().split(' ').filter((w) => w.length >= 3).map(stem));
  return norm(b).trim().split(' ').some((w) => w.length >= 3 && wa.has(stem(w)));
}

// What an answer says about one item: its title and dates are that item's own page text. Every date
// part gets a meaning; one the model didn't explain is "unknown", which can't be used to judge time.
function apply(e, a, now) {
  const dates = [];
  for (const p of [...e.dateParts].sort((x, y) => x - y)) {
    if (p === a.titlePart) continue; // the title isn't the item's date ("Supa Update December 2026")
    const m = a.means?.[p] ?? 'unknown';
    if (m !== 'not a date') dates.push(parseDate(e.parts[p - 1], m, now));
  }
  return { title: (a.titlePart && e.parts[a.titlePart - 1]) || e.parts[0] || '', dates };
}

// A page title is made of segments ("Classwork for X (P6) - Site"). If the model copied only the start
// of a name, extend it to the end of the segment it sits in. Never makes up text: the result is
// always a piece of the title or a heading.
const SEGMENT_END = /\s[-–—|·:]\s|$/;
function wholeName(name, texts) {
  const n = String(name ?? '').trim();
  if (!n) return '';
  for (const t of texts) {
    const at = String(t ?? '').toLowerCase().indexOf(n.toLowerCase());
    if (at < 0) continue;
    const rest = t.slice(at);
    const end = rest.slice(n.length).search(SEGMENT_END);
    return rest.slice(0, n.length + end).trim();
  }
  return n;
}

// obs: an observation from observePage with items (D). Returns
// { page: {url, title, kind, container}, candidates: [...], skipped, notes, calls, reused, ms }
// scope "content" (default) describes the page's content and leaves out lists the page itself marks
// as navigation (its menus and sidebars, which are places to go, not things); "all" describes every
// item. If nothing is left outside navigation, everything is described.
async function understand(obs, { now = new Date(), signal, scope = 'content' } = {}) {
  const t0 = Date.now();
  const notes = [];
  const host = hostOf(obs.page?.url);
  const groups = new Map((obs.items?.groups ?? []).map((g) => [g.id, g]));
  const all = obs.items?.list ?? [];
  const inContent = all.filter((i) => groups.get(i.group)?.landmark !== 'navigation');
  const list = scope === 'all' || !inContent.length ? all : inContent;
  const entries = list.map((item) => {
    const parts = partsOf(item);
    const dateParts = new Set(parts.map((p, k) => (hasDate(p, now) ? k + 1 : 0)).filter(Boolean));
    return { item, parts, dateParts, sig: signature(item, parts), pattern: null };
  });
  patterns(entries, groups, now);

  // Where each answer comes from: seen before, the same pattern seen before, or ask the model
  const answers = new Map();
  const asked = [];
  const followers = new Map(); // representative -> items with its pattern
  const rep = new Map(); // pattern -> representative asked this time
  let reused = 0;
  for (const e of entries) {
    const known = byItem.get(e.sig);
    if (known) {
      answers.set(e, known);
      continue;
    }
    const pat = e.pattern && `${host}|${e.pattern}`;
    if (pat && byPattern.has(pat)) {
      answers.set(e, { ...byPattern.get(pat), of: null });
      reused++;
      continue;
    }
    if (pat && rep.has(pat)) {
      followers.get(rep.get(pat)).push(e);
      continue;
    }
    if (pat) rep.set(pat, e);
    followers.set(e, []);
    asked.push(e);
  }

  let page = null;
  let calls = 0;
  let sampled = 0;
  const alike = new Map([...followers].map(([e, f]) => [e, f.length]));
  // A small model can stop before the last item: whatever it left out is asked about once more,
  // with the same list shown for context
  const settle = (out) => {
    for (const [e, a] of out) {
      answers.set(e, a);
      if (e.pattern) remember(byPattern, `${host}|${e.pattern}`, { ...a, of: undefined });
      // Items built like this one get its answer; one in the same list also gets its owner
      for (const f of followers.get(e) ?? []) {
        answers.set(f, { ...a, of: a.of && f.item.group === e.item.group ? a.of : null });
        reused++;
      }
    }
  };
  const never = [];
  const askAll = async (list, light = null) => {
  for (const chunk of plan(list, groups)) {
    let only = null;
    for (let round = 0; round < 2; round++) {
      let r;
      try {
        r = await askChunk(obs, chunk, { signal, alike, only, light });
      } catch (err) {
        if (signal?.aborted) throw err;
        calls++;
        notes.push(`a model call failed (${err.message.slice(0, 120)})`);
        break;
      }
      calls++;
      const { out, missing } = enforce(r.raw, r.numbered, notes, only);
      settle(out);
      only = missing.length ? new Set(missing) : null;
      if (!only) break;
    }
    for (const g of chunk) for (const e of g.entries) if (!answers.has(e)) never.push(e);
  }
  };

  // A long list is sampled: three of its items (first, middle, last) are asked about in full first.
  // If all three are controls, so is the rest. Otherwise, unless a sample is attached to another
  // item, the rest are asked for a short row (type, title part, date meanings): what the full answer
  // adds, a kind label and an owner, the samples showed the list doesn't need.
  const lists = new Map();
  for (const e of asked) {
    const g = e.item.group ?? '';
    if (!lists.has(g)) lists.set(g, []);
    lists.get(g).push(e);
  }
  const held = [];
  const first = new Set(asked);
  for (const list of lists.values()) {
    if (list.length < SAMPLE_FROM) continue;
    const samples = [...new Set([0, Math.floor(list.length / 2), list.length - 1].map((k) => list[k]))];
    const rest = list.filter((e) => !samples.includes(e));
    for (const e of rest) first.delete(e);
    held.push({ samples, rest });
  }
  await askAll(asked.filter((e) => first.has(e)));
  const full = [];
  const light = new Map();
  for (const { samples, rest } of held) {
    const said = samples.map((e) => answers.get(e));
    if (said.every((a) => a && !a.thing)) {
      settle(new Map(rest.map((e) => [e, { thing: false }])));
      sampled += rest.length;
    } else if (said.every((a) => a && !a.of)) {
      for (const e of rest) light.set(e, true);
    } else full.push(...rest);
  }
  if (light.size) {
    sampled += light.size;
    await askAll([...light.keys()], light);
  }
  if (full.length) {
    notes.push(`${full.length} item(s) in lists whose samples differed: asked in full`);
    await askAll(full);
  }

  // Keep every answer by item, with the owner by signature (entries don't outlive this call)
  for (const [e, a] of answers) remember(byItem, e.sig, { ...a, of: a.of?.sig ?? a.of ?? null });
  const bySig = new Map(entries.map((e) => [e.sig, e]));
  const ownerOf = (a) => (typeof a?.of === 'string' ? bySig.get(a.of) : a?.of) ?? null;

  const candidates = [];
  const byEntry = new Map();
  for (const e of entries) {
    const a = answers.get(e);
    if (!a?.thing) continue;
    const g = groups.get(e.item.group);
    const { title, dates } = apply(e, a, now);
    // A thing has a name: a count or a mark alone ("0" next to a "Next week" heading) is not one
    if (!/\p{L}/u.test(title) && title.trim().length < 3) continue;
    const c = {
      id: e.item.id,
      type: a.type,
      // "page": the item's own words say it's this kind of thing; "guess": the model's word for it
      typeSeen: a.typeFrom === 'page' || e.parts.some((p) => norm(p).includes(norm(a.type)) || norm(p).includes(norm(a.type.replace(/s$/, '')))) ? 'page' : 'guess',
      title,
      parts: e.parts,
      section: g?.label ?? null,
      dates,
      href: e.item.href ?? null,
      identity: identity(e.item.href),
      click: e.item.click ?? null,
      attachments: (e.item.attachments ?? []).map((x) => ({ name: x.name, href: x.href, identity: identity(x.href), ref: x.id })),
      partOf: null,
      inView: e.item.inView,
      from: { url: obs.page?.url ?? '', itemId: e.item.id, method: e.item.method },
    };
    byEntry.set(e, c);
    candidates.push(c);
  }
  // Link attachments to their owner, both ways
  for (const [e, c] of byEntry) {
    const owner = byEntry.get(ownerOf(answers.get(e)));
    if (!owner || owner === c) continue;
    c.partOf = owner.id;
    owner.attachments.push({ name: c.title, href: c.href, identity: c.identity, itemId: c.id, type: c.type });
  }

  // A list labeled with the title of another thing on this page (a block of attachments under an
  // assignment, the files of a message) belongs to that thing, when the model didn't say otherwise
  const byTitle = new Map();
  for (const c of candidates) if (norm(c.title).trim()) byTitle.set(norm(c.title), byTitle.has(norm(c.title)) ? null : c);
  for (const c of candidates) {
    if (c.partOf || !c.section) continue;
    const owner = byTitle.get(norm(c.section));
    // (not something of the same type: two videos in a row are neighbours, not parts of each other,
    // and a list label can come from the previous entry's heading)
    if (!owner || owner === c || owner.section === c.section || owner.type === c.type) continue;
    c.partOf = owner.id;
    owner.attachments.push({ name: c.title, href: c.href, identity: c.identity, itemId: c.id, type: c.type });
  }

  mergeTypes(candidates);

  // What the page is (one small call; kept with the item answers, so a revisit costs nothing)
  const pageKey = `page|${obs.page?.url ?? ''}|${obs.page?.title ?? ''}|${candidates.length}`;
  page = byItem.get(pageKey) ?? null;
  if (!page) {
    try {
      page = await askPage(obs, candidates, { signal });
      calls++;
      remember(byItem, pageKey, page);
    } catch (err) {
      if (signal?.aborted) throw err;
      calls++;
      notes.push(`the page question failed (${err.message.slice(0, 120)})`);
    }
  }

  // The container must be words that are really in the page title or headings
  const pageText = norm([obs.page?.title, ...(obs.headings ?? []).map((h) => h.text)].join(' | '));
  const container = wholeName(page?.container, [obs.page?.title, ...(obs.headings ?? []).map((h) => h.text)]);
  // ...and can't be the one thing the page shows
  const containerSeen = !!norm(container).trim() && pageText.includes(norm(container)) && norm(container) !== norm(page?.about);
  if (container && norm(container) === norm(page?.about)) notes.push(`container "${container}" is the page's own subject: dropped`);
  if (container && !containerSeen) notes.push(`container "${container}" isn't in the page title or headings: dropped`);

  return {
    page: {
      url: obs.page?.url ?? '',
      title: obs.page?.title ?? '',
      kind: page?.kind ?? '',
      about: page?.about && pageText.includes(norm(page.about)) ? page.about : '',
      container: containerSeen ? container : '',
    },
    candidates,
    skipped: entries.length - candidates.length,
    notes,
    calls,
    reused,
    sampled,
    ms: Date.now() - t0,
  };
}

// Candidates from different pages that are the same thing (same long ID in their link, or the same
// link when there's no ID) become one, remembering every place it was seen. Similar titles alone
// never merge anything.
function mergeCandidates(lists) {
  const merged = [];
  const byIdentity = new Map();
  for (const c of lists.flat()) {
    const key = c.identity;
    const same = key && byIdentity.get(key);
    if (!same) {
      const copy = { ...c, seenIn: [c.from], dates: [...c.dates], attachments: [...c.attachments] };
      merged.push(copy);
      if (key) byIdentity.set(key, copy);
      continue;
    }
    same.seenIn.push(c.from);
    for (const d of c.dates) if (!same.dates.some((x) => x.phrase === d.phrase && x.meaning === d.meaning)) same.dates.push(d);
    for (const a of c.attachments) if (!same.attachments.some((x) => (x.identity && x.identity === a.identity) || x.name === a.name)) same.attachments.push(a);
  }
  return merged;
}

const clearCache = () => {
  byItem.clear();
  byPattern.clear();
};

module.exports = { understand, mergeCandidates, partsOf, enforce, apply, clearCache, SCHEMA, identity, pageHeader, wholeName, mergeTypes };
