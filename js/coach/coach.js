// Coach's turn logic and answer lanes (copilot.py, Copilot.on_final … run_lane), in the page:
// which lines get a cue, what the model is given (TRANSCRIPT, CURRENT TURN, ALREADY CUED in a
// meeting), and the two lanes, each with its first-word timeout, the bare "—" skip and the math
// check under the answer. It listens to the page's bus (final, speaking, level, pause_state) and
// speaks on it with Coach's own messages, so the HUD shows the answers unchanged.
import { QUESTION_END, isDash, undecided, words } from './text.js';
import { checkArithmetic } from './mathcheck.js';

export const LISTENING_DEFAULTS = Object.freeze({ end_pause_ms: 750, turn_gap_s: 5.0 });
export const ANSWER_DEFAULTS = Object.freeze({ deep_min_words: 4, timeouts: { fast: 4.5, deep: 20, search: 45 } });
const TRANSCRIPT_CHARS = 14000;
const round2 = x => Math.round(x * 100) / 100;

class LaneTimeout extends Error {
  constructor() { super('no reply in time'); this.name = 'TimeoutError'; }
}

/** The next value of an async iterator, or a LaneTimeout after `seconds`. */
function nextWithin(it, seconds) {
  let timer;
  const next = it.next();
  next.catch(() => {}); // if the timeout wins, the abandoned request's rejection is expected
  return Promise.race([
    next,
    new Promise((_, reject) => { timer = setTimeout(() => reject(new LaneTimeout()), seconds * 1000); }),
  ]).finally(() => clearTimeout(timer));
}

export class Coach {
  /** opts: bus; engines: [{name, available(lane), label(lane), stream(lane, system, user, signal)}];
   *  systems: {fast, deep, search} (see prompts.js composeSystems); call: 'interview' | 'meeting';
   *  clock: {now() in seconds, after(seconds, fn)}: the session's audio clock while listening;
   *  listening, answers: Coach's settings (defaults above);
   *  allDay: cue only. No full answer starts with a cue, a typed question or Again: it runs only when
   *  asked for (Full / D, Web-checked / S). Set it at any time: the next turn follows it. */
  constructor({ bus, engines = [], systems = {}, call = 'interview', clock = null, listening = {}, answers = {}, keyterms = [], allDay = false }) {
    this.bus = bus;
    this.engines = engines;
    this.systems = systems;
    this.call = call;
    this.allDay = !!allDay;
    this.clock = clock || wallClock();
    this.listening = { ...LISTENING_DEFAULTS, ...listening };
    this.answers = { ...ANSWER_DEFAULTS, ...answers, timeouts: { ...ANSWER_DEFAULTS.timeouts, ...(answers.timeouts || {}) } };
    this._keyterms = keyterms;
    this.models = { fast: engines[0]?.label('fast') || '–', deep: engines[0]?.label('deep') || '–' };
    this.transcript = []; // [who, text, t, voice]: who is INTERVIEWER, ME or TYPED QUESTION; voice in room mode
    this.turn = [];
    this.turnCued = 0;
    this.turnEarlier = new Map(); // meeting mode: a fired turn's new part -> its already-cued part
    this.focusTurn = ''; // the question the cue panel is showing (what Ask again and D act on)
    this.itStart = 0; // when the other side's current line began
    this.itLastEnd = 0;
    this.voice = { at: { system: -Infinity, mic: -Infinity }, speaking: { system: false, mic: false } };
    this.defer = null;
    this.paused = false;
    this.tasks = {}; // panel -> {qid, manual, done, abort}
    this.cards = {};
    this._lastQid = '';
    this.off = bus.on(m => this._onBus(m));
  }

  keyterms() { return this._keyterms; }

  /** A new listening session: its own clock, and the timing state starts over (the transcript stays). */
  useClock(clock) {
    this.clock = clock || wallClock();
    this.itStart = this.itLastEnd = 0;
    this.voice = { at: { system: -Infinity, mic: -Infinity }, speaking: { system: false, mic: false } };
    this.defer = null;
  }

  destroy() { this.off(); for (const t of Object.values(this.tasks)) if (!t.done) t.abort(); }

  emit(kind, payload) { this.bus.emit(kind, payload); }

  _onBus({ kind, payload: p }) {
    if (kind === 'final' && (p.who === 'interviewer' || p.who === 'me')) this.onFinal(p.who === 'me' ? 'mic' : 'system', p.text, p.stt_s, p.why, p.voice);
    else if (kind === 'voices') this.relabel(p.voice, p.who);
    else if (kind === 'speaking' && p.who === 'interviewer') this.itStart = this.clock.now();
    else if (kind === 'level') {
      for (const [k, v] of [['system', p.system], ['mic', p.mic]]) {
        if (v && typeof v.voiceAt === 'number') { this.voice.at[k] = v.voiceAt; this.voice.speaking[k] = !!v.speaking; }
      }
    } else if (kind === 'pause_state') this.paused = !!p.paused;
  }

  // ---------------------------------------------------------------- turns
  onFinal(who, text, sttS, why, voice = null) {
    if (this.paused) return; // finished just as the pause took effect: drop it
    const now = this.clock.now();
    if (who === 'mic') {
      this.transcript.push(['ME', text, now, voice]);
      this.turn = []; this.turnCued = 0;
      return;
    }
    this.transcript.push(['INTERVIEWER', text, now, voice]);
    if (why === 'aside') return; // room mode: a short remark of theirs while I was talking (the backchannel rule below)
    const gap = this.itStart - this.itLastEnd;
    this.itLastEnd = now;
    const n = words(text).length, question = QUESTION_END.test(text);
    if (now - this.voice.at.mic < 1.2 && n <= 4 && !question) return; // a backchannel ("right", "mm-hmm") while I'm talking
    if (this.turn.length && gap > this.listening.turn_gap_s) { this.turn = []; this.turnCued = 0; } // a long silence ends the exchange
    if (n <= 3 && !question) {
      if (this.turn.length) this.turn.push(text); // "Yeah." / "Go ahead.": keep it with the question, but don't re-answer
      return;
    }
    this.turn.push(text);
    if (why === 'long' || why === 'max') {
      // A long line was split at a short pause or at the length limit, so the other side may still be
      // talking: answer once the call has been quiet for the normal end-of-turn pause, as an unsplit
      // line would have been, unless a later line answers first. Short lines ("um") don't cancel it.
      const token = {};
      this.defer = token;
      this._fireWhenQuiet(token);
      return;
    }
    this.defer = null;
    this.fireTurn();
  }

  /** Room mode: a voice turned out to be mine ("That was me"), or not. Its lines in the transcript
   *  change sides; once it is mine, the turn so far was my own talking, so it starts over. */
  relabel(voice, who) {
    if (!voice) return;
    for (const line of this.transcript) if (line[3] === voice) line[0] = who === 'me' ? 'ME' : 'INTERVIEWER';
    if (who === 'me') { this.turn = []; this.turnCued = 0; this.defer = null; }
  }

  _fireWhenQuiet(token) {
    // The end-of-turn pause less one 50 ms step: no later than an unsplit line would fire.
    const quiet = Math.max(0, this.listening.end_pause_ms / 1000 - 0.05);
    const check = () => {
      if (this.defer !== token || this.paused) return;
      if (!this.voice.speaking.system && this.clock.now() - this.voice.at.system >= quiet) {
        this.defer = null;
        if (this.turn.length) this.fireTurn();
        return;
      }
      this.clock.after(0.05, check);
    };
    check();
  }

  fireTurn() {
    let turn = this.turnText();
    const lanes = ['fast', ...(!this.allDay && words(turn).length >= this.answers.deep_min_words ? ['deep'] : [])];
    if (this.call === 'meeting') turn = this.meetingTurn();
    return this.fire(lanes, turn, false);
  }

  /** In a meeting the others' lines since I last spoke stay together, as in an interview, but each
   *  automatic cue is asked only about what is new since the previous one. The part that already had
   *  a cue goes along as ALREADY CUED (see context), so a question finished after a pause is still
   *  understood, and a closing remark isn't answered with a recap of everything before it. */
  meetingTurn() {
    const start = Math.max(0, this.turn.length - 6);
    const window = this.turn.slice(start);
    const cued = Math.min(window.length, Math.max(0, this.turnCued - start));
    this.turnCued = this.turn.length;
    if (!(cued > 0 && cued < window.length)) return window.join(' ');
    const fresh = window.slice(cued).join(' ');
    this.turnEarlier.set(fresh, window.slice(0, cued).join(' '));
    while (this.turnEarlier.size > 16) this.turnEarlier.delete(this.turnEarlier.keys().next().value);
    return fresh;
  }

  turnText() {
    if (this.turn.length) return this.turn.slice(-6).join(' ');
    for (let i = this.transcript.length - 1; i >= 0; i--) if (this.transcript[i][0] === 'INTERVIEWER') return this.transcript[i][1];
    return '';
  }

  /** What the model is given: the transcript (oldest first, about the last 14,000 characters), then
   *  the current turn. */
  context(turn) {
    const meeting = this.call === 'meeting';
    const lines = [];
    let size = 0;
    for (let i = this.transcript.length - 1; i >= 0; i--) {
      const [who, text] = this.transcript[i];
      size += text.length + who.length + 3;
      if (size > TRANSCRIPT_CHARS) break;
      lines.push(`${meeting && who === 'INTERVIEWER' ? 'OTHERS' : who}: ${text}`);
    }
    if (meeting) {
      const hist = lines.reverse().join('\n') || '(start of meeting)';
      const earlier = this.turnEarlier.get(turn);
      const cued = earlier ? `ALREADY CUED (what they said just before; earlier cues answered it):\n${earlier}\n\n` : '';
      return `TRANSCRIPT (oldest first):\n${hist}\n\n${cued}CURRENT TURN (what the others just said):\n${turn}`;
    }
    const hist = lines.reverse().join('\n') || '(start of interview)';
    return `TRANSCRIPT (oldest first):\n${hist}\n\nCURRENT INTERVIEWER TURN:\n${turn}`;
  }

  // ---------------------------------------------------------------- lanes
  fire(lanes, turn, manual) {
    if (this.paused) return '';
    let qid = `q${(Date.now() / 1000).toFixed(3)}`;
    if (qid <= this._lastQid) qid = `${this._lastQid}+`; // two in the same millisecond stay distinct
    this._lastQid = qid;
    for (const lane of lanes) {
      const panel = lane === 'search' ? 'deep' : lane;
      const prev = this.tasks[panel];
      if (prev && !prev.done) prev.abort();
      const ctrl = new AbortController();
      const task = { qid, manual, done: false, abort: () => ctrl.abort(), signal: ctrl.signal };
      this.tasks[panel] = task;
      task.promise = this.runLane(lane, turn, qid, manual, task).finally(() => { task.done = true; });
    }
    return qid;
  }

  cancelAutoDeep(qid) {
    const t = this.tasks.deep;
    if (t && t.qid === qid && !t.manual && !t.done) {
      t.abort();
      this.emit('deep_skip', { qid });
    }
  }

  async runLane(lane, turn, qid, manual, task) {
    const panel = lane === 'search' ? 'deep' : lane;
    const firstTimeout = this.answers.timeouts[lane];
    const user = this.context(turn);
    const t0 = performance.now();
    const elapsed = () => round2((performance.now() - t0) / 1000);
    for (const eng of [...this.engines]) {
      if (!eng.available(lane)) continue;
      if (task.signal.aborted) return;
      this.emit(`${panel}_start`, { qid, engine: eng.name, model: eng.label(lane), q: turn, web: lane === 'search', manual });
      const attempt = new AbortController(); // this engine's request: ends with the task, or on a timeout
      const stop = () => attempt.abort();
      task.signal.addEventListener('abort', stop);
      const it = eng.stream(lane, this.systems[lane], user, attempt.signal)[Symbol.asyncIterator]();
      try {
        let r = await nextWithin(it, firstTimeout);
        if (r.done) { this.emit(`${panel}_skip`, { qid, ttft: null }); return; }
        let text = r.value;
        const ttft = elapsed();
        while (undecided(text)) {
          r = await nextWithin(it, firstTimeout);
          if (r.done) break;
          text += r.value;
        }
        if (isDash(text) && !manual) {
          attempt.abort();
          this.emit(`${panel}_skip`, { qid, ttft });
          if (panel === 'fast') this.cancelAutoDeep(qid);
          return;
        }
        if (panel === 'fast') this.focusTurn = turn;
        this.emit(`${panel}_delta`, { qid, text, ttft });
        for (r = await it.next(); !r.done; r = await it.next()) {
          text += r.value;
          this.emit(`${panel}_delta`, { qid, text: r.value });
        }
        const issues = checkArithmetic(text); // instant: flags a wrong equation right under the answer
        if (issues.length) {
          const note = `\n⚠ Math check: ${issues.join('; ')}`;
          text += note;
          this.emit(`${panel}_delta`, { qid, text: note });
        }
        const card = { qid, q: turn, text, engine: eng.name, model: eng.label(lane), ttft, total: elapsed(), web: lane === 'search' };
        this.cards[panel] = card;
        this.emit(`${panel}_done`, card);
        return;
      } catch (ex) {
        attempt.abort();
        if (task.signal.aborted) return; // replaced by a newer turn, or the full answer was skipped
        let why = String(ex?.message || ex).slice(0, 140);
        if (ex?.name === 'TimeoutError') why = (eng.silent?.[lane] || 'no reply in time').slice(0, 140);
        this.emit('status', `${panel} lane: ${eng.name} failed (${why}), trying the next engine`);
      } finally {
        task.signal.removeEventListener('abort', stop);
      }
    }
    if (!task.signal.aborted) this.emit(`${panel}_done`, { qid, engine: 'none', total: elapsed(), error: 'no engine could answer' });
  }

  // ---------------------------------------------------------------- asks from the HUD
  /** req: {mode: 'both' | 'again' | 'deep' | 'search' | 'clear', text}. Returns {ok, qid}. */
  ask({ mode = 'both', text = '' } = {}) {
    const typed = (text || '').trim();
    if (this.paused && mode !== 'clear') {
      this.emit('status', 'Paused: nothing is sent. Resume first (P)');
      return { ok: false, paused: true };
    }
    if (mode === 'clear') {
      this.turn = []; this.turnCued = 0;
      this.emit('clear', {});
      return { ok: true };
    }
    const turn = typed || this.focusTurn || this.turnText();
    if (!turn) {
      this.emit('status', 'nothing to answer yet');
      return { ok: false };
    }
    if (typed) {
      this.focusTurn = typed;
      this.transcript.push(['TYPED QUESTION', typed, this.clock.now()]);
      this.emit('final', { who: 'typed', text: typed, stt_s: 0 });
    }
    const lanes = { deep: ['deep'], search: ['search'] }[mode] || (this.allDay ? ['fast'] : ['fast', 'deep']);
    return { ok: true, qid: this.fire(lanes, turn, true) };
  }
}

/** Wall time, for asks typed before listening starts (no audio clock yet). */
export function wallClock() {
  return {
    now: () => performance.now() / 1000,
    after: (seconds, fn) => { const t = setTimeout(fn, seconds * 1000); return () => clearTimeout(t); },
  };
}
