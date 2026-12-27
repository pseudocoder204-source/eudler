// Task state (step I): one record per request, saved in Memory so a task can be picked up again
// without repeating what it already did (the places it visited, the searches it ran).
//
// A task is the same task when the same words are asked again while it is still open (not finished,
// not more than RESUME_MS old). A finished task is never resumed: asking again starts fresh.
const { normTerm } = require('../context/facts');

const RESUME_MS = 15 * 60 * 1000;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS tasks (
  id       INTEGER PRIMARY KEY,
  request  TEXT NOT NULL,
  key      TEXT NOT NULL,            -- the request's words, normalized
  status   TEXT NOT NULL,            -- running, opened, choices, none, failed, stopped
  state    TEXT NOT NULL,            -- JSON: frame, steps, visited, searched, outcome
  created  INTEGER NOT NULL,
  updated  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS tasks_key ON tasks(key);
-- What you picked among the options shown (J): the request, the options, your pick
CREATE TABLE IF NOT EXISTS selections (
  id       INTEGER PRIMARY KEY,
  task_id  INTEGER REFERENCES tasks(id),
  request  TEXT NOT NULL,
  options  TEXT NOT NULL,            -- JSON: [{ title, href, verdict }]
  picked   TEXT,                     -- the href picked, NULL when you turned them all down
  kind     TEXT NOT NULL,            -- pick, correction (the other one), none
  time     INTEGER NOT NULL
);
`;

class Tasks {
  constructor(memory) {
    this.db = memory.db;
    this.db.exec(SCHEMA);
    this.q = {
      open: this.db.prepare("SELECT * FROM tasks WHERE key = ? AND status = 'running' AND updated > ? ORDER BY updated DESC LIMIT 1"),
      insert: this.db.prepare('INSERT INTO tasks (request, key, status, state, created, updated) VALUES (?, ?, ?, ?, ?, ?)'),
      save: this.db.prepare('UPDATE tasks SET status = ?, state = ?, updated = ? WHERE id = ?'),
      get: this.db.prepare('SELECT * FROM tasks WHERE id = ?'),
      select: this.db.prepare('INSERT INTO selections (task_id, request, options, picked, kind, time) VALUES (?, ?, ?, ?, ?, ?)'),
      stale: this.db.prepare("UPDATE tasks SET status = 'stopped' WHERE status = 'running' AND updated <= ?"),
    };
  }

  // The open task for these words, or a new one
  start(request) {
    const now = Date.now();
    this.q.stale.run(now - RESUME_MS);
    const key = normTerm(request);
    const row = this.q.open.get(key, now - RESUME_MS);
    if (row) return new Task(this, row.id, request, JSON.parse(row.state), true);
    const state = { frame: null, steps: [], visited: [], searched: [], outcome: null };
    const { lastInsertRowid } = this.q.insert.run(request, key, 'running', JSON.stringify(state), now, now);
    return new Task(this, Number(lastInsertRowid), request, state, false);
  }

  get(id) {
    const row = this.q.get.get(id);
    return row && { ...row, state: JSON.parse(row.state) };
  }

  recordSelection(taskId, request, options, picked, kind) {
    this.q.select.run(taskId, request, JSON.stringify(options.map((o) => ({ title: o.title, href: o.href, verdict: o.verdict }))), picked ?? null, kind, Date.now());
  }
}

class Task {
  constructor(store, id, request, state, resumed) {
    this.store = store;
    this.id = id;
    this.request = request;
    this.state = state;
    this.resumed = resumed;
    this.status = 'running';
  }

  hasVisited(url) {
    return this.state.visited.includes(url);
  }

  hasSearched(site, words) {
    return this.state.searched.some((s) => s.site === site && normTerm(s.words) === normTerm(words));
  }

  // One step: what was done, where, and whether it brought anything new (progress)
  step(entry) {
    this.state.steps.push({ ...entry, at: Date.now() });
    if (entry.url && !this.hasVisited(entry.url)) this.state.visited.push(entry.url);
    if (entry.search) this.state.searched.push(entry.search);
    this.save();
  }

  // Steps in a row, counted back from the latest, that brought nothing new
  stepsWithoutProgress() {
    let n = 0;
    for (let i = this.state.steps.length - 1; i >= 0 && !this.state.steps[i].progress; i--) n++;
    return n;
  }

  finish(status, outcome) {
    this.status = status;
    this.state.outcome = outcome;
    this.save();
  }

  save() {
    this.store.q.save.run(this.status, JSON.stringify(this.state), Date.now(), this.id);
  }
}

module.exports = { Tasks, RESUME_MS };
