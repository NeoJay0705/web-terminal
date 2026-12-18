// Package voice turns recorded speech into text: it parses and trims 16 kHz
// mono WAV audio and transcribes it through a resident `agy acp` process.
package voice

import (
	"encoding/binary"
	"fmt"
)

// Sample rate required of uploaded audio.
const SampleRate = 16000

func badAudio(format string, args ...any) error {
	return fmt.Errorf("%w: %s", ErrBadAudio, fmt.Sprintf(format, args...))
}

// ParseWAV strictly parses RIFF/WAVE PCM (format 1), mono, 16-bit, 16 kHz
// audio. Unknown chunks are skipped; anything else (including truncation) is
// an error wrapping ErrBadAudio.
func ParseWAV(b []byte) ([]int16, error) {
	if len(b) < 12 || string(b[0:4]) != "RIFF" || string(b[8:12]) != "WAVE" {
		return nil, badAudio("not a RIFF/WAVE file")
	}
	pos := 12
	haveFmt := false
	for {
		if len(b)-pos < 8 {
			return nil, badAudio("no data chunk")
		}
		id := string(b[pos : pos+4])
		size := int(binary.LittleEndian.Uint32(b[pos+4 : pos+8]))
		pos += 8
		if size < 0 || size > len(b)-pos {
			return nil, badAudio("truncated %q chunk", id)
		}
		body := b[pos : pos+size]
		switch id {
		case "fmt ":
			if size < 16 {
				return nil, badAudio("fmt chunk too short")
			}
			format := binary.LittleEndian.Uint16(body[0:2])
			channels := binary.LittleEndian.Uint16(body[2:4])
			rate := binary.LittleEndian.Uint32(body[4:8])
			bits := binary.LittleEndian.Uint16(body[14:16])
			if format != 1 {
				return nil, badAudio("not PCM (format %d)", format)
			}
			if channels != 1 {
				return nil, badAudio("want mono, got %d channels", channels)
			}
			if bits != 16 {
				return nil, badAudio("want 16-bit, got %d-bit", bits)
			}
			if rate != SampleRate {
				return nil, badAudio("want %d Hz, got %d Hz", SampleRate, rate)
			}
			haveFmt = true
		case "data":
			if !haveFmt {
				return nil, badAudio("data chunk before fmt chunk")
			}
			if size%2 != 0 {
				return nil, badAudio("odd data length")
			}
			out := make([]int16, size/2)
			for i := range out {
				out[i] = int16(binary.LittleEndian.Uint16(body[2*i:]))
			}
			return out, nil
		}
		pos += size
		if size%2 == 1 && pos < len(b) { // chunks are word aligned
			pos++
		}
	}
}

// EncodeWAV encodes samples as a 16 kHz mono 16-bit PCM WAV file.
func EncodeWAV(samples []int16) []byte {
	dataLen := len(samples) * 2
	b := make([]byte, 44+dataLen)
	copy(b[0:], "RIFF")
	binary.LittleEndian.PutUint32(b[4:], uint32(36+dataLen))
	copy(b[8:], "WAVEfmt ")
	binary.LittleEndian.PutUint32(b[16:], 16)
	binary.LittleEndian.PutUint16(b[20:], 1) // PCM
	binary.LittleEndian.PutUint16(b[22:], 1) // mono
	binary.LittleEndian.PutUint32(b[24:], SampleRate)
	binary.LittleEndian.PutUint32(b[28:], SampleRate*2)
	binary.LittleEndian.PutUint16(b[32:], 2)
	binary.LittleEndian.PutUint16(b[34:], 16)
	copy(b[36:], "data")
	binary.LittleEndian.PutUint32(b[40:], uint32(dataLen))
	for i, s := range samples {
		binary.LittleEndian.PutUint16(b[44+2*i:], uint16(s))
	}
	return b
}
