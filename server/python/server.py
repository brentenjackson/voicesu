"""The Python processing back end: a WebSocket server that runs voicesu's
per-frame pipeline (dsp.py) for the browser's analysis worker.

    .venv/bin/python server.py [--host localhost] [--port 8091] [--any-origin]

Same protocol as the Go back end (server/go/main.go):
    client -> server  text   {"type":"config","sr":11025,"order":13,"minF":150,"maxF":5000,"maxBw":500}
                      binary [seq uint32][n uint32][n float64], little-endian: one analysis frame
    server -> client  text   {"seq","rms","f0","clarity","ok","gain","a","formants":[[freq,bw]...],"us"}
"""

import argparse
import asyncio
import json
import re
import struct
import time

import numpy as np
from websockets.asyncio.server import serve

from dsp import formants, voicing

MAX_FRAME = 4096
LOCAL_ORIGIN = re.compile(r'https?://(localhost|127\.0\.0\.1)(:\d+)?')


async def handler(ws):
    cfg = {'sr': 11025.0, 'order': 13, 'minF': 150.0, 'maxF': 5000.0, 'maxBw': 500.0}
    async for msg in ws:
        if isinstance(msg, str):
            cfg.update({k: v for k, v in json.loads(msg).items() if k in cfg})
            continue
        if len(msg) < 8:
            continue
        seq, n = struct.unpack_from('<II', msg, 0)
        if n > MAX_FRAME or len(msg) < 8 + 8 * n:
            continue
        x = np.frombuffer(msg, dtype='<f8', count=n, offset=8)

        t0 = time.perf_counter_ns()
        rms, f0, clarity = voicing(x, cfg['sr'])
        res = formants(x, cfg['sr'], int(cfg['order']), cfg['minF'], cfg['maxF'], cfg['maxBw'])
        us = (time.perf_counter_ns() - t0) / 1000

        out = {'seq': seq, 'rms': rms, 'f0': f0, 'clarity': clarity, 'ok': res is not None,
               'gain': 0.0, 'a': [], 'formants': [], 'us': us}
        if res is not None:
            gain, a, pairs = res
            out.update(gain=gain, a=a.tolist(), formants=pairs.tolist())
        await ws.send(json.dumps(out))


async def main():
    parser = argparse.ArgumentParser(description=__doc__.split('\n')[0])
    parser.add_argument('--host', default='localhost')
    parser.add_argument('--port', type=int, default=8091)
    parser.add_argument('--any-origin', action='store_true',
                        help='accept pages from any origin, not just localhost (for tests over a network)')
    args = parser.parse_args()
    origins = None if args.any_origin else [LOCAL_ORIGIN, None]
    # No per-message compression: the Go back end doesn't use it either.
    async with serve(handler, args.host, args.port, origins=origins, compression=None) as server:
        print(f'voicesu Python back end on ws://{args.host}:{args.port}', flush=True)
        await server.serve_forever()


if __name__ == '__main__':
    asyncio.run(main())
