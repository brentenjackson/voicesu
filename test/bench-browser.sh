#!/usr/bin/env bash
# Measure every back end live in headless Chrome, with synthesized vowels as the mic.
#   test/bench-browser.sh                        servers built and started here, on localhost
#   QUERY='?go=ws://host:8090&python=ws://host:8091' test/bench-browser.sh
#                                                servers already running elsewhere
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
WORK="$(mktemp -d)"
PORT=8126
CDP_PORT=9336

CHROME="$(command -v google-chrome || command -v chromium || command -v chromium-browser || true)"
[ -z "$CHROME" ] && { echo "SKIP: no Chrome/Chromium found" >&2; exit 0; }

cleanup() {
  [ -n "${CHROME_PID:-}" ] && kill "$CHROME_PID" 2>/dev/null && wait "$CHROME_PID" 2>/dev/null || true
  for pid in "${SERVER_PID:-}" "${GO_PID:-}" "${PY_PID:-}"; do [ -n "$pid" ] && kill "$pid" 2>/dev/null || true; done
  rm -rf "$WORK" 2>/dev/null || true
}
trap cleanup EXIT

python3 "$ROOT/test/fixtures/make_vowel_wav.py" "$WORK/vowels.wav" >/dev/null
(cd "$ROOT" && exec python3 serve.py "$PORT") >"$WORK/server.log" 2>&1 &
SERVER_PID=$!

if [ -z "${QUERY:-}" ]; then
  (cd "$ROOT/server/go" && go build -o "$WORK/voicesu-go" .)
  "$WORK/voicesu-go" -addr localhost:8090 >"$WORK/go.log" 2>&1 &
  GO_PID=$!
  (cd "$ROOT/server/python" && exec .venv/bin/python server.py --port 8091) >"$WORK/py.log" 2>&1 &
  PY_PID=$!
  sleep 1
fi

"$CHROME" --headless=new --remote-debugging-port="$CDP_PORT" --user-data-dir="$WORK/profile" \
  --no-first-run --no-default-browser-check --disable-gpu \
  --use-fake-device-for-media-stream --use-fake-ui-for-media-stream \
  --use-file-for-fake-audio-capture="$WORK/vowels.wav" \
  --autoplay-policy=no-user-gesture-required about:blank >"$WORK/chrome.log" 2>&1 &
CHROME_PID=$!
for _ in $(seq 1 40); do
  curl -sf "http://localhost:$CDP_PORT/json/version" >/dev/null && break
  sleep 0.25
done

BASE_URL="http://localhost:$PORT" CDP_URL="http://localhost:$CDP_PORT" QUERY="${QUERY:-}" \
  node "$ROOT/test/bench-browser.mjs"
