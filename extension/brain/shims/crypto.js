// createHash('sha1') as the agent code uses it (cache keys, not security): the browser's own is async.
function sha1(bytes) {
  const n = bytes.length;
  const words = new Uint32Array((((n + 8) >> 6) + 1) << 4);
  for (let i = 0; i < n; i++) words[i >> 2] |= bytes[i] << (24 - (i & 3) * 8);
  words[n >> 2] |= 0x80 << (24 - (n & 3) * 8);
  words[words.length - 2] = Math.floor(n / 0x20000000);
  words[words.length - 1] = n << 3;
  const h = new Uint32Array([0x67452301, 0xefcdab89, 0x98badcfe, 0x10325476, 0xc3d2e1f0]);
  const w = new Uint32Array(80);
  const rot = (x, k) => (x << k) | (x >>> (32 - k));
  for (let at = 0; at < words.length; at += 16) {
    let [a, b, c, d, e] = h;
    for (let i = 0; i < 80; i++) {
      w[i] = i < 16 ? words[at + i] : rot(w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16], 1);
      const f = i < 20 ? (b & c) | (~b & d) : i < 40 ? b ^ c ^ d : i < 60 ? (b & c) | (b & d) | (c & d) : b ^ c ^ d;
      const k = [0x5a827999, 0x6ed9eba1, 0x8f1bbcdc, 0xca62c1d6][Math.floor(i / 20)];
      const t = (rot(a, 5) + f + e + k + w[i]) | 0;
      e = d; d = c; c = rot(b, 30); b = a; a = t;
    }
    h[0] += a; h[1] += b; h[2] += c; h[3] += d; h[4] += e;
  }
  const out = new Uint8Array(20);
  for (let i = 0; i < 20; i++) out[i] = h[i >> 2] >>> (24 - (i & 3) * 8);
  return out;
}

export function createHash(kind) {
  if (kind !== 'sha1') throw new Error(`no ${kind} here`);
  let text = '';
  return {
    update(s) {
      text += s;
      return this;
    },
    digest(as) {
      const b = sha1(new TextEncoder().encode(text));
      if (as === 'hex') return [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
      return btoa(String.fromCharCode(...b)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    },
  };
}
export default { createHash };
