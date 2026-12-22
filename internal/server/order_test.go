package server

import (
	"reflect"
	"testing"

	"web-terminal/internal/tmux"
)

func TestOrderStoreApplyOrderingRules(t *testing.T) {
	// With no stored order, tmux's own order is preserved (even if not sorted by Created).
	empty := newOrderStore("", t.Logf)
	tmuxOrder := []tmux.Session{
		{TmuxID: "$2", Key: "$2-300", Name: "a-newest", Created: 300},
		{TmuxID: "$0", Key: "$0-100", Name: "z-oldest", Created: 100},
		{TmuxID: "$1", Key: "$1-200", Name: "m-middle", Created: 200},
	}
	gotEmpty := empty.Apply(tmuxOrder)
	if !reflect.DeepEqual(gotEmpty, tmuxOrder) {
		t.Fatalf("Apply with empty order = %+v, want tmux order %+v", gotEmpty, tmuxOrder)
	}

	// With stored order [$1-200], known ids come first in stored order,
	// and unlisted sessions come after them sorted by Created ascending.
	withOrder := &orderStore{ids: []string{"$1-200"}}
	got := withOrder.Apply(tmuxOrder)
	wantKeys := []string{"$1-200", "$0-100", "$2-300"}
	gotKeys := []string{got[0].Key, got[1].Key, got[2].Key}
	if !reflect.DeepEqual(gotKeys, wantKeys) {
		t.Fatalf("Apply with stored order = %v, want %v", gotKeys, wantKeys)
	}
}

func TestNotifyRenameReplacesUnreadValue(t *testing.T) {
	s := &Server{
		renameSubs: make(map[string]map[chan string]struct{}),
	}
	ch := s.registerRename("$0-100")
	defer s.unregisterRename("$0-100", ch)

	if cap(ch) != 1 {
		t.Fatalf("rename channel cap = %d, want 1", cap(ch))
	}
	s.notifyRename("$0-100", "first")
	s.notifyRename("$0-100", "second")
	s.notifyRename("$0-100", "latest")

	got := <-ch
	if got != "latest" {
		t.Fatalf("got %q from rename channel, want %q", got, "latest")
	}
}
