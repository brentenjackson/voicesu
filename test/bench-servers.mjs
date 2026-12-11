// Compare all four back ends on identical frames: JavaScript and WebAssembly
// in-process, and the Go and Python servers over a WebSocket on localhost.
//
//   node test/bench-servers.mjs                       synthetic frames
//   node test/bench-servers.mjs index.json audio.f32  the Hillenbrand frames from a
//                                                     research-harness bundle
//
// Builds and starts both servers itself (Go needs `go`; Python needs
// server/python/.venv, see server/README.md) and stops them at the end.
// For each back end:
//   parity     against JavaScript: frames with a different formant count, and
//              the largest formant (Hz) and voicing difference
//   compute    voicing + LPC analysis per frame, timed where it runs, µs
//   round trip frame sent to reply received, one frame at a time, ms
//   CPU at 60/s  the server process's CPU time while frames arrive at the demo's
//              rate, as a share of one core (for in-process back ends: compute x 60)
//   max rate   frames per second answered with 8 frames in flight
//   startup, memory   time to accept connections, resident memory after the run

import { spawn, execFileSync } from 'node:child_process';
import { readFileSync, statSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { LpcEngine, measureVoicing } from '../js/engines/lpc.js';
import { compileDsp, WasmDsp, WasmLpcEngine, DSP_WASM_URL } from '../js/engines/wasm.js';
import { RemoteDsp, decodeReply, serverSettings } from '../js/engines/remote.js';
import { syntheticFrames } from './bench-core.js';

const ROOT = new URL('..', import.meta.url).pathname;
const SR = 11025;
const N = 512;
const GATE = { rms: 0.008, clarity: 0.5 };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const pct = (xs, q) => { const s = [...xs].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.floor(q * s.length))]; };

function bundleFrames(indexPath, audioPath) {
  const index = JSON.parse(readFileSync(indexPath, 'utf8'));
  const buf = readFileSync(audioPath);
  const audio = new Float32Array(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength));
  return index.tokens.map((tok) => {
    const f = new Float64Array(N);
    for (let i = 0; i < N; i++) {
      const j = tok.points[0] - N / 2 + i;
      f[i] = j >= 0 && j < tok.length ? audio[tok.offset + j] : 0;
    }
    return f;
  });
}

const [indexPath, audioPath] = process.argv.slice(2);
const frames = indexPath ? bundleFrames(indexPath, audioPath) : syntheticFrames(SR, N);
const label = indexPath ? `${frames.length} Hillenbrand frames` : `${frames.length} synthetic frames`;
const reference = frames.map((f) => ({ v: measureVoicing(f, SR, GATE), a: new LpcEngine(SR).analyzeFrame(f) }));
const settings = serverSettings(new LpcEngine(SR));

function parity(get) {
  let mismatch = 0, worstF = 0, worstV = 0;
  frames.forEach((f, i) => {
    const { v, a } = get(i);
    const ref = reference[i];
    worstV = Math.max(worstV, Math.abs(v.rms - ref.v.rms), Math.abs(v.f0 - ref.v.f0), Math.abs(v.clarity - ref.v.clarity));
    if ((a.model === null) !== (ref.a.model === null) || a.formants.length !== ref.a.formants.length) { mismatch++; return; }
    a.formants.forEach((p, k) => {
      worstF = Math.max(worstF, Math.abs(p.freq - ref.a.formants[k].freq), Math.abs(p.bw - ref.a.formants[k].bw));
    });
  });
  return { mismatch, worstF, worstV };
}

/** In-process back ends: per-frame compute, timed frame by frame. */
function local(name, voice, engine) {
  const us = [];
  for (let pass = 0; pass < 6; pass++) {
    for (const f of frames) {
      const t0 = performance.now();
      voice(f); engine.analyzeFrame(f);
      if (pass > 0) us.push((performance.now() - t0) * 1000);
    }
  }
  const p = parity((i) => ({ v: voice(frames[i]), a: engine.analyzeFrame(frames[i]) }));
  const median = pct(us, 0.5);
  return { name, ...p, computeP50: median, computeP95: pct(us, 0.95), rttP50: null, rttP95: null,
    cpu60: (median * 60) / 1e4, maxRate: 1e6 / median, startupMs: null, rssMb: null };
}

/** Start a server and wait until it accepts a WebSocket. */
async function start(name, cmd, args, cwd, url) {
  const t0 = performance.now();
  const proc = spawn(cmd, args, { cwd, stdio: ['ignore', 'ignore', 'pipe'] });
  let err = '';
  proc.stderr.on('data', (d) => { err += d; });
  for (let i = 0; i < 200; i++) {
    const ok = await new Promise((resolve) => {
      const ws = new WebSocket(url);
      ws.onopen = () => { ws.close(); resolve(true); };
      ws.onerror = () => resolve(false);
    });
    if (ok) return { proc, startupMs: performance.now() - t0 };
    if (proc.exitCode !== null) throw new Error(`${name} server exited: ${err}`);
    await sleep(25);
  }
  proc.kill();
  throw new Error(`${name} server didn't start`);
}

const cpuSeconds = (pid) => {
  const f = readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ')[1].split(' ');
  return (Number(f[11]) + Number(f[12])) / 100; // utime + stime, in clock ticks of 1/100 s
};
const rssMb = (pid) => Number(/VmRSS:\s+(\d+)/.exec(readFileSync(`/proc/${pid}/status`, 'utf8'))[1]) / 1024;

async function server(name, url, proc, startupMs) {
  const dsp = new RemoteDsp(url);
  await dsp.connect(settings);
  const ask = (f) => new Promise((resolve) => { dsp.onReply = resolve; dsp.send(f); });

  // Warm-up, then parity, compute and round trip, one frame at a time
  for (const f of frames.slice(0, 50)) await ask(f);
  const replies = [], rtt = [], us = [];
  for (let pass = 0; pass < 3; pass++) {
    for (const f of frames) {
      const t0 = performance.now();
      const r = await ask(f);
      rtt.push(performance.now() - t0);
      us.push(r.us);
      if (pass === 0) replies.push(r);
    }
  }
  const p = parity((i) => { const d = decodeReply(replies[i], GATE); return { v: d.voicing, a: d.analysis }; });

  // CPU while frames arrive at 60 per second, as in the demo
  const seconds = 15;
  const cpu0 = cpuSeconds(proc.pid);
  const t0 = performance.now();
  let answered = 0;
  dsp.onReply = () => { answered++; };
  for (let k = 0; k < seconds * 60; k++) {
    dsp.send(frames[k % frames.length]);
    const due = t0 + ((k + 1) * 1000) / 60;
    await sleep(Math.max(0, due - performance.now()));
  }
  await sleep(200);
  const cpu60 = ((cpuSeconds(proc.pid) - cpu0) / ((performance.now() - t0) / 1000)) * 100;

  // Maximum rate with 8 frames in flight
  let inFlight = 0, done = 0, k = 0;
  const end = performance.now() + 3000;
  await new Promise((resolve) => {
    const pump = () => {
      while (inFlight < 8 && performance.now() < end) { inFlight++; dsp.send(frames[k++ % frames.length]); }
      if (inFlight === 0) resolve();
    };
    dsp.onReply = () => { inFlight--; done++; pump(); };
    pump();
  });
  const maxRate = done / 3;
  const rss = rssMb(proc.pid);
  dsp.close();
  return { name, ...p, computeP50: pct(us, 0.5), computeP95: pct(us, 0.95), rttP50: pct(rtt, 0.5),
    rttP95: pct(rtt, 0.95), cpu60, maxRate, startupMs, rssMb: rss, kept: answered / (seconds * 60) };
}

const rows = [];
rows.push(local('JavaScript', (f) => measureVoicing(f, SR, GATE), new LpcEngine(SR)));
const dsp = await WasmDsp.create(await compileDsp());
rows.push(local('WebAssembly', (f) => dsp.measureVoicing(f, SR, GATE), new WasmLpcEngine(SR, dsp)));

const work = mkdtempSync(join(tmpdir(), 'voicesu-bench-'));
const goBin = join(work, 'voicesu-go');
execFileSync('go', ['build', '-o', goBin, '.'], { cwd: join(ROOT, 'server/go') });
const servers = [
  ['Go server', 'ws://localhost:8090', goBin, ['-addr', 'localhost:8090'], join(ROOT, 'server/go')],
  ['Python server', 'ws://localhost:8091', join(ROOT, 'server/python/.venv/bin/python'), ['server.py', '--port', '8091'],
    join(ROOT, 'server/python')],
];
for (const [name, url, cmd, args, cwd] of servers) {
  const { proc, startupMs } = await start(name, cmd, args, cwd, url);
  try {
    rows.push(await server(name, url, proc, startupMs));
  } finally {
    proc.kill();
  }
}

const f = (x, d = 1) => (x === null || x === undefined ? '-' : x.toFixed(d));
console.log(`Node ${process.version}, ${label}, servers on localhost\n`);
console.log('| Back end | Compute p50 (µs) | Compute p95 (µs) | Round trip p50 (ms) | Round trip p95 (ms) | CPU at 60/s (% of a core) | Max frames/s | Startup (ms) | Memory (MB) |');
console.log('|---|---:|---:|---:|---:|---:|---:|---:|---:|');
for (const r of rows) {
  console.log(`| ${r.name} | ${f(r.computeP50)} | ${f(r.computeP95)} | ${f(r.rttP50, 2)} | ${f(r.rttP95, 2)} | ` +
    `${f(r.cpu60, 2)} | ${f(r.maxRate, 0)} | ${f(r.startupMs, 0)} | ${f(r.rssMb, 0)} |`);
}
console.log('\n| Back end | Frames with a different formant count | Largest formant difference (Hz) | Largest voicing difference |');
console.log('|---|---:|---:|---:|');
for (const r of rows) console.log(`| ${r.name} | ${r.mismatch} | ${r.worstF.toExponential(1)} | ${r.worstV.toExponential(1)} |`);
for (const r of rows.filter((x) => x.kept !== undefined)) {
  console.log(`\n${r.name}: answered ${(r.kept * 100).toFixed(1)}% of the frames sent at 60/s.`);
}
console.log(`\nSizes: wasm/formants.wasm ${statSync(DSP_WASM_URL).size} bytes; Go binary ${statSync(goBin).size} bytes; ` +
  `Python: server/python with its .venv ${execFileSync('du', ['-sm', join(ROOT, 'server/python/.venv')]).toString().split('\t')[0]} MB.`);
