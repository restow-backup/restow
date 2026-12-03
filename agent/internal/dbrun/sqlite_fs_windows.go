package dbrun

import (
	"os"

	"github.com/restow-backup/restow/agent/internal/winapi"
)

// createNew creates the file exclusively: an existing file is never written to.
// The folder's permissions pass on to it (Windows inherits them).
func createNew(_ *os.File, _ string, path string) (*os.File, error) {
	return os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600) // #nosec G304 -- the folder the administrator chose
}

func matchOwner(string, string, *os.File) {}

func freeBytes(path string) (int64, error) {
	free, err := winapi.DiskFreeBytes(path)
	return int64(free), err //nolint:gosec // a volume has fewer than 2^63 bytes
}
