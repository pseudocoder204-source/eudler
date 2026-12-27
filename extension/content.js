// Board, in every frame of every page:
//   1. the talk key: hold Right Alt to talk (a tap under 0.2s, or another key pressed while holding,
//      doesn't count). It's taken from the page so Docs and others don't open menus on it.
//   2. in a frame of the offscreen reader (named board:<key>), runs page scripts by name for the
//      helper and reports the page's address, title and readiness
//   3. in a top page, the orb: what you said, captions, options to pick, a box to type in
//   4. in a top page, the cards: what belongs with the page, behind a small tab at the right edge
//   5. in a top page, a suggestion card at the bottom right (Open or ✕)
// Only real key presses count (isTrusted): a page can't start the mic or pick for you by script.
(() => {
  const EXT_ORIGIN = `chrome-extension://${chrome.runtime.id}`;
  const send = (msg) => {
    try {
      return chrome.runtime.sendMessage(msg).catch(() => null);
    } catch {
      return Promise.resolve(null);
    }
  };

  // ---------- 2. the offscreen reader's frames ----------
  if (window !== top && window.name.startsWith('board:')) {
    const report = (ready) => window.parent.postMessage({ board: 'frameState', ready, state: { url: location.href, title: document.title, loading: document.readyState !== 'complete' } }, EXT_ORIGIN);
    window.addEventListener('message', async (e) => {
      if (e.source !== window.parent || e.origin !== EXT_ORIGIN) return;
      const d = e.data;
      if (d?.board === 'run') {
        try {
          const fn = self.PAGE_SCRIPTS?.[d.name];
          if (!fn) throw new Error(`no page script ${d.name}`);
          const result = await fn(d.arg);
          window.parent.postMessage({ board: 'result', call: d.call, result }, EXT_ORIGIN);
        } catch (err) {
          window.parent.postMessage({ board: 'result', call: d.call, error: String(err?.message ?? err) }, EXT_ORIGIN);
        }
      } else if (d?.board === 'back') history.back();
    });
    const ready = () => report(true);
    document.readyState === 'loading' ? document.addEventListener('DOMContentLoaded', ready) : ready();
    window.addEventListener('load', () => report(false));
    // An app that changes its address or title without loading a new page
    let last = '';
    setInterval(() => {
      const now = `${location.href}\n${document.title}`;
      if (now !== last) {
        last = now;
        report(false);
      }
    }, 500);
    return;
  }
  // A page inside a card (peek.html): say it's showing, so the card doesn't say it can't
  if (window !== top && window.name === 'board-peek') {
    const ready = () => window.parent.postMessage({ board: 'peekReady', title: document.title, at: location.href }, EXT_ORIGIN);
    window.addEventListener('load', () => setTimeout(ready, 1500));
    document.readyState === 'loading' ? document.addEventListener('DOMContentLoaded', ready) : ready();
  }
  // ---------- 3. the orb (top pages only) ----------
  const orb = window !== top ? null : (() => {
    let host = null;
    let root = null;
    let hideTimer = null;
    const build = () => {
      if (host) return;
      host = document.createElement('board-orb');
      host.style.cssText = 'all:initial;position:fixed;left:0;right:0;bottom:22px;z-index:2147483647;display:flex;justify-content:center;pointer-events:none';
      root = host.attachShadow({ mode: 'closed' });
      root.innerHTML = `<style>
        .wrap{display:flex;flex-direction:column;align-items:center;gap:8px;font:14px/1.4 system-ui,sans-serif;color:#eee;pointer-events:none}
        .bar{display:flex;align-items:center;gap:10px;background:rgba(0,0,0,.86);border:1px solid #333;border-radius:22px;padding:8px 14px;min-width:220px;max-width:640px;box-shadow:0 8px 30px rgba(0,0,0,.4);pointer-events:auto}
        .dot{width:12px;height:12px;border-radius:50%;background:#fff;opacity:.5;flex:none}
        .listening .dot{opacity:1;animation:p 1s infinite}.thinking .dot{animation:s 1.2s infinite linear;background:conic-gradient(#fff,#333)}
        @keyframes p{50%{transform:scale(1.4)}}@keyframes s{to{transform:rotate(1turn)}}
        .text{flex:1;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;color:#ccc}
        input{flex:1;background:transparent;border:0;outline:0;color:#fff;font:inherit}
        .opts{display:flex;flex-direction:column;gap:6px;pointer-events:auto}
        .opt{display:flex;gap:10px;align-items:baseline;background:rgba(0,0,0,.86);border:1px solid #333;border-radius:12px;padding:8px 12px;max-width:640px;cursor:pointer;color:#eee;text-align:left;font:inherit}
        .opt:hover{border-color:#888}.n{color:#888}.m{color:#888;font-size:12px}.strong{border-color:#666}
        .x{align-self:center;background:rgba(0,0,0,.86);border:1px solid #333;border-radius:12px;padding:6px 12px;color:#ccc;cursor:pointer;font:inherit}.x:hover{border-color:#888}
        .ask{flex-direction:column;gap:2px;cursor:default}.row{display:flex;gap:10px;justify-content:flex-end;pointer-events:auto}
        .go{padding:6px 16px;border-color:#ddd;color:#fff;font-weight:500}
      </style><div class="wrap"><div class="opts"></div><div class="bar"><span class="dot"></span><span class="text"></span></div></div>`;
      document.documentElement.append(host);
    };
    const $ = (s) => root.querySelector(s);
    const api = {
      keys: null,
      show(state, text = '') {
        build();
        clearTimeout(hideTimer);
        host.style.display = 'flex';
        $('.bar').className = `bar ${state}`;
        if (state !== 'input') $('.text').textContent = text || (state === 'listening' ? 'Listening…' : state === 'thinking' ? 'Thinking…' : '');
      },
      caption(text) {
        build();
        api.show($('.bar').className.includes('thinking') ? 'thinking' : 'idle', text);
      },
      input() {
        api.show('input');
        const bar = $('.bar');
        bar.querySelector('.text').textContent = '';
        let box = bar.querySelector('input');
        if (!box) {
          box = document.createElement('input');
          box.placeholder = 'Ask for something…';
          bar.append(box);
          box.addEventListener('keydown', (e) => {
            e.stopPropagation();
            if (e.key === 'Enter' && box.value.trim()) {
              const text = box.value.trim();
              box.remove();
              api.ask(text);
            } else if (e.key === 'Escape') {
              box.remove();
              api.hide();
            }
          });
        }
        box.focus();
      },
      async ask(text) {
        api.show('thinking', text);
        const r = await send({ board: 'ask', op: 'find', args: { text } });
        if (!r?.ok) {
          api.show('idle', `Something went wrong: ${r?.error ?? 'no answer'}`);
          return api.hideSoon(5000);
        }
        api.result(r.r);
      },
      result(r) {
        if (!r) return api.hideSoon();
        if (r.outcome === 'choices' && r.options?.length) api.options(r.options);
        else api.clearOptions();
        api.show('idle', r.say || (r.open ? `Opened ${r.open.title}` : ''));
        // (long enough to read: about a second per five words, at least 5s when there are words)
        if (r.outcome !== 'choices') api.hideSoon(r.say ? Math.max(5000, r.say.split(/\s+/).length * 200 + 2000) : 2500);
      },
      options(options) {
        build();
        const box = $('.opts');
        box.textContent = '';
        options.slice(0, 8).forEach((o, i) => {
          const b = document.createElement('button');
          b.className = `opt ${o.verdict === 'strong' ? 'strong' : ''}`;
          const n = document.createElement('span');
          n.className = 'n';
          n.textContent = String(i + 1);
          const t = document.createElement('span');
          t.textContent = o.title;
          const m = document.createElement('span');
          m.className = 'm';
          m.textContent = [o.source, o.type, o.date, o.provisional ? 'checking…' : ''].filter(Boolean).join(' · ');
          b.append(n, t, m);
          b.addEventListener('click', (e) => e.isTrusted && api.pick(o.key));
          box.append(b);
        });
        const x = document.createElement('button');
        x.className = 'x';
        x.textContent = 'none of these (Esc)';
        x.addEventListener('click', () => api.dismiss());
        box.append(x);
        api.keys = options.slice(0, 8).map((o) => o.key);
      },
      async pick(key) {
        api.clearOptions();
        api.show('thinking', 'Opening…');
        const r = await send({ board: 'ask', op: 'pick', args: { key } });
        api.result(r?.r ?? null);
      },
      dismiss() {
        api.clearOptions();
        send({ board: 'ask', op: 'dismiss', args: {} });
        api.hide();
      },
      // A step that could send or change something: say what, and wait for "Do it" or "Stop"
      confirm(c) {
        build();
        clearTimeout(hideTimer);
        const box = $('.opts');
        box.textContent = '';
        const card = document.createElement('div');
        card.className = 'opt strong ask';
        const t = document.createElement('span');
        t.textContent = `Ready to: ${c.what}`;
        const m = document.createElement('span');
        m.className = 'm';
        m.textContent = c.element || '';
        card.append(t, m);
        const row = document.createElement('div');
        row.className = 'row';
        const answer = (yes) => {
          api.keys = null;
          api.asking = null;
          box.textContent = '';
          api.show('thinking', yes ? `${c.what}…` : 'Stopping…');
          send({ board: 'ask', op: 'actConfirm', args: { id: c.id, yes } });
        };
        const no = document.createElement('button');
        no.className = 'x';
        no.textContent = 'Stop (Esc)';
        no.addEventListener('click', () => answer(false));
        const yes = document.createElement('button');
        yes.className = 'opt go';
        yes.textContent = 'Do it';
        yes.addEventListener('click', (e) => e.isTrusted && answer(true));
        row.append(no, yes);
        box.append(card, row);
        api.asking = answer;
        api.show('idle', 'This one needs your OK.');
      },
      asking: null,
      clearOptions() {
        if (root) $('.opts').textContent = '';
        api.keys = null;
      },
      hide() {
        if (host) host.style.display = 'none';
      },
      hideSoon(ms = 2500) {
        clearTimeout(hideTimer);
        hideTimer = setTimeout(api.hide, ms);
      },
    };
    return api;
  })();

  // ---------- 4. the cards beside your page (top pages only) ----------
  // What belongs with the page in front of you (the assignment a doc is for, its class, the
  // assignment's other files), from the helper's work map. Quiet: a small tab at the right edge
  // says how many; clicking it shows the cards; a card opens as a tab.
  const side = window !== top || !/^https?:/.test(location.href) ? null : (() => {
    let host = null;
    let root = null;
    let list = [];
    let open = false;
    let peeking = null;
    const build = () => {
      if (host) return;
      host = document.createElement('board-cards');
      host.style.cssText = 'all:initial;position:fixed;right:0;top:55vh;z-index:2147483646;display:none';
      root = host.attachShadow({ mode: 'closed' });
      root.innerHTML = `<style>
        .wrap{display:flex;flex-direction:row-reverse;align-items:flex-start;font:13px/1.35 system-ui,sans-serif;color:#eee}
        .tab{writing-mode:vertical-rl;background:rgba(0,0,0,.86);border:1px solid #333;border-right:0;border-radius:10px 0 0 10px;padding:10px 5px;color:#aaa;cursor:pointer;font:inherit;font-size:12px}
        .tab:hover{color:#fff;border-color:#666}
        .cards{display:none;flex-direction:column;gap:6px;margin-right:6px;width:280px;max-height:70vh;overflow:auto}
        .open .cards{display:flex}
        .card{display:block;background:rgba(0,0,0,.86);border:1px solid #333;border-radius:12px;padding:8px 12px;cursor:pointer;text-align:left;color:#eee;font:inherit;box-shadow:0 8px 30px rgba(0,0,0,.3)}
        .card:hover{border-color:#888}.card.learned{color:#bbb;border-style:dashed}
        .t{display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
        .m{color:#888;font-size:12px;margin-top:2px;display:flex;justify-content:space-between;gap:8px}
        .pk{color:#aaa;border:1px solid #444;border-radius:7px;padding:0 7px;flex:none}.pk:hover{color:#fff;border-color:#999}
        .peek{display:none;position:fixed;right:300px;top:8vh;width:min(58vw,900px);height:80vh;background:rgba(0,0,0,.92);border:1px solid #444;border-radius:14px;box-shadow:0 12px 40px rgba(0,0,0,.5);flex-direction:column;overflow:hidden}
        .peek.on{display:flex}
        .bar{display:flex;align-items:center;gap:8px;padding:7px 10px;color:#ddd}
        .bar .pt{flex:1;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
        .bar button{background:none;border:1px solid #444;border-radius:8px;color:#ddd;padding:2px 10px;cursor:pointer;font:inherit;font-size:12px}
        .bar button:hover{border-color:#999;color:#fff}.bar .px{border:0;color:#888}
        .peek iframe{flex:1;border:0;width:100%;background:#111}
      </style><div class="wrap"><button class="tab"></button><div class="cards"></div></div>
      <div class="peek"><div class="bar"><span class="pt"></span><button class="po">Open as tab</button><button class="px">✕</button></div><iframe></iframe></div>`;
      root.querySelector('.px').addEventListener('click', () => api.peek(null));
      root.querySelector('.tab').addEventListener('click', () => api.toggle());
      document.documentElement.append(host);
    };
    const api = {
      show(cards) {
        list = cards ?? [];
        if (!list.length) {
          if (host) host.style.display = 'none';
          return;
        }
        build();
        host.style.display = 'block';
        root.querySelector('.tab').textContent = `${list.length} related`;
        const box = root.querySelector('.cards');
        box.textContent = '';
        for (const c of list) {
          const b = document.createElement('button');
          b.className = `card${c.learned ? ' learned' : ''}`;
          const t = document.createElement('div');
          t.className = 't';
          t.textContent = c.title;
          const m = document.createElement('div');
          m.className = 'm';
          const mt = document.createElement('span');
          mt.textContent = [c.why, c.date].filter(Boolean).join(' · ');
          // Peek: the page itself, inside a card beside yours
          const pk = document.createElement('span');
          pk.className = 'pk';
          pk.textContent = 'peek';
          pk.title = 'Show it here without leaving this page';
          pk.addEventListener('click', (e) => {
            e.stopPropagation();
            api.peek(c);
          });
          m.append(mt, pk);
          b.title = c.url;
          b.append(t, m);
          b.addEventListener('click', () => {
            api.toggle(false);
            api.peek(null);
            send({ board: 'ask', op: 'openUrl', args: { url: c.url, title: c.title } });
          });
          box.append(b);
        }
      },
      toggle(to = !open) {
        open = to;
        if (root) root.querySelector('.wrap').classList.toggle('open', open);
        if (!open) api.peek(null);
      },
      // Show a card's page in the peek (null closes it); "Open as tab" moves it to a tab
      peek(c) {
        if (!root) return;
        const box = root.querySelector('.peek');
        const frame = box.querySelector('iframe');
        peeking = c;
        box.classList.toggle('on', !!c);
        if (!c) {
          frame.src = 'about:blank';
          return;
        }
        box.querySelector('.pt').textContent = c.title;
        box.querySelector('.po').onclick = () => {
          api.toggle(false);
          send({ board: 'ask', op: 'openUrl', args: { url: c.url, title: c.title } });
        };
        frame.src = 'about:blank';
        // A pass that opens this one page, once: peek.html can be asked for by any website, and only
        // this script can get a pass
        chrome.runtime.sendMessage({ board: 'peekPass', url: c.url }).then((r) => {
          if (r?.pass && peeking === c) frame.src = chrome.runtime.getURL(`peek.html?pass=${r.pass}`);
        }, () => {});
      },
      get peeking() {
        return peeking;
      },
      get isOpen() {
        return open;
      },
    };
    // Asked for on load and whenever the page's address changes (apps that don't reload)
    let asked = '';
    const ask = async () => {
      if (location.href === asked || document.visibilityState === 'hidden') return;
      asked = location.href;
      const r = await send({ board: 'ask', op: 'cards', args: { url: location.href, title: document.title } });
      // No answer (the helper starting up): asked again on the next round
      if (!r?.ok) asked = '';
      else if (asked === location.href) api.show(r.r?.cards);
    };
    setTimeout(ask, 800);
    setInterval(ask, 1500);
    document.addEventListener('visibilitychange', ask);
    return api;
  })();

  // ---------- 5. a suggestion (top pages only) ----------
  // One quiet card at the bottom right: what it's about, why now, Open or ×. It leaves by itself
  // after a while unless the pointer is on it (that counts as ignored, not dismissed).
  const hint = window !== top ? null : (() => {
    let host = null;
    let root = null;
    let timer = null;
    const STAY_MS = 45_000;
    const hide = () => {
      clearTimeout(timer);
      if (host) host.style.display = 'none';
    };
    const build = () => {
      if (host) return;
      host = document.createElement('board-hint');
      host.style.cssText = 'all:initial;position:fixed;right:16px;bottom:22px;z-index:2147483646;display:none';
      root = host.attachShadow({ mode: 'closed' });
      root.innerHTML = `<style>
        .card{width:300px;background:rgba(0,0,0,.88);border:1px solid #333;border-radius:14px;padding:10px 12px;font:13px/1.35 system-ui,sans-serif;color:#eee;box-shadow:0 8px 30px rgba(0,0,0,.4);animation:in .25s ease-out}
        .urgent{border-color:#bbb}
        @keyframes in{from{opacity:0;transform:translateY(8px)}}
        .t{font-weight:500}.m{color:#999;font-size:12px;margin-top:2px}
        .row{display:flex;gap:8px;justify-content:flex-end;margin-top:8px}
        button{background:none;border:1px solid #444;border-radius:8px;color:#ddd;padding:3px 10px;cursor:pointer;font:inherit;font-size:12px}
        button:hover{border-color:#999;color:#fff}.x{border:0;color:#888}
      </style><div class="card"><div class="t"></div><div class="m"></div><div class="row"><button class="x" title="Don't suggest this again">✕</button><button class="o">Open</button></div></div>`;
      const card = root.querySelector('.card');
      card.addEventListener('mouseenter', () => clearTimeout(timer));
      card.addEventListener('mouseleave', () => {
        timer = setTimeout(hide, STAY_MS / 3);
      });
      document.documentElement.append(host);
    };
    return {
      show(s) {
        build();
        root.querySelector('.card').className = `card${s.urgent ? ' urgent' : ''}`;
        root.querySelector('.t').textContent = s.title;
        root.querySelector('.m').textContent = s.why;
        root.querySelector('.o').onclick = () => {
          hide();
          send({ board: 'ask', op: 'suggestOpen', args: { id: s.id } });
        };
        root.querySelector('.x').onclick = () => {
          hide();
          send({ board: 'ask', op: 'suggestDismiss', args: { id: s.id } });
        };
        host.style.display = 'block';
        clearTimeout(timer);
        timer = setTimeout(hide, STAY_MS);
      },
    };
  })();

  // ---------- 1. the talk key (every frame: Docs takes keys in a hidden inner frame) ----------
  const TAP_MS = 200;
  // Right Alt, or the key chosen in the settings (kept apart from them: pages' scripts can't read those)
  let talkKey = 'AltRight';
  send({ board: 'talkKey' }).then((r) => r?.key && (talkKey = r.key));
  const isTalkKey = (e) => e.code === talkKey || (talkKey === 'AltRight' && e.key === 'AltGraph');
  let held = null; // { at, other }
  const toTop = (fn) => orb && fn(orb); // only the top frame draws the orb
  window.addEventListener('keydown', (e) => {
    if (!e.isTrusted) return;
    if (isTalkKey(e)) {
      e.preventDefault();
      e.stopImmediatePropagation();
      if (held) return; // the key's repeats while held
      held = { at: Date.now(), other: false };
      send({ board: 'talk', phase: 'start', at: held.at });
      return;
    }
    if (held && !held.other) {
      held.other = true; // Right Alt + another key is a shortcut, not talking
      send({ board: 'talk', phase: 'cancel', at: Date.now() });
    }
    // Esc while it asks for your OK: stop
    if (orb?.asking && e.key === 'Escape') {
      orb.asking(false);
      return;
    }
    // Number keys pick an option while they're shown; Esc dismisses
    if (orb?.keys) {
      const n = Number(e.key);
      if (n >= 1 && n <= orb.keys.length) {
        e.preventDefault();
        orb.pick(orb.keys[n - 1]);
      } else if (e.key === 'Escape') orb.dismiss();
    } else if (side?.peeking && e.key === 'Escape') side.peek(null);
    else if (side?.isOpen && e.key === 'Escape') side.toggle(false);
  }, true);
  window.addEventListener('keyup', (e) => {
    if (!e.isTrusted || !isTalkKey(e)) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    if (!held) return;
    const ms = Date.now() - held.at;
    const other = held.other;
    held = null;
    if (!other) send({ board: 'talk', phase: ms < TAP_MS ? 'cancel' : 'end', at: Date.now(), ms });
  }, true);
  window.addEventListener('blur', () => {
    if (held) send({ board: 'talk', phase: 'cancel', at: Date.now() });
    held = null;
  });

  // From the helper (via the background), to the top frame: listening, what it heard, captions, results
  if (orb) {
    chrome.runtime.onMessage.addListener((m) => {
      if (m.board !== 'ui') return;
      if (m.show === 'input') orb.input();
      if (m.listening) orb.show('listening');
      if (m.heard) orb.show('thinking', m.heard);
      if (m.caption) orb.caption(m.caption);
      if (m.result) orb.result(m.result);
      if (m.hide) orb.hideSoon(600);
      if (m.suggest) hint?.show(m.suggest);
      if (m.confirm) orb.confirm(m.confirm);
    });
  }
})();
