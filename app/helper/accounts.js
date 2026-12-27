// Account numbers in links (/u/2/, authuser=2) are per browser: the same Google account can be 1 in
// the board's old Electron browser and 2 in Chrome. Links the board stored before the move carry
// the old numbers. A link with IDs gets the number Chrome itself last used for the same ID (from
// Chrome's history); a link without IDs, or one Chrome never opened, is left as it is.
const { identityOf } = require('../memory');

const ACCOUNT_IN_PATH = /\/u\/(\d+)(?=\/|$)/;
const accountOf = (url) => {
  try {
    const u = new URL(url);
    const m = u.pathname.match(ACCOUNT_IN_PATH);
    if (m) return { where: 'path', n: m[1] };
    if (u.searchParams.has('authuser')) return { where: 'query', n: u.searchParams.get('authuser') };
  } catch {}
  return null;
};
function withAccount(url, n) {
  const u = new URL(url);
  if (ACCOUNT_IN_PATH.test(u.pathname)) u.pathname = u.pathname.replace(ACCOUNT_IN_PATH, `/u/${n}`);
  else u.searchParams.set('authuser', n);
  return u.toString();
}

class Accounts {
  constructor(memory) {
    // The newest Chrome visit (any Chrome profile but the most used one is rarely the extension's) of
    // a link on the same site whose path carries this ID
    this.q = memory.db.prepare(`SELECT p.raw_url FROM visits v JOIN pages p ON p.id = v.page_id
      WHERE v.source = ? AND p.site = ? AND p.raw_url LIKE ? ORDER BY v.time DESC LIMIT 20`);
    this.profile = memory.db.prepare("SELECT source FROM visits WHERE source LIKE 'chrome:%' AND time > ? GROUP BY source ORDER BY count(*) DESC LIMIT 1").get(Date.now() - 30 * 86400e3)?.source ?? 'chrome:Default';
    this.cache = new Map();
  }

  // The link as Chrome would number its account
  fix(url) {
    const have = accountOf(url);
    if (!have) return url;
    const ident = identityOf(url, url);
    if (!ident.startsWith('id:')) return url;
    const key = `${new URL(url).host}|${ident}`;
    if (!this.cache.has(key)) {
      let n = null;
      // Outermost ID first (the class an assignment is in): Chrome may never have opened the assignment
      for (const id of ident.slice(3).split('/')) {
        for (const r of this.q.all(this.profile, new URL(url).host, `%${id}%`)) {
          const a = accountOf(r.raw_url);
          if (a && new URL(r.raw_url).pathname.includes(id)) {
            n = a.n;
            break;
          }
        }
        if (n != null) break;
      }
      this.cache.set(key, n);
    }
    const n = this.cache.get(key);
    return n == null || n === have.n ? url : withAccount(url, n);
  }
}

module.exports = { Accounts, accountOf, withAccount };
