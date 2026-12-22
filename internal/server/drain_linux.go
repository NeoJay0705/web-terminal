package server

import (
	"strconv"
	"syscall"
	"unsafe"
)

// openInputQueue opens the terminal that is the standard input of process pid.
// unread reports the number of bytes waiting to be read there.
func openInputQueue(pid int) (unread func() (int, error), done func(), err error) {
	fd, err := syscall.Open("/proc/"+strconv.Itoa(pid)+"/fd/0",
		syscall.O_RDONLY|syscall.O_NONBLOCK|syscall.O_NOCTTY|syscall.O_CLOEXEC, 0)
	if err != nil {
		return nil, nil, err
	}
	unread = func() (int, error) {
		var n int32
		_, _, errno := syscall.Syscall(syscall.SYS_IOCTL, uintptr(fd), syscall.TIOCINQ, uintptr(unsafe.Pointer(&n)))
		if errno != 0 {
			return 0, errno
		}
		return int(n), nil
	}
	return unread, func() { _ = syscall.Close(fd) }, nil
}
