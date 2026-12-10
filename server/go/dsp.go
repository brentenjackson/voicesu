// voicesu's per-frame pipeline in Go: the voicing measure from
// js/engines/lpc.js and the LPC formant analysis from js/dsp.js.
//
// A line-for-line port, like wasm/src/lib.rs. The constants, loop order,
// Durand-Kerner seeds and stopping rule match the JavaScript, so this back end
// reports the same formants up to floating-point rounding in the math library.

package main

import (
	"math"
	"sort"
)

// Voicing is measureVoicing() without the gate.
type Voicing struct {
	RMS     float64
	F0      float64
	Clarity float64
}

// Formant is one accepted resonance.
type Formant struct {
	Freq float64
	BW   float64
}

// Analysis is LpcEngine.analyzeFrame(): OK is false where JavaScript returns `model: null`.
type Analysis struct {
	OK       bool
	Gain     float64
	A        []float64
	Formants []Formant
}

// Settings are the LPC engine's analysis options.
type Settings struct {
	Order int
	MinF  float64
	MaxF  float64
	MaxBW float64
}

// Analyzer keeps the Hamming window between frames of the same length.
type Analyzer struct {
	window []float64
	work   []float64
}

// Voice: rms(), then detectPitch() over 70-400 Hz.
func Voice(x []float64, sr float64) Voicing {
	s := 0.0
	for _, v := range x {
		s += v * v
	}
	f0, clarity := detectPitch(x, sr, 70, 400)
	return Voicing{RMS: math.Sqrt(s / float64(len(x))), F0: f0, Clarity: clarity}
}

// detectPitch is the normalized-autocorrelation pitch detector.
func detectPitch(x []float64, sr, fmin, fmax float64) (float64, float64) {
	n := len(x)
	minLag := int(math.Floor(sr / fmax))
	maxLag := int(math.Floor(sr / fmin))
	if maxLag > n-1 {
		maxLag = n - 1
	}
	if maxLag <= minLag {
		return 0, 0
	}

	e0 := 0.0
	for _, v := range x {
		e0 += v * v
	}
	if e0 <= 0 {
		return 0, 0
	}

	bestLag, bestVal := -1, 0.0
	for lag := minLag; lag <= maxLag; lag++ {
		num, den := 0.0, 0.0
		for i := lag; i < n; i++ {
			num += x[i] * x[i-lag]
			den += x[i-lag] * x[i-lag]
		}
		norm := num / (math.Sqrt(den*e0) + 1e-12)
		if norm > bestVal {
			bestVal, bestLag = norm, lag
		}
	}
	if bestLag < 0 {
		return 0, 0
	}
	return sr / float64(bestLag), math.Max(0, math.Min(1, bestVal))
}

// Formants runs pre-emphasis, the Hamming window, LPC, root finding and the resonance filter.
func (an *Analyzer) Formants(x []float64, sr float64, s Settings) Analysis {
	n := len(x)
	order := s.Order
	if n < 2 || order < 1 {
		return Analysis{}
	}
	if len(an.window) != n {
		an.window = make([]float64, n)
		an.work = make([]float64, n)
		for i := 0; i < n; i++ {
			an.window[i] = 0.54 - 0.46*math.Cos((2*math.Pi*float64(i))/float64(n-1))
		}
	}

	// preEmphasis(frame), then the window
	w := an.work
	w[0] = x[0]
	for i := n - 1; i > 0; i-- {
		w[i] = x[i] - 0.97*x[i-1]
	}
	for i := 0; i < n; i++ {
		w[i] *= an.window[i]
	}

	// autocorr(x, order)
	r := make([]float64, order+1)
	for k := 0; k <= order; k++ {
		sum := 0.0
		for i := k; i < n; i++ {
			sum += w[i] * w[i-k]
		}
		r[k] = sum
	}

	// lpc(): Levinson-Durbin with the same white-noise correction
	if r[0] <= 0 {
		return Analysis{}
	}
	r[0] *= 1.0001
	r[0] += 1e-9
	a := make([]float64, order+1)
	prev := make([]float64, order+1)
	a[0] = 1
	errv := r[0]
	for i := 1; i <= order; i++ {
		acc := r[i]
		for j := 1; j < i; j++ {
			acc += a[j] * r[i-j]
		}
		k := -acc / errv
		if math.IsInf(k, 0) || math.IsNaN(k) {
			return Analysis{}
		}
		copy(prev, a)
		for j := 1; j < i; j++ {
			a[j] = prev[j] + k*prev[i-j]
		}
		a[i] = k
		errv *= 1 - k*k
		if errv <= 0 {
			errv = 1e-12
			break
		}
	}
	gain := math.Sqrt(errv)

	// polyRoots(a): Durand-Kerner with spiral seeds, updated in place
	re := make([]float64, order)
	im := make([]float64, order)
	pr, pi := 1.0, 0.0
	const cr, ci = 0.4, 0.9
	for i := 0; i < order; i++ {
		re[i], im[i] = pr, pi
		nr := pr*cr - pi*ci
		pi = pr*ci + pi*cr
		pr = nr
	}
	for iter := 0; iter < 120; iter++ {
		maxStep := 0.0
		for i := 0; i < order; i++ {
			vr, vi := a[0], 0.0
			for k := 1; k <= order; k++ {
				t := vr*re[i] - vi*im[i] + a[k]
				vi = vr*im[i] + vi*re[i]
				vr = t
			}
			dr, di := 1.0, 0.0
			for j := 0; j < order; j++ {
				if j == i {
					continue
				}
				ar, ai := re[i]-re[j], im[i]-im[j]
				nr := dr*ar - di*ai
				di = dr*ai + di*ar
				dr = nr
			}
			den := dr*dr + di*di
			if den < 1e-300 {
				continue
			}
			qr := (vr*dr + vi*di) / den
			qi := (vi*dr - vr*di) / den
			re[i] -= qr
			im[i] -= qi
			if step := math.Abs(qr) + math.Abs(qi); step > maxStep {
				maxStep = step
			}
		}
		if maxStep < 1e-13 {
			break
		}
	}

	// formantsFromLpc(): one root per conjugate pair, stable, in band, narrow enough
	var found []Formant
	for i := 0; i < order; i++ {
		if im[i] <= 0 {
			continue
		}
		mag := math.Hypot(re[i], im[i])
		if mag >= 1 || mag <= 0 {
			continue
		}
		freq := (math.Atan2(im[i], re[i]) * sr) / (2 * math.Pi)
		bw := (-math.Log(mag) * sr) / math.Pi
		if freq < s.MinF || freq > s.MaxF || bw > s.MaxBW {
			continue
		}
		found = append(found, Formant{Freq: freq, BW: bw})
	}
	sort.SliceStable(found, func(p, q int) bool { return found[p].Freq < found[q].Freq })
	return Analysis{OK: true, Gain: gain, A: a, Formants: found}
}
