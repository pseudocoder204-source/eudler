// A worker with one of the models that run on this computer: 'ears' (Parakeet: speech to words) or
// 'meaning' (nomic-embed-text: lookup by meaning). Each has its own, so neither waits for the other
// or holds up the brain. Messages: { id, op, ... } → { id, result | error }; { progress } while
// downloading. On the processor, with threads: with these compact files it beat the graphics card
// (0.3-0.6s for a 5s clip against 1.5-2.6s), and it needs no particular one.
import * as ort from 'onnxruntime-web';
import { ParakeetModel } from 'parakeet.js';
import { get, ready } from './files.js';
import { Tokenizer } from './tokenizer.js';

const THREADS = Math.min(8, Math.max(1, Math.ceil((navigator.hardwareConcurrency || 4) / 2)));
(ort.default ?? ort).env.wasm.wasmPaths = new URL('ort/', self.location.href).href;
(ort.default ?? ort).env.wasm.numThreads = THREADS;
console.log = console.debug; // the library's chatter
// It also reports its warnings as errors ("Unknown CPU vendor"); real errors still go through
const realError = console.error;
console.error = (...a) => (/\[W:onnxruntime/.test(String(a[0])) ? console.debug(...a) : realError(...a));

let model = null;
const load = {
  async ears(progress) {
    const f = await get('ears', progress);
    const urls = Object.fromEntries(Object.entries(f).map(([k, v]) => [k, URL.createObjectURL(v)]));
    const m = await ParakeetModel.fromUrls({ encoderUrl: urls['ears-encoder.onnx'], decoderUrl: urls['ears-decoder.onnx'], tokenizerUrl: urls['ears-vocab.txt'], backend: 'wasm', preprocessorBackend: 'js', cpuThreads: THREADS });
    Object.values(urls).forEach((u) => URL.revokeObjectURL(u));
    return m;
  },
  async meaning(progress) {
    const f = await get('meaning', progress);
    const session = await ort.InferenceSession.create(new Uint8Array(await f['meaning.onnx'].arrayBuffer()), { executionProviders: ['wasm'] });
    return { session, words: new Tokenizer(await f['meaning-vocab.txt'].text()) };
  },
};
const loaded = (set) => {
  model ??= load[set]((done, total) => postMessage({ progress: { set, done, total } })).catch((e) => {
    model = null;
    throw e;
  });
  return model;
};

const OPS = {
  ready: ({ set }) => ready(set),
  load: async ({ set }) => {
    await loaded(set);
    return true;
  },
  async transcribe({ samples }) {
    const m = await loaded('ears');
    const t0 = performance.now();
    const r = await m.transcribe(samples, 16000, {});
    return { text: r.utterance_text ?? '', ms: Math.round(performance.now() - t0) };
  },
  // Texts → one vector each: the mean of the model's vectors for its pieces
  async embed({ texts }) {
    const { session, words } = await loaded('meaning');
    const out = [];
    const SIZE = 16;
    for (let at = 0; at < texts.length; at += SIZE) {
      const rows = texts.slice(at, at + SIZE).map((t) => words.encode(t));
      const n = Math.max(...rows.map((r) => r.length));
      const ids = new BigInt64Array(rows.length * n).fill(BigInt(words.pad));
      const mask = new BigInt64Array(rows.length * n);
      rows.forEach((r, i) => r.forEach((id, j) => {
        ids[i * n + j] = BigInt(id);
        mask[i * n + j] = 1n;
      }));
      const dims = [rows.length, n];
      const feeds = { input_ids: new ort.Tensor('int64', ids, dims), attention_mask: new ort.Tensor('int64', mask, dims), token_type_ids: new ort.Tensor('int64', new BigInt64Array(ids.length), dims) };
      const res = await session.run(feeds);
      const h = res[session.outputNames[0]];
      const size = h.dims[2];
      rows.forEach((r, i) => {
        const v = new Float32Array(size);
        for (let j = 0; j < r.length; j++) for (let k = 0; k < size; k++) v[k] += h.data[(i * n + j) * size + k] / r.length;
        out.push(v);
      });
      h.dispose?.();
    }
    return out;
  },
};
self.onmessage = async ({ data: m }) => {
  try {
    postMessage({ id: m.id, result: await OPS[m.op](m) });
  } catch (e) {
    postMessage({ id: m.id, error: String(e?.message ?? e) });
  }
};
