package voice

import (
	"fmt"
	"math"
	"sort"
)

// Sensitivity selects the silence-trimming aggressiveness for a single request.
// The browser (web/static/voice.mjs SENS_PARAMS) uses the same table for its
// auto-stop countdown; keep both in sync.
type Sensitivity string

const (
	SensHigh   Sensitivity = "high"
	SensNormal Sensitivity = "normal"
	SensLow    Sensitivity = "low"
)

// ParseSensitivity parses a sensitivity query value. An empty string defaults
// to SensNormal; any unknown value returns an error.
func ParseSensitivity(s string) (Sensitivity, error) {
	switch s {
	case "", string(SensNormal):
		return SensNormal, nil
	case string(SensHigh):
		return SensHigh, nil
	case string(SensLow):
		return SensLow, nil
	default:
		return "", fmt.Errorf("voice: unknown sensitivity %q", s)
	}
}

type trimParams struct {
	minThreshDB float64
	marginDB    float64
	floorCapDB  float64
}

func trimParamsFor(sens Sensitivity) trimParams {
	switch sens {
	case SensHigh:
		return trimParams{minThreshDB: -50.0, marginDB: 6.0, floorCapDB: -40.0}
	case SensLow:
		return trimParams{minThreshDB: -32.0, marginDB: 10.0, floorCapDB: -30.0}
	default:
		return trimParams{minThreshDB: -42.0, marginDB: 10.0, floorCapDB: -35.0}
	}
}

// Trimmer parameters shared by all sensitivities.
const (
	frameLen       = SampleRate * 20 / 1000  // 20 ms
	minBurstFrames = 2                       // < 40 ms is a click
	maxPauseFrames = 30                      // 600 ms
	minSpeechMs    = 300                     // total voiced time below this = no speech
	edgePad        = SampleRate * 200 / 1000 // 200 ms
	pausePad       = SampleRate * 150 / 1000 // 150 ms each side of a shortened pause
	crossfade      = SampleRate * 5 / 1000   // 5 ms
)

// Trim removes long silences using the threshold parameters for sens (empty or
// unknown values default to SensNormal). It returns the trimmed audio and
// whether any speech was detected; when speech is false, out is nil.
func Trim(in []int16, sens Sensitivity) (out []int16, speech bool) {
	n := len(in)
	nFrames := n / frameLen
	if nFrames == 0 {
		return nil, false
	}

	db := make([]float64, nFrames)
	for f := 0; f < nFrames; f++ {
		var sum float64
		for _, s := range in[f*frameLen : (f+1)*frameLen] {
			v := float64(s) / 32768.0
			sum += v * v
		}
		rms := math.Sqrt(sum / frameLen)
		db[f] = 20 * math.Log10(math.Max(rms, 1e-6))
	}

	p := trimParamsFor(sens)
	floor := math.Min(percentile(db, 10), p.floorCapDB)
	thresh := math.Max(p.minThreshDB, floor+p.marginDB)

	// Active runs, dropping bursts shorter than minBurstFrames.
	type run struct{ s, e int } // frame indices, [s, e)
	var runs []run
	activeFrames := 0
	for i := 0; i < nFrames; {
		if db[i] < thresh {
			i++
			continue
		}
		j := i
		for j < nFrames && db[j] >= thresh {
			j++
		}
		if j-i >= minBurstFrames {
			runs = append(runs, run{i, j})
			activeFrames += j - i
		}
		i = j
	}
	if activeFrames*20 < minSpeechMs {
		return nil, false
	}

	// Merge runs separated by pauses <= 600 ms.
	merged := []run{runs[0]}
	for _, r := range runs[1:] {
		last := &merged[len(merged)-1]
		if r.s-last.e <= maxPauseFrames {
			last.e = r.e
		} else {
			merged = append(merged, r)
		}
	}

	// Sample slices with padding. A partial trailing frame continues the
	// last frame, so a run reaching the last frame extends to the end.
	type slice struct{ s, e int }
	slices := make([]slice, len(merged))
	for k, m := range merged {
		s := m.s * frameLen
		e := m.e * frameLen
		if m.e == nFrames {
			e = n
		}
		if k == 0 {
			s -= edgePad
		} else {
			s -= pausePad
		}
		if k == len(merged)-1 {
			e += edgePad
		} else {
			e += pausePad
		}
		slices[k] = slice{max(0, s), min(n, e)}
	}

	if len(slices) == 1 {
		return append([]int16(nil), in[slices[0].s:slices[0].e]...), true
	}

	// Join with a linear crossfade over `crossfade` overlapping samples.
	var pieces []float64
	for k, sl := range slices {
		chunk := in[sl.s:sl.e]
		if k > 0 && len(pieces) >= crossfade && len(chunk) >= crossfade {
			base := len(pieces) - crossfade
			for i := 0; i < crossfade; i++ {
				w := float64(i) / float64(crossfade-1)
				pieces[base+i] = pieces[base+i]*(1-w) + float64(chunk[i])*w
			}
			chunk = chunk[crossfade:]
		}
		for _, s := range chunk {
			pieces = append(pieces, float64(s))
		}
	}
	out = make([]int16, len(pieces))
	for i, v := range pieces {
		out[i] = int16(math.Max(-32768, math.Min(32767, math.Round(v))))
	}
	return out, true
}

// percentile returns the p-th percentile with linear interpolation
// (numpy's default method).
func percentile(vals []float64, p float64) float64 {
	s := append([]float64(nil), vals...)
	sort.Float64s(s)
	pos := p / 100 * float64(len(s)-1)
	lo := int(math.Floor(pos))
	hi := int(math.Ceil(pos))
	return s[lo] + (s[hi]-s[lo])*(pos-float64(lo))
}
