// BERT's word pieces (uncased), what nomic-embed-text reads: words split at punctuation, then into
// the longest pieces the vocabulary has.
const PUNCT = /[\p{P}\p{S}]/u;
const CJK = /[\u4e00-\u9fff\u3400-\u4dbf\uf900-\ufaff]/u;

export class Tokenizer {
  constructor(vocab) {
    this.ids = new Map(vocab.split('\n').map((w, i) => [w.replace(/\r$/, ''), i]));
    [this.pad, this.unk, this.cls, this.sep] = ['[PAD]', '[UNK]', '[CLS]', '[SEP]'].map((t) => this.ids.get(t));
  }
  words(text) {
    const s = text.toLowerCase().normalize('NFD').replace(/\p{Mn}/gu, '').replace(/[\p{Cc}\p{Cf}\ufffd]/gu, (c) => (/\s/.test(c) ? ' ' : ''));
    let out = '';
    for (const c of s) out += PUNCT.test(c) || CJK.test(c) ? ` ${c} ` : c;
    return out.split(/\s+/).filter(Boolean);
  }
  encode(text, max = 256) {
    const out = [this.cls];
    for (const w of this.words(text)) {
      const chars = [...w];
      const pieces = [];
      let at = 0;
      while (at < chars.length) {
        let end = chars.length;
        let id;
        for (; end > at; end--) {
          id = this.ids.get((at ? '##' : '') + chars.slice(at, end).join(''));
          if (id !== undefined) break;
        }
        if (id === undefined) break;
        pieces.push(id);
        at = end;
      }
      out.push(...(at < chars.length || chars.length > 100 ? [this.unk] : pieces));
      if (out.length >= max - 1) break;
    }
    return [...out.slice(0, max - 1), this.sep];
  }
}
