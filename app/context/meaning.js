// Meaning step: connects the words you said to the names YOUR things actually use ("history" →
// "APUSH", from your class "H-APUSH (P2)"). The model doesn't invent names:
//   1. find:  it is shown the things you come back to most (from Memory) and points at the ones a
//             term could mean, copying the words in that title that name it. Code checks those
//             words really are in the title.
//   2. check: a separate yes/no question for each match. A model shown a list tends to pick
//             something even for a term it doesn't know; asked about one pair alone, it says no.
// The resolver stores what survives only as an *assumed* alias.
const { ask, clean, untrusted } = require('../agent/brain');

const FIND_SCHEMA = {
  type: 'object',
  properties: {
    matches: {
      type: 'array',
      maxItems: 12,
      items: {
        type: 'object',
        properties: { term: { type: 'string' }, item: { type: 'integer' }, name: { type: 'string' }, why: { type: 'string' } },
        required: ['term', 'item', 'name', 'why'],
      },
    },
  },
  required: ['matches'],
};

const FIND = `A person asked a browser assistant for something of theirs, using some words (terms). Below is a numbered list of the things they come back to most often (page titles from their own browser history).

For each term, find the items the term could refer to: the same course, project, person, place or thing, even when the title calls it something else (a full name, an abbreviation, a code, a nickname). For each one: term = the term exactly as given. item = the item's number. name = the shortest words in that title that name the thing itself, copied exactly, usually one or two words: leave out section or period numbers, years, the site's name and anything else around it (for a title like "Intro to Biology (Period 3) 2025 - Portal", the name is "Biology"). why = a few words.

Only real matches: not just a related topic, and not a page that merely mentions a common word. A term can match several items, or none. If none fit, give none for it.

Answer with JSON in exactly this shape:
{"matches":[{"term":"...","item":1,"name":"...","why":"..."}]}
With no matches: {"matches":[]}`;

const CHECK_SCHEMA = {
  type: 'object',
  properties: {
    answers: {
      type: 'array',
      items: {
        type: 'object',
        properties: { pair: { type: 'integer' }, means: { type: 'string' }, same: { type: 'boolean' } },
        required: ['pair', 'means', 'same'],
      },
    },
  },
  required: ['answers'],
};

const CHECK = `For each numbered pair: a person used some words, and a page title from their history contains a name. Decide whether the person's words could refer to the thing that name stands for.

pair = the pair's number. means = what the person's words mean here, in a few words ("unknown" if they aren't words, names or abbreviations you know). same = true only if the words and the name refer to the same thing (for example the same course, project or person, written differently). false if the words are unknown, or if the name is only a related topic or something that mentions the words. Answer every pair.

Answer with JSON in exactly this shape, one entry per pair:
{"answers":[{"pair":1,"means":"...","same":true}]}`;

const norm = (s) => String(s ?? '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const inTitle = (title, words) => !!norm(words) && ` ${norm(title)} `.includes(` ${norm(words)} `);

// terms: strings. things: [{ id, title }] (the list shown to the model)
// Returns [{ term, name, why, title, pageId }]
async function namesInYourThings(terms, { things, request = '', signal } = {}) {
  if (!terms.length || !things?.length) return [];
  const given = new Set(terms.map(norm));
  const list = things.map((t, i) => `${i + 1}. ${t.title}`).join('\n');
  const user = `${request ? `Request: "${clean(request)}"\n` : ''}Terms:\n${terms.map((t) => `- ${clean(t)}`).join('\n')}\n\nTheir things:\n${untrusted('browser history titles', list)}`;
  const problems = (v) => (Array.isArray(v?.matches) ? v.matches : []).flatMap((m) => {
    if (!given.has(norm(m.term))) return [`"${m.term}" is not one of the terms given`];
    const t = things[m.item - 1];
    if (!t) return [`there is no item ${m.item}`];
    if (!inTitle(t.title, m.name)) return [`"${m.name}" is not written in item ${m.item}'s title`];
    return [];
  });
  const found = await ask({ system: FIND, user, schema: FIND_SCHEMA, maxTokens: 500, label: 'context find', signal, fix: problems });

  // One pair per distinct (term, name)
  const pairs = [];
  const seen = new Set();
  for (const m of found.matches) {
    const thing = things[m.item - 1];
    if (!given.has(norm(m.term)) || !thing || !inTitle(thing.title, m.name) || norm(m.name) === norm(m.term)) continue;
    const key = `${norm(m.term)}|${norm(m.name)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    pairs.push({ term: m.term, name: m.name, why: m.why, title: thing.title, pageId: thing.id });
  }
  if (!pairs.length) return [];

  const checkUser = `${request ? `The person said: "${clean(request)}"\n\n` : ''}${pairs.map((p, i) => `${i + 1}. words: "${clean(p.term)}" · name: "${clean(p.name)}" · title: ${untrusted('page title', p.title)}`).join('\n')}`;
  const checked = await ask({
    system: CHECK, user: checkUser, schema: CHECK_SCHEMA, maxTokens: 60 + 40 * pairs.length, label: 'context check', signal,
    fix: (v) => (!Array.isArray(v?.answers) || v.answers.length === pairs.length ? [] : [`answer all ${pairs.length} pairs`]),
  });
  return pairs
    .map((p, i) => ({ p, a: checked.answers.find((x) => x.pair === i + 1) }))
    .filter(({ a }) => a?.same && !/^unknown/i.test(a.means.trim()))
    .map(({ p, a }) => ({ ...p, why: `${a.means}: ${p.why}` }));
}

module.exports = { namesInYourThings };
