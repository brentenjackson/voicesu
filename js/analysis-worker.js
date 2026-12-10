// Analysis worker: frames the captured audio at a fixed hop and runs the
// voicing gate and the synchronous engines, off the main thread.
//
//   main -> worker  { type: 'init', sr, decim, engines: [{ name, assets }],
//                     enabled, gate, smoothing, sendFrames, port,
//                     backend: 'js' | 'wasm' | 'go' | 'python', dspModule, servers }
//                   { type: 'configure', enabled?, gate?, smoothing?, sendFrames?, backend? }
//   port -> worker  Float32Array chunks of hardware-rate audio, from the worklet
//   worker -> main  { type: 'ready', backend, errors: { name: message } }
//                   { type: 'frame', voicing, results, ms, backend, serverUs?, dropped?, frame? }
//                   { type: 'backend', backend, errors }   after a switch or a lost server
//
// `backend` picks where the per-frame pipeline (voicing and LPC) runs: here in
// JavaScript, here as WebAssembly (js/engines/wasm.js), or on the Go or Python
// server at `servers[backend]` (js/engines/remote.js). It can change while
// running, which rebuilds the engines on the other back end.
//
// `ms` is how long a frame took from being cut to having results: the local
// analysis, or for a server the whole round trip, with the server's own
// compute time in `serverUs`. At most MAX_IN_FLIGHT frames wait on a server;
// frames beyond that are skipped and counted in `dropped`, so a slow server
// shows up as fewer updates rather than as a growing delay.
//
// `frame` (a copy of the analysis frame) is only sent while the main thread
// asks for it: ownAudio engines live there and still take process(frame, voicing).

import { Framer, HOP_SECONDS } from './framer.js';
import { Analyzer } from './analysis.js';
import { ENGINES } from './engines/registry.js';
import { WasmDsp } from './engines/wasm.js';
import { RemoteDsp, decodeReply, serverSettings } from './engines/remote.js';

const MAX_IN_FLIGHT = 4;

let analyzer = null;
let backend = 'js';
let sendFrames = false;
let setup = null;   // the init message, kept to rebuild engines on a switch
let wasm = null;    // WasmDsp, instantiated the first time it's needed
let remote = null;  // RemoteDsp while a server back end runs
const pending = new Map(); // seq -> { frame, t0 }, frames waiting on the server
let dropped = 0;

self.onmessage = (e) => {
  const msg = e.data;
  if (msg.type === 'init') init(msg);
  else if (msg.type === 'configure') {
    analyzer.configure(msg);
    if (msg.sendFrames !== undefined) sendFrames = msg.sendFrames;
    if (msg.backend && msg.backend !== backend) switchBackend(msg.backend);
  }
};

async function init(msg) {
  setup = msg;
  const effSr = msg.sr / msg.decim;
  const built = await build(msg.backend ?? 'js', {
    gate: msg.gate, smoothing: msg.smoothing, enabled: msg.enabled,
  });
  ({ analyzer, backend } = built);
  sendFrames = msg.sendFrames;

  const framer = new Framer(msg.decim, effSr * HOP_SECONDS);
  msg.port.onmessage = (ev) => framer.push(ev.data, onFrame);
  self.postMessage({ type: 'ready', backend, errors: built.errors });
}

/**
 * An Analyzer with every engine built on one back end. Weights arrive in the
 * init message; one bad export shouldn't take the others down. If the
 * WebAssembly module can't be instantiated, this falls back to JavaScript and
 * says why.
 */
async function build(want, settings) {
  const effSr = setup.sr / setup.decim;
  const errors = {};
  let dsp = null;
  if (want === 'wasm') {
    try {
      wasm ??= await WasmDsp.create(setup.dspModule);
      dsp = wasm;
    } catch (err) {
      errors.backend = `WebAssembly unavailable (${err.message}); using JavaScript`;
    }
  } else if (setup.servers?.[want]) {
    try {
      dsp = await connectServer(want, effSr);
    } catch (err) {
      errors.backend = `${err.message}; using JavaScript`;
    }
  }
  // A server measures voicing itself; the local Analyzer only runs the engines.
  const next = new Analyzer(effSr, dsp?.kind === 'wasm' ? dsp : null);
  next.configure({ gate: settings.gate, smoothing: settings.smoothing });
  for (const { name, assets } of setup.engines) {
    const spec = ENGINES.find((s) => s.name === name);
    try {
      next.add(spec, spec.create(effSr, assets, dsp));
    } catch (err) {
      errors[name] = err.message;
    }
  }
  next.configure({ enabled: settings.enabled });
  if (dsp?.kind !== 'remote' && remote) dropRemote();
  return { analyzer: next, backend: dsp ? (dsp.kind === 'remote' ? want : 'wasm') : 'js', errors };
}

/** Open a server back end, with the LPC engine's own analysis settings. */
async function connectServer(name, effSr) {
  const probe = ENGINES.find((s) => s.name === 'lpc').create(effSr, null, null);
  const next = new RemoteDsp(setup.servers[name]);
  await next.connect(serverSettings(probe));
  if (remote) dropRemote();
  remote = next;
  remote.onReply = onReply;
  remote.onClose = () => {
    // The server went away mid-session: carry on locally and say why.
    dropRemote();
    switchBackend('js', `${name} server closed the connection; using JavaScript`);
  };
  return remote;
}

function dropRemote() {
  const r = remote;
  remote = null;
  pending.clear();
  if (r) { r.onClose = null; r.close(); }
}

async function switchBackend(want, note = '') {
  const built = await build(want, {
    gate: analyzer.gate, smoothing: analyzer.smoothing, enabled: [...analyzer.enabled],
  });
  ({ analyzer, backend } = built);
  if (note) built.errors.backend = note;
  dropped = 0;
  self.postMessage({ type: 'backend', backend, errors: built.errors });
}

function onFrame(frame) {
  if (remote && backend !== 'js' && backend !== 'wasm') {
    if (pending.size >= MAX_IN_FLIGHT || !remote.open) {
      dropped++;
      return;
    }
    const copy = frame.slice();
    pending.set(remote.send(copy), { frame: copy, t0: performance.now() });
    return;
  }
  const t0 = performance.now();
  const { voicing, results } = analyzer.analyze(frame);
  post(frame, voicing, results, performance.now() - t0);
}

/** A server's answer: finish the frame here, with the same engines as the local back ends. */
function onReply(reply) {
  const p = pending.get(reply.seq);
  if (!p) return; // from before a switch
  pending.delete(reply.seq);
  const { voicing, analysis } = decodeReply(reply, analyzer.gate);
  const lpc = analyzer.engines.get('lpc')?.engine;
  if (lpc) lpc.next = analysis;
  const results = analyzer.run(p.frame, voicing);
  post(p.frame, voicing, results, performance.now() - p.t0, reply.us);
}

function post(frame, voicing, results, ms, serverUs) {
  const msg = { type: 'frame', voicing, results, ms, backend, dropped };
  if (serverUs !== undefined) msg.serverUs = serverUs;
  if (sendFrames) {
    const copy = frame.slice();
    self.postMessage({ ...msg, frame: copy }, [copy.buffer]);
  } else {
    self.postMessage(msg);
  }
}
