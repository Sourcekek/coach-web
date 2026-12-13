// Auto-pause, so Coach can stay on all day: after `afterS` seconds in which no channel had a voice,
// the session stops sending audio to the speech service but keeps the connection open (a KeepAlive
// every few seconds), so room mode's speaker numbers and "That was me" survive. Meanwhile the last
// `prerollS` seconds of audio are held; when the voice detection hears speech start again, the held
// audio goes first and then live audio, so the first words are not lost.
//
// Times are audio-clock seconds (the audio thread's frames), which keep time in a hidden tab, where
// the page's own timers can be slowed to once a minute.
import { FRAME_S } from '../audio/dsp.js';

export const AUTO_PAUSE = Object.freeze({ afterS: 180, prerollS: 1.2, keepAliveS: 4 });

export class AutoPause {
  /** afterS: seconds of silence before pausing (0: never); prerollS: audio held to send at resume;
   *  keepAliveS: how often to tell the service the connection is still wanted (it closes after 10 s). */
  constructor({ afterS = AUTO_PAUSE.afterS, prerollS = AUTO_PAUSE.prerollS, keepAliveS = AUTO_PAUSE.keepAliveS } = {}) {
    this.afterS = afterS;
    this.keep = Math.max(1, Math.round(prerollS / FRAME_S));
    this.keepAliveS = keepAliveS;
    this.reset();
  }

  /** Awake, holding nothing (a new connection, a pause by hand, or Stop). from: when the quiet starts
   *  counting at the earliest; null: at the next frame heard (the audio clock stands still while paused
   *  by hand, so after Resume the time read now would be from before the pause). */
  reset(from = null) {
    this.paused = false;
    this.since = null; // audio-clock time the pause began
    this.held = [];
    this.lastKeepAlive = 0;
    this.from = from;
  }

  /** Has it been quiet long enough to pause? now: the audio clock; voiceAt: the end of the latest
   *  voice on any channel listened to (audio-clock seconds; far in the past when none yet). */
  due(now, voiceAt) {
    if (this.from === null) this.from = now;
    return !this.paused && this.afterS > 0 && now - Math.max(voiceAt, this.from) >= this.afterS;
  }

  pause(now) {
    this.paused = true;
    this.since = now;
    this.held = [];
    this.lastKeepAlive = now;
  }

  /** A frame of audio while paused ({frame, pcm} from the audio thread): kept if it is among the last
   *  prerollS seconds. Returns true when a KeepAlive is due. */
  hold(m, now) {
    this.held.push(m);
    if (this.held.length > this.keep) this.held.shift();
    if (now - this.lastKeepAlive < this.keepAliveS) return false;
    this.lastKeepAlive = now;
    return true;
  }

  /** Speech started (or the pause was turned off) at audio-clock time `now`: awake again, the quiet
   *  counting from now. Returns the held frames, oldest first, to send before live audio. */
  resume(now) {
    const held = this.held;
    this.reset(now);
    return held;
  }
}
