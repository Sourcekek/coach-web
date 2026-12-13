// The check page: what this browser allows, in plain words. Anything that needs permission or sends
// something runs only on a click: "Test this computer" for everything with nothing to choose, then
// a tab and the screen, one click each (the browser asks which). It ends with a report to copy.
import './frame.js'; // first: inside another page's frame, nothing below runs
import { BUILD, MOCK, MOCK_KEYS, readKey, endpoints, maskSecrets } from './config.js';
import { AudioPipeline } from './audio/pipeline.js';
import { captureOtherSide, captureMic, defaultOutputLabel } from './audio/capture.js';
import { speechApi, webSpeechSupport } from './stt/webspeech.js';
import { deepgramParams } from './stt/deepgram.js';
import { pipSupported } from './hud/pip.js';
import { checkAnthropic, AnthropicEngine } from './coach/anthropic.js';
import { composeSystems, WRITING_DEFAULTS } from './coach/prompts.js';
import { VAULT_ITEM } from './vault.js';
import { Bus } from './bus.js';
import { ListenSession } from './session.js';
import { buildReport, oneLine, osName } from './report.js';

const $ = id => document.getElementById(id);
maskSecrets();
const rows = {};
const results = {}; // name -> {name, state, text, details, report}: the page's rows, for the report and the browser tests
const facts = { build: BUILD, page: location.origin + location.pathname };
const held = { deepgram: '', anthropic: '' }, problems = { deepgram: '', anthropic: '' }; // the pasted keys: this tab's memory only
let heard = ''; // the words Deepgram heard in the tab test (the report keeps one line)
const sleep = ms => new Promise(r => setTimeout(r, ms));
const words = t => (String(t).match(/\S+/g) || []).length;

function row(key, name) {
  if (rows[key]) return rows[key];
  const tr = document.createElement('tr');
  const a = document.createElement('td'), b = document.createElement('td'), c = document.createElement('td');
  a.textContent = name;
  c.className = 'note';
  tr.append(a, b, c);
  $('rows').append(tr);
  // report: the row's line in the report, where the text or details name a device
  rows[key] = { set(state, text, details = '', report = details ? `${text} (${details})` : text) {
    b.textContent = text; b.className = state; c.textContent = details;
    results[key] = { name, state, text, details, report };
  } };
  rows[key].set('dim', '…');
  return rows[key];
}

async function browserInfo() {
  const r = row('browser', 'Browser and version');
  const ua = navigator.userAgent;
  let name = 'unknown', version = '', platform = navigator.platform || '';
  try {
    const hi = await navigator.userAgentData?.getHighEntropyValues?.(['fullVersionList', 'platform', 'platformVersion']);
    const brands = (hi?.fullVersionList || []).filter(b => !/Not.?A.?Brand|Chromium/i.test(b.brand));
    if (brands[0]) { name = brands[0].brand; version = brands[0].version; }
    else if (hi?.fullVersionList) { const c = hi.fullVersionList.find(b => b.brand === 'Chromium'); if (c) { name = 'Chromium-based'; version = c.version; } }
    if (hi?.platform) { platform = `${hi.platform} ${hi.platformVersion || ''}`.trim(); facts.os = osName(hi.platform, hi.platformVersion); }
  } catch {}
  if (name === 'unknown') {
    const m = /(Edg|Firefox|Chrome|Version)\/([\d.]+)/.exec(ua);
    if (m) { name = { Edg: 'Microsoft Edge', Firefox: 'Firefox', Chrome: 'Chrome', Version: 'Safari' }[m[1]]; version = m[2]; }
  }
  try { if (await navigator.brave?.isBrave?.()) name = 'Brave'; } catch {}
  const major = parseInt(version, 10) || 0;
  facts.browser = `${name} ${version}`.trim();
  facts.os ||= platform || 'unknown';
  const chromium = /Chrome|Edge|Brave|Chromium/.test(name);
  r.set(chromium ? 'ok' : 'warn', `${name} ${version}`.trim(), `${platform}. ${chromium ? 'Chromium-based: the full feature set is possible.' : 'Not Chromium: no tab capture, so only room mode (phone-style).'}`);
  return { name, version, major, chromium };
}

function secureContext() {
  const r = row('secure', 'Secure context (https or this computer)');
  r.set(isSecureContext ? 'ok' : 'bad', isSecureContext ? 'yes' : 'no', isSecureContext ? location.origin : 'Capture and the microphone need https. Open the https:// address.');
}

async function audioWorklet() {
  const r = row('worklet', 'Audio processing thread (AudioWorklet)');
  if (typeof AudioWorkletNode === 'undefined') { r.set('bad', 'missing', 'This browser cannot run Coach\'s audio thread.'); return; }
  const p = new AudioPipeline();
  try {
    const t0 = performance.now();
    await Promise.race([p.init(), new Promise((_, rej) => setTimeout(() => rej(new Error('the audio thread did not start in 5 s (click anywhere and run the check again)')), 5000))]);
    const frames = await new Promise(resolve => { let n = 0; const off = p.on('pcm', () => { if (++n >= 10) { off(); resolve(n); } }); setTimeout(() => resolve(n), 1500); });
    r.set(frames >= 10 ? 'ok' : 'warn', frames >= 10 ? 'running' : 'loaded, not running yet',
      `${p.ctx.sampleRate} Hz context, started in ${Math.round(performance.now() - t0)} ms; ${frames} frames of 30 ms in the first check.`);
  } catch (e) {
    r.set('bad', 'failed', e.message);
  } finally {
    await p.close();
  }
}

function pip() {
  const r = row('pip', 'Always-on-top window (Document Picture-in-Picture)');
  r.set(pipSupported() ? 'ok' : 'warn', pipSupported() ? 'available' : 'not available',
    pipSupported() ? 'Chrome and Edge 116+: the HUD can float over the Teams app. "Test this computer" opens it.' : 'The HUD opens as a normal window to place beside the call.');
}

async function speech(info) {
  const r = row('speech', 'Browser speech recognition (private mode)');
  const s = await webSpeechSupport('en-US');
  if (!s.api) { r.set('warn', 'none', 'No SpeechRecognition: private mode is not possible here. Deepgram works.'); return s; }
  const local = s.processLocally ? `processLocally: yes; English on this device: ${s.availability ?? 'unknown'}` : 'processLocally: no (audio would go to the browser maker\'s servers)';
  const note = info.name === 'Brave' ? ' Brave\'s recognizer is known not to work.' : /Edge/.test(info.name) ? ' Edge sends speech to Microsoft\'s cloud and has failed on and off in 2026.' : '';
  const install = s.processLocally && s.install && (s.availability === 'downloadable' || s.availability === 'downloading');
  r.set(s.processLocally && s.availability === 'available' ? 'ok' : 'warn', s.processLocally ? (s.availability || 'present') : 'cloud only',
    `${local}. Takes a captured track: ${s.trackInput === null ? 'not tested (no on-device switch)' : s.trackInput ? 'yes' : 'no'}. Contextual phrases: ${s.phrases ? 'yes' : 'no'}.${note}`
    + (install ? ' The private mode needs Chrome\'s English speech files first: the install button downloads them from Google, once.' : ''));
  $('btnSpeechInstall').hidden = !install;
  return s;
}

/** The owner's click: Chrome downloads its on-device English speech files from Google, once. */
async function installSpeech() {
  const r = row('speech', 'Browser speech recognition (private mode)');
  const SR = speechApi();
  $('btnSpeechInstall').disabled = true;
  r.set('dim', 'downloading…', 'Chrome is fetching its English speech files from Google. This can take a minute.');
  try {
    const ok = await SR.install({ langs: ['en-US'], processLocally: true });
    const now = await SR.available({ langs: ['en-US'], processLocally: true });
    r.set(now === 'available' ? 'ok' : 'warn', now, ok ? 'Installed: the private mode can transcribe on this computer.' : 'Chrome did not install the English files.');
    $('btnSpeechInstall').hidden = now === 'available';
  } catch (e) {
    r.set('bad', 'install failed', `${e.name}: ${e.message}`);
  } finally {
    $('btnSpeechInstall').disabled = false;
  }
}

async function outputLabel(after = '') {
  const r = row('output', 'Default speaker (what Teams likely plays through)');
  try {
    const o = await defaultOutputLabel();
    r.set(o.ok ? 'ok' : 'warn', o.ok ? o.label : 'unknown', o.ok ? `${o.count} output device(s). ${after}` : o.note,
      o.ok ? `named (${o.count} output device(s))` : `unknown (${o.note})`);
  } catch (e) { r.set('warn', 'unknown', e.message); }
}

async function micPermission() {
  const r = row('mic', 'Microphone');
  try {
    const st = await navigator.permissions?.query({ name: 'microphone' });
    r.set(st?.state === 'denied' ? 'bad' : 'dim', st ? `permission: ${st.state}` : 'not tested yet', '"Test this computer" listens to it.');
  } catch { r.set('dim', 'not tested yet', '"Test this computer" listens to it.'); }
}

function cspCheck() {
  const r = row('csp', 'Page security policy blocks other hosts');
  // The test address can never exist (.invalid is reserved for that), so even with no policy the
  // request would reach no server: the policy is judged by its own report of the request it stopped.
  let fired = false;
  const onViolation = e => { if (/csp-probe\.invalid/.test(e.blockedURI)) fired = true; };
  document.addEventListener('securitypolicyviolation', onViolation);
  fetch('https://csp-probe.invalid/', { mode: 'no-cors' }).then(() => {
    r.set('bad', 'NOT blocked', 'A test request to another host went out: the policy is missing or too wide.');
  }).catch(() => {
    setTimeout(() => {
      document.removeEventListener('securitypolicyviolation', onViolation);
      r.set(fired ? 'ok' : 'bad', fired ? 'blocked' : 'NOT blocked', fired
        ? 'A test request to another host was stopped by the page\'s policy before it left the browser.'
        : 'The page\'s policy didn\'t stop a test request to another host. (The test address doesn\'t exist, so the request reached no server.)');
    }, 50);
  });
}

async function storageCheck() {
  const r = row('storage', 'Nothing stored by this site');
  const found = [];
  let remembered = false;
  try {
    const names = Array.from({ length: localStorage.length }, (_, i) => localStorage.key(i));
    remembered = names.includes(VAULT_ITEM);
    const others = names.filter(n => n !== VAULT_ITEM);
    if (others.length) found.push(`localStorage ${others.length}`);
  } catch {}
  try { if (sessionStorage.length) found.push(`sessionStorage ${sessionStorage.length}`); } catch {}
  try { if (document.cookie) found.push('cookies'); } catch {}
  try { const dbs = await indexedDB.databases?.(); if (dbs?.length) found.push(`IndexedDB ${dbs.length}`); } catch {}
  try { const ks = await caches?.keys?.(); if (ks?.length) found.push(`caches ${ks.length}`); } catch {}
  if (found.length) r.set('warn', found.join(', '), 'Something is stored for this site.');
  else if (remembered) r.set('ok', 'only what you chose to remember, encrypted', '"Remember on this device" is on: your keys, prep and settings are saved here, encrypted with your passphrase. Turn it off on the main page to remove them.');
  else r.set('ok', 'empty', 'No cookies, storage, databases or caches for this site.');
}

/** Level of a track for `seconds`, read on Coach's own audio thread (never played aloud). */
async function listen(stream, seconds, slot = 0) {
  const p = new AudioPipeline();
  await p.init();
  p.attach(slot, stream);
  let peak = 0, frames = 0, zero = 0;
  const off = p.on('level', m => { peak = Math.max(peak, m.level[slot]); frames++; zero = m.zeroRun[slot]; });
  await new Promise(r => setTimeout(r, seconds * 1000));
  off();
  await p.close();
  return { peak, frames, zero };
}

function wakeLockCheck() {
  const r = row('wake', 'Keep the screen on (listening in the room)');
  r.set(navigator.wakeLock ? 'ok' : 'warn', navigator.wakeLock ? 'available' : 'not available',
    navigator.wakeLock ? 'While Coach listens in the room, the screen stays on.'
      : 'Turn off auto-lock while you listen in the room (iPhone: Settings, Display & Brightness, Auto-Lock), or the phone stops listening when it locks.');
}

async function testShare(screen) {
  const r = row(screen ? 'screen' : 'tab', screen ? 'Screen with system audio' : 'Shared tab with its audio');
  r.set('dim', 'waiting for you to choose…');
  let cap;
  try {
    cap = await captureOtherSide({ screen, stayOnCoach: true }); // the results show here, so this tab stays in front
  } catch (e) {
    r.set('bad', e.code === 'no-audio' ? 'no audio' : e.name === 'NotAllowedError' ? 'not allowed' : 'failed',
      e.code === 'no-audio' ? e.message : e.name === 'NotAllowedError' ? 'Sharing was cancelled, or a policy on this computer blocks it.' : `${e.name}: ${e.message}`);
    return;
  }
  const s = cap.audio.getSettings();
  r.set('dim', 'listening for 3 s…', `Shared: ${cap.surface}. Play some sound there now.`);
  const a = await listen(cap.stream, 3);
  const sound = a.peak > 0.05;
  const result = sound ? `sound arrived (level ${a.peak.toFixed(2)})` : 'no sound heard';
  const shared = `${cap.surface}; ${s.sampleRate || '?'} Hz, ${s.channelCount || '?'} channel(s); local playback ${s.suppressLocalAudioPlayback ? 'suppressed' : 'kept'}.`;
  const hint = sound ? '' : ' If something was playing, check the tab or "system audio" box in the share dialog.';
  r.set(sound ? 'ok' : 'warn', result, shared + hint);
  // Deepgram hears the share as Coach keeps it while listening: its video throttled, not stopped.
  // The test's own session gets a copy of the audio: when it stops, it ends the copy, not the share.
  if (!screen) await hearAndCue(new MediaStream(cap.stream.getAudioTracks().map(t => t.clone())), !sound ? 'No sound came from the tab, so nothing was sent.'
    : cap.audio.readyState !== 'live' ? 'The tab\'s audio ended, so nothing was sent.' : '');
  // Then: does the audio survive ending the video track? (Coach keeps it throttled.)
  cap.video?.stop();
  const b = await listen(cap.stream, 3);
  const alive = cap.audio.readyState === 'live';
  r.set(sound ? 'ok' : 'warn', result, `${shared} After stopping the video track the audio ${alive && b.peak > 0.02 ? 'kept arriving' : alive ? 'stayed live but was quiet' : 'ended'}.${hint}`);
  cap.stream.getTracks().forEach(t => t.stop());
}

/** The pasted keys, read once: the boxes are emptied and the keys kept in this tab's memory for the
 *  next test. On ?mock=1 an empty box means the local stand-in's key. */
function takeKeys() {
  for (const [id, provider] of [['dgKey', 'deepgram'], ['anKey', 'anthropic']]) {
    if (!$(id).value) continue;
    const k = readKey($(id).value, provider);
    held[provider] = k.problem ? '' : k.key;
    problems[provider] = k.problem || '';
    $(id).value = '';
  }
  return { dk: held.deepgram || (problems.deepgram || !MOCK ? '' : MOCK_KEYS.deepgram), ak: held.anthropic || (problems.anthropic || !MOCK ? '' : MOCK_KEYS.anthropic) };
}

/** The tab test, second half: about 10 s of the tab's sound to Deepgram, through Coach's own
 *  session, then one cue from Claude on the words heard, timed to its first word. Without sound or a
 *  key nothing is sent. */
async function hearAndCue(stream, why) {
  const d = row('heard', 'Deepgram hears the tab (10 s)'), c = row('cue', 'Claude gives one cue on it');
  const later = () => c.set('dim', 'not run', 'It needs the words heard first.');
  heard = '';
  const { dk, ak } = takeKeys();
  if (why) { d.set('warn', 'not run', why); later(); return; }
  if (problems.deepgram) { d.set('bad', 'not sent', problems.deepgram); later(); return; }
  if (!dk) { d.set('warn', 'no key', 'Paste a Deepgram key above, then pick the tab again.'); later(); return; }
  d.set('dim', 'listening for 10 s…', 'The tab\'s sound is going to Deepgram now.');
  const bus = new Bus(), finals = [];
  let turn = '', firstS = null, t0 = 0;
  bus.on(({ kind, payload: p }) => {
    if ((kind === 'partial' || kind === 'final') && p.text && firstS === null) firstS = (performance.now() - t0) / 1000;
    if (kind === 'partial') turn = p.text || turn;
    if (kind === 'final' && !p.untranscribed && p.text) { finals.push(p.text); turn = ''; }
  });
  const s = new ListenSession({ bus, stt: 'deepgram', headphones: true,
    deepgram: { key: dk, url: endpoints().deepgram, keyterms: [], extra: MOCK ? { mock_script: 'interview' } : {} } });
  try {
    t0 = performance.now();
    await s.start({ other: stream, me: null });
    await sleep(10000);
  } catch (e) {
    d.set('bad', 'failed', e.message || String(e)); later(); return;
  } finally {
    await s.stop().catch(() => {});
  }
  heard = [...finals, turn].filter(Boolean).join(' ');
  if (!heard) { d.set('warn', 'no words', 'Deepgram heard no words: play someone talking in that tab, then pick it again.'); later(); return; }
  const when = `first words after ${firstS.toFixed(1)} s`;
  d.set('ok', `${words(heard)} words`, `${when}: "${oneLine(heard, 300)}"`, `${words(heard)} words in 10 s, ${when}`);
  if (problems.anthropic) { c.set('bad', 'not sent', problems.anthropic); return; }
  if (!ak) { c.set('warn', 'no key', 'Paste an Anthropic key above, then pick the tab again.'); return; }
  c.set('dim', 'asking Claude…');
  const engine = new AnthropicEngine({ key: ak, url: endpoints().anthropic, speed: () => 'standard' });
  const user = `TRANSCRIPT (oldest first):\nOTHERS: ${heard}\n\nCURRENT TURN (what the others just said):\n${oneLine(heard, 600)}`;
  const t1 = performance.now();
  let first = null, cue = '';
  try {
    for await (const part of engine.stream('fast', composeSystems(WRITING_DEFAULTS, '', 'meeting').fast, user)) {
      if (first === null) first = (performance.now() - t1) / 1000;
      cue += part;
    }
  } catch (e) { c.set('bad', 'failed', e.message || String(e)); return; }
  const all = ((performance.now() - t1) / 1000).toFixed(2);
  if (first === null) { c.set('warn', 'no answer', `Claude sent no words in ${all} s.`); return; }
  const said = cue.trim() === '—' ? '— (Claude\'s mark for "nothing to answer here": the timing is what this test is for)' : oneLine(cue, 400);
  c.set('ok', `first word ${first.toFixed(2)} s`, said, `first word ${first.toFixed(2)} s, the whole cue ${all} s, ${words(cue)} words (${engine.label('fast')})`);
}

async function testMic() {
  const r = row('mic', 'Microphone');
  r.set('dim', 'asking…');
  try {
    const m = await captureMic();
    const s = m.track.getSettings();
    r.set('dim', 'listening for 2 s: say something…', m.label, 'listening');
    const lv = await listen(m.stream, 2, 1);
    m.track.stop();
    const result = lv.peak > 0.15 ? `heard you (level ${lv.peak.toFixed(2)})` : 'very quiet', how = `echo cancellation ${s.echoCancellation ? 'on' : 'off'}, ${s.sampleRate || '?'} Hz`;
    r.set(lv.peak > 0.15 ? 'ok' : 'warn', result, `${m.label}; ${how}.`, `${result} (${how})`);
    await outputLabel('Names appear now that the microphone is allowed.');
  } catch (e) {
    r.set('bad', e.name === 'NotAllowedError' ? 'not allowed' : 'failed', `${e.name}: ${e.message}`);
  }
}

async function testPip() {
  const r = row('pip', 'Always-on-top window (Document Picture-in-Picture)');
  if (!pipSupported()) { r.set('warn', 'not available', 'This browser has no always-on-top window; the HUD would open as a normal window.'); return; }
  try {
    const w = await documentPictureInPicture.requestWindow({ width: 360, height: 120 });
    const p = w.document.createElement('p');
    p.textContent = 'Coach can float here, over other windows. This closes in 4 s.';
    w.document.body.append(p);
    r.set('ok', 'opened', 'Drag it over the Teams window to see it stays on top.');
    setTimeout(() => w.close(), 4000);
  } catch (e) { r.set('bad', 'failed', `${e.name}: ${e.message}`); }
}

async function testProviders() {
  const ep = endpoints();
  const { dk, ak } = takeKeys();
  const d = row('deepgram', 'Deepgram connection');
  if (problems.deepgram) d.set('bad', 'not sent', problems.deepgram);
  else if (!dk) d.set('warn', 'no key', 'Paste a Deepgram key to test it.');
  else {
    d.set('dim', 'connecting…');
    const t0 = performance.now();
    const params = deepgramParams({ keyterms: [] });
    if (MOCK) params.set('mock_script', 'interview');
    let ws = null;
    try { ws = new WebSocket(`${ep.deepgram}?${params}`, ['token', dk]); } catch {} // the browser's message would repeat the key
    const outcome = !ws ? { ok: false, why: "the connection couldn't be opened" } : await new Promise(resolve => {
      const timer = setTimeout(() => { try { ws.close(); } catch {} resolve({ ok: false, why: 'no answer in 8 s' }); }, 8000);
      ws.onopen = () => { const ms = Math.round(performance.now() - t0); ws.send(JSON.stringify({ type: 'CloseStream' })); clearTimeout(timer); resolve({ ok: true, ms }); };
      ws.onclose = e => { clearTimeout(timer); resolve({ ok: false, why: `closed (${e.code})` }); };
    });
    d.set(outcome.ok ? 'ok' : 'bad', outcome.ok ? `connected in ${outcome.ms} ms` : 'failed',
      outcome.ok ? 'The key works and this network allows Deepgram. No audio was sent.' : `${outcome.why}: a wrong or expired key, or this network blocks api.deepgram.com.`);
  }
  const a = row('anthropic', 'Anthropic connection');
  if (problems.anthropic) a.set('bad', 'not sent', problems.anthropic);
  else if (!ak) a.set('warn', 'no key', 'Paste an Anthropic key to test it.');
  else {
    a.set('dim', 'connecting…');
    const r = await checkAnthropic({ url: ep.anthropic, key: ak });
    if (r.ok) a.set('ok', `connected in ${r.ms} ms`, 'The key works for both of Coach\'s models and this network allows Anthropic. No model was called (reading model details is free).');
    else a.set('bad', r.code === 'network' ? 'failed' : 'refused', `${r.why}.`);
  }
}

async function main() {
  if (MOCK) { $('devNote').hidden = false; $('devNote').textContent = 'Local stand-ins on: connection tests go to this Mac.'; }
  secureContext();
  const info = await browserInfo();
  pip();
  wakeLockCheck();
  row('tab', 'Shared tab with its audio').set('dim', 'not tested yet', 'Click "Pick a tab that\'s playing speech".');
  row('screen', 'Screen with system audio').set('dim', 'not tested yet', 'Windows: this is how the Teams desktop app is heard.');
  await micPermission();
  await outputLabel();
  await speech(info);
  cspCheck();
  await storageCheck();
  row('deepgram', 'Deepgram connection').set('dim', 'not tested yet', 'Runs when you click "Test this computer".');
  row('anthropic', 'Anthropic connection').set('dim', 'not tested yet', 'Runs when you click "Test this computer".');
  await audioWorklet();
  $('summary').textContent = 'Done. The tests that need your permission or a key run from the buttons above.';
  showReport();
}

/** The report as it stands, for "Copy the report". */
function report() {
  return buildReport({ facts: { ...facts, when: new Date().toISOString().slice(0, 16).replace('T', ' ') + ' UTC' }, rows: Object.values(results), heard },
    { secrets: [held.deepgram, held.anthropic, $('dgKey').value, $('anKey').value] });
}
function showReport() {
  $('report').textContent = report();
  $('report').hidden = false;
  $('btnCopy').disabled = false;
}

/** One click, one step: the buttons wait for each other, and each step ends with the report. */
function step(button, run, next) {
  $(button).addEventListener('click', async () => {
    for (const b of ['btnRunAll', 'btnTab', 'btnScreen']) $(b).disabled = true;
    try { await run(); }
    finally {
      for (const b of ['btnRunAll', 'btnTab', 'btnScreen']) $(b).disabled = false;
      await ready;
      showReport();
      $(next).focus();
    }
  });
}
// Everything with nothing to choose. The floating window goes first: it needs the click itself.
step('btnRunAll', async () => { await testPip(); await ready; await testMic(); await testProviders(); }, 'btnTab');
step('btnTab', () => testShare(false), 'btnScreen');
step('btnScreen', () => testShare(true), 'btnCopy');
$('btnSpeechInstall').addEventListener('click', () => installSpeech());
$('btnCopy').addEventListener('click', async () => {
  const text = report();
  $('report').textContent = text;
  try { await navigator.clipboard.writeText(text); $('copyNote').textContent = 'Copied. Paste it into the chat.'; }
  catch {
    getSelection().selectAllChildren($('report'));
    $('copyNote').textContent = 'The browser didn\'t allow copying: the report below is selected, so press Ctrl+C (or ⌘C).';
  }
});
const ready = main();
globalThis.coachCheck = { results, done: ready, report };
