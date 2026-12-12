// The in-page message bus. Every stage speaks Coach's own envelope, {kind, payload}, the same
// messages Coach's backend sends its overlay, so the HUD renderer ports unchanged and a Mac backend
// could feed the same HUD later. Subscribers get each message in order; one failing doesn't stop the rest.
export class Bus {
  constructor() {
    this.subs = new Set();
  }

  on(fn) {
    this.subs.add(fn);
    return () => this.subs.delete(fn);
  }

  emit(kind, payload) {
    const msg = { kind, payload, at: performance.now() };
    for (const fn of [...this.subs]) {
      try { fn(msg); } catch (e) { console.error(`bus subscriber failed on ${kind}`, e); }
    }
    return msg;
  }
}
