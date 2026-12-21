//go:build unix

package store

import (
	"errors"
	"os"
	"strconv"
	"syscall"
	"time"

	"golang.org/x/sys/unix"
)

const lockAttribute = "user.restow.locked_until"

// setLockAttribute writes the lock date next to the file as an extended attribute, a second copy
// beside the journal (docs/STORAGE-NODE.md). Best effort: a file system without user attributes
// keeps the journal alone.
func setLockAttribute(path string, until time.Time) {
	if until.IsZero() {
		return
	}
	_ = unix.Setxattr(path, lockAttribute, []byte(strconv.FormatInt(until.Unix(), 10)), 0)
}

// Space is the free and total bytes of the data folder's file system.
type Space struct {
	FreeBytes  uint64 `json:"freeBytes"`
	TotalBytes uint64 `json:"totalBytes"`
}

// FreeSpace reads the file system of the data folder (statfs); free is what an unprivileged
// writer may still use.
func (s *Store) FreeSpace() (Space, error) {
	var st unix.Statfs_t
	if err := unix.Statfs(s.data, &st); err != nil {
		return Space{}, err
	}
	return Space{
		FreeBytes:  st.Bavail * uint64(st.Bsize),
		TotalBytes: st.Blocks * uint64(st.Bsize),
	}, nil
}

func isNotDir(err error) bool { return errors.Is(err, syscall.ENOTDIR) }

// syncDir makes a rename durable in its folder.
func syncDir(dir string) error {
	d, err := os.Open(dir)
	if err != nil {
		return err
	}
	defer d.Close()
	if err := d.Sync(); err != nil && !errors.Is(err, os.ErrInvalid) && !errors.Is(err, syscall.EINVAL) {
		return err
	}
	return nil
}
