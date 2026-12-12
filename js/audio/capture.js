// Getting the two sides of a call into the page.
//  - The other side: a shared browser tab (web Teams, Zoom, Meet), or a whole screen with system
//    audio (the Teams desktop app on Windows). The browser asks which; the shared tab keeps playing
//    for you (local playback stays on).
//  - Me: the microphone, with the browser's echo cancellation on.
// The browser shows its own "sharing" indicator the whole time. Nothing here hides it or works
// around a policy that blocks capture: if it's blocked, the check page says so.

/** getDisplayMedia options for a tab (default) or a whole screen with system audio. */
export function displayMediaOptions({ screen = false } = {}) {
  return {
    video: { displaySurface: screen ? 'monitor' : 'browser', frameRate: { max: 1 }, width: { max: 640 }, height: { max: 360 } },
    audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false, suppressLocalAudioPlayback: false },
    systemAudio: 'include', // offer "Share system audio" for screens (Windows; tab audio everywhere)
    windowAudio: 'system', // where supported: audio of a shared window (spec'd, not confirmed shipped)
    selfBrowserSurface: 'exclude', // don't offer Coach's own tab
    surfaceSwitching: 'include', // "Share this tab instead" when the call moves tabs
    monitorTypeSurfaces: screen ? 'include' : 'exclude',
    preferCurrentTab: false,
  };
}

/** Ask the browser to share a tab or screen with audio. Resolves to {stream, audio, video, label};
 *  throws {code:'no-audio'} when the person shared without ticking the audio box.
 *  video: 'throttle' keeps the video track at 1 frame/s or less (the default: the sharing indicator
 *  and the audio stay exactly as the browser manages them); 'stop' ends the video track. */
export async function captureOtherSide({ screen = false, video = 'throttle' } = {}) {
  if (!navigator.mediaDevices?.getDisplayMedia) throw Object.assign(new Error('This browser cannot share a tab or screen.'), { code: 'unsupported' });
  const stream = await navigator.mediaDevices.getDisplayMedia(displayMediaOptions({ screen }));
  const audio = stream.getAudioTracks()[0];
  const vtrack = stream.getVideoTracks()[0];
  if (!audio) {
    stream.getTracks().forEach(t => t.stop());
    throw Object.assign(new Error(screen
      ? 'No sound was shared. Share again and turn on "Share system audio".'
      : 'No sound was shared. Share again and keep "Also share tab audio" on.'), { code: 'no-audio' });
  }
  const surface = vtrack?.getSettings?.().displaySurface || (screen ? 'monitor' : 'browser');
  if (vtrack) {
    if (video === 'stop') vtrack.stop();
    else await vtrack.applyConstraints({ frameRate: { max: 1 }, width: { max: 320 }, height: { max: 180 } }).catch(() => {});
  }
  return { stream, audio, video: vtrack || null, surface, label: audio.label || vtrack?.label || surface };
}

/** The microphone, with echo cancellation, noise suppression and gain control on. */
export async function captureMic({ deviceId } = {}) {
  const audio = { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 };
  if (deviceId) audio.deviceId = { exact: deviceId };
  const stream = await navigator.mediaDevices.getUserMedia({ audio, video: false });
  const track = stream.getAudioTracks()[0];
  return { stream, track, label: track?.label || 'microphone' };
}

/** The microphone for room mode (a phone on the table): it hears everyone, near and far, so echo
 *  cancellation and noise suppression stay off (they can swallow a distant voice) and gain control
 *  stays on (it lifts the far side of the table). */
export async function captureRoom({ deviceId } = {}) {
  const audio = { echoCancellation: false, noiseSuppression: false, autoGainControl: true, channelCount: 1 };
  if (deviceId) audio.deviceId = { exact: deviceId };
  const stream = await navigator.mediaDevices.getUserMedia({ audio, video: false });
  const track = stream.getAudioTracks()[0];
  return { stream, track, label: track?.label || 'microphone' };
}

/** The default speaker's name (Windows: what the Teams desktop app most likely plays through).
 *  Labels are empty until the page has had microphone permission. */
export async function defaultOutputLabel() {
  if (!navigator.mediaDevices?.enumerateDevices) return { ok: false, label: '', note: 'enumerateDevices is not available' };
  const devices = await navigator.mediaDevices.enumerateDevices();
  const outs = devices.filter(d => d.kind === 'audiooutput');
  if (!outs.length) return { ok: false, label: '', note: 'this browser does not list speakers (Firefox and Safari do not)' };
  const def = outs.find(d => d.deviceId === 'default') || outs[0];
  if (!def.label) return { ok: false, label: '', note: 'allow the microphone first; the browser hides device names until then' };
  return { ok: true, label: def.label, count: outs.length };
}

/** Watch a captured track and the audio thread's levels, and say in plain words when the other side
 *  stops arriving. Shared system audio can go silent with no event when a headset is plugged in or
 *  out (Windows): the stream keeps delivering pure digital zeros. `onNote(text, level)` is called
 *  once per change. Driven by the worklet's level messages, not by page timers. */
export class SilenceWatchdog {
  constructor({ ch = 0, label = 'Shared audio', silentS = 8, onNote,
                endedHint = '(sharing ended). Share again to keep listening.',
                silentHint = 'If the call is still going, a headset change may have cut it off: stop sharing and share again.' }) {
    Object.assign(this, { ch, label, silentS, onNote, endedHint, silentHint });
    this.warned = false;
    this.track = null;
    this.ended = false;
  }

  watchTrack(track) {
    this.track = track;
    this.ended = false;
    this.warned = false;
    track.addEventListener('ended', () => {
      this.ended = true;
      this.onNote(`${this.label} stopped ${this.endedHint}`, 'alert');
    });
    track.addEventListener('mute', () => this.onNote(`${this.label} is paused by the browser (muted track).`, 'alert'));
    track.addEventListener('unmute', () => this.onNote(`${this.label} is back.`, 'info'));
  }

  /** Feed each level message from the pipeline. */
  level(m) {
    if (!this.track || this.ended || !m.present[this.ch]) return;
    const dead = m.heard[this.ch] && m.zeroRun[this.ch] >= this.silentS;
    if (dead && !this.warned) {
      this.warned = true;
      this.onNote(`${this.label} has been pure silence for ${Math.round(m.zeroRun[this.ch])} s. ${this.silentHint}`, 'alert');
    } else if (!dead && this.warned && m.zeroRun[this.ch] === 0) {
      this.warned = false;
      this.onNote(`${this.label} is arriving again.`, 'info');
    }
  }
}
