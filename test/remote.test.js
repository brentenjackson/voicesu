// Server back ends without a server: a reply, decoded, drives the LPC engine to
// exactly what local analysis would; and the worker falls back to JavaScript,
// saying why, when the server can't be reached.
import { LpcEngine, measureVoicing } from '../js/engines/lpc.js';
import { RemoteLpcEngine, decodeReply } from '../js/engines/remote.js';
import { synth, normalize } from './synth.js';

const SR = 11025;
const GATE = { rms: 0.008, clarity: 0.5 };

let failures = 0;
const check = (ok, msg) => { if (!ok) failures++; console.log(`${ok ? 'PASS' : 'FAIL'}  ${msg}`); };

/** What a server would send for this frame, through JSON as on the wire. */
function replyFor(frame, seq) {
  const v = measureVoicing(frame, SR, GATE);
  const a = new LpcEngine(SR).analyzeFrame(frame);
  return JSON.parse(JSON.stringify({
    seq, rms: v.rms, f0: v.f0, clarity: v.clarity, ok: a.model !== null,
    gain: a.model?.gain ?? 0, a: a.model ? Array.from(a.model.a) : [],
    formants: a.formants.map((p) => [p.freq, p.bw]), us: 1,
  }));
}

console.log('Replies drive the engine like local analysis:');
{
  const local = new LpcEngine(SR);
  const remote = new RemoteLpcEngine(SR);
  let worst = 0;
  let voicingSame = true;
  for (let step = 0; step < 60; step++) {
    const t = step / 59;
    const x = normalize(synth([{ f: 300 + 400 * t, bw: 60 }, { f: 2200 - 1100 * t, bw: 90 },
      { f: 2500, bw: 120 }, { f: 3500, bw: 200 }], 130 + 120 * t, 512, SR), 0.4);
    const v = measureVoicing(x, SR, GATE);
    const { voicing, analysis } = decodeReply(replyFor(x, step), GATE);
    voicingSame &&= voicing.voiced === v.voiced && voicing.f0 === v.f0;
    remote.next = analysis;
    const a = local.process(x, v);
    const b = remote.process(x, voicing);
    worst = Math.max(worst, Math.abs(a.f1 - b.f1), Math.abs(a.f2 - b.f2));
  }
  check(voicingSame, 'decoded voicing matches measureVoicing() on every frame');
  check(worst === 0, `smoothed F1/F2 identical over a 60-frame glide (largest difference ${worst} Hz)`);
}

console.log('\nWorker without a server:');
{
  const posted = [];
  globalThis.self = { postMessage: (msg) => posted.push(msg) };
  await import('../js/analysis-worker.js');
  self.onmessage({ data: {
    type: 'init', sr: 11025, decim: 1, engines: [{ name: 'lpc' }], enabled: ['lpc'],
    gate: GATE, smoothing: 0.35, sendFrames: false, port: {},
    backend: 'go', servers: { go: 'ws://127.0.0.1:9' }, // nothing listens on port 9
  } });
  for (let i = 0; i < 50 && !posted.length; i++) await new Promise((r) => setTimeout(r, 50));
  const ready = posted[0];
  check(ready?.type === 'ready' && ready.backend === 'js',
    `falls back to JavaScript (ready reports "${ready?.backend}")`);
  check(/127\.0\.0\.1:9/.test(ready?.errors?.backend ?? ''), `and says why: "${ready?.errors?.backend}"`);
}

console.log(failures ? `\n${failures} failure(s)` : '\nall passed');
process.exit(failures ? 1 : 0);
