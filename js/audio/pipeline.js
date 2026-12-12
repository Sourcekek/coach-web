// The page side of the audio thread: one AudioContext, the coach-audio worklet with two inputs
// (0 = the other side, 1 = my mic), and the messages it sends. Nothing here connects to the
// speakers: the worklet has no output, so the context never plays a sound.
import { FRAME_S } from './dsp.js';

const WORKLET_URL = new URL('./coach-audio.worklet.js', import.meta.url).href;
export const OTHER = 0, ME = 1;

export class AudioPipeline {
  /** opts: processorOptions for the worklet (checkMs, endMs, micEndMs, headphones, ...). */
  constructor(opts = {}) {
    this.opts = opts;
    this.ctx = null;
    this.node = null;
    this.sources = [null, null]; // {node, stream, track}
    this.handlers = { pcm: new Set(), vad: new Set(), level: new Set(), ready: new Set() };
    this.frame = -1;
    this.lastLevel = null;
  }

  on(type, fn) { this.handlers[type].add(fn); return () => this.handlers[type].delete(fn); }

  /** Create the context and load the worklet. A 16 kHz context lets the browser resample capture with
   *  its own resampler; where that isn't allowed, or with sampleRate null, the context runs at the
   *  device's rate and the worklet resamples. Call from a click where possible (autoplay rules). */
  async init({ sampleRate = 16000 } = {}) {
    if (this.ctx) return this;
    try {
      this.ctx = sampleRate ? new AudioContext({ sampleRate, latencyHint: 'interactive' }) : null;
    } catch {
      this.ctx = null;
    }
    this.ctx ||= new AudioContext({ latencyHint: 'interactive' });
    await this.ctx.audioWorklet.addModule(WORKLET_URL);
    this.node = new AudioWorkletNode(this.ctx, 'coach-audio', {
      numberOfInputs: 2, numberOfOutputs: 0, channelCount: 1, channelCountMode: 'explicit', channelInterpretation: 'speakers',
      processorOptions: this.opts,
    });
    const ready = new Promise(resolve => this.on('ready', resolve));
    this.node.port.onmessage = e => this.dispatch(e.data);
    if (this.ctx.state !== 'running') await this.ctx.resume().catch(() => {});
    await ready;
    return this;
  }

  dispatch(m) {
    if (m.type === 'pcm') this.frame = m.frame;
    if (m.type === 'level') this.lastLevel = m;
    const hs = this.handlers[m.type];
    if (hs) for (const fn of hs) { try { fn(m); } catch (e) { console.error(`pipeline ${m.type} handler`, e); } }
  }

  /** Attach a MediaStream (capture or replay) to input 0 (the other side) or 1 (me). Replaces what was there. */
  attach(slot, stream) {
    this.detach(slot);
    const track = stream.getAudioTracks()[0];
    if (!track) throw new Error('the stream has no audio track');
    let node;
    try {
      node = this.ctx.createMediaStreamSource(new MediaStream([track]));
    } catch (e) {
      throw new Error(`this browser can't take that audio into a ${this.ctx.sampleRate} Hz context (${e.name})`);
    }
    node.connect(this.node, 0, slot);
    this.sources[slot] = { node, stream, track };
    this.node.port.postMessage({ type: 'source', ch: slot });
    return track;
  }

  detach(slot) {
    const s = this.sources[slot];
    if (!s) return;
    try { s.node.disconnect(); } catch {}
    this.sources[slot] = null;
  }

  send(msg) { this.node?.port.postMessage(msg); }
  take(ch) { this.send({ type: 'take', ch }); }
  setPaused(value) { this.send({ type: 'pause', value }); }
  setHeadphones(value) { this.send({ type: 'headphones', value }); }

  /** Seconds of audio the worklet has produced (its own clock, not the page's timers). */
  get seconds() { return (this.frame + 1) * FRAME_S; }

  async close() {
    for (const slot of [0, 1]) this.detach(slot);
    try { this.node?.disconnect(); } catch {}
    if (this.ctx && this.ctx.state !== 'closed') await this.ctx.close().catch(() => {});
    this.ctx = null;
    this.node = null;
  }
}

/** Deadlines measured on the audio thread's clock. The page's timers can be throttled to once a
 *  second (or once a minute) in a hidden tab; the worklet's messages keep arriving every 30 ms, so
 *  anything that must happen "N ms after the end of speech" is checked on each of them. */
export class AudioClock {
  constructor(pipeline) {
    this.pipeline = pipeline;
    this.waits = new Set();
    pipeline.on('pcm', () => this.tick());
  }

  now() { return this.pipeline.seconds; }

  /** Call fn once the audio clock has advanced `seconds`. Returns a cancel function. */
  after(seconds, fn) {
    const w = { at: this.now() + seconds, fn };
    this.waits.add(w);
    return () => this.waits.delete(w);
  }

  tick() {
    if (!this.waits.size) return;
    const now = this.now();
    for (const w of [...this.waits]) {
      if (now >= w.at) {
        this.waits.delete(w);
        try { w.fn(); } catch (e) { console.error('audio clock', e); }
      }
    }
  }
}
