// Turns a date phrase copied from a page ("Due tomorrow, 2:30 PM", "Posted Nov 11", "2 hours ago")
// into a real date. Code does this, never the model: the model only says which phrase is a date and
// what it means (posted, due...). Uses chrono-node, a local date parser, with a given "now" and the
// laptop's timezone.
//
// A phrase that can't be parsed keeps its words and gets no date.
const chrono = require('chrono-node');

const MEANINGS = ['posted', 'due', 'modified', 'visited', 'event', 'unknown'];
const PAST = new Set(['posted', 'modified', 'visited']);

// meaning decides which way a vague phrase points: "Due Friday" is the coming Friday,
// "Posted Friday" the last one.
function parseDate(phrase, meaning = 'unknown', now = new Date()) {
  const text = String(phrase ?? '').trim();
  const out = { phrase: text, meaning, date: null, precision: null, end: null };
  if (!text) return out;
  const [r] = chrono.parse(text, now);
  if (!r) return out;

  let start = r.start.date();
  const weekdayOnly = !r.start.isCertain('day') && r.start.isCertain('weekday');
  // A posted, edited or visited date can't be in the future. If the phrase didn't say which year or week
  // ("Dec 28", "Friday"), it meant the last one.
  if (PAST.has(meaning) && start - now > 12 * 3600e3) {
    if (!r.start.isCertain('year') && r.start.isCertain('month')) start = shift(start, { years: -1 });
    else if (weekdayOnly) start = shift(start, { days: -7 });
  }
  // "Due Friday" is the coming Friday. A due date with a month and day stays where it is even if it
  // has passed: work can be late ("Due Dec 16" seen on Dec 20).
  if (meaning === 'due' && weekdayOnly && now - start > 12 * 3600e3) start = shift(start, { days: 7 });
  out.date = start.toISOString();
  // "day" = only the day is known: chrono fills in noon, which must not be read as a real time
  out.precision = r.start.isCertain('hour') ? 'minute' : 'day';
  if (r.end) out.end = r.end.date().toISOString();
  out.matched = r.text;
  return out;
}

function shift(d, { years = 0, days = 0 }) {
  const n = new Date(d);
  n.setFullYear(n.getFullYear() + years);
  n.setDate(n.getDate() + days);
  return n;
}

// The date words in a piece of text ("Dec 16, 11:59 PM" in "Due Dec 16, 11:59 PM"), or null.
// Used to point the model at the parts of an item that contain a date.
const dateWords = (text, now = new Date()) => chrono.parse(String(text ?? ''), now)[0]?.text ?? null;
// A part that IS a date ("Dec 19", "Due Tomorrow, 2:30 PM", "Posted Nov 11"), not a sentence that
// mentions one ("Quick question from yesterday's call"): the date words are a good share of it
// A whole month ("December 2026") names a period, not when something was posted or is due: an
// item's date says a day, a weekday or a time, or counts back from now ("2mo ago")
const hasDate = (text, now) => {
  const t = String(text ?? '').trim();
  const [r] = chrono.parse(t, now ?? new Date());
  if (!r || t.length > 60 || r.text.length < 0.4 * t.length) return false;
  const s = r.start;
  return s.isCertain('day') || s.isCertain('weekday') || s.isCertain('hour') || r.tags().has('result/relativeDate');
};

module.exports = { parseDate, hasDate, dateWords, MEANINGS };
