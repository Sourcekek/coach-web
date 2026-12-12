// The audio thread. Two inputs, each mixed to mono by the node: 0 = the other side (shared tab,
// screen audio or a replayed file), 1 = my microphone. Per 30 ms it produces 16 kHz PCM for both
// channels (interleaved, the other side first), the levels, and Coach's end-of-speech events.
//
// Timing lives here on purpose: this thread runs at audio rate even when the page's tab is in the
// background, while the page's own timers may be slowed. The page reacts to these messages.
import { Resampler, CoachFrames, FRAME, FRAME_S, level01 } from './dsp.js';

const QUANTUM = 128;

class CoachAudio extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const o = options.processorOptions || {};
    this.resamplers = [new Resampler(sampleRate), new Resampler(sampleRate)];
    this.pending = [new Float32Array(0), new Float32Array(0)];
    this.cf = new CoachFrames(o);
    this.segs = this.cf.segs;
    this.guard = this.cf.guard;
    this.frame = -1; // index of the last 30 ms frame produced
    this.paused = !!o.paused;
    this.meter = [0, 0];
    this.peak = [0, 0];
    this.zeroRun = [0, 0]; // seconds of exact digital silence (a dead shared-audio stream)
    this.heard = [false, false]; // any sound at all since the source was attached
    this.present = [false, false];
    this.levelEvery = o.levelEvery ?? 3;
    this.zeros = new Float32Array(QUANTUM);
    this.port.onmessage = e => this.command(e.data);
    this.port.postMessage({ type: 'ready', sampleRate, currentTime });
  }

  command(m) {
    if (m.type === 'take') this.segs[m.ch].take();
    else if (m.type === 'headphones') this.guard.headphones = !!m.value;
    else if (m.type === 'pause') {
      this.paused = !!m.value;
      if (!this.paused) for (const s of this.segs) s.reset(); // first audio after a pause: forget half-heard speech
    } else if (m.type === 'retime') {
      this.segs[0].retime(m.checkMs, m.endMs);
      if (m.micEndMs) this.segs[1].retime(null, m.micEndMs);
    } else if (m.type === 'source') {
      this.heard[m.ch] = false;
      this.zeroRun[m.ch] = 0;
    }
  }

  process(inputs) {
    for (let ch = 0; ch < 2; ch++) {
      const inp = inputs[ch] && inputs[ch][0];
      this.present[ch] = !!inp;
      const x = inp || this.zeros;
      let allZero = true;
      for (let i = 0; i < x.length; i++) if (x[i] !== 0) { allZero = false; break; }
      if (inp && allZero) this.zeroRun[ch] += x.length / sampleRate;
      else if (inp) { this.zeroRun[ch] = 0; this.heard[ch] = true; }
      const y = this.resamplers[ch].push(x);
      const p = this.pending[ch], merged = new Float32Array(p.length + y.length);
      merged.set(p);
      merged.set(y, p.length);
      this.pending[ch] = merged;
    }
    while (this.pending[0].length >= FRAME && this.pending[1].length >= FRAME) {
      const a = this.pending[0].subarray(0, FRAME), b = this.pending[1].subarray(0, FRAME);
      this.onFrame(a, b);
      this.pending[0] = this.pending[0].slice(FRAME);
      this.pending[1] = this.pending[1].slice(FRAME);
    }
    return true;
  }

  onFrame(other, mic) {
    const { n, pcm, events, r0, r1 } = this.cf.step(other, mic);
    this.frame = n;
    this.meter[0] = Math.max(this.meter[0] * 0.85, r0);
    this.meter[1] = Math.max(this.meter[1] * 0.85, r1);
    this.peak[0] = Math.max(this.peak[0], r0);
    this.peak[1] = Math.max(this.peak[1], r1);
    if (this.paused) return;
    this.port.postMessage({ type: 'pcm', frame: n, t: currentTime, pcm }, [pcm.buffer]);
    for (const e of events) this.port.postMessage({ type: 'vad', t: currentTime, ...e });
    if (n % this.levelEvery === 0) {
      this.port.postMessage({
        type: 'level', frame: n, t: currentTime, seconds: (n + 1) * FRAME_S,
        level: [level01(this.meter[0]), level01(this.meter[1])], peak: this.peak.slice(),
        zeroRun: this.zeroRun.slice(), heard: this.heard.slice(), present: this.present.slice(),
        speaking: [this.segs[0].speaking, this.segs[1].speaking], echo: this.guard.echo,
        voiceAt: [(this.segs[0].lastVoice + 1) * FRAME_S, (this.segs[1].lastVoice + 1) * FRAME_S], // end of the last voiced frame
        threshold: [this.segs[0].threshold(), this.segs[1].threshold()],
      });
      this.peak = [0, 0];
    }
  }
}

registerProcessor('coach-audio', CoachAudio);
