package store

import (
	"os"
	"path/filepath"
)

// writeDurable writes a state file so that a power cut right after leaves either the old or the
// new content: a temporary file, synced, renamed over the old one, and the folder synced. For
// the node's identity and its list of paired servers, whose loss would cut it off from Restow.
func writeDurable(path string, data []byte, perm os.FileMode) error {
	tmp := path + ".tmp"
	f, err := os.OpenFile(tmp, os.O_WRONLY|os.O_CREATE|os.O_TRUNC, perm)
	if err != nil {
		return err
	}
	if _, err := f.Write(data); err != nil {
		f.Close()
		return err
	}
	if err := f.Sync(); err != nil {
		f.Close()
		return err
	}
	if err := f.Close(); err != nil {
		return err
	}
	if err := os.Rename(tmp, path); err != nil {
		return err
	}
	return syncDir(filepath.Dir(path))
}
