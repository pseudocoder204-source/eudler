'use strict';
// Which tab group a tab you opened goes into: the class (or project) it belongs to, as a short name.
// Where it belongs comes from what was read: the page's container (G's "course, class, folder,
// project…") for an item, or the place's own title. One model call turns that into a short group
// name, reusing a group you already have when it's the same class under another name; the answer is
// kept, so each place costs one call ever. Mailboxes, drives and other places that aren't a class or
// project get no group.

const { ask, untrusted } = require('./brain');
const { normalizeUrl } = require('../memory');

const sq = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();
const MAX_NAME = 16;

const SYSTEM = `A person opened a page. Given where it belongs (the course, class, project or folder named on it), name the tab group it should go in: a class or project as the person would call it, short (at most ${MAX_NAME} characters, an abbreviation the name itself suggests is fine). If one of the EXISTING GROUPS is the same class or project, answer that name exactly. If it belongs to no class or project (a mailbox, a drive, a home page, a list of everything), answer "".`;

class Groups {
  constructor(memory, { log = () => {} } = {}) {
    this.memory = memory;
    this.log = log;
    this.reads = memory.db.prepare('SELECT place FROM place_reads WHERE wall = 0 AND url = ? ORDER BY read_at DESC LIMIT 1');
  }

  // Where an opened thing belongs, from what was read: the item's page, else the page itself
  whereOf(open) {
    if (open.where) return sq(open.where);
    for (const url of [open.foundOn, open.url].filter(Boolean)) {
      const row = this.reads.get(url) ?? this.reads.get(normalizeUrl(url));
      if (!row) continue;
      try {
        const c = JSON.parse(row.place)?.page?.container;
        if (sq(c)) return sq(c);
      } catch {}
    }
    return open.item ? '' : sq(open.title);
  }

  // The group name for an opened thing ("" for none); existing = group names already in the window
  async nameFor(open, existing = [], { signal } = {}) {
    const where = this.whereOf(open);
    if (!where) return '';
    const key = `group:${where.toLowerCase()}`;
    const kept = this.memory.getMeta(key);
    // Kept from before: used as is, unless the window has other groups that could be this class
    if (kept != null && (kept === '' || !existing.length || existing.includes(kept))) return kept;
    const r = await ask({
      label: 'group',
      system: SYSTEM,
      user: `${existing.length ? `EXISTING GROUPS: ${existing.map((g) => JSON.stringify(g)).join(', ')}\n` : ''}${untrusted('web page', `WHERE IT BELONGS: ${where}`)}`,
      schema: { type: 'object', properties: { group: { type: 'string' } }, required: ['group'] },
      maxTokens: 30,
      signal,
    });
    // "no group" sometimes comes back as the two quote marks themselves
    const name = sq(r.group).replace(/^["'“”]+|["'“”]+$/g, '').trim().slice(0, MAX_NAME);
    this.memory.setMeta(key, name);
    this.log(`[groups] "${where}" → ${name ? `"${name}"` : 'no group'}`);
    return name;
  }

}

module.exports = { Groups };
