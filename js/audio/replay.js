// The silent replay input: a recording plays through Web Audio into a MediaStreamAudioDestinationNode,
// so it arrives as an ordinary audio track (like a shared tab or a mic) and never reaches the
// speakers. The owner's rule: no sound from the Mac during tests. Nothing in this file connects to
// the context's speaker output, and tests/unit/static.test.mjs checks that no file in js/ does.

export class Replay {
  constructor(ctx) {
    this.ctx = ctx;
    this.items = [];
  }

  /** Decode a recording: a URL (dev server samples), a File from a file picker, or an ArrayBuffer. */
  async decode(src) {
    let buf;
    if (src instanceof ArrayBuffer) buf = src;
    else if (typeof Blob !== 'undefined' && src instanceof Blob) buf = await src.arrayBuffer();
    else {
      const r = await fetch(src);
      if (!r.ok) throw new Error(`could not load ${src} (${r.status})`);
      buf = await r.arrayBuffer();
    }
    return this.ctx.decodeAudioData(buf);
  }

  /** A track that will play `buffer` once started. Returns {stream, track, duration}. */
  add(buffer) { return this.mix([buffer]); }

  /** One track playing several recordings at once, mixed: one microphone hearing everyone in a room. */
  mix(buffers) {
    const dest = this.ctx.createMediaStreamDestination();
    dest.channelCount = 1;
    const srcs = buffers.filter(Boolean).map(buffer => {
      const src = this.ctx.createBufferSource();
      src.buffer = buffer;
      src.connect(dest);
      return src;
    });
    const item = { srcs, dest, stream: dest.stream, track: dest.stream.getAudioTracks()[0],
                   duration: Math.max(0, ...srcs.map(s => s.buffer.duration)), ended: false };
    let left = srcs.length;
    for (const src of srcs) src.onended = () => { if (--left === 0) item.ended = true; };
    this.items.push(item);
    return item;
  }

  /** Start every added track together, `lead` seconds from now (so the pipeline is already listening).
   *  Returns the context time the recordings' second 0 plays at. */
  start(lead = 0.25) {
    const at = this.ctx.currentTime + lead;
    for (const it of this.items) for (const src of it.srcs) src.start(at);
    this.t0 = at;
    return at;
  }

  get duration() { return Math.max(0, ...this.items.map(i => i.duration)); }

  /** Resolves when every track has played to its end. */
  done() {
    return Promise.all(this.items.flatMap(it => (it.ended ? [] : it.srcs.map(src => new Promise(r => src.addEventListener('ended', r, { once: true }))))));
  }

  stop() {
    for (const it of this.items) {
      for (const src of it.srcs) {
        try { src.stop(); } catch {}
        try { src.disconnect(); } catch {}
      }
      it.track.stop();
    }
    this.items = [];
  }
}
