// Runs in the page's own world, only in the board's hidden reading frames (named board:*). Chrome
// doesn't draw those, so animation frames never come, and apps that wait for one to show their
// content (Classroom does) stay empty. Here a frame that hasn't come in 32ms is run by a timer.
// Never in your own pages.
if (window !== top && window.name.startsWith('board:')) {
  const nativeRaf = window.requestAnimationFrame.bind(window);
  const nativeCancel = window.cancelAnimationFrame.bind(window);
  const pending = new Map();
  let seq = 0;
  window.requestAnimationFrame = (cb) => {
    const id = ++seq;
    const run = (t) => {
      const p = pending.get(id);
      if (!p) return;
      pending.delete(id);
      clearTimeout(p.timer);
      cb(typeof t === 'number' ? t : performance.now());
    };
    pending.set(id, { native: nativeRaf(run), timer: setTimeout(run, 32) });
    return id;
  };
  window.cancelAnimationFrame = (id) => {
    const p = pending.get(id);
    if (!p) return;
    pending.delete(id);
    clearTimeout(p.timer);
    nativeCancel(p.native);
  };
}

// Animations and transitions don't move forward without drawing either: a list that fades in would
// stay invisible. In these frames, finite ones are finished at once.
if (window !== top && window.name.startsWith('board:')) {
  setInterval(() => {
    for (const a of document.getAnimations?.() ?? []) {
      if (a.playState !== 'running') continue;
      try {
        a.finish(); // throws for endless ones (spinners): those are left alone
      } catch {}
    }
  }, 100);
}

// "Is it on screen yet" (IntersectionObserver) is worked out while drawing, so it never answers
// either: lists that load more as you scroll, and pictures that load when seen, stay unloaded. In
// these frames each observer is also answered from the layout every 200ms, until Chrome answers
// it itself.
if (window !== top && window.name.startsWith('board:') && window.IntersectionObserver) {
  const Native = window.IntersectionObserver;
  window.IntersectionObserver = class extends Native {
    constructor(callback, options = {}) {
      let real = false;
      super((entries, obs) => {
        real = true;
        callback(entries, obs);
      }, options);
      const targets = new Map(); // target -> last answer (null: none yet)
      const margin = parseInt(String(options.rootMargin ?? '0'), 10) || 0;
      const tick = () => {
        if (real || !targets.size) return;
        const root = options.root?.getBoundingClientRect?.() ?? { top: 0, left: 0, bottom: innerHeight, right: innerWidth };
        const entries = [];
        for (const [t, last] of targets) {
          if (!t.isConnected) continue;
          const r = t.getBoundingClientRect();
          const on = r.bottom >= root.top - margin && r.top <= root.bottom + margin && r.right >= root.left - margin && r.left <= root.right + margin;
          if (on === last) continue;
          targets.set(t, on);
          const w = Math.max(0, Math.min(r.right, root.right) - Math.max(r.left, root.left));
          const h = Math.max(0, Math.min(r.bottom, root.bottom) - Math.max(r.top, root.top));
          const ratio = on ? (r.width * r.height ? Math.min(1, (w * h) / (r.width * r.height)) : 1) : 0;
          entries.push({ target: t, isIntersecting: on, intersectionRatio: ratio, boundingClientRect: r, intersectionRect: on ? { ...r.toJSON(), width: w, height: h } : new DOMRectReadOnly(), rootBounds: root, time: performance.now() });
        }
        if (entries.length) callback(entries, this);
      };
      const timer = setInterval(() => (real ? clearInterval(timer) : tick()), 200);
      const observe = this.observe.bind(this);
      const unobserve = this.unobserve.bind(this);
      const disconnect = this.disconnect.bind(this);
      this.observe = (t) => {
        targets.set(t, null);
        observe(t);
        setTimeout(tick, 0);
      };
      this.unobserve = (t) => {
        targets.delete(t);
        unobserve(t);
      };
      this.disconnect = () => {
        targets.clear();
        disconnect();
      };
    }
  };
}

// "Run this when the browser is idle" (requestIdleCallback) waits for idle time between drawn
// frames, which never comes here: run by a timer instead when it hasn't run in 50ms.
if (window !== top && window.name.startsWith('board:') && window.requestIdleCallback) {
  const nativeIdle = window.requestIdleCallback.bind(window);
  const nativeCancelIdle = window.cancelIdleCallback.bind(window);
  const waiting = new Map();
  let seq = 0;
  window.requestIdleCallback = (cb, opts) => {
    const id = ++seq;
    const run = (deadline) => {
      const w = waiting.get(id);
      if (!w) return;
      waiting.delete(id);
      clearTimeout(w.timer);
      nativeCancelIdle(w.native);
      const start = performance.now();
      cb(deadline ?? { didTimeout: false, timeRemaining: () => Math.max(0, 10 - (performance.now() - start)) });
    };
    waiting.set(id, { native: nativeIdle(run, opts), timer: setTimeout(() => run(null), 50) });
    return id;
  };
  window.cancelIdleCallback = (id) => {
    const w = waiting.get(id);
    if (!w) return;
    waiting.delete(id);
    clearTimeout(w.timer);
    nativeCancelIdle(w.native);
  };
}

// "Lay this out only once it's on screen" (content-visibility: auto) leaves a long list with no
// text at all in a page that's never drawn (Drive's file table). Here everything is laid out.
if (window !== top && window.name.startsWith('board:')) {
  const style = document.createElement('style');
  style.textContent = '* { content-visibility: visible !important; }';
  (document.head ?? document.documentElement).append(style);
}
