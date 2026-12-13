// Deepgram streaming speech-to-text, straight from the browser to Deepgram. The key goes in the
// WebSocket handshake as the subprotocol pair ['token', key] (Deepgram's documented browser method),
// never in the URL. One connection carries both sides: channel 0 is the other side, channel 1 my mic.
// In room mode (a phone on the table) one microphone hears everyone: the connection carries that one
// channel, and Deepgram's speaker separation labels each word with a speaker number.
//
// Adapter events (onEvent): open | result | speech_started | utterance_end | metadata | closed | error.
// result: {ch, text, isFinal, speechFinal, fromFinalize, start, end, words}; times are seconds of
// audio since this connection's first sample. With speaker separation each word has a `speaker`
// number, counted from 0 in the order the voices are first heard, and only within this connection.
// diarizer: {arch} once the first words arrive on a connection that asked for speaker separation:
// the diarizer's family, or null when the words came without speaker numbers.

export const DEEPGRAM_URL = 'wss://api.deepgram.com/v1/listen';
export const MAX_KEYTERMS = 50;

export function deepgramParams({ model = 'nova-3', language = 'en', channels = 2, diarize = false, endpointingMs = 300, utteranceEndMs = 1000, keyterms = [], extra = {} } = {}) {
  const p = new URLSearchParams({
    model, language, encoding: 'linear16', sample_rate: '16000', channels: String(channels),
    multichannel: channels > 1 ? 'true' : 'false', interim_results: 'true', endpointing: String(endpointingMs),
    utterance_end_ms: String(utteranceEndMs), vad_events: 'true', smart_format: 'true', punctuate: 'true',
    mip_opt_out: 'true', // opt out of Deepgram's Model Improvement Program
  });
  // Speaker separation: `diarize_model=latest` is the current name (for streaming it is the v1
  // diarizer); the older `diarize=true` is deprecated, and a request may not set both.
  if (diarize) p.set('diarize_model', 'latest');
  const seen = new Set();
  for (const raw of keyterms) {
    const t = String(raw).replace(/\s+/g, ' ').trim();
    if (!t || t.length > 60 || seen.has(t.toLowerCase())) continue;
    seen.add(t.toLowerCase());
    p.append('keyterm', t);
    if (seen.size >= MAX_KEYTERMS) break;
  }
  for (const [k, v] of Object.entries(extra)) p.set(k, String(v));
  return p;
}

export class DeepgramAdapter {
  /** opts: key (required), url (default Deepgram), keyterms, model, language, channels (2: the other
   *  side and me; 1: room mode, the first of the two), diarize (speaker separation), extra (dev-only
   *  params), onEvent(e). */
  constructor(opts) {
    if (!opts?.key) throw new Error('A Deepgram key is needed.');
    this.opts = opts;
    this.onEvent = opts.onEvent || (() => {});
    this.nch = opts.channels === 1 ? 1 : 2;
    this.channels = this.nch === 1 ? [0] : [0, 1];
    this.diarizer = undefined; // set from the first words when speaker separation was asked for
    this.needsPcm = true;
    this.ws = null;
    this.queue = [];
    this.queuedBytes = 0;
    this.sentBytes = 0;
    this.keepAlives = 0;
    this.state = 'idle';
    this.closing = null;
  }

  get name() { return 'deepgram'; }
  get secondsSent() { return this.sentBytes / (2 * this.nch * 16000); } // 16-bit at 16 kHz, per channel

  url() {
    const base = this.opts.url || DEEPGRAM_URL;
    return `${base}?${deepgramParams({ ...this.opts, channels: this.nch }).toString()}`;
  }

  /** Open the connection. Resolves once Deepgram accepted it; rejects with a plain sentence if not. */
  start() {
    return new Promise((resolve, reject) => {
      let opened = false, ws;
      try {
        ws = new WebSocket(this.url(), ['token', this.opts.key]);
      } catch {
        // The browser's own message ("The subprotocol '…' is invalid") would repeat the key, and it
        // would reach the HUD: say it in a fixed sentence instead.
        this.state = 'closed';
        reject(new Error("Couldn't open a connection to Deepgram: the key has a character that can't be sent. Copy it again from Deepgram's site."));
        return;
      }
      ws.binaryType = 'arraybuffer';
      this.ws = ws;
      this.state = 'connecting';
      ws.onopen = () => {
        opened = true;
        this.state = 'open';
        for (const b of this.queue) this._send(b);
        this.queue = [];
        this.queuedBytes = 0;
        this.onEvent({ type: 'open', protocol: ws.protocol });
        resolve();
      };
      ws.onmessage = e => this._message(e.data);
      ws.onerror = () => {}; // the close event that follows says more
      ws.onclose = e => {
        const was = this.state;
        this.state = 'closed';
        if (!opened) {
          reject(new Error('Deepgram refused the connection. Check the key (and that it has not expired), or whether this network blocks api.deepgram.com.'));
          return;
        }
        const expected = was === 'closing';
        this.onEvent({ type: 'closed', code: e.code, reason: e.reason, expected, message: closeMessage(e.code, e.reason) });
        this.closing?.();
      };
    });
  }

  /** Send 30 ms of interleaved 2-channel 16-bit PCM (what the audio thread makes); in room mode only
   *  its first channel goes. While connecting it is queued (up to 3 s). */
  sendPcm(pcm) {
    const data = this.nch === 1 ? firstChannel(pcm) : pcm;
    if (this.state === 'open') this._send(data);
    else if (this.state === 'connecting' && this.queuedBytes < 3 * 32000 * this.nch) {
      this.queue.push(data);
      this.queuedBytes += data.byteLength;
    }
  }

  _send(pcm) {
    this.ws.send(pcm);
    this.sentBytes += pcm.byteLength;
  }

  /** Ask for final results for everything sent so far (used at the 300 ms pause check). */
  finalize() {
    if (this.state === 'open') this.ws.send(JSON.stringify({ type: 'Finalize' }));
  }

  /** Keep the connection while no audio is sent (Deepgram closes it after about 10 s of nothing). */
  keepAlive() {
    if (this.state !== 'open') return;
    this.ws.send(JSON.stringify({ type: 'KeepAlive' }));
    this.keepAlives++;
  }

  /** Close cleanly: Deepgram sends the last results and its metadata, then closes. */
  stop() {
    if (!this.ws || this.state === 'closed') return Promise.resolve();
    if (this.state === 'connecting') { this.ws.close(); return Promise.resolve(); }
    this.state = 'closing';
    return new Promise(resolve => {
      const done = () => { clearTimeout(timer); resolve(); };
      const timer = setTimeout(() => { try { this.ws.close(); } catch {} resolve(); }, 3000);
      this.closing = done;
      try { this.ws.send(JSON.stringify({ type: 'CloseStream' })); } catch { done(); }
    });
  }

  _message(data) {
    if (typeof data !== 'string') return;
    let m;
    try { m = JSON.parse(data); } catch { return; }
    if (m.type === 'Results') {
      const alt = m.channel?.alternatives?.[0] || {};
      const start = Number(m.start) || 0;
      if (this.opts.diarize && this.diarizer === undefined && m.is_final && alt.words?.length) {
        this.diarizer = alt.words.some(w => Number.isInteger(w.speaker)) ? (m.metadata?.diarize_info?.arch || 'on') : null;
        this.onEvent({ type: 'diarizer', arch: this.diarizer });
      }
      this.onEvent({
        type: 'result', ch: m.channel_index?.[0] ?? 0, text: (alt.transcript || '').trim(),
        isFinal: !!m.is_final, speechFinal: !!m.speech_final, fromFinalize: !!m.from_finalize,
        start, end: start + (Number(m.duration) || 0), words: alt.words || [],
      });
    } else if (m.type === 'SpeechStarted') {
      this.onEvent({ type: 'speech_started', ch: m.channel?.[0] ?? 0, t: m.timestamp });
    } else if (m.type === 'UtteranceEnd') {
      this.onEvent({ type: 'utterance_end', ch: m.channel?.[0] ?? 0, lastWordEnd: m.last_word_end });
    } else if (m.type === 'Metadata') {
      this.onEvent({ type: 'metadata', duration: m.duration, requestId: m.request_id });
    } else if (m.type === 'Error' || m.err_code) {
      this.onEvent({ type: 'error', message: m.description || m.err_msg || m.message || 'Deepgram reported an error' });
    }
  }
}

/** Channel 0 of interleaved two-channel 16-bit PCM. */
export function firstChannel(pcm) {
  const a = ArrayBuffer.isView(pcm) ? new Int16Array(pcm.buffer, pcm.byteOffset, pcm.byteLength >> 1) : new Int16Array(pcm);
  const out = new Int16Array(a.length >> 1);
  for (let i = 0; i < out.length; i++) out[i] = a[2 * i];
  return out;
}

function closeMessage(code, reason) {
  if (code === 1000) return 'Deepgram closed the stream.';
  if (/NET-0001/.test(reason)) return 'Deepgram closed the stream: no audio arrived for 10 s.';
  if (/DATA-0000/.test(reason)) return 'Deepgram could not read the audio.';
  if (code === 1008) return `Deepgram refused the request${reason ? `: ${reason}` : ''}.`;
  if (code === 1006) return 'The connection to Deepgram dropped (network).';
  return `Deepgram closed the stream (${code}${reason ? `: ${reason}` : ''}).`;
}
