// Coach runs only as the top page of its own tab. Framed inside another page, it could be covered
// over to trick clicks, or keystrokes into the key fields. GitHub Pages can't send the headers that
// forbid framing (X-Frame-Options, or a frame-ancestors policy, which a <meta> tag can't carry), so
// the page checks for itself. Each page's own module imports this first. Framed, the page shows only
// a link to open it in its own tab, and that module never runs: no control is wired up, and no key
// field is left on the page.
export const FRAMED = typeof window !== 'undefined' && (() => { try { return window.top !== window.self; } catch { return true; } })();

if (FRAMED) {
  const p = document.createElement('p'), a = document.createElement('a');
  p.className = 'framed';
  a.href = location.href;
  a.target = '_blank';
  a.rel = 'noopener noreferrer';
  a.textContent = 'Open Coach in its own tab';
  p.append('Coach runs only in its own tab, not inside another page. ', a, '.');
  document.body.replaceChildren(p);
  await new Promise(() => {}); // never settles, so the module that imported this never runs
}
