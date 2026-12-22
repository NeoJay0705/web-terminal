package tmux

import "testing"

func TestParseSessionLineWithTab(t *testing.T) {
	tests := []struct {
		name    string
		line    string
		want    Session
		wantErr bool
	}{
		{
			name: "plain",
			line: "work\t2\t1\t$3\t1797920694",
			want: Session{
				TmuxID:   "$3",
				Key:      "$3-1797920694",
				Name:     "work",
				Created:  1797920694,
				Windows:  2,
				Attached: 1,
			},
		},
		{
			name: "single_tab_in_name",
			line: "a\tb\t1\t0\t$0\t1700000000",
			want: Session{
				TmuxID:   "$0",
				Key:      "$0-1700000000",
				Name:     "a\tb",
				Created:  1700000000,
				Windows:  1,
				Attached: 0,
			},
		},
		{
			name: "multiple_tabs_in_name",
			line: "foo\tbar\tbaz\t4\t2\t$12\t1797920695",
			want: Session{
				TmuxID:   "$12",
				Key:      "$12-1797920695",
				Name:     "foo\tbar\tbaz",
				Created:  1797920695,
				Windows:  4,
				Attached: 2,
			},
		},
		{
			name:    "too_few_fields",
			line:    "work\t1\t0\t$0",
			wantErr: true,
		},
		{
			name:    "bad_tmux_id",
			line:    "work\t1\t0\t0\t1700000000",
			wantErr: true,
		},
		{
			name:    "bad_created",
			line:    "work\t1\t0\t$0\tnotanint",
			wantErr: true,
		},
		{
			name:    "bad_windows",
			line:    "work\tx\t0\t$0\t1700000000",
			wantErr: true,
		},
		{
			name:    "bad_attached",
			line:    "work\t1\tx\t$0\t1700000000",
			wantErr: true,
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			got, err := parseSessionLine(tc.line)
			if tc.wantErr {
				if err == nil {
					t.Fatalf("parseSessionLine(%q) = %+v, want error", tc.line, got)
				}
				return
			}
			if err != nil {
				t.Fatalf("parseSessionLine(%q) err = %v", tc.line, err)
			}
			if got != tc.want {
				t.Fatalf("parseSessionLine(%q) = %+v, want %+v", tc.line, got, tc.want)
			}
		})
	}
}
