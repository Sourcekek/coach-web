// The cost meter: what this page has spent so far, from each provider's own usage report and its
// list price. An estimate: the providers' bills are the real figures. Prices checked on Dec 11 2026
// at platform.claude.com/docs/en/about-claude/pricing and deepgram.com/pricing.
export const PRICES_AS_OF = 'Dec 11 2026';

/** Anthropic, dollars per million tokens: input, a 5-minute cache write, a cache hit, output. */
export const ANTHROPIC = Object.freeze({
  'claude-sonnet-5-5': { input: 2, write: 2.5, hit: 0.10, output: 10 },
  'claude-opus-5-5': { input: 4, write: 5, hit: 0.20, output: 20 },
  // models Anthropic's refusal fallback may hand an answer to (their cache hits cost 0.1x input)
  'claude-sonnet-5': { input: 2, write: 2.5, hit: 0.20, output: 10 },
  'claude-opus-5': { input: 5, write: 6.25, hit: 0.50, output: 25 },
  'claude-opus-4-8': { input: 5, write: 6.25, hit: 0.50, output: 25 },
});
export const FAST_MODE = 2; // Claude Opus 5.5 at fast speed: $8 / $40, with the caching multipliers on top
export const WEB_SEARCH = 0.01; // $10 per 1,000 searches
/** Deepgram Nova-3 streaming, English, pay as you go: dollars a minute for each channel (a promotional
 *  price on Dec 11 2026; it was $0.0077), and the add-ons on top: key terms, and speaker separation
 *  (room mode). Two channels on a call: the other side and me; room mode sends one. */
export const DEEPGRAM = Object.freeze({ perMinute: 0.0048, keytermsPerMinute: 0.0013, diarizePerMinute: 0.0020, channels: 2 });

/** Dollars for one Anthropic call (a usage record from AnthropicEngine's onUsage). With a refusal
 *  fallback, usage.iterations lists each attempt: the declined ones at the model asked for, the one
 *  that answered at the model that took over. */
export function anthropicDollars(rec) {
  const u = rec.usage || {};
  const attempts = Array.isArray(u.iterations) && u.iterations.length ? u.iterations : [u];
  let total = 0;
  for (const a of attempts) {
    const model = a.model || (a.type === 'fallback_message' || attempts.length === 1 ? rec.served : rec.model);
    const p = ANTHROPIC[model] || ANTHROPIC[rec.model] || ANTHROPIC['claude-opus-5-5'];
    const speed = a.speed || u.speed || rec.speed;
    const k = speed === 'fast' && model === 'claude-opus-5-5' ? FAST_MODE : 1;
    total += k * ((a.input_tokens || 0) * p.input + (a.cache_creation_input_tokens || 0) * p.write
      + (a.cache_read_input_tokens || 0) * p.hit + (a.output_tokens || 0) * p.output) / 1e6;
  }
  return total + (u.server_tool_use?.web_search_requests || 0) * WEB_SEARCH;
}

/** Dollars for `seconds` of audio streamed to Deepgram (two channels unless said otherwise). Each
 *  channel is billed, add-ons included. */
export function deepgramDollars(seconds, { keyterms = false, channels = DEEPGRAM.channels, diarize = false } = {}) {
  return (seconds / 60) * channels * (DEEPGRAM.perMinute + (keyterms ? DEEPGRAM.keytermsPerMinute : 0) + (diarize ? DEEPGRAM.diarizePerMinute : 0));
}

/** "two channels, key terms" / "one room microphone, speaker separation" for the audio parts sent. */
function audioWords(parts) {
  const used = parts.filter(p => p.seconds > 0), room = used.filter(p => p.channels === 1).length;
  const what = !room ? 'two channels' : room === used.length ? 'one room microphone, speaker separation' : 'calls and a room microphone';
  return what + (used.some(p => p.keyterms) ? ', key terms' : '');
}

/** "$0.42"; "under $0.01" for a start. */
export function dollars(x) {
  if (x > 0 && x < 0.005) return 'under $0.01';
  return `$${x.toFixed(2)}`;
}

/** Adds up the 'usage' messages on the bus and, from `deepgram()`, the audio sent so far (one
 *  {seconds, channels, keyterms, diarize} or a list of them, one per listening session); publishes
 *  {total, anthropic, deepgram, answers, searches, minutes, text, detail} as a 'cost' message. */
export class CostMeter {
  constructor({ bus, deepgram = () => [] }) {
    this.bus = bus;
    this.deepgram = deepgram;
    this.anthropic = 0;
    this.answers = 0;
    this.searches = 0;
    this.off = bus.on(m => { if (m.kind === 'usage') this.add(m.payload); });
  }

  add(rec) {
    this.anthropic += anthropicDollars(rec);
    if (!rec.dropped) this.answers += 1; // a dropped full answer costs its prompt but isn't an answer
    this.searches += rec.usage?.server_tool_use?.web_search_requests || 0;
    this.publish();
  }

  snapshot() {
    const parts = [].concat(this.deepgram() || []);
    const minutes = parts.reduce((a, p) => a + (p.seconds || 0), 0) / 60;
    const deepgram = parts.reduce((a, p) => a + deepgramDollars(p.seconds || 0, p), 0);
    const total = this.anthropic + deepgram;
    const calls = `${this.answers} answer${this.answers === 1 ? '' : 's'}${this.searches ? `, ${this.searches} web search${this.searches === 1 ? '' : 'es'}` : ''}`;
    return {
      total, anthropic: this.anthropic, deepgram, answers: this.answers, searches: this.searches, minutes,
      text: `≈ ${dollars(total)}`,
      detail: `About ${dollars(total)} so far: Anthropic ${dollars(this.anthropic)} (${calls}), Deepgram ${dollars(deepgram)} `
        + `(${minutes.toFixed(1)} min, ${audioWords(parts)}). List prices of ${PRICES_AS_OF}; the providers' bills are the real figures.`,
    };
  }

  publish() { this.bus.emit('cost', this.snapshot()); }

  destroy() { this.off(); }
}
