//go:build !unix

package store

import (
	"errors"
	"time"
)

func setLockAttribute(string, time.Time) {}

// Space is the free and total bytes of the data folder's file system.
type Space struct {
	FreeBytes  uint64 `json:"freeBytes"`
	TotalBytes uint64 `json:"totalBytes"`
}

// FreeSpace is not read on this platform; the node runs on Linux.
func (s *Store) FreeSpace() (Space, error) { return Space{}, errors.New("not supported") }

func isNotDir(error) bool { return false }
