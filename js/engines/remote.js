// Processing back ends on a server (server/go, server/python): the analysis
// worker streams each frame over a WebSocket and the server runs the voicing
// measure and the LPC analysis. Everything after that (the gate, median
// filter, smoothing, the scope's envelope) stays in the browser, in the same
// LpcEngine code as the local back ends, so all four behave alike.
//
// Protocol (see server/go/main.go):
//   config  text   {"type":"config","sr","order","minF","maxF","maxBw"}
//   frame   binary [seq uint32][n uint32][n float64], little-endian
//   reply   text   {"seq","rms","f0","clarity","ok","gain","a","formants":[[freq,bw]...],"us"}

import { LpcEngine } from './lpc.js';

/** Where `server/go` and `server/python` listen by default. */
export const SERVER_URLS = {
  go: 'ws://localhost:8090',
  python: 'ws://localhost:8091',
};

export class RemoteDsp {
  constructor(url) {
    this.kind = 'remote';
    this.url = url;
    this.ws = null;
    this.seq = 0;
    this.onReply = null; // (reply) for every frame the server answers
    this.onClose = null; // () if the connection drops
  }

  /** Open the socket and send the analysis settings. Rejects if the server isn't there. */
  connect(settings, timeoutMs = 2000) {
    return new Promise((resolve, reject) => {
      let ws;
      try {
        ws = new WebSocket(this.url);
      } catch (err) {
        reject(err);
        return;
      }
      ws.binaryType = 'arraybuffer';
      const timer = setTimeout(() => { ws.close(); reject(new Error(`no answer from ${this.url}`)); }, timeoutMs);
      ws.onerror = () => { clearTimeout(timer); reject(new Error(`can't reach ${this.url}`)); };
      ws.onopen = () => {
        clearTimeout(timer);
        this.ws = ws;
        ws.onerror = null;
        ws.onmessage = (e) => this.onReply?.(JSON.parse(e.data));
        ws.onclose = () => { if (this.ws === ws) { this.ws = null; this.onClose?.(); } };
        ws.send(JSON.stringify({ type: 'config', ...settings }));
        resolve(this);
      };
    });
  }

  get open() { return this.ws?.readyState === 1; }

  /** Send one frame; returns its sequence number. */
  send(frame) {
    const seq = ++this.seq;
    const buf = new ArrayBuffer(8 + 8 * frame.length);
    const head = new DataView(buf);
    head.setUint32(0, seq, true);
    head.setUint32(4, frame.length, true);
    new Float64Array(buf, 8).set(frame); // little-endian on every platform browsers run on
    this.ws.send(buf);
    return seq;
  }

  close() {
    const ws = this.ws;
    this.ws = null;
    ws?.close();
  }
}

/** The analysis settings a server needs, read off an LpcEngine so they can't drift. */
export function serverSettings(engine) {
  return { sr: engine.sr, order: engine.order, minF: engine.minF, maxF: engine.maxF, maxBw: engine.maxBw };
}

/** A reply as measureVoicing() and analyzeFrame() would have returned it. */
export function decodeReply(r, gate) {
  return {
    voicing: { rms: r.rms, f0: r.f0, clarity: r.clarity, voiced: r.rms >= gate.rms && r.clarity >= gate.clarity },
    analysis: r.ok
      ? { model: { a: Float64Array.from(r.a), gain: r.gain }, formants: r.formants.map(([freq, bw]) => ({ freq, bw })) }
      : { model: null, formants: [] },
  };
}

/** The LPC engine with its analysis done on a server: set `next` before calling process(). */
export class RemoteLpcEngine extends LpcEngine {
  constructor(sr, opts = {}) {
    super(sr, opts);
    this.next = null;
  }

  analyzeFrame() {
    return this.next ?? { model: null, formants: [] };
  }
}
