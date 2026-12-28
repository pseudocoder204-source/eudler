// The decision rule (step H), in code: what happens with the judge's result. Used by both lanes.
//
// Open by itself only when ALL of these hold:
//   1. exactly one candidate is strong
//   2. nothing else is still strong or possible after the comparisons
//   3. none of its support is assumed (a guessed meaning, another name, an assumed fact)
//   4. when the request could be read several ways (newest posted vs next due), every reading picks it;
//      a reading that asks for a group ("the ones still due") always means choices: everything still to do
//   5. the person asked to open one thing (a list or a question is answered with choices)
//   and after opening, confirmOpened() must agree the page is that thing, or it falls back to choices.
// Show 2–4 faint options when something is strong or possible but the rule isn't met (only one: onlyOne).
// Keep looking (or report) when nothing is.

const MAX_OPTIONS = 4;
const MAX_TODO = 8;
const rank = { strong: 0, possible: 1 };

// The order faint options are shown in: strong first, then the most clues backed on the thing
// itself, then the most backed at all, then the most seen, then first in a time order (the time they
// said, or a reading of the request: a reason code can cite), then how high the model put it among
// the things that fit, then page order
function ordered(alive, judgement) {
  // Best place in any ranking: a time they said, or one of the readings (newest posted, next due...)
  const rankings = [judgement.timeRanking ?? [], ...(judgement.readings ?? []).map((r) => r.ranking ?? [])];
  const place = (id) => Math.min(99, ...rankings.map((r) => r.indexOf(id)).filter((i) => i >= 0));
  const at = new Map(judgement.candidates.map((c, i) => [c.id, i]));
  return [...alive].sort(
    (a, b) =>
      rank[a.verdict] - rank[b.verdict] ||
      b.onThing - a.onThing ||
      b.backed - a.backed ||
      b.seen - a.seen ||
      place(a.id) - place(b.id) ||
      (a.fitAt ?? 99) - (b.fitAt ?? 99) ||
      at.get(a.id) - at.get(b.id),
  );
}

function decide(frame, judgement) {
  const alive = judgement.candidates.filter((c) => judgement.remaining.has(c.id) && c.verdict in rank);
  const strong = alive.filter((c) => c.verdict === 'strong');
  const checks = [];
  const pass = (ok, text) => {
    checks.push({ ok, text });
    return ok;
  };
  if (!alive.length) {
    const why = judgement.todo?.before ? (judgement.todo.undated ? 'these pages show no deadlines, so nothing here is known to be due' : `nothing left that is still to do (${judgement.todo.text})`) : 'nothing on the pages checked fits the request';
    return { outcome: 'none', why, checks, options: [] };
  }
  // A page that is only the right place, with nothing on it that fits, means: keep looking there
  if (alive.every((c) => c.isPlace && c.verdict !== 'strong')) {
    return { outcome: 'none', why: 'right place, but nothing on it fits yet', places: alive, checks, options: [] };
  }
  const one = strong.length === 1 ? strong[0] : null;
  const ok = [
    pass(frame.action === 'open', `asked to open one thing (${frame.action})`),
    pass(strong.length === 1, `exactly one strong candidate (${strong.length})`),
    pass(alive.length === 1, `nothing else still in the running (${alive.length - 1} other)`),
    pass(!!one && !one.assumedOnly.length, one?.assumedOnly.length ? 'its support relies on something assumed' : 'no support is only assumed'),
    pass(judgement.readingsAgree !== false, judgement.readingsAgree === false ? 'the readings of the request pick different things' : 'every reading agrees'),
  ].every(Boolean);
  if (ok) return { outcome: 'open', pick: one, why: one.reason, checks, options: [one] };
  const options = ordered(alive, judgement);
  return {
    outcome: 'choices',
    why: checks.filter((c) => !c.ok).map((c) => c.text).join('; '),
    checks,
    // "The ones still due" asks for the whole set: all of it is shown, up to a screenful
    options: options.slice(0, judgement.todo ? MAX_TODO : frame.action === 'open' ? MAX_OPTIONS : options.length),
  };
}

// Rule 5: after opening, is the page really that thing? The same identity (long ID in the link), the
// same link, or its title shown in the page title. Nothing else counts.
const norm = (s) => ` ${String(s ?? '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()} `;
function confirmOpened(candidate, obs) {
  const { identityOf, normalizeUrl } = require('../memory');
  const url = obs?.page?.url ?? '';
  if (!url) return { ok: false, why: 'no page' };
  if (candidate.identity && identityOf(url, normalizeUrl(url)) === candidate.identity) return { ok: true, why: 'same ID' };
  if (candidate.href && normalizeUrl(candidate.href) === normalizeUrl(url)) return { ok: true, why: 'same link' };
  if (norm(candidate.title).trim() && norm(obs.page.title).includes(norm(candidate.title))) return { ok: true, why: 'title shown' };
  // Counts in a title change all the time ("Inbox (1,664)" → "Inbox (1,670)")
  const bare = (t) => norm(t).replace(/\d+/g, ' ').replace(/\s+/g, ' ');
  if (bare(candidate.title).trim() && bare(obs.page.title).includes(bare(candidate.title))) return { ok: true, why: 'title shown' };
  return { ok: false, why: `"${obs.page.title}" isn't "${candidate.title}"` };
}

// One thing left to offer, when they asked to open something: a list of one is no choice, so it's opened
// (the user's rule, 2026-12-27). Asked once looking is over, never to stop looking sooner. A list, a
// question, and "the ones still due" (even when only one is) are still shown.
const onlyOne = (frame, judgement, options) => (frame.action === 'open' && !judgement?.todo && options.length === 1 ? options[0] : null);

module.exports = { onlyOne, decide, confirmOpened, MAX_OPTIONS };
