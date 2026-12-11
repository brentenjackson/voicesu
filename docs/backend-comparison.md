# Where should voicesu's audio processing run?

voicesu analyzes each 512-sample frame of the microphone (46 ms of audio, a new one every 1/60 s): a voicing measure (energy and an autocorrelation pitch detector), then LPC formant analysis (pre-emphasis, Hamming window, Levinson-Durbin, polynomial roots, the formant filter).
This report runs that same pipeline in four places and compares accuracy, speed, cost and deployment.

**Short answer:**
- All four give the same formants.
- All four keep up with 60 frames a second, on this laptop and over a home network.
- None adds a delay a player could notice.
- **Choose on deployment:** in the browser (JavaScript or WebAssembly) nothing has to be installed or kept running.

## The four back ends

| Back end | Runs | Implementation | Lines | To run it | Artifact |
|---|---|---|---:|---|---|
| JavaScript | in the page's analysis worker | `js/dsp.js`, `js/engines/lpc.js`: voicesu's original code | 312 | nothing | none |
| WebAssembly | in the page's analysis worker | `wasm/src/lib.rs`: Rust, ported line for line | 295 | nothing (Rust only to rebuild) | a 32 KB module |
| Go server | a separate process, frames over a WebSocket | `server/go`: Go, ported line for line, plus the server | 357 | the server running | a 9.3 MB static binary |
| Python server | a separate process, frames over a WebSocket | `server/python`: NumPy, written idiomatically (vectorized autocorrelation, `numpy.roots`), plus the server | 150 | the server running | NumPy and websockets, an 84 MB virtual environment |

**What's shared:** everything after the analysis is the same JavaScript for all four: the voicing gate, the median filter, smoothing, calibration and drawing.
**Switching:** you pick a back end under Engines → Processing, and can change it while listening.

## Method

- **Frames for parity, compute and round trips:** the 1,668 Hillenbrand et al. (1995) steady-state frames from the research test bench, run through `test/bench-servers.mjs`.
- **Live measurements:** `test/bench-browser.sh` drives the real page in headless Chrome 159, with synthesized vowels as the microphone, and reads the worker's own timings.
- **Machines:**
  - **Client:** a Framework Laptop 16 (Ryzen 9 7940HS), with Node 22.22.1, Go 1.26.8, Python 3.13 and NumPy 2.3.5.
  - **Network test:** the servers ran on a second machine on the same home network, a Framework Desktop (Ryzen AI Max+ 395) with Python 3.14.

## Results

### Same answers

| Back end | Frames with a different formant count | Largest formant difference (Hz) | Largest voicing difference |
|---|---:|---:|---:|
| JavaScript (reference) | 0 | 0 | 0 |
| WebAssembly | 0 | 5.9e-11 | 0 |
| Go server | 0 | 2.4e-10 | 0 |
| Python server | 0 | 5.2e-9 | 2.6e-15 |

Every accuracy result from the test bench (men, women, children; pitch from 100 to 500 Hz) therefore holds for every back end.

### Compute and round trip, frame by frame (Node client, servers on localhost)

| Back end | Compute p50 (µs) | Compute p95 (µs) | Round trip p50 (ms) | Round trip p95 (ms) |
|---|---:|---:|---:|---:|
| JavaScript | 60.3 | 68.9 | - | - |
| WebAssembly | 51.8 | 58.8 | - | - |
| Go server | 47.4 | 60.2 | 0.11 | 0.17 |
| Python server | 166.3 | 221.2 | 0.28 | 0.38 |

Compute is the voicing and LPC analysis alone, timed where it runs; for the servers, the servers time it themselves.

### Live, in the browser

Per-frame delay is how long a frame takes from being cut to having results: the analysis in the worker for the in-browser back ends, and the whole round trip for a server. Both include the MFCC engine, which runs in JavaScript on every back end. Timers in the worker round to 0.1 ms.

| Back end | Servers on | Per-frame delay p50 (ms) | p95 (ms) | Server compute p50 (µs) | Estimates per second | Frames skipped |
|---|---|---:|---:|---:|---:|---:|
| JavaScript | (in the page) | 0.50 | 0.70 | - | 60.0 | 0 |
| WebAssembly | (in the page) | 0.50 | 0.70 | - | 60.3 | 0 |
| Go server | localhost | 0.80 | 1.10 | 62 | 60.3 | 0 |
| Python server | localhost | 1.30 | 1.70 | 383 | 59.7 | 0 |
| Go server | home network | 1.50 | 1.90 | 86 | 60.0 | 0 |
| Python server | home network | 2.40 | 2.80 | 770 | 59.7 | 0 |

The servers' compute is higher live than back to back (Go 62 against 47 µs, Python 383 against 166 µs). Most likely that's because, with one frame every 17 ms, each frame finds the processor idle and its caches cold.
The desktop on the network was slower per frame than the laptop.

### Cost of running it

| Back end | CPU at 60 frames/s (% of one core) | Max frames per second | Startup (ms) | Memory (MB) |
|---|---:|---:|---:|---:|
| JavaScript | 0.36 | 16,580 | - | - |
| WebAssembly | 0.31 | 19,321 | - | - |
| Go server | 0.92 | 15,275 | 70 | 15 |
| Python server | 4.47 | 4,569 | 132 | 53 |

**How these were measured:**
- **In-browser rows:** compute × 60.
- **Server rows:** the server process's own CPU time while frames arrive at 60 per second, which includes WebSocket and JSON handling. The browser still frames the audio and sends it.
- **Max frames per second:** with 8 frames in flight.

## What it means

- **Accuracy doesn't decide anything:** all four agree to within 1e-8 Hz.
- **Speed doesn't either, at the demo's rate.**
  - The slowest setup, Python over the network, takes 2.4 ms per frame: 14% of the 16.7 ms between frames.
  - The tracker needs about 100 ms after a vowel change before its estimate settles. That's the measurement for JavaScript in the game's README (in the team repository), which shifts every scoring window by it.
  - Every back end gives the same estimate for the same frame, so a back end changes that 100 ms only by its own per-frame delay: about 0.3 to 1.9 ms more than JavaScript here.
- **Compiled code is only modestly faster than JavaScript.**
  - Go (47 µs) and WebAssembly (52 µs) take 21% and 14% less time than JavaScript (60 µs).
  - NumPy is 2.8 times slower than JavaScript and 3.5 times slower than Go (166 µs): vectorizing helps the long loops, but small arrays and the per-frame Python calls cost more than they save. It's still 100 times faster than real time requires.
- **Servers cost more in total.**
  - A Go server uses 2.5 times the CPU of the in-browser analysis at the same rate, once the WebSocket and JSON work is counted; Python uses 12 times as much.
  - Both need a process running near the player. Over the internet, a round trip would take tens of milliseconds (not measured here), still small against 100 ms.
- **For the game:** process in the browser.
  - WebAssembly and JavaScript need nothing installed or kept running, and are the fastest here.
  - A server back end would make sense only for work a browser can't do, which isn't the case so far: even the wav2vec 2.0 engine runs in the browser.

## Limits

- **Coverage:** one laptop and one home network; no phone or slower device, and no server across the internet.
- **Timing precision:** the live numbers come from the worker's timers, which round to 0.1 ms. The Node table has the finer measurements.
- **Python's style:** the Python back end is written as Python developers usually would, with NumPy. A loop-for-loop pure-Python port would be far slower.
- **The 100 ms:** it was measured for JavaScript and isn't repeated here for each back end. Because the estimates are identical, only the per-frame delays above differ.

## Reproduce

```sh
node test/bench-servers.mjs path/to/natural.json path/to/natural.f32   # needs Go and server/python/.venv
test/bench-browser.sh
QUERY='?go=ws://HOST:8090&python=ws://HOST:8091' BACKENDS=go,python test/bench-browser.sh
```

The frame bundle comes from the research test bench (`scripts/extract_natural.py` in the team repository, `data/cache/harness/`).
