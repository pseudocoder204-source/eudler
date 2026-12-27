// Intent interpreter: turns one spoken request into an intent frame. Describes the request only; it
// knows nothing yet about the person's files or sites (that's the context resolver's job).
//
// The model fills the frame; code then enforces the rules that must never slip:
//   - a clue is "said" only if its words really are in the request; otherwise it becomes "assumed"
//   - a time ("due", "latest"...) counts only if time words were really said; otherwise the time is
//     cleared and the possibilities belong in `readings`
const { ask } = require('./brain');

const TIME_KINDS = ['none', 'posted', 'due', 'modified', 'visited', 'event', 'unfinished'];
const ROLES = ['name', 'subject', 'kind', 'person', 'place', 'time', 'status', 'purpose', 'other'];

// Order matters: the model writes fields in this order, so it copies the request's words into clues
// before it summarizes anything.
const SCHEMA = {
  type: 'object',
  properties: {
    clues: {
      type: 'array',
      maxItems: 8,
      items: {
        type: 'object',
        properties: { words: { type: 'string' }, value: { type: 'string' }, role: { enum: ROLES }, source: { enum: ['said', 'assumed'] } },
        required: ['words', 'value', 'role', 'source'],
      },
    },
    action: { enum: ['open', 'answer', 'list'] },
    requestType: { enum: ['named', 'described', 'goal'] },
    time: {
      type: 'object',
      properties: { said: { type: 'boolean' }, kind: { enum: TIME_KINDS }, words: { type: 'string' } },
      required: ['said', 'kind', 'words'],
    },
    readings: { type: 'array', maxItems: 3, items: { type: 'string' } },
    otherNames: {
      type: 'array',
      maxItems: 4,
      items: { type: 'object', properties: { for: { type: 'string' }, name: { type: 'string' } }, required: ['for', 'name'] },
    },
  },
  // (a separate target summary was dropped 2026-12-22: nothing read it, and writing is most of the time)
  required: ['clues', 'action', 'requestType', 'time', 'readings', 'otherNames'],
};

const SYSTEM = `You read one spoken request made to a browser assistant and describe what the person wants. You know nothing about their files or accounts: describe only the request. Be brief: every value is a few words.

action: "open" = bring something up (a page, document, email, video, assignment...). "answer" = they asked a question to be answered. "list" = they ask for several things (a plural, "all", "every", "which ones"). "Show me the X" or "pull up X", naming one thing, is "open".

requestType:
- "named": they point at one specific thing by its name or title, even roughly ("the Pulser project doc", "open Unit 5 DBQ", "open Spotify").
- "described": they describe one thing without its name ("my biology reading", "the doc my teacher shared", "my homework for physics").
- "goal": a question or outcome that may involve several things ("what's due tomorrow", "everything I need for my test", "what haven't I finished").

clues: every separate piece of information in the request: names, subjects, kinds of thing, people (including roles like "my teacher" or "my boss"), places, times and status. Every request has at least one. One clue per idea, as few words as possible: split a phrase into its parts and leave out little words like "my", "the", "a" (for example "my chemistry lab report" gives "chemistry" as the subject and "lab report" as the kind). words = the exact words copied from the request. value = what they mean, or "" when the words already say it plainly. role = what the clue tells you. source = "said" for clues copied from the request; "assumed" for something you inferred that is not in the words (then words = ""). Never mark an inference as said.

time: said = true only if the request has words about time or status ("tomorrow", "latest", "last week", "due", "yesterday", "haven't finished"). kind = which time they mean: "posted" (newest, latest, recent, new), "due" (due date), "modified" (recently edited or written), "visited" (one they opened or watched before), "event" (the date of a class, meeting or day), "unfinished" (not done or turned in yet), "none". words = those exact words. If there are no such words: said = false, kind = "none", words = "", even if the newest one seems likely. Put such guesses in readings instead.

readings: when the request could reasonably mean different things, up to 3 descriptions of at most 8 words each of the different meanings. A described request usually fits several things (a person has many pieces of homework, many emails), so say how they might be choosing among them: for example "the newest one posted", "the next one due", "the one they opened last". When they ask for work they were given to do (homework, an assignment, a task) without saying which, also give "the ones still due". Empty only when there is one sensible meaning (usually a named thing).

otherNames: other names the same thing may go by: abbreviations, full names, and likely speech-recognition mistakes. The request was transcribed from speech, so an acronym or brand name can come out as ordinary words that sound the same when said aloud (like "power point" for "PowerPoint", or "see a sea" for "CSE"). When a few ordinary words make little sense where they are, say what name they might be. for = the words in the request; name = the other name.

Example. Request: "open the budget spreadsheet Maria sent last week"
{"clues":[{"words":"budget","value":"","role":"subject","source":"said"},{"words":"spreadsheet","value":"","role":"kind","source":"said"},{"words":"Maria","value":"","role":"person","source":"said"},{"words":"sent last week","value":"","role":"time","source":"said"},{"words":"","value":"shared by email or a shared drive","role":"place","source":"assumed"}],"action":"open","requestType":"described","time":{"said":true,"kind":"posted","words":"last week"},"readings":[],"otherNames":[]}`;

// Lowercase, keep letters/digits, single spaces: so "APUSH's" matches "apush s" and punctuation is ignored
const norm = (s) => ` ${String(s ?? '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()} `;
const inRequest = (request, words) => !!norm(words).trim() && norm(request).includes(norm(words));
// Time words can be apart in the request ("posted in APUSH today"): each one must be there
const eachInRequest = (request, words) => !!norm(words).trim() && norm(words).trim().split(' ').every((w) => norm(request).includes(` ${w} `));

// Apply the rules the model must not get wrong; returns the frame plus notes on what was changed
function enforce(request, frame) {
  const notes = [];
  for (const c of frame.clues) {
    if (c.source === 'said' && !inRequest(request, c.words)) {
      notes.push(`clue "${c.value}" was marked said but its words aren't in the request: now assumed`);
      c.source = 'assumed';
      c.words = '';
    }
    if (c.source === 'assumed') c.words = '';
    if (!c.value) c.value = c.words;
  }
  const t = frame.time;
  if (t.said && !eachInRequest(request, t.words)) {
    notes.push(`time words "${t.words}" aren't in the request: time cleared`);
    t.said = false;
  }
  if (!t.said) {
    if (t.kind !== 'none') notes.push(`time "${t.kind}" wasn't said: cleared (it belongs in readings)`);
    t.kind = 'none';
    t.words = '';
  }
  frame.otherNames = frame.otherNames.filter((o) => o.name && norm(o.name) !== norm(o.for));
  return { frame, notes };
}

// Harmless slips are repaired instead of retried; the fields that matter (action, request type,
// time) are left alone so a wrong value there still fails the check and gets one retry.
function tidy(v) {
  if (!v || typeof v !== 'object') return v;
  const str = (x) => (typeof x === 'string' ? x : x == null ? '' : String(x));
  v.clues = (Array.isArray(v.clues) ? v.clues : []).filter((c) => c && typeof c === 'object').map((c) => ({
    words: str(c.words),
    value: str(c.value),
    role: ROLES.includes(c.role) ? c.role : 'other',
    source: c.source === 'said' ? 'said' : 'assumed',
  }));
  v.readings = (Array.isArray(v.readings) ? v.readings : []).map(str).filter(Boolean).slice(0, 3);
  v.otherNames = (Array.isArray(v.otherNames) ? v.otherNames : []).filter((o) => o && str(o.name)).map((o) => ({ for: str(o.for), name: str(o.name) })).slice(0, 4);
  if (v.time && typeof v.time === 'object') v.time.words = str(v.time.words);
  return v;
}

async function interpret(request, { signal } = {}) {
  const t0 = Date.now();
  const raw = await ask({
    label: 'intent',
    system: SYSTEM,
    user: `Request: "${request.replace(/"/g, "'")}"`,
    schema: SCHEMA,
    tidy,
    maxTokens: 300,
    signal,
  });
  const { frame, notes } = enforce(request, raw);
  return { request, ...frame, notes, ms: Date.now() - t0 };
}

const prepare = () => require('./brain').warmCliFor('intent', SYSTEM, SCHEMA);

module.exports = {
  prepare, interpret, enforce, SCHEMA, TIME_KINDS };
