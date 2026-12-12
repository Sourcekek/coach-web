// Chrome's own speech recognition, fed the shared tab's track (Chrome 133+ on desktop), with
// on-device processing where the browser offers it (`processLocally`). This is the optional private
// mode: the other side only (channel 0); my own speech is detected by sound level, not transcribed.
// Edge's recognizer is Microsoft's cloud service and Brave's doesn't work, so this is Chrome-only.

export function speechApi() {
  return globalThis.SpeechRecognition || globalThis.webkitSpeechRecognition || null;
}

/** What this browser supports, without starting anything. */
export async function webSpeechSupport(lang = 'en-US') {
  const SR = speechApi();
  const out = { api: !!SR, name: SR?.name || null, processLocally: false, availability: null, install: false, phrases: false, trackInput: null };
  if (!SR) return out;
  out.processLocally = 'processLocally' in SR.prototype;
  out.install = typeof SR.install === 'function';
  out.phrases = 'phrases' in SR.prototype && typeof globalThis.SpeechRecognitionPhrase === 'function';
  if (typeof SR.available === 'function') {
    try { out.availability = await SR.available({ langs: [lang], processLocally: true }); }
    catch (e) { out.availability = `error: ${e.name}`; }
  }
  // Does start() take a track? Where it does, a string is a TypeError and nothing starts. Only tried
  // with processLocally set, so even a browser that ignored the argument could not use the cloud.
  if (out.processLocally) {
    const rec = new SR();
    rec.lang = lang;
    rec.processLocally = true;
    try { rec.start('not a track'); out.trackInput = false; }
    catch (e) { out.trackInput = e instanceof TypeError; }
    finally { try { rec.abort(); } catch {} }
  }
  return out;
}

export class WebSpeechAdapter {
  /** opts: lang, processLocally (default true: on-device only, refused where the browser can't),
   *  phrases (strings), onEvent(e). */
  constructor(opts = {}) {
    const SR = speechApi();
    if (!SR) throw new Error('This browser has no speech recognition.');
    this.SR = SR;
    this.opts = { lang: 'en-US', processLocally: true, ...opts };
    this.onEvent = opts.onEvent || (() => {});
    this.channels = [0];
    this.needsPcm = false;
    this.running = false;
    this.rec = null;
    this.track = null;
    this.restarts = 0;
    this.local = false;
  }

  get name() { return this.local ? 'chrome-on-device' : 'chrome-speech'; }

  _make() {
    const rec = new this.SR();
    rec.lang = this.opts.lang;
    rec.continuous = true;
    rec.interimResults = true;
    rec.maxAlternatives = 1;
    if (this.opts.processLocally) {
      rec.processLocally = true; // start() checked that the browser has it
      this.local = true;
    }
    if (this.opts.phrases?.length && 'phrases' in rec && typeof globalThis.SpeechRecognitionPhrase === 'function') {
      try { rec.phrases = this.opts.phrases.slice(0, 50).map(p => new globalThis.SpeechRecognitionPhrase(p, 3.0)); } catch {}
    }
    rec.onresult = e => {
      let interim = '';
      for (let i = e.resultIndex; i < e.results.length; i++) {
        const r = e.results[i], text = (r[0]?.transcript || '').trim();
        if (!text) continue;
        if (r.isFinal) this.onEvent({ type: 'result', ch: 0, text, isFinal: true, speechFinal: true, fromFinalize: false, start: null, end: null, words: [], at: performance.now() });
        else interim += (interim ? ' ' : '') + text;
      }
      if (interim) this.onEvent({ type: 'result', ch: 0, text: interim, isFinal: false, speechFinal: false, start: null, end: null, words: [], at: performance.now() });
    };
    rec.onerror = e => {
      if (e.error === 'no-speech' || e.error === 'aborted') return; // the session restarts on its end event
      const hint = e.error === 'language-not-supported' ? ': English isn\'t installed for on-device use (see the check page)' : '';
      this.onEvent({ type: 'error', message: `speech recognition: ${e.error}${e.message ? ` (${e.message})` : ''}${hint}`, code: e.error });
      if (['not-allowed', 'service-not-allowed', 'language-not-supported', 'audio-capture'].includes(e.error)) this.running = false;
    };
    rec.onend = () => {
      if (!this.running) { this.onEvent({ type: 'closed', expected: true }); return; }
      this.restarts++; // continuous sessions still end now and then: start again on the same track
      try { rec.start(this.track); } catch (err) { this.onEvent({ type: 'error', message: `speech recognition could not restart: ${err.message}` }); }
    };
    return rec;
  }

  /** Start on a MediaStreamTrack (the other side). Throws if the browser can't take a track, or if
   *  on-device recognition was asked for and this browser doesn't have English installed. */
  async start(track) {
    if (this.opts.processLocally && !('processLocally' in this.SR.prototype)) {
      // The private mode never falls back to a recognizer that sends audio to the browser maker.
      throw new Error('This browser has no on-device speech recognition (its recognizer sends audio to its maker\'s servers), so the private mode is off here. Use a current Chrome, or Deepgram.');
    }
    if (this.opts.processLocally && typeof this.SR.available === 'function') {
      const a = await this.SR.available({ langs: [this.opts.lang], processLocally: true }).catch(() => null);
      if (a && a !== 'available') {
        throw new Error(a === 'unavailable'
          ? 'This browser cannot transcribe English on this computer. Use Deepgram instead.'
          : 'Chrome\'s on-device English isn\'t installed yet: open the check page and click "Install Chrome\'s on-device English" (a one-time download from Google), or use Deepgram.');
      }
    }
    this.track = track;
    this.rec = this._make();
    this.running = true;
    try {
      this.rec.start(track);
    } catch (e) {
      this.running = false;
      throw new Error(`Chrome's speech recognition could not start on the shared audio (${e.name}: ${e.message})`);
    }
    this.onEvent({ type: 'open', local: this.local });
  }

  sendPcm() {}
  finalize() {}

  async stop() {
    this.running = false;
    try { this.rec?.stop(); } catch {}
  }
}
