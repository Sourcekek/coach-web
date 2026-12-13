// Coach's answer engine in the page: the person's own Anthropic key, called straight from this
// browser and streamed, with the settings of Coach's ApiEngine.stream (engines.py):
//   - the cue: Claude Sonnet 5.5, no thinking before the reply (thinking: between_tools);
//   - the full answer: Claude Opus 5.5 at fast speed (with All day on: standard speed unless chosen),
//     and on the search lane two web searches at most;
//   - every lane: low effort, the system prompt and prep prompt-cached, Anthropic's server-side
//     refusal fallback, and Coach's output caps (300 / 900 tokens, twice that for longer replies).
// Plain fetch and the API's documented server-sent events: no packages in the page.
//
// The API takes a request from a browser only with the anthropic-dangerous-direct-browser-access
// header. The key is the person's own, typed into this page and held in memory only.

export const ANTHROPIC_VERSION = '2026-10-21';
export const MODELS = Object.freeze({ fast: 'claude-sonnet-5-5', deep: 'claude-opus-5-5', search: 'claude-opus-5-5' });
export const FALLBACK_BETA = 'server-side-fallback-2026-07-01';
// Coach sends web_search_20260209; the Claude API docs (Dec 2026) list 20260318 as the current type.
export const WEB_SEARCH = Object.freeze({ type: 'web_search_20260318', name: 'web_search', max_uses: 2 });
const NO_THINKING = new Set(['claude-sonnet-5-5']); // the models that take thinking: between_tools
const FAST_SPEED = new Set(['claude-opus-5-5']); // the models that take speed: fast
// The models whose thinking can't be turned off and counts against max_tokens. Their full and
// web-checked answers get the cap Coach gives such models (lane_max_tokens 4000 in its
// providers.json), or an answer can stop mid-sentence: live, one of four Opus 5.5 answers hit 900.
const ALWAYS_THINKS = new Set(['claude-opus-5-5']);
export const IDLE_TIMEOUT_S = 40; // Coach's client timeout: nothing received for this long ends the call

export class EngineError extends Error {
  constructor(message, code = '') { super(message); this.name = 'EngineError'; this.code = code; }
}

/** The Messages request for one lane. replyRoom: 1, or 2 when the person asked for longer replies. */
export function messageRequest(lane, system, user, { models = MODELS, replyRoom = 1, fastSpeed = true } = {}) {
  const model = models[lane];
  const body = {
    model,
    max_tokens: (lane === 'fast' ? 300 : ALWAYS_THINKS.has(model) ? 4000 : 900) * replyRoom,
    system: [{ type: 'text', text: system, cache_control: { type: 'ephemeral' } }],
    messages: [{ role: 'user', content: user }],
    output_config: { effort: 'low' },
    fallbacks: 'default',
    stream: true,
  };
  if (lane === 'fast') {
    if (NO_THINKING.has(model)) body.thinking = { type: 'between_tools' }; // no thinking pause before the cue
  } else if (fastSpeed && FAST_SPEED.has(model)) body.speed = 'fast';
  if (lane === 'search') body.tools = [{ ...WEB_SEARCH }];
  return body;
}

export function requestHeaders(key, { beta = true } = {}) {
  const h = {
    'content-type': 'application/json',
    'x-api-key': key,
    'anthropic-version': ANTHROPIC_VERSION,
    'anthropic-dangerous-direct-browser-access': 'true',
  };
  if (beta) h['anthropic-beta'] = FALLBACK_BETA;
  return h;
}

/** A plain sentence for an API error (HTTP status, or an error event inside the stream). */
export function errorFor(status, type = '', message = '', model = '') {
  if (/^CORS requests are not allowed/i.test(message)) {
    return new EngineError('Anthropic blocks calls from a web page for this organization (a data-retention or '
      + 'encryption-key setting); use a key from another organization or workspace', 'cors');
  }
  if (status === 401 || type === 'authentication_error') return new EngineError('That Anthropic key was not accepted', 'needs-key');
  if (status === 403 || status === 404 || type === 'permission_error' || type === 'not_found_error') {
    return new EngineError(`This account has no access to that model (${model})`, 'model');
  }
  if (status === 429 || type === 'rate_limit_error') return new EngineError('Anthropic says too many requests or no credit left; try again shortly', 'rate');
  if (status === 529 || type === 'overloaded_error') return new EngineError('Anthropic is overloaded right now; try again shortly', 'overloaded');
  if (status === 413 || type === 'request_too_large') return new EngineError('The prep and transcript are too large for one request', 'too-large');
  if (status === 400 || type === 'invalid_request_error') return new EngineError(`Anthropic refused the request: ${message.slice(0, 120)}`, 'request');
  return new EngineError(`Anthropic answered ${status || type}${message ? `: ${message.slice(0, 100)}` : ''}`, 'server');
}

async function apiError(res, model) {
  let type = '', message = '';
  try { const j = await res.json(); type = j?.error?.type || ''; message = j?.error?.message || ''; } catch {}
  return errorFor(res.status, type, message, model);
}

/** Server-sent events from a response body: {event, data} for each complete event. onChunk runs
 *  whenever bytes arrive (the idle timer). */
export async function* sseEvents(stream, onChunk = () => {}) {
  const reader = stream.pipeThrough(new TextDecoderStream()).getReader();
  let buf = '', event = '', data = [];
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return;
      onChunk();
      buf += value;
      const hold = buf.endsWith('\r') ? 1 : 0; // may be the first half of \r\n
      const lines = buf.slice(0, buf.length - hold).split(/\r\n|\r|\n/);
      buf = lines.pop() + buf.slice(buf.length - hold);
      for (const line of lines) {
        if (!line) {
          if (data.length) yield { event: event || 'message', data: data.join('\n') };
          event = ''; data = [];
        } else if (line[0] !== ':') {
          const c = line.indexOf(':');
          const field = c < 0 ? line : line.slice(0, c);
          const v = c < 0 ? '' : line.slice(c + 1).replace(/^ /, '');
          if (field === 'event') event = v;
          else if (field === 'data') data.push(v);
        }
      }
    }
  } finally {
    reader.cancel().catch(() => {});
  }
}

function mergeUsage(into, u) {
  if (u) for (const [k, v] of Object.entries(u)) if (v != null) into[k] = v;
}

export class AnthropicEngine {
  /** opts: key: () => the key (read at each call, so a key pasted later is used); url: the API base
   *  (the local stand-in in development); models; replyRoom(lane) -> 1 | 2; speed(lane) -> 'fast' |
   *  'standard', read at each call (fast applies only where the model has it); onUsage(record) after
   *  each call, for the cost meter; fetch and idleTimeoutS for the tests. */
  constructor({ key, url = 'https://api.anthropic.com', models = MODELS, replyRoom = () => 1, speed = () => 'fast', onUsage = () => {},
                fetch: f = (...a) => globalThis.fetch(...a), idleTimeoutS = IDLE_TIMEOUT_S } = {}) {
    this.name = 'anthropic';
    this.key = typeof key === 'function' ? key : () => key || '';
    this.url = url.replace(/\/$/, '');
    this.models = models;
    this.replyRoom = replyRoom;
    this.speed = speed;
    this.onUsage = onUsage;
    this.fetch = f;
    this.idleTimeoutS = idleTimeoutS;
  }

  available(lane) { return !!this.models[lane] && !!this.key(); }

  label(lane) { return (this.models[lane] || '').replace(/^claude-/, ''); }

  /** The reply's text as it streams. Throws an EngineError with a plain sentence when the call fails
   *  or Claude declines; stops quietly when `signal` aborts (the lane moved on). */
  async *stream(lane, system, user, signal) {
    const key = this.key();
    if (!key) throw new EngineError('No Anthropic key yet', 'needs-key');
    if (signal?.aborted) return;
    const body = messageRequest(lane, system, user, { models: this.models, replyRoom: this.replyRoom(lane), fastSpeed: this.speed(lane) === 'fast' });
    const ctrl = new AbortController();
    const rec = { lane, model: body.model, served: body.model, speed: body.speed || 'standard', usage: {}, chars: 0, complete: false, stop: null };
    let timer = null, started = false, reported = false, sent = false, cancelled = false;
    const report = () => {
      if (reported || !(started || (sent && cancelled))) return;
      reported = true;
      if (!started) {
        // The lane moved on before Anthropic answered (Coach starts the full answer with the cue and
        // drops it when there's nothing to answer). Anthropic had the request and read its prompt, so
        // count that, from its length: the system prompt as a cache read, the rest as input.
        rec.usage = { input_tokens: Math.ceil(String(user).length / 3), cache_read_input_tokens: Math.ceil(String(system).length / 3), output_tokens: 0 };
        rec.estimated = true;
        rec.dropped = true;
      } else if (!rec.complete) { // cut short: the final usage never came, so estimate the reply from its text
        rec.usage.output_tokens = Math.max(rec.usage.output_tokens || 0, Math.ceil(rec.chars / 4));
        rec.estimated = true;
      }
      try { this.onUsage(rec); } catch {}
    };
    const idle = () => {
      clearTimeout(timer);
      timer = setTimeout(() => ctrl.abort(new EngineError(`Anthropic sent nothing for ${this.idleTimeoutS} s`, 'timeout')), this.idleTimeoutS * 1000);
    };
    const onAbort = () => { clearTimeout(timer); cancelled = true; ctrl.abort(signal.reason); report(); };
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      idle();
      sent = true;
      let res = await this._post(body, key, ctrl.signal);
      if (res.status === 429 && body.speed === 'fast') {
        // Fast mode has a rate limit of its own: answer at standard speed rather than not at all.
        res.body?.cancel().catch(() => {});
        delete body.speed;
        rec.speed = 'standard';
        res = await this._post(body, key, ctrl.signal);
      }
      if (!res.ok) throw await apiError(res, body.model);
      started = true;
      let details = null;
      for await (const ev of sseEvents(res.body, idle)) {
        let d;
        try { d = JSON.parse(ev.data); } catch { continue; }
        if (d.type === 'content_block_delta') {
          if (d.delta?.type === 'text_delta' && d.delta.text) { rec.chars += d.delta.text.length; yield d.delta.text; }
        } else if (d.type === 'content_block_start') {
          const b = d.content_block || {};
          if (b.type === 'fallback' && b.to?.model) rec.served = b.to.model; // another model took over
          else if (b.type === 'text' && b.text) { rec.chars += b.text.length; yield b.text; }
        } else if (d.type === 'message_start') {
          rec.served = d.message?.model || rec.served;
          mergeUsage(rec.usage, d.message?.usage);
        } else if (d.type === 'message_delta') {
          rec.stop = d.delta?.stop_reason ?? rec.stop;
          details = d.delta?.stop_details ?? details;
          mergeUsage(rec.usage, d.usage);
        } else if (d.type === 'error') {
          throw errorFor(0, d.error?.type, d.error?.message || '', body.model);
        }
      }
      if (!rec.stop) throw new EngineError('The answer stopped before it finished', 'cut');
      rec.complete = true;
      if (rec.stop === 'refusal') {
        throw new EngineError(`Claude declined to answer this one${details?.category ? ` (${details.category})` : ''}`, 'refusal');
      }
    } catch (e) {
      if (ctrl.signal.reason instanceof EngineError) throw ctrl.signal.reason; // the idle timeout
      if (signal?.aborted || e instanceof EngineError) throw e;
      throw new EngineError("Anthropic isn't answering; check the internet connection (or this network blocks api.anthropic.com)", 'network');
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      if (!ctrl.signal.aborted) ctrl.abort();
      report(); // tokens are billed even when an answer is cut short
    }
  }

  _post(body, key, signal) {
    return this.fetch(`${this.url}/v1/messages`, { method: 'POST', headers: requestHeaders(key), body: JSON.stringify(body), signal });
  }
}

/** The free key check: is the key accepted, and may it use each model Coach calls? Reading a model's
 *  details calls no model and costs nothing. Resolves {ok, ms} or {ok: false, why, code}. */
export async function checkAnthropic({ url = 'https://api.anthropic.com', key, models = MODELS, timeoutS = 15,
                                       fetch: f = (...a) => globalThis.fetch(...a) } = {}) {
  const t0 = performance.now();
  try {
    for (const id of new Set(Object.values(models))) {
      const res = await f(`${url.replace(/\/$/, '')}/v1/models/${encodeURIComponent(id)}`,
        { headers: requestHeaders(key, { beta: false }), signal: AbortSignal.timeout(timeoutS * 1000) });
      if (!res.ok) { const e = await apiError(res, id); return { ok: false, why: e.message, code: e.code }; }
    }
    return { ok: true, ms: Math.round(performance.now() - t0) };
  } catch (e) {
    const why = e?.name === 'TimeoutError' ? 'Anthropic did not answer in time' : 'No answer: this network may block api.anthropic.com';
    return { ok: false, why, code: 'network' };
  }
}
