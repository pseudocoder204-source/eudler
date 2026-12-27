// Your history and bookmarks into Memory, from Chrome's own interfaces (background.js reads them:
// a worker can't). The helper reads Chrome's files instead (app/chrome-import.js); what Memory gets
// is the same, except that Chrome doesn't tell an extension which words you searched, so those are
// recognised: a word in the link's query that the page's own title repeats is what was searched for.
const SOURCE = 'chrome:this';

export function searchIn(url, title) {
  let u;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  const t = String(title ?? '').toLowerCase();
  for (const [key, value] of u.searchParams) {
    const v = value.trim();
    if (v.length < 2 || v.length > 100 || !/\p{L}/u.test(v) || /^https?:/i.test(v) || !t.includes(v.toLowerCase())) continue;
    // The same link with the words left open: how to search that site
    const template = `${u.origin}${u.pathname}?${encodeURIComponent(key)}={searchTerms}`;
    return { term: v, site: u.hostname.replace(/^www\./, ''), template };
  }
  return null;
}

// Pages the board loaded itself aren't your visits (nor what came from them)
const BEFORE_MS = 5000;
const AFTER_MS = 120_000;
const bare = (u) => String(u ?? '').replace(/#.*$/, '');

export async function importHistory({ bridge, memory, skip = [] }) {
  const since = Number(memory.getMeta('import:this:last_visit') ?? 0);
  const { visits, bookmarks } = await bridge.call('history.read', { since }, 120_000);
  const left = new Set();
  const uses = new Map(); // template -> { name, uses, last }
  let latest = since;
  let added = 0;
  memory.transaction(() => {
    const searchedAt = new Map(); // a results page's link -> the search it was
    for (const v of visits) {
      latest = Math.max(latest, v.time);
      if (skip.some((b) => bare(b.url) === bare(v.url) && v.time >= b.at - BEFORE_MS && v.time <= b.at + AFTER_MS) || left.has(bare(v.from))) {
        left.add(bare(v.url));
        continue;
      }
      memory.addVisit({ url: v.url, title: v.title, time: v.time, source: SOURCE, typed: v.typed, fromUrl: v.from });
      added++;
      const s = searchIn(v.url, v.title);
      if (s) {
        memory.addSearch({ term: s.term, site: s.site, time: v.time, openedUrl: null, source: SOURCE });
        searchedAt.set(bare(v.url), s);
        const t = uses.get(s.template) ?? { name: s.site, uses: 0, last: 0 };
        uses.set(s.template, { name: s.site, uses: t.uses + 1, last: Math.max(t.last, v.time) });
      } else if (searchedAt.has(bare(v.from))) {
        const from = searchedAt.get(bare(v.from));
        memory.addSearch({ term: from.term, site: from.site, time: v.time, openedUrl: v.url, source: SOURCE });
      }
    }
    for (const [template, t] of uses) memory.addSiteSearch({ template, name: t.name, uses: t.uses, lastUsed: t.last, source: SOURCE });
    for (const b of bookmarks) memory.addBookmark({ ...b, source: SOURCE });
    memory.setMeta('import:this:last_visit', latest);
  });
  return added;
}
