// The Coach page: choose what to listen to, start, and see cues in the HUD (on this page and in the
// always-on-top window). Keys and prep are held in this tab's memory only, unless "remember on this
// device" is turned on: then they are saved encrypted with a passphrase (vault.js). On a phone, room
// mode listens to everyone through one microphone and keeps the screen on.
import './frame.js'; // first: inside another page's frame, nothing below runs
import { Bus } from './bus.js';
import { BUILD, MOCK, MOCK_KEYS, cleanKey, readKey, endpoints, maskSecrets } from './config.js';
import { ListenSession } from './session.js';
import { captureOtherSide, captureMic, captureRoom, micPermissionState } from './audio/capture.js';
import { Replay } from './audio/replay.js';
import { createHud, HudMemory, listenTitle } from './hud/hud.js';
import { openHudWindow, pipSupported } from './hud/pip.js';
import { Coach } from './coach/coach.js';
import { AnthropicEngine } from './coach/anthropic.js';
import { WRITING_DEFAULTS, callKind, composeSystems, effectiveCall, replyRoom } from './coach/prompts.js';
import { prepTerms } from './coach/terms.js';
import { CostMeter } from './coach/cost.js';
import { Vault, MIN_PASSPHRASE } from './vault.js';

const $ = id => document.getElementById(id);
const bus = new Bus();
const memory = new HudMemory();
let session = null, replay = null, hudWin = null, coach = null;
// What Coach is doing when no session is running: idle, starting, asking (the browser's microphone
// question), or error (the last start failed, or sharing ended). A running session says for itself.
let listen = { state: 'idle', text: 'Not listening.' };
let prep = '', prepName = '', terms = []; // the prep for this call and its key terms: this tab's memory only
const dgParts = []; // the Deepgram audio of earlier listening sessions on this page, for the cost meter
let wakeLock = null; // room mode keeps the screen on

// ---- the HUD on this page, and the memory a new HUD window starts from
const controller = {
  togglePause: () => togglePause(),
  setHeadphones: value => setHeadphones(value),
  ask: req => ask(req),
  markLast: () => markLast(),
};
const pageHud = createHud(document, { overlay: false, controller });
$('hudHost').append(pageHud.root);
bus.on(m => { memory.record(m); pageHud.handle(m); if (hudWin && !hudWin.closed) hudWin.hud.handle(m); });

maskSecrets();
$('build').textContent = BUILD;
if (MOCK) {
  $('devNote').hidden = false;
  $('devNote').textContent = 'Local stand-ins: Deepgram and Anthropic are mocked on this Mac.';
  $('samplePick').hidden = false;
}

function health(extra = {}) {
  const where = $('where').value;
  $('askSpeed').disabled = !allDayOn();
  // "Pause when quiet for" is for Deepgram: the one chosen for the next Start, or the one a call is running on.
  $('quietPause').disabled = !allDayOn() || ![$('stt').value, session?.opts.stt].includes('deepgram');
  if (session) session.setAutoPause(quietPauseS(session.opts.stt)); // follows All day, which can follow the kind of call
  const now = session?.running ? { state: session.paused ? 'paused' : 'listening', text: listen.text } : listen;
  document.title = listenTitle(now.state);
  bus.emit('health', { call: coach?.call || effectiveCall(writing(), prep), headphones: where === 'headphones', room: !!session?.room, state: session?.running ? 'ok' : 'idle',
                       listen: now,
                       summary: session?.running ? (session.paused ? 'paused' : `listening · ${session.adapter?.name || ''}`) : 'not listening',
                       cue: coach?.models?.fast || '–', full: coach?.models?.deep || '–', allDay: allDayOn(), askSpeed: fullSpeed(),
                       quietPauseS: quietPauseS(session?.opts.stt), ...extra });
}

function setState(text) { $('state').textContent = text; }
/** Coach's state on the page, in the HUD's full-width line and in the tab's title. */
function setListen(state, text) {
  listen = { state, text };
  setState(text);
  health();
}

// ---- Coach: the turn logic and the answer lanes, once there is an Anthropic key
/** The key in box `id` for `provider`, or the local stand-in's when the box is empty on ?mock=1; ''
 *  when there is none, or when it can't be sent (keyProblem says why). */
function keyFor(id, provider) {
  const { key, problem } = readKey($(id).value, provider);
  return problem ? '' : key || (MOCK ? MOCK_KEYS[provider] : '');
}
/** The first key box holding a key that can't be sent: { id, text }, or null. */
function keyProblem() {
  for (const [id, provider] of [['dgKey', 'deepgram'], ['anKey', 'anthropic']]) {
    const { problem } = readKey($(id).value, provider);
    if (problem) return { id, text: problem };
  }
  return null;
}
for (const [id, provider] of [['dgKey', 'deepgram'], ['anKey', 'anthropic']]) {
  $(id).addEventListener('change', () => { const { problem } = readKey($(id).value, provider); if (problem) bus.emit('status', problem); });
}
const anthropicKey = () => keyFor('anKey', 'anthropic');
const writing = () => ({ ...WRITING_DEFAULTS, call: $('call').value });
/** All day: cues only, and a full answer only when asked for. "auto" follows the kind of call: on
 *  for a meeting, off for an interview (a full answer with every cue, as before). */
const allDayOn = () => { const v = $('allDay').value; return v === 'on' || (v === 'auto' && effectiveCall(writing(), prep) === 'meeting'); };
/** The full answer's speed: with All day on, standard unless fast is chosen; otherwise fast, as before. */
const fullSpeed = () => (allDayOn() ? $('askSpeed').value : 'fast');
/** Seconds of quiet before audio stops going to Deepgram until someone speaks: with All day on only
 *  (an interview keeps today's behaviour), and only for Deepgram, which bills the audio it is sent.
 *  stt: the speech service it is for: a running call's own (a choice made during a call applies from
 *  the next Start), or by default the one chosen in the page. */
const quietPauseS = (stt = $('stt').value) => {
  if (!allDayOn() || stt !== 'deepgram') return 0;
  const s = Number($('quietPause').value) || 0;
  return s && QUIET_TEST_S ? QUIET_TEST_S : s;
};
/** The browser tests' short quiet (?mock=1&quiet=seconds, on this Mac only). */
const QUIET_TEST_S = MOCK ? Number(new URLSearchParams(location.search).get('quiet')) || 0 : 0;

/** The Coach for this call; made again (keeping the transcript) when the kind of call or the prep changes. */
function ensureCoach({ remake = false } = {}) {
  if (!anthropicKey()) return null;
  if (coach && !remake) return coach;
  const w = writing(), call = effectiveCall(w, prep);
  const engine = new AnthropicEngine({ key: anthropicKey, url: endpoints().anthropic, replyRoom: lane => replyRoom(w, lane),
                                       speed: () => fullSpeed(), onUsage: u => bus.emit('usage', u) });
  const old = coach;
  coach = new Coach({ bus, engines: [engine], systems: composeSystems(w, prep, call), call, clock: session?.clock || null, keyterms: terms,
                      allDay: allDayOn() });
  if (old) { coach.transcript = old.transcript; old.destroy(); }
  health();
  return coach;
}
$('anKey').addEventListener('change', () => { ensureCoach()?.useClock(session?.clock || null); });
$('call').addEventListener('change', () => { if (coach) ensureCoach({ remake: true }); else health(); });
for (const id of ['stt', 'allDay', 'askSpeed', 'quietPause']) $(id).addEventListener('change', () => { if (coach) coach.allDay = allDayOn(); health(); });

// ---- the prep: read from a file into this tab's memory; nothing is stored
function setPrep(text, name = '') {
  prep = text || '';
  prepName = prep ? name : '';
  terms = prepTerms(prep);
  const words = prep.split(/\s+/).filter(Boolean).length;
  $('prepState').textContent = prep
    ? `${name || 'Prep'}: ${words.toLocaleString()} words, ${callKind(prep) === 'meeting' ? 'a meeting' : 'an interview'} prep, ${terms.length} key terms. Held in this tab only.`
    : 'No prep loaded: the cues will be generic.';
  $('prepForget').hidden = !prep;
  $('termsSummary').textContent = `${terms.length} key terms`;
  $('termsList').textContent = terms.join(' · ');
  $('termsBox').hidden = !terms.length;
  if (!ensureCoach({ remake: true })) health(); // with a key, the answers are ready for the new prep at once
  if (session?.running) bus.emit('note', { text: 'The answers use the new prep now; its key terms apply the next time listening starts.' });
  rememberChanges();
}
$('prepFile').addEventListener('change', async () => {
  const f = $('prepFile').files[0];
  $('prepFile').value = ''; // the file input keeps nothing
  if (!f) return;
  if (f.size > 2_000_000) { bus.emit('status', 'That file is too large for a prep (over 2 MB).'); return; }
  setPrep(await f.text(), f.name);
});
$('prepForget').addEventListener('click', () => setPrep(''));
const activeTerms = () => ($('useTerms').checked ? terms : []);

// ---- "remember on this device": off by default; when on, saved encrypted with a passphrase
// Another tab forgot what is saved here, or saved it under another passphrase: this tab locks, so
// its next change can't write the old record back.
const vault = new Vault({ onLock: () => {
  clearTimeout(saveTimer);
  if (vault.exists()) vaultView('locked', 'Saved again from another tab: enter the passphrase to load it.');
  else vaultView('off', 'Forgotten in another tab: nothing is saved on this device now.');
} });
const VAULT_TEXT = {
  off: 'Off: nothing is saved on this device.',
  choose: `Choose a passphrase of at least ${MIN_PASSPHRASE} characters. It is never stored, and without it nothing saved here can be opened.`,
  locked: 'Your keys and prep are saved here, encrypted. Enter the passphrase to load them.',
  on: 'On: keys, prep and settings are saved here as you change them, encrypted with your passphrase.',
  forgotten: 'Forgotten: nothing is saved on this device now.',
};
let vaultMode = 'off', saveTimer = 0, applying = false;
function vaultView(mode, text = VAULT_TEXT[mode]) {
  vaultMode = mode;
  $('remember').checked = mode !== 'off';
  $('vaultAsk').hidden = mode !== 'choose' && mode !== 'locked';
  $('vaultPass2').hidden = mode !== 'choose';
  $('vaultGo').textContent = mode === 'choose' ? 'Save' : 'Unlock';
  $('vaultForget').hidden = mode !== 'locked';
  $('vaultState').textContent = text;
}
const rememberedNow = () => ({
  keys: { anthropic: cleanKey($('anKey').value), deepgram: cleanKey($('dgKey').value) },
  prep: prep ? { name: prepName, text: prep } : null,
  settings: { stt: $('stt').value, where: $('where').value, call: $('call').value, allDay: $('allDay').value, askSpeed: $('askSpeed').value,
              quietPause: $('quietPause').value,
              useMic: $('useMic').checked, useTerms: $('useTerms').checked },
});
function rememberChanges() {
  if (!vault.unlocked || applying) return;
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => vault.save(rememberedNow()).catch(e => vaultView('on', `${e.message}.`)), 250);
}
function applyRemembered(d) {
  if (d.keys?.anthropic) $('anKey').value = d.keys.anthropic;
  if (d.keys?.deepgram) $('dgKey').value = d.keys.deepgram;
  const set = d.settings || {};
  for (const id of ['stt', 'where', 'call', 'allDay', 'askSpeed', 'quietPause']) if ([...$(id).options].some(o => o.value === set[id])) $(id).value = set[id];
  for (const id of ['useMic', 'useTerms']) if (typeof set[id] === 'boolean') $(id).checked = set[id];
  if (d.prep?.text) setPrep(d.prep.text, d.prep.name || 'Saved prep');
  else if (!ensureCoach({ remake: true })) health();
}
async function vaultSubmit() {
  const pass = $('vaultPass').value, again = $('vaultPass2').value;
  $('vaultPass').value = ''; $('vaultPass2').value = '';
  try {
    if (vaultMode === 'choose') {
      if (pass !== again) { $('vaultState').textContent = "The two passphrases don't match. Type them again."; return; }
      $('vaultState').textContent = 'Saving…';
      await vault.create(pass, rememberedNow());
      vaultView('on');
    } else if (vaultMode === 'locked') {
      $('vaultState').textContent = 'Opening…';
      const saved = await vault.unlock(pass);
      applying = true;
      try { applyRemembered(saved); } finally { applying = false; }
      vaultView('on', `Loaded. ${VAULT_TEXT.on}`);
    }
  } catch (e) {
    $('vaultState').textContent = `${e.message}.`;
  }
}
$('remember').addEventListener('change', () => {
  if ($('remember').checked) { vaultView('choose'); $('vaultPass').focus(); return; }
  clearTimeout(saveTimer);
  vault.forget();
  vaultView('off', VAULT_TEXT.forgotten);
});
$('vaultGo').addEventListener('click', vaultSubmit);
for (const id of ['vaultPass', 'vaultPass2']) $(id).addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); vaultSubmit(); } });
$('vaultForget').addEventListener('click', () => { vault.forget(); vaultView('off', VAULT_TEXT.forgotten); });
for (const id of ['anKey', 'dgKey', 'stt', 'where', 'call', 'allDay', 'askSpeed', 'quietPause', 'useMic', 'useTerms']) $(id).addEventListener('change', rememberChanges);
if (vault.exists()) vaultView('locked');

// ---- the cost meter: Anthropic usage as each answer finishes, Deepgram by the audio sent
/** What a listening session sent to Deepgram, for the cost meter. */
const audioPart = s => ({ seconds: s.secondsSent || 0, channels: s.room ? 1 : 2, diarize: s.room,
                          keyterms: s.opts.stt === 'deepgram' && !!s.opts.deepgram?.keyterms?.length });
const meter = new CostMeter({ bus, deepgram: () => [...dgParts, ...(session ? [audioPart(session)] : [])] });
setInterval(() => { if (session?.running && !session.paused) meter.publish(); }, 5000);

// Safari, and so every browser on an iPhone: the audio context runs at the device's own rate and the
// worklet resamples (Coach's resampler, tested at 44.1 and 48 kHz), instead of relying on WebKit to
// resample the microphone into a 16 kHz context, which can't be tried here before the iPhone check.
const WEBKIT = /AppleWebKit/.test(navigator.userAgent) && !/Chrome|Chromium|Edg\//.test(navigator.userAgent);

function sessionOptions({ room = false } = {}) {
  const ep = endpoints();
  const key = keyFor('dgKey', 'deepgram');
  return {
    bus, room, stt: $('stt').value, headphones: $('where').value === 'headphones', contextRate: WEBKIT ? null : 16000,
    autoPause: { afterS: quietPauseS() },
    deepgram: { key, url: ep.deepgram, keyterms: activeTerms(), extra: MOCK ? { mock_script: $('sampleSet').value } : {} },
    webspeech: { lang: 'en-US', processLocally: true, phrases: activeTerms() },
  };
}

function needKeyFirst({ room = false } = {}) {
  const wrong = keyProblem();
  if (wrong) {
    bus.emit('status', wrong.text);
    $(wrong.id).focus();
    return true;
  }
  if (room && $('stt').value !== 'deepgram') {
    bus.emit('status', 'Listening in the room needs Deepgram, which tells the voices apart: choose Deepgram first.');
    $('stt').focus();
    return true;
  }
  if ($('stt').value === 'deepgram' && !keyFor('dgKey', 'deepgram')) {
    bus.emit('status', 'Paste your Deepgram key first (or choose the private mode).');
    $('dgKey').focus();
    return true;
  }
  return false;
}

/** Start a session. getStreams resolves to {other, me, after}: after, a sentence for once it listens.
 *  startText: what the page and the HUD say while the browser asks what to share; endText: what they
 *  say if the other side's audio ends (sharing stopped, the microphone taken away). */
async function begin(getStreams, label, { room = false, startText = 'Starting…', endText = '' } = {}) {
  if (needKeyFirst({ room })) return;
  await stop();
  const c = ensureCoach();
  const s = session = new ListenSession(sessionOptions({ room }));
  setListen('starting', startText);
  try {
    await session.init();
    c?.useClock(session.clock); // the turn timing runs on the audio clock
    if (!c) bus.emit('note', { text: 'No Anthropic key yet: transcribing only. Paste your key to get cues.' });
    const streams = await getStreams(session.pipeline.ctx);
    if (session !== s) { [streams.other, streams.me].forEach(m => m?.getTracks().forEach(t => t.stop())); return; } // stopped meanwhile
    setListen('starting', 'Connecting to the speech service…');
    await session.start(streams);
    if (session !== s) return; // stopped while it connected: stop() has said so already
    if (endText) streams.other.getAudioTracks()[0]?.addEventListener('ended', () => { if (session === s) stop({ error: endText }); }, { once: true });
    setListen('listening', `Listening to ${label}.${streams.after ? ' ' + streams.after : ''}`);
    if (room) {
      bus.emit('note', { text: 'Listening in the room: every voice counts as the other side until you tap "That was me" after one of your own lines.' });
      await keepAwake(true);
      $('hudHost').scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
    $('pauseBtn').disabled = false; $('stopBtn').disabled = false;
    health();
  } catch (e) {
    bus.emit('status', e.message || String(e));
    if (session === s) await stop({ error: e.message || String(e) });
  }
}

/** My microphone, if "my microphone" is ticked. The browser asks for it on Coach's tab, and waits
 *  there: the page and the HUD say so first, so the question is never missed on a hidden tab. */
async function micStream(permission) {
  if (!$('useMic').checked) return null;
  if (permission === 'prompt' || permission === 'unknown') {
    setListen('asking', 'The browser is asking to use your microphone, on Coach\'s tab: allow it there to start.');
    bus.emit('status', 'Allow the microphone on Coach\'s tab');
  }
  try { return (await captureMic()).stream; }
  catch (e) { bus.emit('note', { text: `Microphone not available (${e.name}): cues will not know when you answer.` }); return null; }
}

/** Share a tab (or a screen) and add my microphone. The microphone's permission is read first: if
 *  the browser will ask for it, Coach's tab stays in front for the question (see focusAfterShare). */
async function shareStreams(screen) {
  const micWanted = $('useMic').checked;
  const micPermission = micWanted ? await micPermissionState() : 'unknown';
  const other = await captureOtherSide({ screen, micWanted, micPermission });
  const me = await micStream(micPermission);
  const stayed = other.focus === 'focus-capturing-application';
  return { other: other.stream, me, after: stayed ? 'Switch to the call whenever you like.' : '' };
}

$('shareTab').addEventListener('click', () => begin(() => shareStreams(false), 'the shared tab', {
  startText: 'Choose the call\'s tab in the browser\'s window, with its audio on.',
  endText: 'sharing ended. Share the call\'s tab again to keep listening.' }));

$('shareScreen').addEventListener('click', () => begin(() => shareStreams(true), 'the screen\'s system audio', {
  startText: 'Choose the screen in the browser\'s window, with "Share system audio" on.',
  endText: 'sharing ended. Share the screen again to keep listening.' }));

// Room mode: one microphone (a phone on the table, a speakerphone) hears everyone.
$('listenRoom').addEventListener('click', () => begin(async () => ({ other: (await captureRoom()).stream, me: null }), 'the room', {
  room: true, startText: 'Starting the microphone (the browser may ask to use it).',
  endText: 'the browser ended the microphone. Start listening in the room again.' }));
if (!navigator.mediaDevices?.getDisplayMedia) { // phones, and browsers that can't share: only the room
  $('shareTab').hidden = true; $('shareScreen').hidden = true; $('shareNote').hidden = false;
}

/** Room mode: "That was me" for the latest line (tapped again: it wasn't). */
function markLast() {
  if (!session?.room) { bus.emit('status', '"That was me" is for listening in the room.'); return; }
  if (!session.markLast()) bus.emit('status', 'No line yet: tap after one of your own lines.');
}

/** Keep the screen on while listening in the room (the browser lets go when the page is hidden). */
async function keepAwake(on) {
  if (!on) { const w = wakeLock; wakeLock = null; await w?.release().catch(() => {}); return; }
  if (wakeLock && !wakeLock.released) return;
  if (!navigator.wakeLock) { bus.emit('note', { text: 'This browser can\'t keep the screen on: turn off auto-lock while you listen in the room.' }); return; }
  try { wakeLock = await navigator.wakeLock.request('screen'); }
  catch (e) { bus.emit('note', { text: `The screen may turn off (${e.name}): turn off auto-lock while you listen in the room.` }); }
}
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && session?.room && session.running) keepAwake(true);
});

$('replayFiles').addEventListener('click', () => { $('replayPick').hidden = !$('replayPick').hidden; });
$('replayGo').addEventListener('click', () => {
  const fo = $('replayOther').files[0], fm = $('replayMe').files[0];
  if (!fo) { bus.emit('status', 'Choose a recording of the other side first.'); return; }
  startReplay([fo, fm], `${fo.name}${fm ? ' and ' + fm.name : ''} (silent replay)`);
});
$('sampleGo').addEventListener('click', () => {
  const set = $('sampleSet').value, room = $('sampleRoom').checked;
  const files = set === 'meeting' ? ['mock_meeting.wav', 'mock_meeting_me.wav'] : ['mock_interviewer.wav', 'mock_me.wav'];
  startReplay(files.map(f => `/__samples/${f}`), `the mock ${set}${room ? ' as one room microphone' : ''} (silent replay)`, { room });
});

/** Replay recordings silently: the other side and me, or (room) both mixed into one microphone. */
function startReplay(sources, label, { room = false } = {}) {
  return begin(async ctx => {
    const r = new Replay(ctx);
    replay = r;
    const [bo, bm] = await Promise.all(sources.map(s => (s ? r.decode(s) : null)));
    const o = room ? r.mix([bo, bm]) : r.add(bo), m = bm && !room ? r.add(bm) : null;
    queueMicrotask(() => r.start(0.3));
    // Only a replay that ran to its end says so: after Stop the state stays "Not listening."
    r.done().then(() => { if (replay === r) setState(`Replay finished (${r.duration.toFixed(0)} s).`); });
    return { other: o.stream, me: m?.stream || null };
  }, label, { room });
}

/** Stop listening. error: why it stopped by itself, kept on the page and in the HUD until the next start. */
async function stop({ error = '' } = {}) {
  const s = session;
  session = null;
  replay?.stop(); replay = null;
  if (s) await s.stop().catch(() => {});
  if (s) { dgParts.push(audioPart(s)); meter.publish(); }
  keepAwake(false);
  coach?.useClock(null);
  $('pauseBtn').disabled = true; $('stopBtn').disabled = true; $('pauseBtn').textContent = 'Pause';
  setListen(error ? 'error' : 'idle', error ? `Not listening: ${error}` : 'Not listening.');
}
$('stopBtn').addEventListener('click', () => stop());
// The speech service is gone for good (the session gave up reconnecting): stop, and say why.
bus.on(m => { if (m.kind === 'lost' && session?.running) stop({ error: m.payload.text }); });

async function togglePause() {
  if (!session?.running) return;
  if (session.paused) { await session.resume(); $('pauseBtn').textContent = 'Pause'; }
  else { await session.pause(); $('pauseBtn').textContent = 'Resume'; }
  health();
}
$('pauseBtn').addEventListener('click', () => togglePause());

function setHeadphones(value) {
  $('where').value = value ? 'headphones' : 'speakers';
  session?.setHeadphones(value);
  health();
}
$('where').addEventListener('change', () => setHeadphones($('where').value === 'headphones'));

function ask(req) {
  if (req.mode === 'clear') { if (coach) coach.ask(req); else bus.emit('clear', {}); return; }
  const c = ensureCoach();
  if (c) { c.ask(req); return; }
  if (req.text) bus.emit('final', { who: 'typed', text: req.text });
  bus.emit('status', 'Paste your Anthropic key to get answers.');
}

// ---- the always-on-top HUD window (opened by a click, as the browser requires)
$('hudBtn').addEventListener('click', async () => {
  if (hudWin && !hudWin.closed) { hudWin.close(); hudWin = null; $('hudBtn').textContent = 'Open the HUD on top of other windows'; return; }
  try {
    hudWin = await openHudWindow({ controller, replay: memory.replay(), onClose: () => { hudWin = null; $('hudBtn').textContent = 'Open the HUD on top of other windows'; } });
    $('hudBtn').textContent = hudWin.kind === 'pip' ? 'Close the HUD window' : 'Close the HUD window (a normal window: this browser has no always-on-top)';
  } catch (e) {
    bus.emit('status', e.message || String(e));
  }
});
if (!pipSupported()) $('hudBtn').textContent = 'Open the HUD in its own window';

window.addEventListener('pagehide', () => { session?.stop(); });
health();

// For the browser tests and the console: the live objects. The session holds the keys typed into
// this page, in memory only, as the page itself does; nothing here is stored or sent anywhere else.
globalThis.coachApp = { bus, get session() { return session; }, get coach() { return coach; }, get wakeLock() { return wakeLock; }, memory, meter, setPrep };
