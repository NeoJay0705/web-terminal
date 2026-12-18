package voice

import (
	"encoding/binary"
	"errors"
	"testing"
)

// rawWAV builds a WAV with explicit fmt parameters (no validation).
func rawWAV(format, channels uint16, rate uint32, bits uint16, data []byte, extra ...[]byte) []byte {
	fmtChunk := make([]byte, 16)
	binary.LittleEndian.PutUint16(fmtChunk[0:], format)
	binary.LittleEndian.PutUint16(fmtChunk[2:], channels)
	binary.LittleEndian.PutUint32(fmtChunk[4:], rate)
	binary.LittleEndian.PutUint32(fmtChunk[8:], rate*uint32(channels)*uint32(bits)/8)
	binary.LittleEndian.PutUint16(fmtChunk[12:], channels*bits/8)
	binary.LittleEndian.PutUint16(fmtChunk[14:], bits)
	body := []byte("WAVE")
	body = append(body, chunk("fmt ", fmtChunk)...)
	for _, e := range extra {
		body = append(body, e...)
	}
	body = append(body, chunk("data", data)...)
	out := []byte("RIFF")
	out = binary.LittleEndian.AppendUint32(out, uint32(len(body)))
	return append(out, body...)
}

func chunk(id string, body []byte) []byte {
	out := []byte(id)
	out = binary.LittleEndian.AppendUint32(out, uint32(len(body)))
	out = append(out, body...)
	if len(body)%2 == 1 {
		out = append(out, 0)
	}
	return out
}

func TestVV1ParseWAV(t *testing.T) {
	data := []byte{1, 0, 0xff, 0xff, 0x00, 0x80} // 1, -1, -32768
	want := []int16{1, -1, -32768}

	good := rawWAV(1, 1, 16000, 16, data)
	got, err := ParseWAV(good)
	if err != nil || len(got) != 3 || got[0] != want[0] || got[1] != want[1] || got[2] != want[2] {
		t.Fatalf("ParseWAV(good) = %v, %v", got, err)
	}

	t.Run("unknown chunks skipped", func(t *testing.T) {
		b := rawWAV(1, 1, 16000, 16, data, chunk("LIST", []byte("abc")), chunk("junk", nil))
		got, err := ParseWAV(b)
		if err != nil || len(got) != 3 {
			t.Fatalf("got %v, %v", got, err)
		}
	})
	t.Run("trailing chunk after data ignored", func(t *testing.T) {
		b := append(rawWAV(1, 1, 16000, 16, data), chunk("LIST", []byte("xx"))...)
		if got, err := ParseWAV(b); err != nil || len(got) != 3 {
			t.Fatalf("got %v, %v", got, err)
		}
	})
	t.Run("empty data ok", func(t *testing.T) {
		if got, err := ParseWAV(rawWAV(1, 1, 16000, 16, nil)); err != nil || len(got) != 0 {
			t.Fatalf("got %v, %v", got, err)
		}
	})

	bad := map[string][]byte{
		"rate 44100":    rawWAV(1, 1, 44100, 16, data),
		"rate 8000":     rawWAV(1, 1, 8000, 16, data),
		"stereo":        rawWAV(1, 2, 16000, 16, data),
		"8-bit":         rawWAV(1, 1, 16000, 8, data),
		"24-bit":        rawWAV(1, 1, 16000, 24, data),
		"float format":  rawWAV(3, 1, 16000, 16, data),
		"empty":         nil,
		"not riff":      []byte("hello world, this is not a wav file"),
		"riff not wave": append([]byte("RIFF\x04\x00\x00\x00AVI "), make([]byte, 20)...),
		"header only":   good[:12],
		"cut in fmt":    good[:20],
		"cut in data":   good[:len(good)-1],
		"no data chunk": good[:len(good)-len(chunk("data", data))],
		"odd data size": rawWAV(1, 1, 16000, 16, data[:5]),
	}
	// data before fmt
	dataFirst := []byte("RIFF\x00\x00\x00\x00WAVE")
	dataFirst = append(dataFirst, chunk("data", data)...)
	dataFirst = append(dataFirst, good[12:12+8+16]...)
	bad["data before fmt"] = dataFirst
	// declared data size larger than what is present
	lying := append([]byte(nil), good...)
	binary.LittleEndian.PutUint32(lying[40:], uint32(len(data)+100))
	bad["data size lies"] = lying

	for name, b := range bad {
		t.Run("reject "+name, func(t *testing.T) {
			_, err := ParseWAV(b)
			if err == nil {
				t.Fatal("expected error")
			}
			if !errors.Is(err, ErrBadAudio) {
				t.Fatalf("error %v does not wrap ErrBadAudio", err)
			}
		})
	}
}

func TestVV1EncodeWAVRoundTrip(t *testing.T) {
	in := []int16{0, 1, -1, 32767, -32768, 1234}
	b := EncodeWAV(in)
	if len(b) != 44+2*len(in) {
		t.Fatalf("len = %d", len(b))
	}
	out, err := ParseWAV(b)
	if err != nil {
		t.Fatal(err)
	}
	if len(out) != len(in) {
		t.Fatalf("len out = %d", len(out))
	}
	for i := range in {
		if in[i] != out[i] {
			t.Fatalf("sample %d: %d != %d", i, out[i], in[i])
		}
	}
}
