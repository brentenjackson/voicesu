// Drive the real page in headless Chrome and measure each back end live:
// how long a frame takes from being cut to having results (the local analysis,
// or the round trip to a server), how many estimates arrive per second, and
// frames skipped because a server fell behind. Run via test/bench-browser.sh.

const BASE = process.env.BASE_URL;
const CDP = process.env.CDP_URL;
const QUERY = process.env.QUERY ?? ''; // e.g. ?go=ws://host:8090&python=ws://host:8091
const BACKENDS = (process.env.BACKENDS ?? 'js,wasm,go,python').split(',');
const LABELS = { js: 'JavaScript', wasm: 'WebAssembly', go: 'Go server', python: 'Python server' };

const targets = await (await fetch(`${CDP}/json/list`)).json();
const ws = new WebSocket(targets.find((t) => t.type === 'page').webSocketDebuggerUrl);
await new Promise((r) => { ws.onopen = r; });
let id = 0;
const pending = new Map();
ws.onmessage = (e) => {
  const m = JSON.parse(e.data);
  if (m.id && pending.has(m.id)) { pending.get(m.id)(m.result); pending.delete(m.id); }
};
const send = (method, params = {}) => new Promise((r) => { const i = ++id; pending.set(i, r); ws.send(JSON.stringify({ id: i, method, params })); });
const evaluate = async (expression) => (await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })).result.value;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const median = (xs) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];

await send('Page.enable');
await send('Browser.grantPermissions', { origin: BASE, permissions: ['audioCapture'] });

const rows = [];
for (const backend of BACKENDS) {
  await send('Page.navigate', { url: `${BASE}/${QUERY}` });
  await sleep(1500);
  await evaluate(`(() => { const s = document.getElementById('backend'); s.value = '${backend}'; s.dispatchEvent(new Event('change')); })()`);
  await evaluate(`document.getElementById('toggle').click()`);
  let running = '';
  for (let t = 0; t < 50 && running !== backend; t++) {
    await sleep(200);
    running = await evaluate('window.voicesuStats?.().backend ?? ""');
  }
  if (running !== backend) {
    const note = await evaluate(`document.getElementById('backendNote').textContent`);
    console.log(`SKIP  ${LABELS[backend]}: ${note || 'did not start'}`);
    await evaluate(`document.getElementById('toggle').click()`);
    continue;
  }
  await sleep(3000); // a full two-second window on this back end
  const samples = [];
  for (let k = 0; k < 6; k++) {
    samples.push(await evaluate('window.voicesuStats()'));
    await sleep(2100);
  }
  const voicedF1 = await evaluate(`document.getElementById('f1-lpc').textContent`);
  rows.push({
    backend,
    msP50: median(samples.map((s) => s.msP50)),
    msP95: median(samples.map((s) => s.msP95)),
    serverUsP50: median(samples.map((s) => s.serverUsP50)),
    rate: median(samples.map((s) => s.updatesPerSec)),
    dropped: samples.at(-1).dropped,
    tracking: /Hz/.test(voicedF1),
  });
  await evaluate(`document.getElementById('toggle').click()`);
  await sleep(500);
}

const ua = await evaluate('navigator.userAgent');
console.log(`${ua.match(/HeadlessChrome\/[\d.]+/)?.[0] ?? ua}${QUERY ? `, servers ${QUERY}` : ', servers on localhost'}\n`);
console.log('| Back end | Per-frame delay p50 (ms) | p95 (ms) | Server compute p50 (µs) | Estimates per second | Frames skipped |');
console.log('|---|---:|---:|---:|---:|---:|');
for (const r of rows) {
  const remote = r.backend === 'go' || r.backend === 'python';
  console.log(`| ${LABELS[r.backend]} | ${r.msP50.toFixed(2)} | ${r.msP95.toFixed(2)} | ` +
    `${remote ? r.serverUsP50.toFixed(0) : '-'} | ${r.rate.toFixed(1)} | ${r.dropped} |`);
}
console.log('\nPer-frame delay: the analysis in the worker for JavaScript and WebAssembly; the whole round trip for a server.');
process.exit(rows.every((r) => r.tracking) ? 0 : 1);
