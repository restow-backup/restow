//go:build unix && !linux

package dbrun

import "golang.org/x/sys/unix"

func openat(dirfd int, name string, flags int, mode uint32) (int, error) {
	return unix.Openat(dirfd, name, flags, mode)
}
