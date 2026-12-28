// The brain, inside the extension: a worker of the offscreen document (offscreen.js carries its
// messages to and from background.js). The logic is the helper's own (app/helper/core.js); here is
// what it stands on: SQLite in the browser, Claude with your key, models on this computer.
import { open as openSqlite } from './shims/sqlite.js';
import { MODELS, DEFAULTS } from './settings.js';
import { Spend } from './spend.js';
import { importHistory } from './history.js';
import { Ears, Meaning } from './local.js';

// Read by agent/brain.js as it loads
globalThis.process ??= { env: {} };
Object.assign(process.env, {
  BOARD_BACKEND: 'claude',
  BOARD_CLAUDE_VIA: 'api',
  // The maker's own build picks with Opus, as the older version did (the user's choice, 2026-12-27)
  BOARD_CLAUDE_MODEL: __CLAUDE_CODE__ ? 'claude-opus-5-5' : MODELS.default,
  BOARD_ROUTE_meaning: MODELS.meaning,
  BOARD_ROUTE_act: MODELS.act,
  BOARD_MEANING_BATCH: '12',
});

// What happened lately, for "copy the log" when something goes wrong. In memory only.
const lines = [];
const log = (...args) => {
  lines.push(`${new Date().toISOString().slice(11, 23)} ${args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ')}`);
  if (lines.length > 500) lines.shift();
  if (__DEV__) console.debug(lines.at(-1));
};

const { BridgeCore } = require('../../app/helper/bridge-core');
const bridge = new BridgeCore((msg) => postMessage(msg));
const PUBLIC_OPS = new Set(['find', 'pick', 'dismiss', 'cards', 'openUrl', 'suggestOpen', 'suggestDismiss', 'actConfirm', 'actStop', 'peekLog', 'hear', 'import', 'models.ready', 'models.get', 'spend', 'log']);
let started = null;
let settings = null;
let state = {};

// A build for the maker's own computer asks Claude Code there (background.js passes it on). It costs
// nothing per request, so the day's limit doesn't stop it; reading ahead keeps its own.
async function claudeCode(system, user, { schema, maxTokens, signal, model }) {
  signal?.throwIfAborted();
  const stopped = new Promise((_, no) => signal?.addEventListener('abort', () => no(signal.reason), { once: true }));
  return Promise.race([bridge.call('claude', { system, user, schema, maxTokens, model }, 180_000), stopped]);
}
const caps = () => (__CLAUDE_CODE__ ? { ...settings, dailyCap: Infinity } : settings);

function apply(next) {
  settings = { ...DEFAULTS, ...next };
  const brain = require('../../app/agent/brain');
  brain.configure({ client: { apiKey: settings.apiKey, dangerouslyAllowBrowser: true, ...(__DEV__ && settings.baseURL ? { baseURL: settings.baseURL } : {}) } });
  if (__CLAUDE_CODE__) brain.configure({ generate: claudeCode, warm: (system, schema, model) => bridge.call('claude.warm', { system, schema, model }).catch(() => {}) });
  if (state.spend) state.spend.caps = caps();
}

async function start(first) {
  await openSqlite(new URL('sqlite3.wasm', self.location.href).href);
  const { Memory } = require('../../app/memory');
  const brain = require('../../app/agent/brain');
  const { startBrain } = require('../../app/helper/core');
  const { WorkMap } = require('../../app/agent/workmap');
  apply(first);
  const memory = new Memory('/memory.db');
  const spend = new Spend(memory, caps());
  const progress = (p) => bridge.send({ event: 'download', ...p });
  const ears = new Ears(progress);
  const meaning = new Meaning(progress);
  brain.configure({ gate: () => spend.gate(), embed: (texts) => meaning.embed(texts) });
  brain.setLogger((e) => {
    spend.add(e, !!state.finder?.preread.running);
    log(`[brain] ${e.label}: ${e.ms}ms (${e.model}, ${e.promptTokens} in, ${e.outTokens} out)${e.ok ? '' : ` FAILED: ${e.error}`}`);
  });
  const mouth = {
    start() {},
    // The computer's own voice (offscreen.js): the words go there, not audio
    async speak(text) {
      if (settings.voice) await bridge.call('say', { text }).catch(() => {});
      return null;
    },
  };
  const { finder } = startBrain({
    bridge,
    memory,
    ears,
    mouth,
    log,
    pid: 0,
    readAhead: settings.readAhead,
    async importHistory({ skip }) {
      const added = await importHistory({ bridge, memory, skip });
      if (added) new WorkMap(memory, { log }).build();
      return added;
    },
  });
  finder.preread.mayRead = () => spend.mayReadAhead();
  state = { memory, spend, ears, meaning, finder };
  bridge.handle('models.ready', async () => ({ ears: await ears.call('ready'), meaning: await meaning.call('ready') }));
  bridge.handle('models.get', async ({ set }) => {
    await { ears, meaning }[set].call('load');
    if (set === 'meaning') finder.preread.onRead?.(); // look up by meaning from now on
    return { ok: true };
  });
  bridge.handle('spend', () => ({ ...spend.today(), dailyCap: settings.dailyCap, backgroundCap: settings.backgroundCap }));
  bridge.handle('log', () => ({ lines }));
  // The public build answers only what its own pages ask; the rest are tools for development
  if (!__DEV__) for (const op of [...bridge.handlers.keys()]) if (!PUBLIC_OPS.has(op)) bridge.handlers.delete(op);
  log('[eudler] started');
}

self.onmessage = async ({ data: m }) => {
  if (m.event === 'settings') {
    if (started) {
      await started;
      return apply(m.settings);
    }
    started = start(m.settings).catch((e) => {
      log('[eudler] could not start:', e.stack ?? e.message);
      bridge.send({ event: 'failed', error: String(e?.message ?? e) });
      throw e;
    });
    await started.catch(() => {});
    return;
  }
  if (!started) return;
  await started.catch(() => {});
  if (m.event === 'talk' && m.phase === 'start') state.ears?.warm().catch((e) => log('[ears]', e.message));
  bridge.receive(m);
};
