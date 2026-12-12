// The HUD's own window: Document Picture-in-Picture where the browser has it (Chrome and Edge 116+),
// which stays on top of every other window, including the Teams desktop app; otherwise a normal
// popup window to place beside the call. Either way the HUD is built into it from this page, fed by
// the same messages, and it closes when this page goes away.
import { createHud } from './hud.js';

const HUD_CSS = new URL('../../css/hud.css', import.meta.url).href;

export function pipSupported() { return 'documentPictureInPicture' in globalThis; }

/** Open the HUD window. Must run inside a click (the browser requires it). Returns
 *  {kind: 'pip'|'window', win, hud, close()}; onClose runs when the person closes it. */
export async function openHudWindow({ controller, replay = [], width = 560, height = 300, onClose = () => {}, preferPip = true } = {}) {
  let win, kind;
  if (preferPip && pipSupported()) {
    win = await globalThis.documentPictureInPicture.requestWindow({ width, height });
    kind = 'pip';
  } else {
    win = globalThis.open('', 'coach-hud', `popup=yes,width=${width},height=${height}`);
    if (!win) throw new Error('The browser blocked the HUD window. Allow pop-ups for this site, or use the HUD on this page.');
    kind = 'window';
  }
  const doc = win.document;
  doc.title = 'Coach';
  doc.documentElement.classList.add('hud-window');
  if (!doc.querySelector('link[data-coach]')) {
    const link = doc.createElement('link');
    link.rel = 'stylesheet';
    link.href = HUD_CSS;
    link.dataset.coach = '1';
    doc.head.append(link);
  }
  doc.body.replaceChildren();
  const hud = createHud(doc, { overlay: true, controller });
  doc.body.append(hud.root);
  for (const m of replay) hud.handle(m);
  let closed = false;
  const finish = () => { if (closed) return; closed = true; hud.destroy(); onClose(); };
  win.addEventListener('pagehide', finish);
  if (kind === 'window') {
    // A popup's close isn't always reported by pagehide; the main page checks on its own messages.
    win.addEventListener('beforeunload', finish);
  }
  return {
    kind, win, hud,
    get closed() { return closed || win.closed; },
    close() { finish(); try { win.close(); } catch {} },
  };
}
