// From sound to lines: the audio thread says when someone starts and stops talking (Coach's
// segmenter), the speech service says what was said, and this joins the two into Coach's messages:
//   speaking {who}             a line began
//   partial  {who, text}       the other side's words so far (the ticker)
//   final    {who, text, stt_s, why}   a finished line: why is pause | early | long | max
// It plays the part of Coach's SpeechWorker.handle: at the 300 ms pause a clearly finished question
// (or a line over 12 s) closes at once; otherwise the line closes after the 750 ms pause.
//
// The speech service is a little behind the audio, so a line closes only once its words are in:
// a final result reaching the last voiced moment (Deepgram, which also gets a Finalize to hurry it),
// or no unfinished words left (Chrome's recognizer). Waits are measured on the audio thread's clock.
//
// Room mode: one microphone hears everyone (a phone on the table), so a line is split where the
// speaker changes, by Deepgram's speaker number on each word. Each part is a line of its own, with
// `speaker` and `voice` (this connection's number and the speaker's, since the numbers start over on
// every connection). Every voice counts as the other side until the owner says it is theirs ("That
// was me"); then its lines, past ones too, are mine. Two more reasons for a line to end: `turn`, when
// another voice has taken over, and `aside`, a short remark of theirs while I talk (Coach's
// backchannel rule, which the two-channel mode applies from my microphone's voice timing).
import { FRAME_S } from '../audio/dsp.js';
import { QUESTION_END, clearQuestion, words as wordsOf } from './text.js';

const COVER_SLACK_S = 0.25; // a final this close to the last voiced frame covers the line
const WAIT_AFTER_END_S = { timed: 0.6, untimed: 0.9 }; // longest wait for the last words after the end pause
const WHO = ['interviewer', 'me'];
const TURN_WORDS = 2; // a new voice takes over once this many of its words are final
const ASIDE = { words: 4, gapS: 1.2 }; // Coach's backchannel rule: up to 4 words, ending within 1.2 s of mine

/** Consecutive words by the same speaker, as [{speaker, words}]. A single word inside another voice's
 *  run (the separation flipping for a moment) stays with that run. */
export function speakerRuns(words) {
  const runs = [];
  for (const w of words) {
    const s = Number.isInteger(w.speaker) ? w.speaker : null, last = runs.at(-1);
    if (last && last.speaker === s) last.words.push(w);
    else runs.push({ speaker: s, words: [w] });
  }
  for (let i = 1; i < runs.length - 1; i++) {
    if (runs[i].words.length === 1 && runs[i - 1].speaker === runs[i + 1].speaker) {
      runs[i - 1].words.push(...runs[i].words, ...runs[i + 1].words);
      runs.splice(i, 2);
      i--;
    }
  }
  return runs;
}

const wordsText = ws => ws.map(w => w.punctuated_word || w.word).join(' ').replace(/\s+/g, ' ').trim();

export class Listener {
  /** bus: {emit(kind, payload)}; pipeline: AudioPipeline (for take()); clock: AudioClock;
   *  adapter: the speech service in use (channels it transcribes, finalize()); now(): ms clock;
   *  room: one microphone for everyone, told apart by speaker numbers; conn: this connection's number. */
  constructor({ bus, pipeline, clock, adapter, now = () => performance.now(), room = false, conn = 1 }) {
    Object.assign(this, { bus, pipeline, clock, adapter, now, room, conn });
    this.mine = new Set(); // room mode: the speaker numbers that are me
    this.lastSpoke = null; // room mode: the speaker of the latest line sent
    this.mineEnd = -Infinity; // room mode: stream time my latest word ended
    this.frame0 = null; // the pipeline frame that was this connection's first audio
    this.lastSent = null; // the latest pipeline frame sent
    this.gaps = []; // [{from, to}]: pipeline frames never sent (auto-pause), oldest first
    this.timed = adapter.needsPcm; // Deepgram's results carry times; Chrome's don't
    this.ch = [0, 1].map(i => ({ i, who: WHO[i], active: false, lineStart: 0, lastVoice: 0, finals: [], interim: null,
                                 pending: null, closedEnd: -1, finalizeAt: null, finalizeAnswered: false, vadAt: 0 }));
    this.timings = []; // per closed line, for the replay benchmark
    this.late = 0; // final words that arrived after their line had closed
  }

  /** Stream time (seconds of audio the service had been sent) at the end of pipeline frame f. The
   *  service's own times count only the audio it got, so frames never sent (auto-pause) don't count;
   *  a frame inside such a gap is placed where the gap began. */
  st(f) {
    let skipped = 0;
    for (const g of this.gaps) {
      if (f > g.to) skipped += g.to - g.from + 1;
      else if (f >= g.from) { skipped += f - g.from + 1; break; }
      else break;
    }
    return (f - (this.frame0 ?? 0) + 1 - skipped) * FRAME_S;
  }

  /** The pipeline sent frame f to the speech service (the first one fixes the time base; frames
   *  skipped since the one before are a gap in the stream). */
  sent(f) {
    if (this.frame0 === null) this.frame0 = f;
    else if (f > this.lastSent + 1) this.gaps.push({ from: this.lastSent + 1, to: f - 1 });
    this.lastSent = f;
  }

  transcribes(ch) { return this.adapter.channels.includes(ch); }

  // ---------------------------------------------------------------- audio-thread events
  onVad(e) {
    if (this.frame0 === null) return; // nothing sent yet: no line can be transcribed
    const c = this.ch[e.ch];
    if (e.ev === 'start') {
      this._cancel(c);
      c.active = true;
      c.lineStart = this.st(e.lineStart) - FRAME_S;
      c.finals = c.finals.filter(f => f.end === null || f.end > c.lineStart - 0.3);
      if (c.interim && c.interim.end !== null && c.interim.end <= c.lineStart - 0.3) c.interim = null;
      c.closed = false;
      this.bus.emit('speaking', this.room ? { who: c.who, room: true } : { who: c.who }); // room mode: whose voice isn't known yet
      return;
    }
    if (!c.active) return;
    if (e.ev === 'resume') { this._cancel(c); return; }
    c.lastVoice = this.st(e.lastVoice);
    c.vadAt = this.now();
    if (e.ev === 'check' && this.transcribes(e.ch)) {
      this._finalize(c);
      this._when(c, null, () => this._decide(c, e.long));
    } else if (e.ev === 'end') {
      this._cancel(c);
      if (!this.transcribes(e.ch)) { this._close(c, 'pause'); return; }
      this._finalize(c);
      this._when(c, this.timed ? WAIT_AFTER_END_S.timed : WAIT_AFTER_END_S.untimed, () => this._close(c, 'pause'));
    } else if (e.ev === 'max') {
      this._cancel(c);
      this._close(c, 'max', this.st(e.cutFrame));
    }
  }

  // ---------------------------------------------------------------- speech-service results
  onResult(r) {
    const c = this.ch[r.ch];
    if (!c) return;
    if (r.fromFinalize && c.finalizeAt !== null) c.finalizeAnswered = true;
    if (r.isFinal) {
      if (this.timed && r.end <= c.closedEnd + 0.05 && !c.active) { if (r.text) this.late++; }
      else if (r.text) c.finals.push({ text: r.text, start: r.start, end: r.end, words: r.words });
      c.interim = null;
    } else {
      c.interim = r.text ? { text: r.text, start: r.start, end: r.end, words: r.words } : null;
    }
    if (this.room && r.isFinal && c.active) this._turns(c);
    if (c.active && c.i === 0 && r.text) {
      if (!this.room) this.bus.emit('partial', { who: c.who, text: this.text(c) });
      else {
        const run = speakerRuns(this.words(c)).at(-1);
        if (run) this.bus.emit('partial', { who: this.whoOf(run.speaker), text: wordsText(run.words), speaker: run.speaker, voice: this.voiceOf(run.speaker) });
      }
    }
    if (c.pending && this._covered(c)) this._fire(c);
  }

  // ---------------------------------------------------------------- room mode: whose voice is whose
  voiceOf(speaker) { return speaker === null || speaker === undefined ? null : `${this.conn}:${speaker}`; }
  whoOf(speaker) { return this.mine.has(speaker) ? 'me' : 'interviewer'; }

  /** Say whether a voice is mine; its lines so far are relabelled ('voices' message). */
  setMine(speaker, mine = true) {
    if (!Number.isInteger(speaker)) return null;
    if (mine) this.mine.add(speaker); else this.mine.delete(speaker);
    const who = this.whoOf(speaker);
    this.bus.emit('voices', { voice: this.voiceOf(speaker), speaker, who, mine: [...this.mine].sort() });
    return { speaker, who };
  }

  /** "That was me" (or, when it already was, "that wasn't me"): the voice of the latest line shown,
   *  or, before any line, of the words being said now. */
  markLast() {
    const open = this.words(this.ch[0]).filter(w => Number.isInteger(w.speaker)).at(-1);
    const speaker = Number.isInteger(this.lastSpoke) ? this.lastSpoke : open?.speaker;
    if (!Number.isInteger(speaker)) return null;
    return this.setMine(speaker, !this.mine.has(speaker));
  }

  /** All the words of a channel's open line: the final ones, then the interim ones. */
  words(c) { return [...c.finals.flatMap(f => f.words || []), ...(c.interim?.words || [])]; }

  /** A final result in the middle of a line: once another voice has taken over, what came before it is
   *  finished, so it goes now instead of when the room next falls quiet. */
  _turns(c) {
    const runs = speakerRuns(c.finals.flatMap(f => f.words || []));
    if (runs.length < 2 || runs.at(-1).words.length < TURN_WORDS) return;
    const last = runs.at(-1), end = Math.max(...c.finals.map(f => f.end ?? -1));
    this._sendRuns(c, runs.slice(0, -1), 'turn', null);
    c.finals = [{ text: wordsText(last.words), start: last.words[0].start, end, words: last.words }];
  }

  /** Room mode: one line per voice, in order. */
  _sendRuns(c, runs, why, stt_s) {
    for (const run of runs) {
      const text = wordsText(run.words);
      if (!text) continue;
      const who = this.whoOf(run.speaker), end = run.words.at(-1).end ?? 0;
      let w = why;
      if (who === 'me') this.mineEnd = Math.max(this.mineEnd, end);
      else if (wordsOf(text).length <= ASIDE.words && !QUESTION_END.test(text) && end - this.mineEnd < ASIDE.gapS) w = 'aside';
      this.lastSpoke = run.speaker;
      this.timings.push({ ch: c.i, who, why: w, text, lastVoice: c.lastVoice, audioAt: this.st(this.pipeline.frame ?? 0), vadAt: c.vadAt, at: this.now(), stt_s });
      this.bus.emit('final', { who, text, stt_s, why: w, speaker: run.speaker, voice: this.voiceOf(run.speaker) });
    }
  }

  // ---------------------------------------------------------------- internals
  text(c, upTo = null) {
    const parts = c.finals.map(f => f.text);
    if (c.interim && (upTo === null)) parts.push(c.interim.text);
    return parts.join(' ').replace(/\s+/g, ' ').trim();
  }

  _covered(c) {
    if (!this.timed) return !c.interim && c.finals.length > 0;
    if (c.finalizeAnswered) return true;
    const end = Math.max(-1, ...c.finals.map(f => f.end));
    return end >= c.lastVoice - COVER_SLACK_S;
  }

  _finalize(c) {
    if (!this.timed) return;
    c.finalizeAt = this.now();
    c.finalizeAnswered = false;
    this.adapter.finalize();
  }

  /** Run fn once the line's words are in, or after maxWait seconds of audio (null: no deadline). */
  _when(c, maxWait, fn) {
    this._cancel(c);
    if (this._covered(c)) { fn(); return; }
    c.pending = { fn, cancel: maxWait === null ? null : this.clock.after(maxWait, () => this._fire(c)) };
  }

  _fire(c) {
    const p = c.pending;
    if (!p) return;
    c.pending = null;
    p.cancel?.();
    p.fn();
  }

  _cancel(c) {
    if (c.pending) { c.pending.cancel?.(); c.pending = null; }
  }

  _decide(c, long) {
    if (!c.active) return;
    const text = this.text(c);
    const done = clearQuestion(text);
    if (done || long) this._close(c, done ? 'early' : 'long', null, true);
  }

  _close(c, why, cutT = null, early = false) {
    let text, said = [];
    if (cutT !== null) {
      // The length limit: words up to the cut end this line; the rest starts the next one.
      const all = [...c.finals, ...(c.interim ? [c.interim] : [])];
      const head = [], rest = [];
      for (const seg of all) {
        if (seg.words?.length) {
          const h = seg.words.filter(w => w.end <= cutT), t = seg.words.filter(w => w.end > cutT);
          said.push(...h);
          if (h.length) head.push(h.map(w => w.punctuated_word || w.word).join(' '));
          if (t.length) rest.push({ text: t.map(w => w.punctuated_word || w.word).join(' '), start: t[0].start, end: seg.end, words: t });
        } else if (seg.end === null || seg.end <= cutT) head.push(seg.text);
        else rest.push(seg);
      }
      text = head.join(' ').trim();
      c.finals = rest;
      c.interim = null;
      c.lineStart = cutT;
    } else {
      text = this.text(c);
      said = this.words(c);
      c.active = false;
      c.closedEnd = Math.max(c.lastVoice, ...c.finals.map(f => f.end ?? -1));
      c.finals = [];
      c.interim = null;
      if (early) this.pipeline.take(c.i); // the audio thread is still in this line: end it there too
    }
    c.finalizeAt = null;
    const at = this.now();
    const stt_s = Math.round((at - c.vadAt)) / 1000;
    if (this.room && this.transcribes(c.i) && said.length) { this._sendRuns(c, speakerRuns(said), why, stt_s); return; }
    this.timings.push({ ch: c.i, who: c.who, why, text, lastVoice: c.lastVoice, audioAt: this.st(this.pipeline.frame ?? 0), vadAt: c.vadAt, at, stt_s });
    if (!this.transcribes(c.i)) {
      this.bus.emit('final', { who: c.who, text: '', stt_s: 0, why, untranscribed: true });
      return;
    }
    if (text) this.bus.emit('final', { who: c.who, text, stt_s, why });
  }
}
