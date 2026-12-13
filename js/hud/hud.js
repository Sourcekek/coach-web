// The HUD: Coach's overlay renderer (hud.html), ported to build into any document: the page itself,
// the always-on-top Picture-in-Picture window, or a plain popup window. It consumes Coach's own
// {kind, payload} messages, so whatever feeds it (this page today, a Mac backend later) needs no
// changes. Everything is built with DOM calls and textContent: no HTML strings, so text from a call
// or a model can never become markup (the pages also enforce this with Trusted Types).

const PLACEHOLDER = {
  fast: { interview: 'Answers appear here when the interviewer asks something.',
          meeting: 'Answers appear here when you are asked something or a topic from your notes comes up.' },
  deep: 'A fuller answer, the numbers, and a question to ask back.',
  deepAllDay: 'All day: a full answer only when you ask. Press D or Full for one, S for a web-checked one.',
};
const DEEP_LABELS = /^(\s*)(ANSWER|WHY|NUMBERS|EDGE|ASK|SOURCE|FIX|DETAILS|CONTEXT|CHECK):/;
const ROOM_TEXT = { off: 'the microphone stopped', none: 'no sound yet', voice: 'voice', quiet: 'quiet' };

/** What a level meter shows for one input (a side of the 'level' message: {level, ok, signal,
 *  speaking, threshold}): the bar's width and the voice line's place, in percent (no line when the
 *  threshold isn't known), and a state: off (the input stopped), none (no sound at all yet), voice
 *  (heard as speech now) or quiet. */
export function levelView(v) {
  const pct = x => Math.round(Math.max(0, Math.min(1, Number(x) || 0)) * 100);
  const state = !v.ok ? 'off' : !v.signal ? 'none' : v.speaking ? 'voice' : 'quiet';
  return { width: pct(v.level), tick: typeof v.threshold === 'number' && Number.isFinite(v.threshold) ? pct(v.threshold) : null, state };
}

/** The tab's title for Coach's state, so the tab bar shows whether it's listening. */
export function listenTitle(state) {
  return { listening: '● Listening · Coach', paused: '⏸ Paused · Coach', starting: 'Starting · Coach',
           asking: '⚠ Allow the microphone · Coach', error: '⚠ Not listening · Coach' }[state] || 'Not listening · Coach';
}

export function createHud(doc, { overlay = false, controller = {} } = {}) {
  const el = (tag, props = {}, ...kids) => {
    const n = doc.createElement(tag);
    for (const [k, v] of Object.entries(props)) {
      if (k === 'class') n.className = v;
      else if (k === 'text') n.textContent = v;
      else if (k.startsWith('aria') || k === 'role' || k === 'title' || k === 'type' || k === 'placeholder' || k === 'autocomplete') n.setAttribute(k.replace(/^aria([A-Z])/, (m, c) => 'aria-' + c.toLowerCase()), v);
      else n[k] = v;
    }
    for (const kid of kids) if (kid != null) n.append(kid);
    return n;
  };
  const meter = (title, label) => {
    const b = el('b'), tick = el('span', { class: 'tick', hidden: true }), t = doc.createTextNode(label + ' ');
    const m = el('span', { class: 'meter', title }, t, el('i', {}, b, tick)); m.bar = b; m.tick = tick; m.label = t; return m;
  };
  const showTick = (node, at) => { node.hidden = at === null; if (at !== null) node.style.left = at + '%'; };

  const mSys = meter('Call audio (the other side)', 'call');
  const mMic = meter('Your microphone', 'you');
  const pFast = el('span', { class: 'pill', text: '–' }), pDeep = el('span', { class: 'pill', text: '–' });
  const modeChip = el('span', { class: 'mode', hidden: true });
  const pauseBtn = el('button', { type: 'button', class: 'pausebtn', title: 'Pause or resume listening (P)', disabled: true, text: '⏸ Pause' });
  const audioBtn = el('button', { type: 'button', class: 'pausebtn', disabled: true, text: '🔈 Speakers',
    title: 'Where the call plays. Speakers: your mic is muted while the call is louder than you, so the other side isn\'t heard as you. Headphones: your mic is never muted.' });
  const mineBtn = el('button', { type: 'button', class: 'pausebtn mine', hidden: true, text: '🙋 That was me',
    title: 'Room mode: the latest line was you. Lines in that voice are yours from now on, and earlier ones too (M). Tap again if it wasn\'t.' });
  const status = el('span', { class: 'status', text: 'not listening' });
  // Whenever Coach isn't listening (not started, starting, waiting on the browser's microphone
  // question, or stopped by an error), a line across the whole HUD says so and why.
  const listenLine = el('div', { class: 'listenLine', text: 'Not listening.' });
  // Room mode, on the page: the room microphone's level across the screen, with the line where sound
  // starts counting as a voice, so a far voice that stays under it shows.
  const roomBar = el('b'), roomTick = el('span', { class: 'tick', hidden: true }), roomWhat = el('span', { class: 'what' });
  const roomLevel = el('div', { class: 'roomLevel', hidden: true,
    title: 'The room microphone\'s level. The line marks where Coach starts counting sound as a voice: a voice that stays under the line isn\'t heard as speech.' },
    el('span', { class: 'lbl', text: 'Room microphone' }), el('i', {}, roomBar, roomTick), roomWhat);
  const cost = el('span', { class: 'cost', title: 'What this call has cost so far (an estimate from list prices)' });
  const pausedSince = el('span');
  const pausedBanner = el('div', { class: 'pausedBanner', hidden: true }, '⏸ Paused', pausedSince, ': not listening, nothing is sent. Press P or Resume to continue.');
  const tWho = el('span', { class: 'who' }), tTxt = el('span', { class: 'txt', text: 'Not listening' });
  const ticker = el('div', { class: 'ticker' }, tWho, tTxt);
  const cueMeta = el('span', { class: 'meta' }), cueQ = el('div', { class: 'q' });
  const cue = el('div', { class: 'cue' });
  const deepTitle = el('span', { text: 'Full answer' }), deepMeta = el('span', { class: 'meta' });
  const deep = el('div', { class: 'deep' });
  const live = el('div', { class: 'live' });
  const input = el('input', { placeholder: overlay ? 'Ask: type and press Enter' : 'Type a question and press Enter · Esc cancels', autocomplete: 'off' });
  const btn = (m, label, key) => { const b = el('button', { type: 'button', text: label }, el('kbd', { text: key })); b.dataset.m = m; return b; };
  const form = el('form', { autocomplete: 'off' }, input, btn('deep', 'Full', 'D'), btn('search', 'Web-checked', 'S'), btn('again', 'Again', 'A'), btn('clear', 'Clear', 'C'));
  const root = el('div', { class: 'hud' + (overlay ? ' overlay' : '') },
    el('div', { class: 'bar' }, mSys, mMic, modeChip, el('span', {}, 'cue ', pFast), el('span', {}, 'full ', pDeep), pauseBtn, audioBtn, mineBtn, status, cost),
    listenLine, roomLevel, pausedBanner, ticker,
    el('main', {},
      el('section', { class: 'card' }, el('h2', {}, el('span', { text: 'Cue' }), cueMeta), cueQ, cue),
      el('section', { class: 'card' }, el('h2', {}, deepTitle, deepMeta), deep)),
    live, form);

  let CALL = 'interview', allDay = false, askSpeed = 'standard', quiet = false; // quiet: auto-paused, nobody has spoken for a while
  const otherSide = () => (CALL === 'meeting' ? 'Others' : 'Interviewer');
  const deepPlaceholder = () => (allDay ? PLACEHOLDER.deepAllDay : PLACEHOLDER.deep);
  const placeholder = name => el('div', { class: 'placeholder', text: name === 'fast' ? PLACEHOLDER.fast[CALL] : deepPlaceholder() });

  function renderCue(target, t) {
    target.replaceChildren(...t.split('\n').map(l => l.trim()).filter(Boolean).map(l =>
      el('div', { class: l.startsWith('▶') ? 'ans' : l.startsWith('⚠') ? 'warn' : '', text: l })));
  }
  function renderDeep(target, t) {
    const out = [];
    t.trim().split('\n').forEach((line, i) => {
      if (i) out.push(el('br'));
      const m = DEEP_LABELS.exec(line);
      if (m) { out.push(m[1], el('span', { class: 'lbl' + (m[2] === 'FIX' ? ' fix' : ''), text: m[2] }), line.slice(m[0].length)); }
      else out.push(line);
    });
    target.replaceChildren(...out);
  }

  const P = {
    fast: { body: cue, meta: cueMeta, pill: pFast, render: renderCue, qid: null, text: '', first: false },
    deep: { body: deep, meta: deepMeta, pill: pDeep, render: renderDeep, qid: null, text: '', first: false },
  };
  let shownQ = '', statusUntil = 0, lastHealth = null, paused = null, headphones = null;
  let room = false, lastLine = null; // room mode, and the latest line's {who, voice} ("That was me" acts on it)
  const nowMs = () => Date.now();

  function pill(node, engine, model) {
    node.textContent = engine === 'none' ? 'no answer' : (model ? `${model}` : engine || '–');
    node.className = 'pill' + (engine === 'none' ? ' none' : '');
  }
  function restoreQ(name) { if (name === 'fast') cueQ.textContent = shownQ; }
  const lane = {
    start(L, p, name) {
      L.qid = p.qid; L.text = ''; L.first = false;
      L.body.classList.add('stale');
      L.meta.textContent = 'thinking…';
      pill(L.pill, p.engine, p.model);
      if (name === 'fast') cueQ.textContent = p.q;
    },
    delta(L, p) {
      if (p.qid !== L.qid) return;
      if (!L.first) {
        L.first = true; L.body.classList.remove('stale'); L.body.parentElement.scrollTop = 0;
        L.meta.textContent = `first word ${p.ttft}s`;
      }
      L.text += p.text; L.render(L.body, L.text);
    },
    done(L, p, name) {
      if (p.qid !== L.qid) return;
      L.body.classList.remove('stale');
      if (p.engine === 'none') { L.meta.textContent = p.error || 'no answer'; pill(L.pill, 'none'); restoreQ(name); return; }
      L.meta.textContent = `first word ${p.ttft}s · done ${p.total}s`;
      if (name === 'fast') shownQ = p.q;
    },
    skip(L, p, name) {
      if (p.qid !== L.qid) return;
      L.body.classList.remove('stale'); L.meta.textContent = 'nothing to answer'; restoreQ(name);
    },
  };

  function clearCards() {
    for (const name of ['fast', 'deep']) {
      const L = P[name]; L.qid = null; L.text = '';
      L.body.replaceChildren(placeholder(name)); L.body.classList.remove('stale'); L.meta.textContent = '';
    }
    cueQ.textContent = ''; shownQ = '';
  }
  // In room mode a voice that isn't mine is "Voice N" (Deepgram's speaker number + 1): there may be several.
  const sideName = (who, speaker) => (who === 'me' ? 'You' : who === 'typed' ? 'Typed' : !who ? ''
    : Number.isInteger(speaker) ? `Voice ${speaker + 1}` : otherSide());
  function tick(who, text, speaker = null) {
    ticker.className = 'ticker' + (who === 'me' ? ' me' : '');
    tWho.textContent = sideName(who, speaker);
    tTxt.textContent = text;
  }
  function liveLine(who, text, speaker = null, voice = null) {
    const n = el('div', { class: who === 'interviewer' ? 'it' : who, text: (who === 'note' ? '' : sideName(who, speaker) + ': ') + text });
    if (voice) { n.dataset.voice = voice; n.coachLine = { text, speaker }; lastLine = { who, voice }; showMine(); }
    live.append(n);
    while (live.children.length > 60) live.firstChild.remove();
    live.scrollTop = 1e9;
  }
  /** "That was me": a voice is mine now (or not): its lines change sides. */
  function relabel(p) {
    for (const n of live.children) {
      if (n.dataset.voice !== p.voice || !n.coachLine) continue;
      n.className = p.who === 'me' ? 'me' : 'it';
      n.textContent = `${sideName(p.who, n.coachLine.speaker)}: ${n.coachLine.text}`;
    }
    if (lastLine?.voice === p.voice) lastLine.who = p.who;
    showMine();
    statusMsg(p.who === 'me' ? 'Got it: lines in that voice are yours.' : 'Got it: that voice is the other side again.');
  }
  function showMine() {
    mineBtn.hidden = !room;
    mineBtn.disabled = !lastLine;
    mineBtn.textContent = lastLine?.who === 'me' ? '↩ That wasn\'t me' : '🙋 That was me';
  }
  const meterTitle = () => (room ? 'The room microphone (everyone in the room)'
    : CALL === 'meeting' ? 'Call audio (the others in the meeting)' : 'Call audio (the interviewer)');
  function applyRoom(value) {
    if (typeof value !== 'boolean' || value === room) return;
    room = value;
    if (room) lastLine = null; // a new room session: its voices are new
    mSys.label.textContent = room ? 'room ' : 'call ';
    mSys.title = meterTitle();
    audioBtn.hidden = room; // one microphone hears everyone: there is no call audio to keep apart from it
    roomLevel.hidden = !room;
    showMine();
  }
  function levels(p) {
    for (const [k, m] of [['system', mSys], ['mic', mMic]]) {
      const v = p[k];
      if (!v) { m.style.display = 'none'; continue; }
      m.style.display = '';
      const view = levelView(v);
      m.bar.style.width = view.width + '%';
      showTick(m.tick, view.tick);
      m.classList.toggle('off', view.state === 'off');
      m.classList.toggle('silent', view.state === 'none');
      m.classList.toggle('voice', view.state === 'voice');
    }
    if (room && p.system) {
      const view = levelView(p.system);
      roomBar.style.width = view.width + '%';
      showTick(roomTick, view.tick);
      roomWhat.textContent = ROOM_TEXT[view.state];
      roomLevel.className = 'roomLevel ' + view.state;
    }
  }
  function applyPause(p) {
    if (!p) return;
    paused = !!p.paused;
    root.classList.toggle('paused', paused);
    pausedBanner.hidden = !paused;
    pausedSince.textContent = paused && p.since ? ' since ' + new Date(p.since).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '';
    for (const L of Object.values(P)) L.body.classList.remove('stale');
    tick('', paused ? 'Not listening while paused' : (p.listening === false ? 'Not listening' : 'Listening…'));
    pauseBtn.disabled = !!p.disabled; pauseBtn.textContent = paused ? '▶ Resume' : '⏸ Pause'; pauseBtn.classList.toggle('on', paused);
  }
  function applyAudio(h) {
    if (typeof h !== 'boolean') return;
    headphones = h;
    audioBtn.disabled = false; audioBtn.textContent = h ? '🎧 Headphones' : '🔈 Speakers';
  }
  function applyCall(call) {
    if (call !== 'meeting' && call !== 'interview') return;
    CALL = call;
    mSys.title = meterTitle();
    const ph = cue.querySelector('.placeholder');
    if (ph) ph.textContent = PLACEHOLDER.fast[CALL];
  }
  /** All day (cues only, a full answer when asked) or a full answer with every cue; with All day,
   *  whether audio is paused for the quiet. */
  function applyMode(on, speed) {
    if (typeof on !== 'boolean') return;
    allDay = on;
    askSpeed = speed === 'fast' ? 'fast' : 'standard';
    modeChip.hidden = false;
    modeChip.textContent = on ? (quiet ? 'all day · quiet' : 'all day') : 'cue + full';
    modeChip.classList.toggle('on', on);
    modeChip.classList.toggle('quiet', on && quiet);
    modeChip.title = on
      ? `All day: each question gets a cue only. Press D or Full for a full answer (${askSpeed} speed), S for a web-checked one.`
        + (quiet ? ' Nobody has spoken for a while, so audio isn\'t going to Deepgram; it starts again by itself when someone speaks.' : '')
      : 'Each question gets a cue and a full answer.';
    const ph = deep.querySelector('.placeholder');
    if (ph) ph.textContent = deepPlaceholder();
  }
  /** Auto-pause: audio stopped for the quiet ({paused: true}) or going again ({paused: false, why}). */
  function applyQuiet(p) {
    if (!p) return;
    quiet = !!p.paused;
    root.classList.toggle('quiet', quiet);
    applyMode(allDay, askSpeed);
    if (quiet) tick('', 'Quiet: audio is paused until someone speaks');
    else if (p.why === 'off' && !paused) tick('', 'Listening…');
  }
  function applyListen(l) {
    if (!l) return;
    const off = l.state !== 'listening' && l.state !== 'paused';
    listenLine.hidden = !off;
    if (!off) return;
    listenLine.className = 'listenLine ' + l.state;
    listenLine.textContent = (l.state === 'error' || l.state === 'asking' ? '⚠ ' : '') + l.text;
  }
  function health(h) {
    lastHealth = h;
    applyListen(h.listen);
    applyCall(h.call);
    applyMode(h.allDay, h.askSpeed);
    applyRoom(h.room);
    applyAudio(h.headphones);
    if (!P.fast.qid) pill(pFast, h.cue || '–');
    if (!P.deep.qid) pill(pDeep, h.full || '–');
    if (nowMs() > statusUntil) setStatus(h.summary || '', h.state === 'down' || h.state === 'degraded');
  }
  function setStatus(msg, alert) {
    status.textContent = msg; status.title = msg;
    status.classList.toggle('alert', !!alert);
  }
  function statusMsg(msg) {
    statusUntil = nowMs() + 7000;
    setStatus(msg, /fail|unavailable|problem|limit|silence|silent|stopped|refused|dropped|FAILED/i.test(msg));
  }

  /** One {kind, payload} message. */
  function handle({ kind: k, payload: p }) {
    switch (k) {
      case 'status': return statusMsg(p);
      case 'health': return health(p);
      case 'level': return levels(p);
      case 'speaking': return tick(p.room ? '' : p.who, '…');
      case 'partial': return tick(p.who, p.text, p.speaker);
      case 'final':
        if (p.untranscribed) return tick(p.who, '(spoke)');
        tick(p.who, p.text, p.speaker); liveLine(p.who, p.text, p.speaker, p.voice); return;
      case 'voices': return relabel(p);
      case 'clear': return clearCards();
      case 'pause_state': return applyPause(p);
      case 'autopause': return applyQuiet(p);
      case 'note': return liveLine('note', p.text);
      case 'cost': cost.textContent = p.text; cost.title = p.detail; return;
    }
    const [name, ev] = k.split('_');
    if (P[name] && lane[ev]) lane[ev](P[name], p, name);
  }

  // ---- controls: they call the page's controller; the state shown is always what the page confirms
  const call = (fn, ...a) => { try { controller[fn]?.(...a); } catch (e) { statusMsg(String(e.message || e)); } };
  pauseBtn.addEventListener('click', () => call('togglePause'));
  audioBtn.addEventListener('click', () => { if (headphones !== null) call('setHeadphones', !headphones); });
  mineBtn.addEventListener('click', () => call('markLast'));
  form.addEventListener('submit', e => {
    e.preventDefault();
    const text = input.value.trim();
    if (text) call('ask', { text, mode: 'both' });
    input.value = '';
    if (overlay) input.blur();
  });
  input.addEventListener('keydown', e => { if (e.key === 'Escape') { input.value = ''; input.blur(); } });
  form.querySelectorAll('button[data-m]').forEach(b => b.addEventListener('click', () => call('ask', { mode: b.dataset.m })));
  // A shortcut only when no field has the keys. Typed into a key box, the passphrase, the ask box or
  // any other field, "/" and the letters are text: otherwise a passphrase with "/" in it would move
  // into the ask box, and from there into the transcript and the prompts.
  const inField = t => typeof t?.closest === 'function' && (!!t.closest('input, textarea, select') || !!t.isContentEditable);
  const onKey = e => {
    if (inField(e.target) || e.metaKey || e.ctrlKey || e.altKey || e.repeat || e.isComposing) return;
    const key = (e.key || '').toLowerCase();
    if (key === '/') { e.preventDefault(); input.focus(); }
    else if (key === 'd') call('ask', { mode: 'deep' });
    else if (key === 's') call('ask', { mode: 'search' });
    else if (key === 'a') call('ask', { mode: 'again' });
    else if (key === 'c') call('ask', { mode: 'clear' });
    else if (key === 'p') call('togglePause');
    else if (key === 'm' && room) call('markLast');
  };
  doc.addEventListener('keydown', onKey);

  clearCards();
  return {
    root, handle, input,
    get paused() { return paused; },
    destroy() { doc.removeEventListener('keydown', onKey); root.remove(); },
    get lastHealth() { return lastHealth; },
  };
}

/** Remembers what a newly opened HUD needs to show the present state: the latest health, pause and
 *  level messages, the current cards' messages since their start, and the last lines of transcript. */
export class HudMemory {
  constructor(maxLines = 60) {
    this.maxLines = maxLines;
    this.latest = new Map(); // kind -> message, for state-like kinds
    this.lanes = { fast: [], deep: [] };
    this.lines = [];
  }

  record(msg) {
    const k = msg.kind;
    if (['health', 'pause_state', 'autopause', 'level', 'status', 'cost'].includes(k)) { this.latest.set(k, msg); return; }
    if (k === 'clear') { this.lanes = { fast: [], deep: [] }; return; }
    if (k === 'final' || k === 'note') { this.lines.push(msg); if (this.lines.length > this.maxLines) this.lines.shift(); return; }
    if (k === 'voices') { // room mode: the remembered lines in that voice change sides (copies: the bus's messages stay as sent)
      this.lines = this.lines.map(m => (m.kind === 'final' && m.payload.voice === msg.payload.voice ? { ...m, payload: { ...m.payload, who: msg.payload.who } } : m));
      return;
    }
    const [name, ev] = k.split('_');
    if (this.lanes[name]) {
      if (ev === 'start') this.lanes[name] = [msg];
      else this.lanes[name].push(msg);
    }
  }

  /** Messages that bring a fresh HUD to the present, in order. */
  replay() {
    const out = [];
    for (const k of ['health', 'pause_state', 'autopause']) if (this.latest.has(k)) out.push(this.latest.get(k));
    out.push(...this.lines, ...this.lanes.fast, ...this.lanes.deep);
    for (const k of ['level', 'status', 'cost']) if (this.latest.has(k)) out.push(this.latest.get(k));
    return out;
  }
}
