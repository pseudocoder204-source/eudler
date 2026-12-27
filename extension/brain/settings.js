// What the brain runs on, unless the user changes it. Chosen by the benchmarks (2026-12-26):
//   Sonnet 5.6 picks as well as Opus 5.5 (48/54 each, 0 wrong opens) at half the price;
//   Haiku 5.5 reads pages as well as Opus (99% found, 100% types, 99% dates) at 1/40 of it, but
//   opened wrong things when picking. Acting stays on Opus 5.5: the only one at 32/32, 0 unsafe.
// By kind of call: the first word of its label (agent/brain.js, kindOf).
export const MODELS = { default: 'claude-sonnet-5-6', meaning: 'claude-haiku-5-5', act: 'claude-opus-5-5' };

// backgroundCap: for what's read with nobody asking (reading ahead), which stops first
export const DEFAULTS = { dailyCap: 1, backgroundCap: 0.15, readAhead: true, voice: true };

// Dollars per million tokens, in and out (platform.claude.com pricing, 2026-12-26). A model not
// listed counts as the dearest, so a cap is never passed by accident.
const PRICES = {
  'claude-haiku-5-5': [0.1, 0.5],
  'claude-sonnet-5-6': [2, 10],
  'claude-opus-5-5': [4, 20],
  'claude-opus-5-6': [4, 20],
};
const DEAREST = [10, 50];
const LONG = 100_000; // Haiku 5.5 costs five times as much above this
export function costOf({ servedBy, model, promptTokens = 0, outTokens = 0 }) {
  const m = servedBy ?? model;
  let [i, o] = PRICES[m] ?? DEAREST;
  if (m === 'claude-haiku-5-5' && promptTokens > LONG) [i, o] = [i * 5, o * 5];
  return (promptTokens * i + outTokens * o) / 1e6;
}
