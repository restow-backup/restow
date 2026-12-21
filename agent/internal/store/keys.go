// Package store is the storage node's service restow-store (docs/STORAGE-NODE.md): a directory of
// objects addressed by Restow's storage keys, with the three rules the node enforces itself —
// write once, never overwrite a locked object, delete only after its lock date — and the HTTPS
// interface Restow reaches it through (server.go).
package store

import (
	"errors"
	"regexp"
	"strings"
)

// MaxKeyLength bounds a key; Restow's longest keys (restic data files under an endpoint prefix)
// stay far below it.
const MaxKeyLength = 1024

// ErrInvalidKey is returned for a key the node does not store: empty, absolute, with `.` or `..`
// segments, empty segments, a backslash or a control character, or one that names the node's own
// files.
var ErrInvalidKey = errors.New("invalid key")

// tempPrefix marks a file being written; it is never listed and removed at start.
const tempPrefix = ".restow-tmp-"

// ValidateKey checks a storage key.
func ValidateKey(key string) error {
	if key == "" || len(key) > MaxKeyLength || strings.HasPrefix(key, "/") ||
		strings.HasSuffix(key, "/") || strings.ContainsRune(key, '\\') {
		return ErrInvalidKey
	}
	for _, r := range key {
		if r < 0x20 || r == 0x7f {
			return ErrInvalidKey
		}
	}
	for _, segment := range strings.Split(key, "/") {
		if segment == "" || segment == "." || segment == ".." || strings.HasPrefix(segment, tempPrefix) {
			return ErrInvalidKey
		}
	}
	return nil
}

// ValidatePrefix checks a listing prefix: empty (everything) or a key-like path, with or without
// a trailing slash.
func ValidatePrefix(prefix string) error {
	if prefix == "" {
		return nil
	}
	return ValidateKey(strings.TrimSuffix(prefix, "/"))
}

// LockClass says how the node locks a key, as Restow's lockClassOf does
// (packages/core/src/storage/immutability.ts); the node applies its minimum lock to backup data
// even when the server sends no lock date, so a taken-over server cannot write without a lock and
// delete afterwards.
type LockClass int

const (
	// Transient keys (checkpoints, staging, exports, probes, restic locks and index): never
	// locked by the node; a lock date the server sends still applies.
	Transient LockClass = iota
	// Backup data: packs, manifests and keys of the chunk store, and the data, snapshots, keys
	// and config of restic repositories. They get at least the minimum lock.
	Backup
	// Archive records carry their own retention (docs/ARCHIVE.md): the server's date applies.
	Archive
)

var (
	tenantBackup     = regexp.MustCompile(`^tenants/[^/]+/(?:packs/.+|manifests/[^/]+\.json\.zst|keys/[^/]+)$`)
	tenantArchive    = regexp.MustCompile(`^tenants/[^/]+/archive/`)
	resticRepository = regexp.MustCompile(`^(?:endpoints|file-shares|pve-guests)/[^/]+/(.+)$`)
)

// LockClassOf returns the lock class of a key.
func LockClassOf(key string) LockClass {
	if tenantBackup.MatchString(key) {
		return Backup
	}
	if tenantArchive.MatchString(key) {
		return Archive
	}
	if m := resticRepository.FindStringSubmatch(key); m != nil {
		path := m[1]
		if strings.HasPrefix(path, "locks/") || strings.HasPrefix(path, "index/") {
			return Transient
		}
		return Backup
	}
	return Transient
}
