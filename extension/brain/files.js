// The models' files: downloaded once from Hugging Face at a fixed version, checked against their
// known hash, and kept in the extension's private storage.
const HF = 'https://huggingface.co';
const EARS = `${HF}/istupakov/parakeet-tdt-0.6b-v3-onnx/resolve/14bad591109f9512ad41f964d38c55b3c5d4a67e`;
const MEANING = `${HF}/nomic-ai/nomic-embed-text-v1.5/resolve/e9b6763023c676ca8431644204f50c2b100d9aab`;
export const SETS = {
  ears: [
    { name: 'ears-encoder.onnx', url: `${EARS}/encoder-model.int8.onnx`, size: 636386400, sha256: '9aae7296cc0207f48dab8f983a8a359ec21cf7bdc224d0e70af1a817681cc441' },
    { name: 'ears-decoder.onnx', url: `${EARS}/decoder_joint-model.int8.onnx`, size: 23543873, sha256: '4a4a463225c6fb65618ce2d26b4a38e825a372a170b7dcbc1cd23a3e6d6dc5b0' },
    { name: 'ears-vocab.txt', url: `${EARS}/vocab.txt`, size: 93939 },
  ],
  meaning: [
    { name: 'meaning.onnx', url: `${MEANING}/onnx/model_int8.onnx`, size: 137296292, sha256: 'b4342336debaea79de872370664b0aaeb67dea4605513d00ee236ea871a81f27' },
    { name: 'meaning-vocab.txt', url: `${MEANING}/vocab.txt`, size: 231508 },
  ],
};

const folder = async () => (await navigator.storage.getDirectory()).getDirectoryHandle('models', { create: true });
async function have(dir, f) {
  try {
    const file = await (await dir.getFileHandle(f.name)).getFile();
    return file.size === f.size ? file : null;
  } catch {
    return null;
  }
}

// Whether a set is here already (nothing is downloaded)
export async function ready(set) {
  const dir = await folder();
  for (const f of SETS[set]) if (!(await have(dir, f))) return false;
  return true;
}

// The set's files, downloading what's missing. progress(bytes so far, all bytes)
export async function get(set, progress = () => {}) {
  const dir = await folder();
  const total = SETS[set].reduce((n, f) => n + f.size, 0);
  let done = 0;
  const out = {};
  for (const f of SETS[set]) {
    let file = await have(dir, f);
    if (!file) {
      const res = await fetch(f.url, { credentials: 'omit' });
      if (!res.ok) throw new Error(`the ${set} model didn't download (${res.status})`);
      // Written under another name until it's whole and checked: a cut-off download is never used
      const part = await dir.getFileHandle(`${f.name}.part`, { create: true });
      const w = await part.createWritable();
      let got = 0;
      const reader = res.body.getReader();
      for (;;) {
        const { value, done: end } = await reader.read();
        if (end) break;
        await w.write(value);
        got += value.length;
        progress(done + got, total);
      }
      await w.close();
      const whole = await part.getFile();
      let ok = whole.size === f.size;
      if (ok && f.sha256) {
        const h = await crypto.subtle.digest('SHA-256', await whole.arrayBuffer());
        ok = [...new Uint8Array(h)].map((x) => x.toString(16).padStart(2, '0')).join('') === f.sha256;
      }
      if (!ok) {
        await dir.removeEntry(part.name);
        throw new Error(`the ${set} model arrived damaged; it will be downloaded again`);
      }
      await part.move(f.name);
      file = await have(dir, f);
    }
    done += f.size;
    progress(done, total);
    out[f.name] = file;
  }
  return out;
}
