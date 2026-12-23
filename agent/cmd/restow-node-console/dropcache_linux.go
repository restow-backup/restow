package main

import (
	"os"

	"golang.org/x/sys/unix"
)

// dropCache asks the kernel to drop its cached pages of a block device (BLKFLSBUF), so that the
// update reads back what is on the disk.
func dropCache(path string) {
	f, err := os.Open(path)
	if err != nil {
		return
	}
	defer f.Close()
	_ = unix.IoctlSetInt(int(f.Fd()), unix.BLKFLSBUF, 0)
}
