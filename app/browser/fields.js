// D's field extraction, no AI: what each item says, field by field, from what the DOM says about
// each of its text parts (which part is a heading or link, its size and weight, aria labels, title
// and datetime attributes, ARIA roles). Every field records which part supplied it and why, so a
// wrong field can be traced, and an item the DOM can't settle is marked as such (never guessed).
//
// Input per item (collected in the page by items.js, saved in snapshots as parts.json):
//   { id, group, role, aria, tag, box, href, parts: [{ text, link, inClick, heading, role, weight,
//     size, box, datetime, titleAttr, aria, path }] }
// Output per item:
//   { id, entry: 'item' | 'control', of, fields: { name, label[], preview, other[] },
//     dates: [{ text, label, machine }], evidence: { field: why }, unresolved: [what] }
// Fields are kept apart: an email has a sender, a subject, a preview and a date; nothing is merged
// into one "title".
// Every rule here rests on a web standard or general typography (ARIA roles, headings, aria-label,
// screen-reader-only text, title/datetime attributes, size and weight), never on what one page does.
// What those can't settle (a toolbar link, which item an attachment belongs to) is left to the model. Parts D can't place (a short bit that may be a sender, a channel, a status) stay in
// `other` with their evidence, for the model to read in context.
const { hasDate, dateWords } = require('../agent/dates');

const CONTROL_ROLES = new Set(['tab', 'tablist', 'button', 'menuitem', 'menu', 'menubar', 'switch', 'checkbox', 'radio', 'navigation', 'banner', 'contentinfo', 'search', 'toolbar', 'slider', 'spinbutton', 'combobox']);
const LINKISH = new Set(['link']);

const squash = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();
const words = (s) => squash(s).split(' ').filter(Boolean).length;
// Text a screen reader reads but the eye doesn't see (1px boxes): often the only words saying what an item is
const hidden = (p) => p.box && p.box[2] <= 2 && p.box[3] <= 2;
const isNumber = (s) => /^[\d.,]+\s*[%KMB]?$/i.test(squash(s));
// The extra words an aria label says around a part's visible text ("test Google Docs" around "test",
// "Date opened by me Dec 20" around "Dec 20"): { before, after }, or null when the label doesn't
// contain the visible text (then the label is a different wording, not extra words).
function ariaExtra(p) {
  const L = squash(p.aria);
  const V = squash(p.text);
  if (!L || !V || L === V) return null;
  const at = L.indexOf(V);
  if (at < 0) return null;
  const trim = (s) => s.replace(/^[\s,:·•|-]+|[\s,:·•|-]+$/g, '');
  return { before: trim(L.slice(0, at)), after: trim(L.slice(at + V.length)) };
}

function dateOf(p, now) {
  const text = squash(p.text);
  const machine = p.datetime || (p.titleAttr && p.titleAttr !== text && hasDate(p.titleAttr, now) ? p.titleAttr : null);
  // Hidden screen-reader text stating a date ("Created Dec 4") exists to label one: its date counts
  // even when the label words are a large share of it
  const srDate = hidden(p) && text.length <= 60 && !!dateWords(text, now);
  if (!hasDate(text, now) && !(machine && dateWords(text, now)) && !srDate) return null;
  const dw = dateWords(text, now) ?? text;
  let label = squash(text.replace(dw, ' ')).replace(/^[\s,:·•|-]+|[\s,:·•|-]+$/g, '');
  let why = 'text names a day, weekday, time or "… ago"';
  // Visible "Dec 20", aria "Date opened by me Dec 20": the label words are in the aria label
  const x = ariaExtra(p);
  // (extra words that are themselves a date, "Mon, Dec 21, 2026" around "6:17 AM", are the full
  // date, not a label)
  if (!label && x && (x.before || x.after) && !dateWords(x.before || x.after, now)) {
    label = x.before || x.after;
    why += `; label from aria "${squash(p.aria)}"`;
  }
  const d = { text, label };
  if (machine) {
    d.machine = machine;
    why += `; full date from ${p.datetime ? 'datetime' : 'title'} attribute`;
  }
  return { d, why };
}

// Which part is the item's name. Candidates: visible text that isn't a date, a bare number, or a
// value that hidden screen-reader text describes ("Shawn" under hidden "Post by Shawn" is the poster).
// The most prominent candidate is picked (heading, then size, weight, link, reading order), but D
// only commits to it when a standard signal backs it: a heading, the item's own link, an accessible
// name (an aria label restating it), text strictly larger than the rest, or being the only
// candidate. Otherwise the name stays unresolved and the model picks it from the options (or none:
// a class announcement has no title).
function nameOf(parts, dateIdx, described) {
  const cands = parts.map((p, i) => ({ p, i })).filter(({ p, i }) => !hidden(p) && !dateIdx.has(i) && !described.has(i) && !isNumber(p.text) && /\p{L}/u.test(p.text));
  if (!cands.length) return null;
  const head = cands.find(({ p }) => p.heading);
  if (head) return { i: head.i, why: 'visible heading', sure: true };
  const linkish = (p) => !!p.link || LINKISH.has(p.role);
  const best = [...cands].sort((a, b) => b.p.size - a.p.size || b.p.weight - a.p.weight || linkish(b.p) - linkish(a.p) || a.i - b.i)[0];
  const others = cands.filter((c) => c !== best);
  // (a paragraph, over 100 characters, is the text of a post or message rather than its title)
  if (!others.length && squash(best.p.text).length <= 100) return { i: best.i, why: 'the only text that could be a name', sure: true };
  if (linkish(best.p) && best.p.inClick) return { i: best.i, why: 'the item\'s own link', sure: true };
  const x = ariaExtra(best.p);
  if (x || squash(best.p.aria) === squash(best.p.text)) return { i: best.i, why: `accessible name (aria "${squash(best.p.aria)}")`, sure: true };
  if (others.every(({ p }) => p.size < best.p.size)) return { i: best.i, why: `largest text (${best.p.size}px)`, sure: true };
  return { i: best.i, why: 'most prominent, but nothing standard marks it as the name', sure: false, options: cands.map(({ p }) => squash(p.text)) };
}

function extractItem(it, { now = new Date() } = {}) {
  const parts = (it.parts ?? []).filter((p) => squash(p.text));
  const out = { id: it.id, entry: 'item', of: null, fields: { name: '', label: [], preview: '', other: [] }, dates: [], evidence: {}, unresolved: [] };

  // Controls the DOM says are controls: no text at all, or every part sits in a tab, button,
  // navigation bar or the like (ARIA roles). Anything else the model judges.
  const roles = new Set([it.role, ...parts.map((p) => p.role)].filter(Boolean));
  if (!parts.length) return { ...out, entry: 'control', evidence: { entry: 'no text' } };
  if ((it.role && CONTROL_ROLES.has(it.role)) || parts.every((p) => p.role && CONTROL_ROLES.has(p.role))) {
    return { ...out, entry: 'control', evidence: { entry: `ARIA role ${[...roles].join('/')}` } };
  }

  // Dates
  const dateIdx = new Set();
  parts.forEach((p, i) => {
    const r = dateOf(p, now);
    if (!r) return;
    dateIdx.add(i);
    out.dates.push(r.d);
    out.evidence[`date "${r.d.text}"`] = r.why;
  });

  // Visible parts restated by hidden screen-reader text with more words ("Post by Shawn" for "Shawn")
  const described = new Set();
  parts.forEach((p, i) => {
    if (hidden(p)) return;
    const t = squash(p.text);
    if (parts.some((h) => hidden(h) && squash(h.text) !== t && squash(h.text).includes(t))) described.add(i);
  });

  // Name
  const n = nameOf(parts, dateIdx, described);
  const used = new Set(dateIdx);
  if (n) {
    out.fields.name = squash(parts[n.i].text);
    out.evidence.name = n.why;
    if (!n.sure) {
      out.unresolved.push('name');
      out.nameOptions = n.options;
    }
    used.add(n.i);
    // The name's aria label saying more ("test Google Docs", "Attachment: Google Slides: …"): those
    // words say what it is
    const x = ariaExtra(parts[n.i]);
    for (const w of [x?.before, x?.after]) {
      if (w && /\p{L}/u.test(w) && w.length <= 60) {
        out.fields.label.push(w);
        out.evidence[`label "${w}"`] = `aria label of the name: "${squash(parts[n.i].aria)}"`;
      }
    }
  } else out.unresolved.push('name');

  // Hidden text (screen-reader only) is a label; long text is the preview; the rest stays as is
  parts.forEach((p, i) => {
    if (used.has(i)) return;
    const t = squash(p.text);
    if (hidden(p)) {
      out.fields.label.push(t);
      out.evidence[`label "${t}"`] = 'hidden text (1px, read by screen readers)';
    } else if (t.length >= 40 && words(t) >= 6 && !out.fields.preview) {
      out.fields.preview = t;
      out.evidence.preview = 'longest run of text that is not the name';
    } else {
      const o = { text: t };
      const x = ariaExtra(p);
      if (x && (x.before || x.after)) o.aria = squash(p.aria);
      if (p.link && p.link !== it.href) o.link = p.link;
      if (isNumber(t)) o.number = true;
      out.fields.other.push(o);
    }
  });
  if (!out.fields.preview) {
    // Several longer bits: the longest one is the preview
    const long = out.fields.other.filter((o) => !o.number && words(o.text) >= 6).sort((a, b) => b.text.length - a.text.length)[0];
    if (long) {
      out.fields.preview = long.text;
      out.fields.other = out.fields.other.filter((o) => o !== long);
      out.evidence.preview = 'longest run of text that is not the name';
    }
  }
  return out;
}

// A box drawn around other items (a page's "Upcoming" panel around the next assignment) is not a thing
// of its own: its frame holds theirs and it repeats all of their text, plus a heading. Geometry and
// text only: an item whose box contains another item's box, and whose parts include every part of that
// item, wraps it. It becomes a fragment of the one item it wraps (of: null when it wraps several,
// like a section box around a list).
//   raw: [{ id, box: [x, y, w, h], parts: [{ text }] }], out: D's entries by the same index (changed in place)
function markWrappers(raw, out) {
  const inside = (a, b) => a && b && b[0] >= a[0] && b[1] >= a[1] && b[0] + b[2] <= a[0] + a[2] && b[1] + b[3] <= a[1] + a[3];
  const texts = raw.map((r) => (r.parts ?? []).map((p) => squash(p.text)).filter(Boolean));
  raw.forEach((a, i) => {
    if (out[i]?.entry !== 'item' || !a.box) return;
    const mine = new Set(texts[i]);
    const wrapped = raw.filter((b, j) => j !== i && out[j]?.entry === 'item' && texts[j].length && texts[j].length < texts[i].length
      && inside(a.box, b.box) && texts[j].every((t) => mine.has(t)));
    if (!wrapped.length) return;
    out[i] = { ...out[i], entry: 'fragment', of: wrapped.length === 1 ? wrapped[0].id : null,
      evidence: { ...out[i].evidence, entry: `its box holds ${wrapped.map((w) => w.id).join(', ')} and repeats all their text` } };
  });
  return out;
}

function extractPage(raw, groups, opts = {}) {
  return markWrappers(raw, raw.map((r) => extractItem(r, opts)));
}

// A saved observation plus its snapshot's parts.json → the observation with D's current fields on
// each item (frozen pages are always read with today's D)
function attachFields(obs, parts, now) {
  const byId = new Map(parts.items.map((p) => [p.id, p]));
  const t0 = process.hrtime.bigint();
  const raw = [];
  for (const it of obs.items.list) {
    const p = byId.get(it.id);
    it.fields = p?.parts ? extractItem({ ...p, id: it.id, group: it.group, href: it.href }, { now }) : undefined;
    raw.push(p ?? {});
  }
  const marked = markWrappers(raw, obs.items.list.map((it) => it.fields));
  obs.items.list.forEach((it, i) => { if (it.fields) it.fields = marked[i]; });
  obs.items.fieldsMs = Number(process.hrtime.bigint() - t0) / 1e6;
  return obs;
}

module.exports = { extractItem, extractPage, attachFields, ariaExtra, markWrappers };
