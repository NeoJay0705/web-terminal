package tmux

import (
	"bytes"
	"encoding/hex"
	"reflect"
	"strings"
	"testing"
)

func TestParsePaneWheelState(t *testing.T) {
	tests := []struct {
		name   string
		in     string
		want   paneWheelState
		wantOK bool
	}{
		{
			name:   "valid_enabled",
			in:     "1 1 0 80 23 1 0\n",
			want:   paneWheelState{mouseAny: 1, mouseSGR: 1, inMode: 0, width: 80, height: 23, alternateOn: 1, historySize: 0},
			wantOK: true,
		},
		{
			name:   "valid_with_extra_whitespace",
			in:     "  1   0   1  120  40   0   81 \r\n",
			want:   paneWheelState{mouseAny: 1, mouseSGR: 0, inMode: 1, width: 120, height: 40, alternateOn: 0, historySize: 81},
			wantOK: true,
		},
		{
			name:   "empty",
			in:     "",
			wantOK: false,
		},
		{
			name:   "too_few_fields",
			in:     "1 1 0 80 23 0\n",
			wantOK: false,
		},
		{
			name:   "too_many_fields",
			in:     "1 1 0 80 23 0 10 99\n",
			wantOK: false,
		},
		{
			name:   "non_integer",
			in:     "1 1 x 80 23 0 10\n",
			wantOK: false,
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			got, ok := parsePaneWheelState(tc.in)
			if ok != tc.wantOK || got != tc.want {
				t.Fatalf("parsePaneWheelState(%q) = (%+v, %v), want (%+v, %v)", tc.in, got, ok, tc.want, tc.wantOK)
			}
		})
	}
}

func TestBuildWheelSendKeysArgs(t *testing.T) {
	tests := []struct {
		name      string
		sess      string
		up        bool
		n         int
		width     int
		height    int
		wantBytes string
	}{
		{
			name:      "up_3_80x23",
			sess:      "$0",
			up:        true,
			n:         3,
			width:     80,
			height:    23,
			wantBytes: strings.Repeat("\x1b[<64;41;12M", 3),
		},
		{
			name:      "down_2_81x24",
			sess:      "$12",
			up:        false,
			n:         2,
			width:     81,
			height:    24,
			wantBytes: strings.Repeat("\x1b[<65;41;13M", 2),
		},
		{
			name:      "up_1_1x1",
			sess:      "$3",
			up:        true,
			n:         1,
			width:     1,
			height:    1,
			wantBytes: "\x1b[<64;1;1M",
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			args := buildWheelSendKeysArgs(tc.sess, tc.up, tc.n, tc.width, tc.height)
			wantPrefix := []string{"send-keys", "-t", tc.sess + ":", "-H"}
			if len(args) < len(wantPrefix) || !reflect.DeepEqual(args[:len(wantPrefix)], wantPrefix) {
				t.Fatalf("args prefix = %v, want %v", args, wantPrefix)
			}

			hexArgs := args[len(wantPrefix):]
			decoded := make([]byte, 0, len(hexArgs))
			for i, h := range hexArgs {
				if len(h) != 2 {
					t.Fatalf("hex arg[%d] = %q, want 2 hex chars", i, h)
				}
				b, err := hex.DecodeString(h)
				if err != nil || len(b) != 1 {
					t.Fatalf("hex arg[%d] = %q invalid hex: %v", i, h, err)
				}
				decoded = append(decoded, b[0])
			}
			if !bytes.Equal(decoded, []byte(tc.wantBytes)) {
				t.Fatalf("decoded bytes = %q, want %q", decoded, tc.wantBytes)
			}
		})
	}
}

func TestWheelGuardNoOp(t *testing.T) {
	// Guarded no-op calls must return (false, nil) without invoking tmux.
	c := &Client{Socket: "wt-test-unused-guard"}
	if sb, err := c.Wheel("", true, 1); sb || err != nil {
		t.Fatalf("Wheel empty name = (%v, %v), want (false, nil)", sb, err)
	}
	if sb, err := c.Wheel("s", true, 0); sb || err != nil {
		t.Fatalf("Wheel n=0 = (%v, %v), want (false, nil)", sb, err)
	}
	if sb, err := c.Wheel("s", false, -3); sb || err != nil {
		t.Fatalf("Wheel n=-3 = (%v, %v), want (false, nil)", sb, err)
	}
}
