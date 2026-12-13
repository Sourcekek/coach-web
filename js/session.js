// One listening session, without any page UI: the audio pipeline, the speech service and the
// listener, wired together and speaking Coach's messages on the bus. The app page and the browser
// tests both drive this.
import { AudioPipeline, AudioClock, OTHER, ME } from './audio/pipeline.js';
import { SilenceWatchdog } from './audio/capture.js';
import { FRAME_S, level01 } from './audio/dsp.js';
import { DeepgramAdapter } from './stt/deepgram.js';
import { AutoPause, AUTO_PAUSE } from './stt/autopause.js';
import { WebSpeechAdapter } from './stt/webspeech.js';
import { Listener } from './coach/listener.js';

let connectionsOnPage = 0; // numbers every speech connection on this page: room mode's voices are told apart by it
const span = s => (s >= 60 && s % 60 === 0 ? `${s / 60} minute${s === 60 ? '' : 's'}` : `${s} seconds`);

export class ListenSession {
  /** opts: bus; stt: 'deepgram' | 'webspeech'; deepgram: {key, url, keyterms, extra};
   *  webspeech: {lang, processLocally, phrases}; headphones; audio: worklet options;
   *  room: one microphone hears everyone (a phone on the table; Deepgram tells the voices apart);
   *  contextRate: the audio context's rate, 16000 (the default) or null for the device's own;
   *  autoPause: {afterS, prerollS, keepAliveS} (see autopause.js; off unless afterS is given);
   *  pipeline: a stand-in for the audio pipeline (the Node tests). */
  constructor(opts) {
    this.opts = opts;
    this.bus = opts.bus;
    this.room = !!opts.room;
    this.connections = 0;
    this.pipeline = opts.pipeline || new AudioPipeline({ headphones: !!opts.headphones, ...(opts.audio || {}) });
    this.autoPause = new AutoPause({ ...AUTO_PAUSE, afterS: 0, ...(opts.autoPause || {}) });
    this.adapter = null;
    this.listener = null;
    this.paused = false;
    this.running = false;
    this.tracks = [null, null];
    this.secondsBilled = 0; // audio seconds sent to Deepgram on earlier connections
    this.watchdog = new SilenceWatchdog({ ch: OTHER, onNote: (t, lvl) => this.note(t, lvl), ...(this.room
      ? { label: 'The room microphone', endedHint: '(the browser ended it). Start listening in the room again.',
          silentHint: 'Another app may have taken the microphone: start listening in the room again.' }
      : { label: 'The other side\'s audio' }) });
  }

  note(text, level = 'info') {
    this.bus.emit('note', { text });
    if (level === 'alert') this.bus.emit('status', text);
  }

  /** Create the audio context (do this inside a click). */
  async init() {
    await this.pipeline.init({ sampleRate: this.opts.contextRate === undefined ? 16000 : this.opts.contextRate });
    this.clock = new AudioClock(this.pipeline);
    this.pipeline.on('pcm', m => {
      if (!this.adapter || this.paused) return;
      if (this.autoPause.paused) {
        if (this.autoPause.hold(m, (m.frame + 1) * FRAME_S)) this.adapter.keepAlive();
        return;
      }
      this._send(m);
    });
    this.pipeline.on('vad', e => {
      // Speech after an auto-pause: the held audio goes first (this frame is its last), so the
      // listener has every frame of the line before it hears that the line began.
      if (e.ev === 'start' && this.autoPause.paused) this._wake('speech');
      this.listener?.onVad(e);
    });
    this.pipeline.on('level', m => {
      this.watchdog.level(m);
      const live = ch => !!this.tracks[ch] && this.tracks[ch].readyState === 'live';
      // speaking and voiceAt (audio-clock seconds) are for the turn logic: Coach's speaking / voice_t.
      // threshold: where the voice detection starts counting sound as a voice, on the meter's scale.
      const side = ch => ({ level: m.level[ch], ok: live(ch), signal: m.heard[ch], speaking: m.speaking[ch], voiceAt: m.voiceAt[ch],
                            threshold: level01(m.threshold[ch]) });
      this.bus.emit('level', { system: this.tracks[OTHER] ? side(OTHER) : null, mic: this.tracks[ME] ? side(ME) : null });
      this._quiet(m);
    });
    return this;
  }

  /** One frame of audio to the speech service (Deepgram takes the PCM; Chrome's recognizer hears the
   *  track itself), and to the listener's count of what the service has. */
  _send(m) {
    const a = this.adapter;
    if (a.needsPcm) {
      if (a.state !== 'open' && a.state !== 'connecting') return;
      a.sendPcm(m.pcm);
    }
    this.listener?.sent(m.frame);
  }

  /** Auto-pause once no channel listened to has had a voice for long enough. Deepgram only: it bills
   *  the audio it is sent; the connection stays open. */
  _quiet(m) {
    const a = this.adapter;
    if (!this.running || this.paused || !a?.needsPcm || a.state !== 'open') return;
    const voiceAt = Math.max(-Infinity, ...[OTHER, ME].filter(ch => this.tracks[ch]).map(ch => m.voiceAt[ch]));
    if (!this.autoPause.due(m.seconds, voiceAt)) return;
    a.finalize(); // the last words before the quiet come back as final
    this.autoPause.pause(m.seconds);
    this.bus.emit('autopause', { paused: true, since: Date.now(), afterS: this.autoPause.afterS });
    this.note(`Nobody has spoken for ${span(this.autoPause.afterS)}: audio stopped going to Deepgram. It starts again by itself when someone speaks.`);
  }

  _wake(why) {
    const held = this.autoPause.resume(this.clock.now());
    if (this.adapter && !this.paused) for (const m of held) this._send(m);
    this.bus.emit('autopause', { paused: false, why });
  }

  /** Seconds of silence before auto-pausing (0: never). Turned off while auto-paused, audio goes again at once. */
  setAutoPause(afterS) {
    this.autoPause.afterS = afterS;
    if (!afterS && this.autoPause.paused) this._wake('off');
  }

  get autoPaused() { return this.autoPause.paused; }

  /** Clear an auto-pause (a manual pause, a resume or Stop), saying so if one was showing. */
  _clearAutoPause() {
    const was = this.autoPause.paused;
    this.autoPause.reset();
    if (was) this.bus.emit('autopause', { paused: false, why: 'cleared' });
  }

  /** Start listening. other: MediaStream of the other side (in room mode, the room's microphone);
   *  me: MediaStream of my mic (optional; none in room mode, where the one microphone hears me too). */
  async start({ other, me = null }) {
    if (this.room && this.opts.stt === 'webspeech') throw new Error('Listening in the room needs Deepgram, which tells the voices apart. Choose Deepgram first.');
    if (!this.clock) await this.init();
    this.tracks[OTHER] = this.pipeline.attach(OTHER, other);
    if (me && !this.room) this.tracks[ME] = this.pipeline.attach(ME, me);
    this.watchdog.watchTrack(this.tracks[OTHER]);
    await this.connect();
    this.running = true;
    this.bus.emit('pause_state', { paused: false, listening: true });
  }

  async connect() {
    const o = this.opts;
    const onEvent = e => this.onSttEvent(e);
    this.adapter = o.stt === 'webspeech'
      ? new WebSpeechAdapter({ ...(o.webspeech || {}), onEvent })
      : new DeepgramAdapter({ ...(o.deepgram || {}), ...(this.room ? { channels: 1, diarize: true } : {}), onEvent });
    this.connections++;
    this.listener = new Listener({ bus: this.bus, pipeline: this.pipeline, clock: this.clock, adapter: this.adapter,
                                   room: this.room, conn: ++connectionsOnPage });
    // A new connection counts the quiet from its first audio; one made while auto-paused (a
    // reconnect) stays paused: it gets KeepAlives until someone speaks.
    if (!this.autoPause.paused) this.autoPause.reset();
    if (this.room && this.connections > 1) this.note('A new connection numbers the voices afresh: tap "That was me" after your next line.');
    if (this.adapter.needsPcm) await this.adapter.start();
    else await this.adapter.start(this.tracks[OTHER]);
  }

  onSttEvent(e) {
    if (e.type === 'result') this.listener?.onResult(e);
    else if (e.type === 'open') this.bus.emit('status', `listening (${this.adapter.name})`);
    else if (e.type === 'error') this.note(e.message, 'alert');
    else if (e.type === 'diarizer' && e.arch === null) this.note('Deepgram sent words without speaker numbers on this connection, so every line counts as the other side\'s.', 'alert');
    else if (e.type === 'closed' && !e.expected && this.running && !this.paused) {
      this.note(`${e.message || 'The speech service closed.'} Reconnecting…`, 'alert');
      this.reconnect();
    }
  }

  async reconnect(attempt = 1) {
    if (!this.running || this.paused) return;
    this.secondsBilled += this.adapter?.secondsSent || 0;
    try {
      await this.connect();
      this.note('Reconnected to the speech service.');
    } catch (err) {
      if (attempt >= 5) {
        this.note(`Could not reconnect: ${err.message}`, 'alert');
        // Nothing is heard from now on: the page stops listening and says why (app.js), rather than
        // looking as if it still listened.
        this.bus.emit('lost', { text: `the speech service could not be reached again (${err.message}). Start listening again to continue.` });
        return;
      }
      setTimeout(() => this.reconnect(attempt + 1), 1000 * attempt);
    }
  }

  /** Pause: nothing is sent and the speech connection closes (which also stops Deepgram billing). */
  async pause() {
    if (this.paused || !this.running) return;
    this.paused = true;
    this._clearAutoPause();
    this.pipeline.setPaused(true);
    const a = this.adapter;
    this.adapter = null;
    this.listener = null;
    this.secondsBilled += a?.secondsSent || 0;
    await a?.stop();
    this.bus.emit('pause_state', { paused: true, since: Date.now() });
  }

  async resume() {
    if (!this.paused) return;
    // Audio flows again at once: the adapter holds it while the new connection opens, so the first
    // words after a resume aren't lost to the connection time.
    this.paused = false;
    this.pipeline.setPaused(false);
    try {
      await this.connect();
    } catch (err) {
      this.paused = true;
      this.pipeline.setPaused(true);
      this.adapter = null;
      this.listener = null;
      this.note(`Could not resume: ${err.message}`, 'alert');
      throw err;
    }
    this.bus.emit('pause_state', { paused: false, listening: true });
  }

  setHeadphones(value) { this.pipeline.setHeadphones(value); }

  /** Room mode: "That was me" for the latest line (tapped again: it wasn't). {speaker, who} or null. */
  markLast() { return this.room ? this.listener?.markLast() ?? null : null; }

  /** Seconds of audio sent to the speech service so far (both channels together: Deepgram bills each). */
  get secondsSent() { return this.secondsBilled + (this.adapter?.secondsSent || 0); }

  async stop() {
    this.running = false;
    this._clearAutoPause();
    const a = this.adapter;
    this.adapter = null;
    this.secondsBilled += a?.secondsSent || 0;
    await a?.stop();
    for (const t of this.tracks) t?.stop?.();
    await this.pipeline.close();
    this.bus.emit('pause_state', { paused: false, listening: false });
  }
}
