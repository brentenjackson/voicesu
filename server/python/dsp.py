"""voicesu's per-frame pipeline in NumPy: the voicing measure and the LPC formants.

Written the way a Python developer would, not ported loop for loop: the pitch
detector's autocorrelation and the LPC recursion are vectorized, and the
polynomial's roots come from numpy.roots (eigenvalues of the companion matrix)
instead of Durand-Kerner. The constants and the acceptance rules are the
JavaScript's, so the formants agree with js/dsp.js to floating-point rounding.
"""

import math

import numpy as np

_windows = {}


def voicing(x, sr, fmin=70.0, fmax=400.0):
    """measureVoicing() without the gate: (rms, f0, clarity)."""
    n = len(x)
    e0 = float(np.dot(x, x))
    rms = math.sqrt(e0 / n)
    min_lag = int(math.floor(sr / fmax))
    max_lag = min(int(math.floor(sr / fmin)), n - 1)
    if max_lag <= min_lag or e0 <= 0:
        return rms, 0.0, 0.0
    lags = np.arange(min_lag, max_lag + 1)
    # num[lag] = sum_i x[i] x[i - lag]; den[lag] = sum of x[i]^2 over the first n - lag samples
    num = np.correlate(x, x, mode='full')[n - 1:][lags]
    den = np.cumsum(x * x)[n - 1 - lags]
    norm = num / (np.sqrt(den * e0) + 1e-12)
    best = int(np.argmax(norm))  # first maximum, like the strict > in JavaScript
    if norm[best] <= 0:
        return rms, 0.0, 0.0
    return rms, sr / float(lags[best]), min(1.0, max(0.0, float(norm[best])))


def formants(x, sr, order=13, min_f=150.0, max_f=5000.0, max_bw=500.0):
    """LpcEngine.analyzeFrame(): (gain, a, [(freq, bw), ...]), or None for `model: null`."""
    n = len(x)
    if n < 2:
        return None
    w = _windows.get(n)
    if w is None:
        w = _windows[n] = 0.54 - 0.46 * np.cos((2 * np.pi * np.arange(n)) / (n - 1))

    e = np.empty(n)
    e[0] = x[0]
    e[1:] = x[1:] - 0.97 * x[:-1]
    e *= w

    r = np.array([np.dot(e[k:], e[:n - k]) for k in range(order + 1)])
    if r[0] <= 0:
        return None
    r[0] *= 1.0001
    r[0] += 1e-9

    # Levinson-Durbin
    a = np.zeros(order + 1)
    a[0] = 1.0
    err = r[0]
    for i in range(1, order + 1):
        k = -(r[i] + np.dot(a[1:i], r[i - 1:0:-1])) / err
        if not math.isfinite(k):
            return None
        a[1:i] = a[1:i] + k * a[i - 1:0:-1]
        a[i] = k
        err *= 1 - k * k
        if err <= 0:
            err = 1e-12
            break

    roots = np.roots(a)
    roots = roots[roots.imag > 0]
    mag = np.abs(roots)
    roots, mag = roots[(mag < 1) & (mag > 0)], mag[(mag < 1) & (mag > 0)]
    freq = np.angle(roots) * sr / (2 * np.pi)
    bw = -np.log(mag) * sr / np.pi
    keep = (freq >= min_f) & (freq <= max_f) & (bw <= max_bw)
    order_by = np.argsort(freq[keep], kind='stable')
    pairs = np.column_stack([freq[keep][order_by], bw[keep][order_by]])
    return math.sqrt(err), a, pairs
