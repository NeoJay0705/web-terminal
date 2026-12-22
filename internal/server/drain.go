package server

import (
	"context"
	"time"
)

const (
	inputDrainTimeout    = 3 * time.Second
	inputDrainAtShutdown = 200 * time.Millisecond
	inputPollInterval    = 5 * time.Millisecond
	inputEmptyPolls      = 3
)

// waitInputRead is called before the pseudo-terminal of an ended connection is
// closed, which would discard the input that the tmux client has not read yet.
// It returns once everything has been written (written is closed) and nothing
// was unread several times in a row, or the process has exited, or the unread
// input cannot be queried, or time is up (sooner when ctx is cancelled).
func waitInputRead(ctx context.Context, pid int, written, exited <-chan struct{}) {
	select {
	case <-exited:
		return
	default:
	}
	unread, done, err := openInputQueue(pid)
	if err != nil {
		return
	}
	defer done()

	tick := time.NewTicker(inputPollInterval)
	defer tick.Stop()
	limit := time.After(inputDrainTimeout)
	cancelled := ctx.Done()
	var shutdownLimit <-chan time.Time
	for empty := 0; empty < inputEmptyPolls; {
		select {
		case <-exited:
			return
		case <-limit:
			return
		case <-cancelled:
			cancelled = nil
			shutdownLimit = time.After(inputDrainAtShutdown)
		case <-shutdownLimit:
			return
		case <-tick.C:
			n, err := unread()
			if err != nil {
				return
			}
			select {
			case <-written:
				if n == 0 {
					empty++
					continue
				}
			default:
			}
			empty = 0
		}
	}
}
