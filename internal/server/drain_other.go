//go:build !linux

package server

import "errors"

// openInputQueue: the unread input cannot be queried here, so the
// pseudo-terminal is closed without waiting.
func openInputQueue(int) (func() (int, error), func(), error) {
	return nil, nil, errors.ErrUnsupported
}
