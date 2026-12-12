// Audio-thread logic, as plain classes with no browser APIs: the AudioWorklet imports them, and the
// unit tests run them in Node. Ported from Coach (copilot.py: Resampler, Segmenter and the echo guard
// in SpeechWorker.listen), working on 30 ms frames at 16 kHz like the original.

export const SR = 16000;
export const FRAME = 480; // 30 ms at 16 kHz
export const FRAME_S = FRAME / SR;
export const ECHO_MARGIN = 2.0; // the mic counts as my voice when it is this many times louder than the echo would be
export const ECHO_DECAY = 0.5 ** (0.03 / 10); // per frame of the other side's speech: an echo level not heard again halves in 10 s

/** RMS to 0..1 for the meters (-60 dBFS -> 0, -10 dBFS -> 1), as Coach's level01. */
export function level01(rms) {
  return Math.max(0, Math.min(1, (20 * Math.log10(rms + 1e-9) + 60) / 50));
}

/** Any input rate to 16 kHz: a Hann-windowed sinc low-pass, then linear interpolation between
 *  filtered samples (exact decimation when the ratio is a whole number, as from 48 kHz). At 16 kHz
 *  in it passes samples through untouched. Keeps its own history across calls. */
export class Resampler {
  constructor(inRate, outRate = SR, taps = 97) {
    this.inRate = inRate;
    this.ratio = inRate / outRate;
    this.pass = inRate === outRate;
    if (this.pass) return;
    const M = (taps - 1) >> 1, fc = Math.min(0.45 * outRate, 7200) / inRate;
    const h = new Float32Array(2 * M + 1);
    let sum = 0;
    for (let n = -M; n <= M; n++) {
      const x = 2 * fc * n, sinc = n === 0 ? 1 : Math.sin(Math.PI * x) / (Math.PI * x);
      const w = 0.5 + 0.5 * Math.cos(Math.PI * n / (M + 1));
      h[n + M] = 2 * fc * sinc * w;
      sum += h[n + M];
    }
    for (let i = 0; i < h.length; i++) h[i] /= sum; // unity gain at DC
    this.h = h; this.M = M;
    this.buf = new Float32Array(8192);
    this.len = M; // M zeros of history, so the first output lines up with the first input sample
    this.pos = M;
  }

  push(x) {
    if (this.pass) return Float32Array.from(x);
    if (this.len + x.length > this.buf.length) {
      const nb = new Float32Array(Math.max(this.buf.length * 2, this.len + x.length));
      nb.set(this.buf.subarray(0, this.len));
      this.buf = nb;
    }
    this.buf.set(x, this.len);
    this.len += x.length;
    const { h, M, buf } = this, out = [];
    const fir = c => { let y = 0; for (let k = 0, j = c - M; k < h.length; k++, j++) y += h[k] * buf[j]; return y; };
    while (Math.floor(this.pos) + 1 + M < this.len) {
      const i0 = Math.floor(this.pos), frac = this.pos - i0;
      const y0 = fir(i0);
      out.push(frac > 1e-9 ? y0 + (fir(i0 + 1) - y0) * frac : y0);
      this.pos += this.ratio;
    }
    const drop = Math.floor(this.pos) - M;
    if (drop > 0) {
      this.buf.copyWithin(0, drop, this.len);
      this.len -= drop;
      this.pos -= drop;
    }
    return Float32Array.from(out);
  }
}

/** Energy voice detection with an adaptive floor, frame by frame (Coach's Segmenter, Nov 21 hotfix).
 *  frame(rms) returns the events of that frame:
 *   start   speech began (3 voiced frames)
 *   check   a short pause (checkMs): the listener may close a finished question early
 *   resume  speech went on after a check, so an early close must not happen
 *   end     a long pause (endMs): the line is over (why "pause")
 *   max     the length limit: the line ends at its quietest frame of the last 2 s (cutFrame), and
 *           what follows stays as the start of the next line
 *  Every event carries the frame index; a line's length in frames includes the 10-frame pre-roll. */
export class Segmenter {
  static FLOOR_FRAMES = 200; // 6 s: the background is the quietest frame heard in this long (speech always dips)
  static CUT_FRAMES = 67; // 2 s
  static PEAK_FRAMES = 17; // 0.5 s, for the echo guard
  static PRE_FRAMES = 10;

  constructor({ checkMs = 300, endMs = 750, maxS = 20, minRms = 0.006, longS = 12 } = {}) {
    this.longS = longS;
    this.retime(checkMs, endMs);
    this.maxFrames = Math.round(maxS * SR / FRAME);
    this.minRms = minRms;
    this.floor = 0.002;
    this.recent = new Float64Array(Segmenter.FLOOR_FRAMES).fill(this.floor);
    this.ri = 0;
    this.speech = 0.05;
    this.peaks = new Float64Array(Segmenter.PEAK_FRAMES);
    this.npeaks = 0;
    this.pi = 0;
    this.n = -1; // index of the frame being processed
    this.speaking = false;
    this.voiced = 0;
    this.run = 0;
    this.silent = 0;
    this.checked = false;
    this.pre = 0; // frames in the pre-roll
    this.bufRms = []; // the current line's frame levels
    this.lineStart = 0; // frame index where the current line's audio begins (with its pre-roll)
    this.lastVoice = -1e9; // frame index of the last voiced frame
  }

  retime(checkMs, endMs) {
    this.checkFrames = checkMs ? Math.floor(checkMs / 30) : null;
    this.endFrames = Math.max(1, Math.floor(endMs / 30));
    // A long line ends at the early check, so with that check off it runs on to the length limit.
    this.longFrames = checkMs ? Math.round(this.longS * SR / FRAME) : null;
  }

  threshold() {
    // Over loud background, never more than 6 dB under typical speech, so quieter words still count.
    return Math.max(this.minRms, Math.min(this.floor * 3.5, this.speech * 0.5));
  }

  recentPeak() {
    let m = 0;
    for (let i = 0; i < this.npeaks; i++) if (this.peaks[i] > m) m = this.peaks[i];
    return m;
  }

  frame(rmsIn) {
    const rms = rmsIn + 1e-9, n = ++this.n, ev = [];
    this.recent[this.ri] = rms;
    this.ri = (this.ri + 1) % this.recent.length;
    let fl = Infinity;
    for (let i = 0; i < this.recent.length; i++) if (this.recent[i] < fl) fl = this.recent[i];
    this.floor = fl;
    this.peaks[this.pi] = rms;
    this.pi = (this.pi + 1) % this.peaks.length;
    this.npeaks = Math.min(this.npeaks + 1, this.peaks.length);
    const voice = rms > this.threshold();
    this.run = voice ? this.run + 1 : 0;
    if (voice) {
      this.lastVoice = n;
      this.speech = 0.98 * this.speech + 0.02 * rms;
    }
    if (!this.speaking) {
      this.pre = Math.min(this.pre + 1, Segmenter.PRE_FRAMES);
      this.preRms = this.preRms || [];
      this.preRms.push(rms);
      if (this.preRms.length > Segmenter.PRE_FRAMES) this.preRms.shift();
      this.voiced = voice ? this.voiced + 1 : 0;
      if (this.voiced >= 3) {
        this.speaking = true;
        this.bufRms = this.preRms.slice();
        this.lineStart = n - this.bufRms.length + 1;
        this.silent = 0;
        this.checked = false;
        ev.push({ ev: 'start', frame: n, lineStart: this.lineStart });
      }
      return ev;
    }
    this.bufRms.push(rms);
    if (voice && (this.silent === 0 || this.run >= 3)) { // speech goes on, or resumed for 90 ms
      if (this.silent && this.checked) {
        this.checked = false;
        ev.push({ ev: 'resume', frame: n });
      }
      this.silent = 0;
    } else if (!voice) {
      this.silent++;
    } // else: a click inside a pause (under 90 ms) neither ends nor extends it
    if (this.silent >= this.endFrames) {
      ev.push({ ev: 'end', frame: n, why: 'pause', lineStart: this.lineStart, lineFrames: this.bufRms.length, lastVoice: this.lastVoice });
      this.take();
    } else if (this.bufRms.length >= this.maxFrames) {
      ev.push(this.cut(n));
    } else if (this.checkFrames && this.silent === this.checkFrames && !this.checked) {
      this.checked = true;
      ev.push({ ev: 'check', frame: n, lineStart: this.lineStart, lineFrames: this.bufRms.length, lastVoice: this.lastVoice,
                long: !!(this.longFrames && this.bufRms.length >= this.longFrames) });
    }
    return ev;
  }

  /** The line was closed (by the listener, or by a long pause): forget it. */
  take() {
    this.speaking = false;
    this.bufRms = [];
    this.voiced = 0;
    this.silent = 0;
    this.pre = 0;
    this.preRms = [];
    this.checked = false;
  }

  /** The length limit: end the line at its quietest frame of the last 2 s and keep what follows. */
  cut(n) {
    const b = this.bufRms, lo = Math.max(1, b.length - Segmenter.CUT_FRAMES);
    let i = lo;
    for (let k = lo; k < b.length; k++) if (b[k] < b[i]) i = k;
    const cutFrame = this.lineStart + i, lineStart = this.lineStart;
    this.bufRms = b.slice(i + 1);
    this.lineStart = cutFrame + 1;
    this.silent = Math.min(this.silent, this.bufRms.length);
    this.checked = false;
    return { ev: 'max', frame: n, why: 'max', lineStart, cutFrame, lastVoice: this.lastVoice };
  }

  /** Forget half-heard speech (pausing). */
  reset() {
    this.take();
  }
}

/** Coach's echo guard for speakers: the mic is muted while the other side is talking (or was within
 *  0.4 s), unless it is clearly louder (2x) than that side's echo would be. The echo level is learned
 *  while the other side talks loudly, starts at 1x and decays (half-life 10 s of their speech).
 *  With headphones there is no echo, and the mic is never muted. */
export class EchoGuard {
  constructor() {
    this.echo = 1.0;
    this.headphones = false;
    this.stats = { muted: 0, kept: 0, heard: 0 };
  }

  /** True when this mic frame should be muted. `other` is the other side's Segmenter, already fed the
   *  frame for the same moment. */
  mute(micRms, other) {
    this.stats.heard++;
    if (this.headphones) return false;
    const recent = (other.n - other.lastVoice) * FRAME_S < 0.4;
    if (!(other.speaking || recent)) return false;
    const peak = other.recentPeak();
    if (other.speaking && peak > 3 * other.threshold()) {
      this.echo = Math.max(this.echo * ECHO_DECAY, Math.min(micRms / peak, 10));
    }
    if (micRms < ECHO_MARGIN * Math.max(this.echo, 0.05) * peak) {
      this.stats.muted++;
      return true;
    }
    this.stats.kept++;
    return false;
  }
}

export function rmsOf(x, start = 0, end = x.length) {
  let s = 0;
  for (let i = start; i < end; i++) s += x[i] * x[i];
  return Math.sqrt(s / Math.max(1, end - start));
}

/** One 30 ms step of both channels, exactly as the audio thread does it: the other side's segmenter,
 *  the echo guard on my mic, my segmenter, and the interleaved 16-bit PCM to send (the other side on
 *  channel 0). Shared by the worklet and the Node tests so both run the same code. */
export class CoachFrames {
  constructor(o = {}) {
    this.segs = [
      new Segmenter({ checkMs: o.checkMs ?? 300, endMs: o.endMs ?? 750, minRms: o.minRms ?? 0.006, maxS: o.maxS ?? 20, longS: o.longS ?? 12 }),
      new Segmenter({ checkMs: null, endMs: o.micEndMs ?? 700, minRms: o.micMinRms ?? 0.006, maxS: o.maxS ?? 20, longS: o.longS ?? 12 }),
    ];
    this.guard = new EchoGuard();
    this.guard.headphones = !!o.headphones;
    this.n = -1;
  }

  step(other, mic) {
    const n = ++this.n;
    const r0 = rmsOf(other);
    const events = this.segs[0].frame(r0).map(e => ({ ch: 0, ...e }));
    let r1 = rmsOf(mic);
    const muted = this.guard.mute(r1, this.segs[0]);
    if (muted) r1 = 0;
    events.push(...this.segs[1].frame(r1).map(e => ({ ch: 1, ...e })));
    const pcm = new Int16Array(FRAME * 2);
    for (let i = 0; i < FRAME; i++) {
      pcm[2 * i] = clip16(other[i]);
      pcm[2 * i + 1] = muted ? 0 : clip16(mic[i]);
    }
    return { n, pcm, events, r0, r1, muted };
  }
}

export function clip16(v) {
  const s = Math.max(-1, Math.min(1, v));
  return s < 0 ? Math.round(s * 32768) : Math.round(s * 32767);
}
