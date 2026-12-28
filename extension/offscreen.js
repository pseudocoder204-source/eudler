// The offscreen document: frames where the helper reads pages with nothing on screen. Each frame is
// named board:<key>; content.js inside it runs page scripts by name and reports its page's state.
// Also the brain's worker, the mic and the voice.
const frames = new Map(); // key -> { el, state, ready, waiters, calls }
let callSeq = 1;
const ORIGIN_OK = (o) => /^https?:/.test(o);

window.addEventListener('message', (e) => {
  const d = e.data;
  if (!d || typeof d !== 'object' || !ORIGIN_OK(e.origin)) return;
  for (const [key, f] of frames) {
    if (e.source !== f.el.contentWindow) continue;
    if (d.board === 'frameState') {
      f.state = d.state;
      if (d.ready && !f.ready) {
        f.ready = true;
        f.readyWaiter?.(true);
      }
      chrome.runtime.sendMessage({ board: 'frameState', key, state: d.state, ready: !!d.ready }).catch(() => {});
    } else if (d.board === 'result' && f.calls.has(d.call)) {
      const { resolve } = f.calls.get(d.call);
      f.calls.delete(d.call);
      resolve(d);
    }
  }
});

function frameFor(key) {
  let f = frames.get(key);
  if (!f) {
    const el = document.createElement('iframe');
    el.name = `board:${key}`;
    el.style.cssText = 'width:1280px;height:900px;border:0';
    document.body.append(el);
    f = { el, state: null, ready: false, calls: new Map() };
    frames.set(key, f);
  }
  return f;
}

// ---------- the brain: a worker here, connected to background.js ----------
const ALIVE_MS = 20_000;
let brain = null;
let link = null;
const unsent = [];
function toShell(m) {
  if (link) link.postMessage(m);
  else unsent.push(m);
}
function connectShell() {
  if (link) return;
  const p = chrome.runtime.connect({ name: 'brain' });
  link = p;
  p.onMessage.addListener((m) => brain.postMessage(m));
  p.onDisconnect.addListener(() => {
    if (link === p) link = null;
    setTimeout(connectShell, 1000); // Chrome stopped the background script: this starts it again
  });
  for (const m of unsent.splice(0)) p.postMessage(m);
}
function startBrain() {
  if (!brain) {
    brain = new Worker('dist/brain.js', { type: 'module' });
    brain.onmessage = (e) => toShell(e.data);
    brain.onerror = (e) => toShell({ event: 'failed', error: e.message || 'the brain did not start' });
    setInterval(() => link?.postMessage({ event: 'alive' }), ALIVE_MS);
  }
  connectShell();
}

const OPS = {
  // Load a link; ok once the page's content script reports in (its document is ready)
  load: ({ key, url, timeoutMs }) => {
    const f = frameFor(key);
    f.ready = false;
    f.state = { url, title: '', loading: true };
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        f.readyWaiter = null;
        resolve({ ok: false, error: 'nothing readable in a frame' });
      }, timeoutMs);
      f.readyWaiter = () => {
        clearTimeout(timer);
        f.readyWaiter = null;
        resolve({ ok: true, state: f.state });
      };
      f.el.src = url;
    });
  },
  state: ({ key }) => ({ state: frames.get(key)?.state ?? { url: 'about:blank', title: '', loading: false } }),
  run: ({ key, name, arg }) => {
    const f = frames.get(key);
    if (!f?.ready) return { error: 'the frame has no page' };
    const call = callSeq++;
    return new Promise((resolve) => {
      f.calls.set(call, { resolve: (d) => resolve(d.error ? { error: d.error } : { result: d.result }) });
      f.el.contentWindow.postMessage({ board: 'run', call, name, arg }, '*');
    });
  },
  back: ({ key }) => {
    const f = frames.get(key);
    if (!f?.ready) return { ok: false, error: 'nothing to go back to' };
    f.el.contentWindow.postMessage({ board: 'back' }, '*');
    return { ok: true };
  },
  close: ({ key }) => {
    const f = frames.get(key);
    frames.delete(key);
    for (const c of f?.calls.values() ?? []) c.resolve({ error: 'closed' });
    f?.el.remove();
    return { ok: true };
  },
};

// ---------- the mic ----------
// Open only while you hold the key, unless you chose to keep it ready in the settings (then the last
// 0.3s is always kept, so a word begun just before the key went down still makes it in). Sound never
// leaves this computer: it goes to the speech model in the brain's worker.
const RATE = 16000; // what Parakeet wants
// The mic is taken as it is: at its own rate, with none of Chrome's voice processing. Chrome's noise
// removal and its squeeze to 16kHz while recording took most of the sound above 3kHz (the p, s and t
// sounds: "pull up" was heard as "follow up"); raw recordings were heard right (2026-12-24). The
// recording is brought to 16kHz once, when you let go, by the browser's own resampler.
let RAW = 48000; // the mic's rate, set when it opens
const preroll = () => RAW * 0.3;
const TAIL_MS = 100; // the last word's end, after you let go
const MAX_SECS = 60;
const mic = { ctx: null, recent: [], recentLen: 0, recording: null, starting: null, error: null };

function micInit() {
  if (mic.ctx) return Promise.resolve({ ok: true });
  mic.starting ??= (async () => {
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { channelCount: 1, echoCancellation: false, noiseSuppression: false, autoGainControl: false },
      });
      const ctx = new AudioContext();
      RAW = ctx.sampleRate;
      await ctx.audioWorklet.addModule('capture-worklet.js');
      const capture = new AudioWorkletNode(ctx, 'capture');
      ctx.createMediaStreamSource(stream).connect(capture);
      capture.port.onmessage = (e) => onChunk(e.data);
      if (ctx.state !== 'running') await ctx.resume();
      stream.getAudioTracks()[0].addEventListener('ended', () => {
        mic.ctx = null;
        mic.error = 'mic disconnected';
      });
      mic.ctx = ctx;
      mic.stream = stream;
      mic.error = null;
      return { ok: true };
    } catch (err) {
      mic.error = err.name === 'NotAllowedError' ? 'not allowed' : `${err.name}: ${err.message}`;
      return { ok: false, error: mic.error };
    } finally {
      mic.starting = null;
    }
  })();
  return mic.starting;
}

function micClose() {
  mic.stream?.getTracks().forEach((t) => t.stop());
  mic.ctx?.close().catch(() => {});
  mic.ctx = mic.stream = null;
  mic.recent = [];
  mic.recentLen = 0;
}

function onChunk(chunk) {
  if (mic.recording) {
    if (mic.recording.len < RAW * MAX_SECS) {
      mic.recording.chunks.push(chunk);
      mic.recording.len += chunk.length;
    }
    return;
  }
  mic.recent.push(chunk);
  mic.recentLen += chunk.length;
  while (mic.recent.length > 1 && mic.recentLen - mic.recent[0].length >= preroll()) mic.recentLen -= mic.recent.shift().length;
}

// The recording at the mic's rate → 16kHz (the browser's resampler, filtered properly)
async function to16k(chunks) {
  const n = chunks.reduce((k, c) => k + c.length, 0);
  const raw = new Float32Array(n);
  let at = 0;
  for (const c of chunks) {
    raw.set(c, at);
    at += c.length;
  }
  if (RAW === RATE || !n) return raw;
  const off = new OfflineAudioContext(1, Math.ceil((n * RATE) / RAW), RATE);
  const buf = off.createBuffer(1, n, RAW);
  buf.copyToChannel(raw, 0);
  const src = off.createBufferSource();
  src.buffer = buf;
  src.connect(off.destination);
  src.start();
  return (await off.startRendering()).getChannelData(0);
}

// Float samples → 16-bit, as base64 (half the size of floats; plenty for speech)
async function encode(chunks) {
  const f = await to16k(chunks);
  const n = f.length;
  const out = new Int16Array(n);
  for (let i = 0; i < n; i++) out[i] = Math.max(-1, Math.min(1, f[i])) * 32767;
  const bytes = new Uint8Array(out.buffer);
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return { audio: btoa(bin), samples: n };
}

// ---------- the voice ----------
let sound = null; // { ctx, until: when what's queued ends }
function quiet() {
  speechSynthesis.cancel();
  sound?.ctx.close().catch(() => {});
  sound = null;
}

Object.assign(OPS, {
  micInit: () => micInit(),
  micStart: async () => {
    const r = await micInit();
    if (!r.ok) return r;
    mic.recording = { chunks: [...mic.recent], len: mic.recentLen, at: Date.now() };
    mic.recent = [];
    mic.recentLen = 0;
    return { ok: true };
  },
  micEnd: async ({ keep }) => {
    if (!mic.recording) return { ok: false, error: 'not recording' };
    await new Promise((r) => setTimeout(r, TAIL_MS));
    const rec = mic.recording;
    mic.recording = null;
    if (!keep) micClose();
    return { ok: true, ...(await encode(rec.chunks)), heldMs: Date.now() - rec.at, rate: RAW };
  },
  micCancel: ({ keep }) => {
    mic.recording = null;
    if (!keep) micClose();
    return { ok: true };
  },
  brain: () => {
    startBrain();
    return { ok: true };
  },
  // Eudler's voice: the computer's own. A new reply, or the talk key (hush), stops the last.
  say: ({ text }) => {
    quiet();
    speechSynthesis.speak(new SpeechSynthesisUtterance(text));
    return { ok: true };
  },
  // Or sound made elsewhere (see background.js), in parts: each starts where the last one ends
  play: ({ audio, rate, first }) => {
    if (first) quiet();
    // (at the sound's own rate: a buffer at another rate than its context is stretched by straight lines
    // between samples, which put a harsh false treble 25 dB above what it should be)
    sound ??= { ctx: new AudioContext({ sampleRate: rate }), until: 0 };
    const { ctx } = sound;
    const pcm = new Int16Array(Uint8Array.from(atob(audio), (c) => c.charCodeAt(0)).buffer);
    const buf = ctx.createBuffer(1, pcm.length, rate);
    buf.copyToChannel(Float32Array.from(pcm, (x) => x / 32768), 0);
    const src = ctx.createBufferSource();
    src.buffer = buf;
    src.connect(ctx.destination);
    const at = Math.max(ctx.currentTime, sound.until);
    src.start(at);
    sound.until = at + buf.duration;
    return { ok: true };
  },
  hush: () => {
    quiet();
    return { ok: true };
  },
  // A soft two-note chime, for an urgent suggestion only
  chime: () => {
    const ctx = new AudioContext();
    const note = (freq, at) => {
      const t = ctx.currentTime + at;
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.frequency.setValueAtTime(freq, t);
      gain.gain.setValueAtTime(0, t);
      gain.gain.linearRampToValueAtTime(0.06, t + 0.01);
      gain.gain.exponentialRampToValueAtTime(0.0001, t + 0.6);
      osc.connect(gain).connect(ctx.destination);
      osc.start(t);
      osc.stop(t + 0.65);
    };
    note(880, 0);
    note(1318.5, 0.14);
    setTimeout(() => ctx.close(), 1200);
    return { ok: true };
  },
});

chrome.runtime.onMessage.addListener((m, from, reply) => {
  if (from.id !== chrome.runtime.id || from.tab) return false; // only the extension's own scripts
  if (m.to === 'offscreen' && OPS[m.op]) {
    Promise.resolve(OPS[m.op](m)).then(reply, (e) => reply({ error: String(e?.message ?? e) }));
    return true;
  }
  return false;
});
