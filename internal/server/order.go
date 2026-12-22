package server

import (
	"cmp"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"sync"

	"web-terminal/internal/auth"
	"web-terminal/internal/tmux"
)

const (
	orderFileName = "session-order.json"
	orderVersion  = 1
	maxOrderIDs   = 500
)

var (
	errInvalidOrder  = errors.New("invalid session order")
	validSessionIDRe = regexp.MustCompile(`^\$[0-9]+-[0-9]+$`)
)

type orderFile struct {
	Version int      `json:"version"`
	IDs     []string `json:"ids"`
}

type orderStore struct {
	dir  string
	logf func(string, ...any)

	mu  sync.Mutex
	ids []string
}

func newOrderStore(dir string, logf func(string, ...any)) *orderStore {
	if logf == nil {
		logf = log.Printf
	}
	o := &orderStore{
		dir:  dir,
		logf: logf,
	}
	o.load()
	return o
}

func (o *orderStore) path() string {
	return filepath.Join(o.dir, orderFileName)
}

func (o *orderStore) load() {
	if o.dir == "" {
		return
	}
	data, err := os.ReadFile(o.path())
	if err != nil {
		if !errors.Is(err, os.ErrNotExist) {
			o.logf("session order: read %s: %v; ignoring", orderFileName, err)
		}
		return
	}
	var f orderFile
	if err := json.Unmarshal(data, &f); err != nil {
		o.logf("session order: parse %s: %v; ignoring", orderFileName, err)
		return
	}
	if f.Version != orderVersion {
		o.logf("session order: unsupported version %d in %s; ignoring", f.Version, orderFileName)
		return
	}
	if err := validateOrderIDs(f.IDs); err != nil {
		o.logf("session order: invalid ids in %s: %v; ignoring", orderFileName, err)
		return
	}
	o.ids = f.IDs
}

func validateOrderIDs(ids []string) error {
	if ids == nil || len(ids) > maxOrderIDs {
		return errInvalidOrder
	}
	seen := make(map[string]struct{}, len(ids))
	for _, id := range ids {
		if !validSessionIDRe.MatchString(id) {
			return errInvalidOrder
		}
		if _, dup := seen[id]; dup {
			return errInvalidOrder
		}
		seen[id] = struct{}{}
	}
	return nil
}

// Apply returns sessions ordered by the stored id list, with unlisted sessions
// appended by creation time. When no order is stored, tmux's order is kept.
func (o *orderStore) Apply(sessions []tmux.Session) []tmux.Session {
	o.mu.Lock()
	defer o.mu.Unlock()
	return o.applyLocked(sessions)
}

func (o *orderStore) applyLocked(sessions []tmux.Session) []tmux.Session {
	out := make([]tmux.Session, len(sessions))
	copy(out, sessions)
	if len(o.ids) == 0 || len(out) <= 1 {
		return out
	}

	pos := make(map[string]int, len(o.ids))
	for i, id := range o.ids {
		pos[id] = i
	}

	known := make([]tmux.Session, 0, len(out))
	unknown := make([]tmux.Session, 0, len(out))
	for _, s := range out {
		if _, ok := pos[s.Key]; ok {
			known = append(known, s)
		} else {
			unknown = append(unknown, s)
		}
	}

	slices.SortStableFunc(known, func(a, b tmux.Session) int {
		return cmp.Compare(pos[a.Key], pos[b.Key])
	})
	slices.SortStableFunc(unknown, func(a, b tmux.Session) int {
		return cmp.Compare(a.Created, b.Created)
	})
	return append(known, unknown...)
}

// Set validates requested, filters it against live tmux sessions, appends any
// live sessions missing from requested in their current order, and persists
// the result atomically. On write error, in-memory order is unchanged.
func (o *orderStore) Set(requested []string, listFn func() ([]tmux.Session, error)) error {
	if err := validateOrderIDs(requested); err != nil {
		return err
	}

	o.mu.Lock()
	defer o.mu.Unlock()

	if o.dir == "" {
		return errors.New("state directory not configured")
	}
	sessions, err := listFn()
	if err != nil {
		return err
	}

	exists := make(map[string]struct{}, len(sessions))
	for _, s := range sessions {
		exists[s.Key] = struct{}{}
	}

	next := make([]string, 0, len(sessions))
	inNext := make(map[string]struct{}, len(sessions))
	for _, id := range requested {
		if _, ok := exists[id]; ok {
			next = append(next, id)
			inNext[id] = struct{}{}
		}
	}
	for _, s := range o.applyLocked(sessions) {
		if _, ok := inNext[s.Key]; !ok {
			next = append(next, s.Key)
			inNext[s.Key] = struct{}{}
		}
	}

	data, err := json.MarshalIndent(orderFile{Version: orderVersion, IDs: next}, "", "  ")
	if err != nil {
		return fmt.Errorf("encode session order: %w", err)
	}
	data = append(data, '\n')
	if err := auth.WriteFileAtomic(o.dir, o.path(), data); err != nil {
		return err
	}
	o.ids = next
	return nil
}
