//go:build unix

package dbrun

import (
	"os"
	"syscall"
)

// createNew creates name in the folder dir (opened without following a
// link): exclusively, so neither an existing file nor a link is written to.
func createNew(dir *os.File, name, path string) (*os.File, error) {
	fd, err := openat(int(dir.Fd()), name, syscall.O_WRONLY|syscall.O_CREAT|syscall.O_EXCL|syscall.O_NOFOLLOW|syscall.O_CLOEXEC, 0o600)
	if err != nil {
		return nil, &os.PathError{Op: "create", Path: path, Err: err}
	}
	return os.NewFile(uintptr(fd), path), nil
}

// matchOwner gives a restored file the owner, group and mode of the file it
// stands next to (like), else the folder's owner and group with mode 0600,
// so the application that uses the folder can open it.
func matchOwner(path, like string, dir *os.File) {
	var st syscall.Stat_t
	mode := os.FileMode(0o600)
	if like != "" {
		if info, err := os.Lstat(like); err == nil && info.Mode().IsRegular() {
			if s, ok := info.Sys().(*syscall.Stat_t); ok {
				st = *s
				mode = info.Mode().Perm() & 0o666
			}
		}
	}
	if st.Ino == 0 {
		if err := syscall.Fstat(int(dir.Fd()), &st); err != nil {
			return
		}
	}
	_ = os.Lchown(path, int(st.Uid), int(st.Gid))
	_ = os.Chmod(path, mode)
}

// freeBytes is what may still be written in path's file system.
func freeBytes(path string) (int64, error) {
	var st syscall.Statfs_t
	if err := syscall.Statfs(path, &st); err != nil {
		return 0, err
	}
	return int64(st.Bavail) * int64(st.Bsize), nil //nolint:unconvert // widths differ between systems
}
