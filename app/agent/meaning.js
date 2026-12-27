// G, page understanding: what the things D extracted mean. D (browser/fields.js) has already found
// each item's name, labels, dates and other text from the DOM; the model only interprets.
//
// 1. One call per page (skipped when everything is cached): what the page is, and what each
//    distinct label on it means, read in the page's context: a kind label ("Google Docs",
//    "Assignment") gives a type, a date label ("Due", "Date opened by me") a date meaning,
//    "Sponsored" marks an ad. Cached per site and label, never by the bare word alone.
// 2. Items those labels fully settle (kind, every date's meaning, a sure name) need no model.
// 3. The rest go in one batched call. Each item gets its own compact answer: thing / control / ad,
//    its type, what each date means (or that it isn't a date), and which part is its name when D
//    couldn't tell. No item's answer is copied to another.
// 4. Items whose answer doesn't hold up are asked again on their own (never the whole page).
// Long lists can be answered visible items first (visibleFirst): the rest come back as `pending`.
const crypto = require('crypto');
const { ask, untrusted } = require('./brain');
const { parseDate } = require('./dates');
const { identity, pageHeader, wholeName, mergeTypes } = require('./understand');

const MEANS = ['posted', 'due', 'modified', 'visited', 'event', 'unknown', 'not a date'];
const LABEL_IS = ['kind', 'status', 'ad', 'other'];
const LETTERS = 'abcdefghij';

const sq = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();
const clip = (s, n) => (sq(s).length > n ? `${sq(s).slice(0, n - 1)}…` : sq(s));
const norm = (s) => ` ${String(s ?? '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()} `;
const hostOf = (url) => {
  try {
    return new URL(url).hostname;
  } catch {
    return '';
  }
};

// A cache in memory that, once useStore() is called, is also kept in Memory's SQLite file, so a
// restart costs nothing. Every stored key is a fingerprint (hash) of G's version plus everything the
// entry depends on: an item's key is all the item says, so an item whose text or dates change
// ("Due Friday" → "Due Monday") gets a new key and is read again; label meanings are kept per site
// and label. G's version is a hash of its own questions, so any change to them starts afresh.
let store = null;
class Cache extends Map {
  constructor(kind) {
    super();
    this.kind = kind;
  }
  #id(k) {
    return crypto.createHash('sha1').update(`${G_VERSION}|${this.kind}|${k}`).digest('base64url');
  }
  get(k) {
    if (super.has(k) || !store) return super.get(k);
    const row = store.get.get(this.#id(k));
    if (!row) return undefined;
    const v = JSON.parse(row.value);
    super.set(k, v);
    return v;
  }
  has(k) {
    return this.get(k) !== undefined;
  }
  set(k, v) {
    super.set(k, v);
    store?.set.run(this.#id(k), JSON.stringify(v), Date.now());
    return this;
  }
}
// label -> { is, type } and date label -> meaning, per site
const labelCache = new Cache('label');
const dateLabelCache = new Cache('date label');
// item answers, by site + everything the item says (a revisit costs nothing)
const itemCache = new Cache('item');
// Forgets what's in memory (benchmarks measure fresh reads); the stored copy is untouched
const clearCache = () => {
  labelCache.clear();
  dateLabelCache.clear();
  itemCache.clear();
};
// Keep the caches in Memory (memory.db): call once at start
function useStore(memory) {
  memory.db.exec('CREATE TABLE IF NOT EXISTS g_cache (key TEXT PRIMARY KEY, value TEXT NOT NULL, time INTEGER NOT NULL)');
  store = {
    get: memory.db.prepare('SELECT value FROM g_cache WHERE key = ?'),
    set: memory.db.prepare('INSERT OR REPLACE INTO g_cache (key, value, time) VALUES (?, ?, ?)'),
  };
  clearCache();
}

// ---------- 1. the page and its labels ----------
const PAGE_SYSTEM = `You read one web page: what it is, and what the short labels on its items mean.

kind = what this page is, in a few words.
about = when the page shows one thing (one assignment, one document, one message), that thing's title copied from the page; "" when it shows a list.
container = the one course, class, folder, project, channel or account the page belongs to (at most 8 words), copied exactly from the title or headings: just the name, without the words around it that describe the page ("Grades for", "Classwork for") or name the site; "" if none or if the page lists many of them. On a page that shows one thing, the container is where that thing belongs, never the thing itself.

labels: sites often put their own name for an item's type next to it. For each label (keyed by its exact text): if it names what sort of thing the items carrying it are, that sort as a short lowercase noun; a sort with a state word added ("Archived Report", "Returned Handout") is still that sort ("report", "handout"). "ad" if it says the item is an advertisement, sponsored or promoted. "" only if it names no sort at all (a bare state like shared or starred, a count, a duration).
dateLabels: for each date label (keyed by its exact text), what a date carrying it means: posted (sent, shared, uploaded, created, published), due, modified (edited), visited (opened by you), event (when something happens), unknown.

Example (a made-up page):
PAGE "Lab work - Oakfield Portal"
LABELS:
"Lab Report" (e.g. on "Seed germination")
"Graded Lab Report" (e.g. on "Leaf structures")
"Handout" (e.g. on "Safety rules")
"Promoted" (e.g. on "Microscopes on sale")
"Starred" (e.g. on "Seed germination")
DATE LABELS:
"Due" (e.g. "Due Mar 4")
"Last edited" (e.g. "Last edited Feb 2")
{"labels":{"Lab Report":"lab report","Graded Lab Report":"lab report","Handout":"handout","Promoted":"ad","Starred":""},"dateLabels":{"Due":"due","Last edited":"modified"},"kind":"lab work of one course","about":"","container":""}
Another (made-up):
PAGE "Grades for Intro to Botany (Sec 2) - Oakfield Portal"
HEADINGS: # Oakfield Portal Intro to Botany (Sec 2) | ## Quarter 1
{"labels":{},"dateLabels":{},"kind":"grades of one course","about":"","container":"Intro to Botany (Sec 2)"}`;

async function askLabels(obs, labels, dateLabels, examples, { signal }) {
  const lines = [pageHeader(obs)];
  if (labels.length) lines.push(`LABELS:\n${labels.map((l) => `"${l}"${examples.get(l) ? ` (e.g. on "${clip(examples.get(l), 60)}")` : ''}`).join('\n')}`);
  if (dateLabels.length) lines.push(`DATE LABELS:\n${dateLabels.map((l) => `"${l}"${examples.get(`d|${l}`) ? ` (e.g. "${clip(examples.get(`d|${l}`), 40)}")` : ''}`).join('\n')}`);
  const schema = {
    type: 'object',
    properties: {
      labels: { type: 'object', properties: Object.fromEntries(labels.map((l) => [l, { type: 'string' }])), required: labels },
      dateLabels: { type: 'object', properties: Object.fromEntries(dateLabels.map((l) => [l, { enum: MEANS.slice(0, 6) }])), required: dateLabels },
      kind: { type: 'string' },
      about: { type: 'string' },
      container: { type: 'string' },
    },
    required: ['labels', 'dateLabels', 'kind', 'about', 'container'],
  };
  const shape = '{"labels":{"<label>":"<noun>" or "ad" or "",…},"dateLabels":{"<date label>":"due",…},"kind":"…","about":"…","container":"…"}';
  return ask({ label: 'meaning: page and labels', system: `${PAGE_SYSTEM}\n\nShape: ${shape}`, user: untrusted('web page', lines.join('\n')), schema, maxTokens: 80 + 20 * labels.length + 20 * dateLabels.length, signal });
}

// ---------- 3. items ----------
const ITEM_SYSTEM = `You say what each numbered item on a web page is. The items were read from the page's structure: each shows its name, labels, other short text, dates and a preview. Judge every item on its own words.

Answer one row per item, in order: [is, type, dates, title], leaving out dates when the item has none and title unless the item asks for one
  is: "t" = a thing a person may want to find or open (a document, file, message, assignment, video, post, event, or a place holding such things: a class, course, folder, channel, project). A link that opens one of these is a thing, even in a list of links; "c" = part of the site's own controls (tabs, filters, menus, section headers, buttons, settings, account, storage or footer links); "a" = an advertisement or sponsored item
  type: the general kind of thing in one or two lowercase words, as people would call it; never its topic, title or details ("" for c)
  dates: the meaning of each numbered date of the item, in order, joined by commas ("due" or "posted,due"): posted (sent, shared, uploaded, created, published), due (when it must be done; on a to-do or task list a date with no label is usually this), modified (edited), visited (opened by you), event (when something happens), unknown, or "not a date" when that text isn't a date at all (part of a name, say). A date marked (future) is still to come: never posted, modified or visited
  title: for items showing lettered parts "(a) … (b) …", the letter of the part that is the item's title, or "" if it has no title (a post or message with no subject)

Example (a made-up page):
PAGE "Messages - Riverton Mail"
LIST:
[1] "Your order has shipped" · other: "Parcel Co" · dates: (1) "9:02 AM" · preview: "Track your package with the link below"
[2] "Re: field trip forms" · other: "Ms. Ortiz" · dates: (1) "Mar 2"
[3] "Compose"
[4] (a) "Ana Ruiz" (b) "Reminder that the lab is closed Friday." — title? · labels: "Post by Ana Ruiz" · dates: (1) "Created Feb 27" [Created]
[5] "Spring sale: 40% off everything" · labels: "Promoted" · other: "Shop now"
[6] "Intro to Botany (Sec 2)" · other: "Mr. Lee"
[7] "Settings"
{"items":[["t","email","posted"],["t","email","posted"],["c",""],["t","post","posted",""],["a",""],["t","class"],["c",""]]}
Every message is "email" whatever it is about; the type never repeats the subject.`;

// A date the parser places ahead of now is marked: what is still to come can't have been posted,
// edited or opened
const ahead = (d, now) => {
  const t = parseDate(d.machine || d.text, 'unknown', now).date;
  return t && new Date(t) - now > 3600e3;
};

function itemLine(n, e, now) {
  const f = e.x.fields;
  const bits = [];
  if (e.x.unresolved.includes('name')) bits.push(`${(e.x.nameOptions ?? []).slice(0, LETTERS.length).map((o, k) => `(${LETTERS[k]}) "${clip(o, 70)}"`).join(' ')} — title?`);
  else bits.push(`"${clip(f.name, 100)}"`);
  if (f.label.length) bits.push(`labels: ${f.label.map((l) => `"${clip(l, 40)}"`).join(', ')}`);
  const other = f.other.filter((o) => !e.x.unresolved.includes('name') || !(e.x.nameOptions ?? []).includes(o.text));
  if (other.length) bits.push(`other: ${other.slice(0, 6).map((o) => `"${clip(o.text, 40)}"`).join(', ')}`);
  if (e.x.dates.length) bits.push(`dates: ${e.x.dates.map((d, k) => `(${k + 1}) "${clip(d.text, 40)}"${d.label && !d.text.includes(d.label) ? ` [${clip(d.label, 30)}]` : ''}${ahead(d, now) ? ' (future)' : ''}`).join(' ')}`);
  if (f.preview && !e.x.unresolved.includes('name')) bits.push(`preview: "${clip(f.preview, 90)}"`);
  return `[${n}] ${bits.join(' · ')}`;
}

// The meanings of an item's dates as one value: "posted", or "due,posted" for two dates (a flat
// value keeps the answer short: nested lists get spread over lines, which costs output time)
// Each date's allowed meanings: one the parser places ahead of now is a date, and can't be posted,
// modified or visited
const allowed = (d, now) => (ahead(d, now) ? ['due', 'event', 'unknown'] : MEANS);
const COMBOS_MAX = 400;
const combos = (lists) => lists.reduce((acc, ms) => acc.flatMap((c) => ms.map((m) => (c ? `${c},${m}` : m))), ['']);
const splitDates = (v, k) => (k ? String(v ?? '').split(',') : []);

function itemSchema(batch, now) {
  return {
    type: 'object',
    properties: {
      items: {
        type: 'array',
        minItems: batch.length,
        maxItems: batch.length,
        prefixItems: batch.map((e) => {
          const titled = e.x.unresolved.includes('name');
          const cells = [{ enum: ['t', 'c', 'a'] }, { type: 'string' }];
          // Every combination is listed only while there are few: 7 meanings per date multiply out (a
          // mail row with ten date-like bits ran the helper out of memory). Past that, a string, which
          // valid() checks like any answer.
          const per = e.x.dates.map((d) => allowed(d, now));
          if (per.length) cells.push(per.reduce((n, ms) => n * ms.length, 1) <= COMBOS_MAX ? { enum: combos(per) } : { type: 'string' });
          if (titled) cells.push({ enum: ['', ...LETTERS.slice(0, Math.min(LETTERS.length, e.x.nameOptions?.length ?? 0))] });
          return { type: 'array', minItems: cells.length, maxItems: cells.length, prefixItems: cells };
        }),
      },
    },
    required: ['items'],
  };
}

// An answer holds up when it has the right shape for its item
function valid(e, a) {
  const titled = e.x.unresolved.includes('name');
  const k = e.x.dates.length;
  if (!Array.isArray(a) || a.length !== 2 + (k ? 1 : 0) + (titled ? 1 : 0)) return false;
  const [is, type] = a;
  const dates = splitDates(a[2], k);
  const name = titled ? a[a.length - 1] : '';
  if (!['t', 'c', 'a'].includes(is)) return false;
  if (is === 't' && !sq(type)) return false;
  if (!Array.isArray(dates) || dates.length !== e.x.dates.length || dates.some((m) => !MEANS.includes(m))) return false;
  if (titled && name && !(LETTERS.indexOf(name) >= 0 && LETTERS.indexOf(name) < (e.x.nameOptions?.length ?? 0))) return false;
  return true;
}

async function askItems(obs, batch, sections, { now, page, signal, label = 'meaning: items' }) {
  const lines = [`${pageHeader(obs)}${page?.kind ? `\nPAGE KIND: ${page.kind}` : ''}`];
  let last = null;
  batch.forEach((e, k) => {
    const s = sections.get(e.item.group) ?? '';
    if (s !== last) {
      lines.push(s ? `LIST "${clip(s, 60)}":` : 'LIST:');
      last = s;
    }
    lines.push(itemLine(k + 1, e, now));
  });
  const shape = '{"items":[["t","…","posted"],["c",""],…]}';
  // Only the number of rows is checked here (a missing row would shift the rest); each row is checked
  // by valid(), so one bad row costs one more question and not the whole answer
  const verify = { type: 'object', required: ['items'], properties: { items: { type: 'array', minItems: batch.length, maxItems: batch.length, items: { type: 'array' } } } };
  const tidy = (v) => {
    batch.forEach((e, k) => {
      const row = v?.items?.[k];
      if (!Array.isArray(row)) return;
      const dated = e.x.dates.length > 0;
      const titled = e.x.unresolved.includes('name');
      // A cell for dates or a title the item doesn't have says nothing: dropped, not asked again
      if (!titled && row.length === 4) row.pop();
      if (!dated && row.length === (titled ? 4 : 3)) row.splice(2, 1);
    });
    return v;
  };
  const r = await ask({ label, verify, tidy, system: `${ITEM_SYSTEM}\n\nShape: ${shape}`, user: untrusted('web page', lines.join('\n')), schema: itemSchema(batch, now), maxTokens: 40 + 12 * batch.length, signal });
  return r.items ?? [];
}

// How many items one question holds (small models lose count in a long list), and how many questions
// go at once. Unset: everything in one, as the local model on one graphics card wants.
const BATCH = Number(process.env.BOARD_MEANING_BATCH) || Infinity;
const AT_ONCE = Number.isFinite(BATCH) ? 6 : 1;
async function inTurns(list, n, fn) {
  const queue = [...list];
  await Promise.all(Array.from({ length: Math.min(n, queue.length) }, async () => {
    while (queue.length) await fn(queue.shift());
  }));
}

// ---------- putting it together ----------
async function interpret(obs, { now = new Date(), signal, scope = 'content', visibleFirst = false, visibleMin = 12 } = {}) {
  const t0 = Date.now();
  const time = { extract: obs.items?.fieldsMs ?? null, labels: 0, items: 0, retry: 0 };
  const notes = [];
  let calls = 0;
  const host = hostOf(obs.page?.url);
  const groups = new Map((obs.items?.groups ?? []).map((g) => [g.id, g]));
  const sections = new Map([...groups].map(([id, g]) => [id, g.label ?? '']));
  const all = (obs.items?.list ?? []).filter((i) => i.fields);
  const inContent = all.filter((i) => groups.get(i.group)?.landmark !== 'navigation');
  const list = scope === 'all' || !inContent.length ? all : inContent;
  // Controls the DOM marked (ARIA roles) need nothing more
  const entries = list.filter((i) => i.fields.entry === 'item').map((item) => ({ item, x: item.fields }));

  // 1. the page and its labels
  const labels = new Set();
  const dateLabels = new Set();
  const examples = new Map();
  // Only labels several items share are read once for the page; a label on one item is read with it
  const uses = new Map();
  for (const e of entries) for (const l of new Set(e.x.fields.label)) uses.set(l, (uses.get(l) ?? 0) + 1);
  for (const e of entries) {
    for (const l of e.x.fields.label) {
      if (uses.get(l) < 2) continue;
      labels.add(l);
      if (!examples.has(l)) examples.set(l, e.x.fields.name);
    }
    for (const d of e.x.dates) {
      if (!d.label) continue;
      dateLabels.add(d.label);
      if (!examples.has(`d|${d.label}`)) examples.set(`d|${d.label}`, d.text);
    }
  }
  const newLabels = [...labels].filter((l) => !labelCache.has(`${host}|${l}`));
  const newDateLabels = [...dateLabels].filter((l) => !dateLabelCache.has(`${host}|${l}`));
  const pageKey = `page|${obs.page?.url ?? ''}|${obs.page?.title ?? ''}`;
  let page = labelCache.get(pageKey) ?? null;
  if (!page || newLabels.length || newDateLabels.length) {
    const tl = Date.now();
    try {
      const r = await askLabels(obs, newLabels, newDateLabels, examples, { signal });
      calls++;
      page = { kind: r.kind, about: r.about, container: r.container };
      labelCache.set(pageKey, page);
      for (const l of newLabels) {
        const v = sq(r.labels?.[l]).toLowerCase();
        labelCache.set(`${host}|${l}`, v === 'ad' ? { is: 'ad', type: '' } : v ? { is: 'kind', type: v } : { is: 'other', type: '' });
      }
      for (const l of newDateLabels) if (MEANS.includes(r.dateLabels?.[l])) dateLabelCache.set(`${host}|${l}`, r.dateLabels[l]);
    } catch (err) {
      if (signal?.aborted) throw err;
      calls++;
      notes.push(`the page and label question failed (${err.message.slice(0, 120)})`);
    }
    time.labels = Date.now() - tl;
  }
  const labelOf = (l) => labelCache.get(`${host}|${l}`);
  const dateLabelOf = (l) => (l ? dateLabelCache.get(`${host}|${l}`) : undefined);

  // 2. what the labels settle
  const answers = new Map(); // entry -> { is, type, dates: [meaning], name, from }
  const need = [];
  for (const e of entries) {
    // (whether each date is still to come is part of what the model was shown)
    const key = `${host}|${JSON.stringify([e.x.fields, e.x.dates, e.x.unresolved, e.x.nameOptions, e.x.dates.map((d) => ahead(d, now))])}`;
    if (itemCache.has(key)) {
      answers.set(e, { ...itemCache.get(key), from: 'cache' });
      continue;
    }
    e.key = key;
    const ls = e.x.fields.label.map(labelOf).filter(Boolean);
    const ad = ls.some((l) => l.is === 'ad');
    const kind = ls.find((l) => l.is === 'kind' && l.type);
    const dm = e.x.dates.map((d) => dateLabelOf(d.label));
    if (ad) answers.set(e, { is: 'a', type: '', dates: dm.map((m) => m ?? 'unknown'), name: '', from: 'labels' });
    else if (kind && dm.every(Boolean) && !e.x.unresolved.length) answers.set(e, { is: 't', type: kind.type, dates: dm, name: '', from: 'labels' });
    else need.push(e);
  }

  // 3. the rest, one batched call (visible items first, if asked)
  let pending = [];
  let ask1 = need;
  if (visibleFirst && need.length > visibleMin) {
    const seen = need.filter((e) => e.item.inView);
    if (seen.length >= Math.min(visibleMin, need.length) / 2) {
      ask1 = seen;
      pending = need.filter((e) => !e.item.inView);
    }
  }
  // What the page's own labels say always holds; the model fills in only the rest (a title, the
  // meaning of a date with no label)
  const take = (batch, rows, from) => {
    const bad = [];
    batch.forEach((e, k) => {
      const a = rows[k];
      if (!valid(e, a)) return bad.push(e);
      const n = e.x.dates.length;
      const kind = e.x.fields.label.map(labelOf).find((l) => l?.is === 'kind' && l.type);
      const dates = splitDates(a[2], n).map((m, i) => dateLabelOf(e.x.dates[i].label) ?? m);
      answers.set(e, { is: kind ? 't' : a[0], type: kind ? kind.type : sq(a[1]).toLowerCase(), dates, name: e.x.unresolved.includes('name') ? a[a.length - 1] : '', from });
    });
    return bad;
  };
  let bad = [];
  if (ask1.length) {
    const ti = Date.now();
    const batches = [];
    for (let at = 0; at < ask1.length; at += BATCH) batches.push(ask1.slice(at, Math.min(ask1.length, at + BATCH)));
    await inTurns(batches, AT_ONCE, async (batch) => {
      calls++;
      try {
        bad.push(...take(batch, await askItems(obs, batch, sections, { now, page, signal }), 'model'));
      } catch (err) {
        if (signal?.aborted) throw err;
        bad.push(...batch);
        notes.push(`the item question failed (${err.message.slice(0, 120)})`);
      }
    });
    time.items = Date.now() - ti;
  }
  // 4. item-only retries: each item that didn't hold up, on its own
  if (bad.length) {
    const tr = Date.now();
    await inTurns(bad, AT_ONCE, async (e) => {
      try {
        const left = take([e], await askItems(obs, [e], sections, { now, page, signal, label: 'meaning: one item (retry)' }), 'retry');
        calls++;
        if (left.length) notes.push(`${e.item.id}: no usable answer after a retry`);
      } catch (err) {
        if (signal?.aborted) throw err;
        calls++;
        notes.push(`${e.item.id}: retry failed (${err.message.slice(0, 80)})`);
      }
    });
    time.retry = Date.now() - tr;
  }
  for (const [e, a] of answers) if (e.key && a.from !== 'cache') itemCache.set(e.key, { is: a.is, type: a.type, dates: a.dates, name: a.name });

  // Candidates (same shape as before, so judging works unchanged)
  const candidates = [];
  let ads = 0;
  let controls = 0;
  for (const e of entries) {
    const a = answers.get(e);
    if (!a) continue;
    if (a.is === 'a') ads++;
    if (a.is !== 't') {
      if (a.is === 'c') controls++;
      continue;
    }
    const f = e.x.fields;
    let title = f.name;
    if (e.x.unresolved.includes('name')) {
      const k = LETTERS.indexOf(a.name);
      title = k >= 0 ? (e.x.nameOptions?.[k] ?? '') : '';
    }
    const dates = [];
    e.x.dates.forEach((d, k) => {
      const m = a.dates[k];
      if (m === 'not a date') return;
      dates.push({ ...parseDate(d.text, m, now), label: d.label || undefined, machine: d.machine });
    });
    const typeWords = [...f.label, ...f.other.map((o) => o.text)];
    candidates.push({
      id: e.item.id,
      type: a.type,
      // "page": the item's own words say it's this kind of thing; "guess": the model's word for it
      typeSeen: a.from === 'labels' || typeWords.some((w) => norm(w).includes(norm(a.type)) || norm(w).includes(norm(a.type.replace(/s$/, '')))) ? 'page' : 'guess',
      title,
      parts: [title, ...f.label, ...f.other.map((o) => o.text), ...e.x.dates.map((d) => d.text), ...(f.preview ? [f.preview] : [])].filter(Boolean),
      fields: e.x,
      section: sections.get(e.item.group) || null,
      dates,
      href: e.item.href ?? null,
      identity: identity(e.item.href),
      click: e.item.click ?? null,
      attachments: (e.item.attachments ?? []).map((x) => ({ name: x.name, href: x.href, identity: identity(x.href), ref: x.id })),
      partOf: null,
      inView: e.item.inView,
      answeredBy: a.from,
      from: { url: obs.page?.url ?? '', itemId: e.item.id, method: e.item.method },
    });
  }
  mergeTypes(candidates);

  const heads = [obs.page?.title, ...(obs.headings ?? []).map((h) => h.text)];
  const pageText = norm(heads.join(' | '));
  const container = wholeName(page?.container, heads);
  const containerSeen = !!norm(container).trim() && pageText.includes(norm(container)) && norm(container) !== norm(page?.about);
  const settled = [...answers.values()];
  return {
    page: {
      url: obs.page?.url ?? '',
      title: obs.page?.title ?? '',
      kind: page?.kind ?? '',
      about: page?.about && pageText.includes(norm(page.about)) ? page.about : '',
      container: containerSeen ? container : '',
    },
    candidates,
    pending: pending.map((e) => e.item.id),
    counts: {
      items: entries.length,
      domControls: list.length - entries.length,
      byLabels: settled.filter((a) => a.from === 'labels').length,
      byModel: settled.filter((a) => a.from === 'model' || a.from === 'retry').length,
      cached: settled.filter((a) => a.from === 'cache').length,
      retried: bad.length,
      ads,
      controls,
    },
    notes,
    calls,
    time,
    ms: Date.now() - t0,
  };
}

// G's version: its questions and answer words. Defined after them, used only when a key is made.
const G_VERSION = crypto.createHash('sha1').update(JSON.stringify([PAGE_SYSTEM, ITEM_SYSTEM, MEANS])).digest('hex').slice(0, 12);

module.exports = { interpret, clearCache, useStore, G_VERSION };
