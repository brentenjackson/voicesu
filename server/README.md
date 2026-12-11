# Server back ends

Two servers that run voicesu's per-frame pipeline (the voicing measure and the LPC formant analysis) for the browser.
The analysis worker streams each 512-sample frame to one over a WebSocket and finishes the frame itself (gate, median filter, smoothing), with the same code as the in-browser back ends.
Pick one under **Engines → Processing**, while listening if you like.

| Server | Port | Implementation |
|---|---|---|
| `go/` | 8090 | a line-for-line port of `js/dsp.js` and `js/engines/lpc.js`, like the Rust one in `wasm/`; one dependency, gorilla/websocket |
| `python/` | 8091 | idiomatic NumPy: vectorized autocorrelation, `numpy.roots` for the polynomial; needs numpy and websockets |

Both agree with the JavaScript back end to within 1e-8 Hz on every test frame (`test/bench-servers.mjs`).

## Run

```sh
cd server/go && go run .                 # ws://localhost:8090 (Go 1.23 or newer)

cd server/python
python3 -m venv .venv && .venv/bin/pip install -r requirements.txt
.venv/bin/python server.py               # ws://localhost:8091
```

**Accepted pages:** both servers accept pages served from `localhost` only. To reach a server on another machine:
- start it on that machine with `-addr 0.0.0.0:8090 -any-origin` (Go) or `--host 0.0.0.0 --any-origin` (Python);
- open the page with `?go=ws://host:8090` or `?python=ws://host:8091`.

**If a server isn't running or goes away,** the page carries on in JavaScript and says why under the Processing menu.

## Protocol

One connection per page:

| Direction | Type | Content |
|---|---|---|
| client → server | text | `{"type":"config","sr":11025,"order":13,"minF":150,"maxF":5000,"maxBw":500}` |
| client → server | binary | `[seq uint32][n uint32][n float64]`, little-endian: one analysis frame |
| server → client | text | `{"seq","rms","f0","clarity","ok","gain","a","formants":[[freq,bw]...],"us"}` |

`us` is the server's own compute time for that frame.
The worker keeps at most four frames waiting and skips frames beyond that, so a slow server shows up as fewer estimates rather than a growing delay.

## Measure

```sh
node test/bench-servers.mjs [bundle.json bundle.f32]   # parity, compute, round trip, CPU, throughput: all four back ends
test/bench-browser.sh                                  # the live page in headless Chrome, all four back ends
```

The results are in [`docs/backend-comparison.md`](../docs/backend-comparison.md).
