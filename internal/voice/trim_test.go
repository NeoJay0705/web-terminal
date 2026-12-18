package voice

import (
	"math"
	"math/rand"
	"testing"
)

const msSamples = SampleRate / 1000

func silence(ms int) []int16 { return make([]int16, ms*msSamples) }

// tone returns a 440 Hz sine with the given RMS level in dBFS.
func tone(ms int, rmsDB float64) []int16 { return toneN(ms*msSamples, rmsDB) }

func toneN(n int, rmsDB float64) []int16 {
	peak := math.Pow(10, rmsDB/20) * math.Sqrt2 * 32768
	out := make([]int16, n)
	for i := range out {
		out[i] = int16(math.Round(peak * math.Sin(2*math.Pi*440*float64(i)/SampleRate)))
	}
	return out
}

func noise(ms int, rmsDB float64, seed int64) []int16 {
	r := rand.New(rand.NewSource(seed))
	sd := math.Pow(10, rmsDB/20) * 32768
	out := make([]int16, ms*msSamples)
	for i := range out {
		v := math.Round(r.NormFloat64() * sd)
		out[i] = int16(math.Max(-32768, math.Min(32767, v)))
	}
	return out
}

func cat(parts ...[]int16) []int16 {
	var out []int16
	for _, p := range parts {
		out = append(out, p...)
	}
	return out
}

func TestVV1TrimEdgePadding(t *testing.T) {
	in := cat(silence(2000), tone(1000, -20), silence(2000))
	out, speech := Trim(in, SensNormal)
	if !speech {
		t.Fatal("expected speech")
	}
	if want := 1400 * msSamples; len(out) != want {
		t.Fatalf("len = %d ms, want 1400 ms", len(out)/msSamples)
	}
	// Starts with exactly 200 ms of silence then the tone.
	for i := 0; i < 200*msSamples; i++ {
		if out[i] != 0 {
			t.Fatalf("sample %d not silent", i)
		}
	}
	if out[200*msSamples+100] == 0 && out[200*msSamples+101] == 0 && out[200*msSamples+102] == 0 {
		t.Fatal("tone not present after 200 ms of padding")
	}
}

func TestVV1TrimEdgePaddingClampedToInput(t *testing.T) {
	in := cat(silence(100), tone(1000, -20), silence(100))
	out, speech := Trim(in, SensNormal)
	if !speech || len(out) != len(in) {
		t.Fatalf("speech=%v len=%d want %d (padding cannot exceed the original)", speech, len(out), len(in))
	}
}

func TestVV1TrimLongPauseShortenedTo300ms(t *testing.T) {
	in := cat(silence(2000), tone(1000, -20), silence(1000), tone(1000, -20), silence(2000))
	out, speech := Trim(in, SensNormal)
	if !speech {
		t.Fatal("expected speech")
	}
	// 200 pad + 1000 tone + 150 | 150 + 1000 tone + 200 pad, joined with a
	// 5 ms overlap: the pause is 150+150-5 = 295 ms in the output.
	want := (200+1000+150+150+1000+200)*msSamples - 5*msSamples
	if len(out) != want {
		t.Fatalf("len = %d samples (%.1f ms), want %d", len(out), float64(len(out))/msSamples, want)
	}
	pauseMs := float64(len(out)-(200+1000+1000+200)*msSamples) / msSamples
	if pauseMs < 290 || pauseMs > 300 {
		t.Fatalf("pause = %.1f ms, want ~300", pauseMs)
	}
}

func TestVV1TrimShortPausesKept(t *testing.T) {
	for _, pause := range []int{400, 600} {
		in := cat(silence(1000), tone(500, -20), silence(pause), tone(500, -20), silence(1000))
		out, speech := Trim(in, SensNormal)
		if !speech {
			t.Fatalf("pause %d: expected speech", pause)
		}
		want := (200 + 500 + pause + 500 + 200) * msSamples
		if len(out) != want {
			t.Fatalf("pause %d ms: len = %d ms, want %d ms (pause kept intact)", pause, len(out)/msSamples, want/msSamples)
		}
	}
	// Just over the limit is shortened.
	in := cat(silence(1000), tone(500, -20), silence(640), tone(500, -20), silence(1000))
	out, _ := Trim(in, SensNormal)
	if want := (200+500+150+150+500+200)*msSamples - 5*msSamples; len(out) != want {
		t.Fatalf("pause 640 ms: len = %d, want %d", len(out), want)
	}
}

func TestVV1TrimPartialTrailingFrameKept(t *testing.T) {
	// 1 s of silence, then a tone that runs to the very end; the total is
	// not a multiple of the 320-sample frame.
	in := cat(silence(1000), toneN(8100, -20))
	out, speech := Trim(in, SensNormal)
	if !speech {
		t.Fatal("expected speech")
	}
	if want := 200*msSamples + 8100; len(out) != want {
		t.Fatalf("len = %d, want %d (trailing partial frame must be kept)", len(out), want)
	}
	if out[len(out)-1] != in[len(in)-1] {
		t.Fatal("last sample differs")
	}
}

func TestVV1TrimNoSpeech(t *testing.T) {
	cases := map[string][]int16{
		"silence":                            silence(3000),
		"-55 dBFS noise":                     noise(3000, -55, 1),
		"-40 dBFS steady noise":              noise(3000, -40, 2),
		"single 200 ms burst":                cat(silence(1500), tone(200, -20), silence(1500)),
		"280 ms of speech":                   cat(silence(1500), tone(280, -20), silence(1500)),
		"-50 dBFS tone over digital silence": cat(silence(1000), tone(1000, -50), silence(1000)),
		"30 ms click":                        cat(silence(1500), tone(30, -10), silence(1500)),
		"shorter than a frame":               make([]int16, 100),
		"empty":                              nil,
	}
	for name, in := range cases {
		t.Run(name, func(t *testing.T) {
			out, speech := Trim(in, SensNormal)
			if speech || out != nil {
				t.Fatalf("speech=%v len(out)=%d, want no speech", speech, len(out))
			}
		})
	}
}

func TestVV1TrimSpeechDetected(t *testing.T) {
	// Exactly the minimum, and speech over low background noise.
	if _, speech := Trim(cat(silence(1500), tone(300, -20), silence(1500)), SensNormal); !speech {
		t.Fatal("300 ms of speech must count as speech")
	}
	mix := make([]int16, 0)
	bg := noise(3000, -60, 3)
	sp := cat(silence(1000), tone(1000, -20), silence(1000))
	for i := range bg {
		mix = append(mix, bg[i]+sp[i])
	}
	out, speech := Trim(mix, SensNormal)
	if !speech {
		t.Fatal("speech over -60 dBFS noise not detected")
	}
	if len(out) >= len(mix) || len(out) < 1000*msSamples {
		t.Fatalf("unexpected output length %d ms", len(out)/msSamples)
	}
}

// amTone returns an amplitude-modulated 440 Hz tone (4 Hz speech-like
// envelope) calibrated to the given overall RMS level in dBFS.
func amTone(ms int, rmsDB float64) []int16 {
	const base, depth = 0.85, 0.15
	envRMS := math.Sqrt(base*base + depth*depth/2)
	peak := math.Pow(10, rmsDB/20) * math.Sqrt2 * 32768 / envRMS
	out := make([]int16, ms*msSamples)
	for i := range out {
		t := float64(i) / SampleRate
		env := base + depth*math.Sin(2*math.Pi*4*t)
		v := math.Round(peak * env * math.Sin(2*math.Pi*440*t))
		out[i] = int16(math.Max(-32768, math.Min(32767, v)))
	}
	return out
}

func mixSamples(a, b []int16) []int16 {
	out := make([]int16, len(a))
	for i := range a {
		s := int32(a[i]) + int32(b[i])
		if s > 32767 {
			s = 32767
		} else if s < -32768 {
			s = -32768
		}
		out[i] = int16(s)
	}
	return out
}

func TestParseSensitivity(t *testing.T) {
	cases := []struct {
		in      string
		want    Sensitivity
		wantErr bool
	}{
		{"", SensNormal, false},
		{"normal", SensNormal, false},
		{"high", SensHigh, false},
		{"low", SensLow, false},
		{"HIGH", "", true},
		{"medium", "", true},
		{"bogus", "", true},
		{" normal", "", true},
		{"low ", "", true},
	}
	for _, tc := range cases {
		got, err := ParseSensitivity(tc.in)
		if (err != nil) != tc.wantErr {
			t.Errorf("ParseSensitivity(%q) err=%v, wantErr=%v", tc.in, err, tc.wantErr)
			continue
		}
		if got != tc.want {
			t.Errorf("ParseSensitivity(%q) = %q, want %q", tc.in, got, tc.want)
		}
	}
}

func TestVV1cTrimSensitivity(t *testing.T) {
	t.Run("a: -46 dBFS quiet speech over -60 dBFS noise", func(t *testing.T) {
		bg := noise(3500, -60, 11)
		sp := cat(silence(1000), amTone(1500, -46), silence(1000))
		in := mixSamples(bg, sp)

		if _, speech := Trim(in, SensHigh); !speech {
			t.Error("high: expected speech")
		}
		if out, speech := Trim(in, SensNormal); speech || out != nil {
			t.Errorf("normal: speech=%v len=%d, want no speech", speech, len(out))
		}
	})

	t.Run("b: intermittent -36 dBFS chatter over -60 dBFS noise", func(t *testing.T) {
		bg := noise(4000, -60, 12)
		chatter := cat(
			silence(500), amTone(400, -36),
			silence(700), amTone(350, -36),
			silence(800), amTone(450, -36),
			silence(800),
		)
		in := mixSamples(bg, chatter)

		if out, speech := Trim(in, SensLow); speech || out != nil {
			t.Errorf("low: speech=%v len=%d, want no speech", speech, len(out))
		}
		if _, speech := Trim(in, SensNormal); !speech {
			t.Error("normal: expected speech")
		}
	})

	t.Run("c: silence and steady -55 dBFS noise are no speech at all levels", func(t *testing.T) {
		signals := map[string][]int16{
			"silence":               silence(3000),
			"steady -55 dBFS noise": noise(3000, -55, 13),
		}
		for name, in := range signals {
			for _, sens := range []Sensitivity{SensHigh, SensNormal, SensLow} {
				if out, speech := Trim(in, sens); speech || out != nil {
					t.Errorf("%s at %q: speech=%v len=%d, want no speech", name, sens, speech, len(out))
				}
			}
		}
	})

	t.Run("d: -18 dBFS speech over steady -40 dBFS noise is speech at all levels", func(t *testing.T) {
		bg := noise(3500, -40, 14)
		sp := cat(silence(1000), amTone(1500, -18), silence(1000))
		in := mixSamples(bg, sp)

		for _, sens := range []Sensitivity{SensHigh, SensNormal, SensLow} {
			if _, speech := Trim(in, sens); !speech {
				t.Errorf("%q: expected speech", sens)
			}
		}
	})
}
