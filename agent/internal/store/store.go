package store

import (
	"bytes"
	"crypto/sha256"
	"errors"
	"fmt"
	"hash/fnv"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"
)

// ErrNotFound is returned for a key the node does not hold.
var ErrNotFound = errors.New("not found")

// ErrShorten is returned when a lock date would move earlier: a date only ever grows.
var ErrShorten = errors.New("lock date can only be extended")

// LockedError refuses to overwrite or delete an object before its lock date.
type LockedError struct{ Until time.Time }

func (e *LockedError) Error() string {
	return "locked until " + e.Until.UTC().Format(time.RFC3339)
}

// Options configure a store.
type Options struct {
	// MinLock is the least lock backup data gets, also when the server sends none
	// (docs/STORAGE-NODE.md: 30 days unless set otherwise at setup).
	MinLock time.Duration
	// Now is the clock; time.Now when nil.
	Now func() time.Time
}

// Store is the node's object directory: `<root>/data/<key>` and the lock journal
// `<root>/locks.journal`.
type Store struct {
	root    string
	data    string
	journal *journal
	minLock time.Duration
	now     func() time.Time
	stripes [256]sync.Mutex
}

// Open opens (creating as needed) the store at root. Files left half-written by a power cut are
// removed; journal lines torn by one are skipped and counted in the returned number.
func Open(root string, options Options) (*Store, int, error) {
	data := filepath.Join(root, "data")
	if err := os.MkdirAll(data, 0o700); err != nil {
		return nil, 0, err
	}
	j, skipped, err := openJournal(filepath.Join(root, "locks.journal"))
	if err != nil {
		return nil, 0, err
	}
	s := &Store{root: root, data: data, journal: j, minLock: options.MinLock, now: options.Now}
	if s.now == nil {
		s.now = time.Now
	}
	if err := s.removeTemporaries(); err != nil {
		j.close()
		return nil, 0, err
	}
	return s, skipped, nil
}

// Close closes the journal.
func (s *Store) Close() error { return s.journal.close() }

// MinLock is the minimum lock of backup data.
func (s *Store) MinLock() time.Duration { return s.minLock }

func (s *Store) removeTemporaries() error {
	return filepath.WalkDir(s.data, func(path string, entry fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if !entry.IsDir() && strings.HasPrefix(entry.Name(), tempPrefix) {
			return os.Remove(path)
		}
		return nil
	})
}

func (s *Store) stripe(key string) *sync.Mutex {
	h := fnv.New32a()
	h.Write([]byte(key))
	return &s.stripes[h.Sum32()%uint32(len(s.stripes))]
}

func (s *Store) path(key string) string {
	return filepath.Join(s.data, filepath.FromSlash(key))
}

// lockFor is the lock date a write of key gets: the server's date, and for backup data at least
// the minimum lock.
func (s *Store) lockFor(key string, requested time.Time) time.Time {
	until := requested
	if LockClassOf(key) == Backup {
		if least := s.now().Add(s.minLock); least.After(until) {
			until = least
		}
	}
	return until
}

// PutResult says what a write did.
type PutResult struct {
	// Unchanged: the key held the same bytes under a lock; nothing was written.
	Unchanged bool
	// LockedUntil is the key's lock date after the write; zero when it has none.
	LockedUntil time.Time
}

// Put writes body at key. A key under a running lock is not overwritten: the same bytes again (a
// repeated upload after an interruption) succeed without a write, different bytes fail with
// LockedError. The lock date is recorded before the object appears, so a power cut never leaves
// an object of backup data without its lock.
func (s *Store) Put(key string, body io.Reader, requestedUntil time.Time) (PutResult, error) {
	if err := ValidateKey(key); err != nil {
		return PutResult{}, err
	}
	mu := s.stripe(key)
	mu.Lock()
	defer mu.Unlock()

	target := s.path(key)
	if err := os.MkdirAll(filepath.Dir(target), 0o700); err != nil {
		return PutResult{}, err
	}
	temp, err := os.CreateTemp(filepath.Dir(target), tempPrefix+"*")
	if err != nil {
		return PutResult{}, err
	}
	tempName := temp.Name()
	keep := false
	defer func() {
		if !keep {
			temp.Close()
			os.Remove(tempName)
		}
	}()
	digest := sha256.New()
	if _, err := io.Copy(io.MultiWriter(temp, digest), body); err != nil {
		return PutResult{}, err
	}
	if err := temp.Sync(); err != nil {
		return PutResult{}, err
	}
	if err := temp.Close(); err != nil {
		return PutResult{}, err
	}

	until := s.lockFor(key, requestedUntil)
	current := s.journal.lockedUntil(key)
	if current.After(s.now()) {
		if _, err := os.Stat(target); err == nil {
			same, err := sameContent(target, digest.Sum(nil))
			if err != nil {
				return PutResult{}, err
			}
			if !same {
				return PutResult{}, &LockedError{Until: current}
			}
			if !until.IsZero() {
				if _, err := s.journal.extend(key, until); err != nil {
					return PutResult{}, err
				}
			}
			return PutResult{Unchanged: true, LockedUntil: s.journal.lockedUntil(key)}, nil
		} else if !errors.Is(err, os.ErrNotExist) {
			return PutResult{}, err
		}
	}
	if !until.IsZero() {
		if _, err := s.journal.extend(key, until); err != nil {
			return PutResult{}, err
		}
	}
	if err := os.Rename(tempName, target); err != nil {
		return PutResult{}, err
	}
	keep = true
	if err := syncDir(filepath.Dir(target)); err != nil {
		return PutResult{}, err
	}
	setLockAttribute(target, s.journal.lockedUntil(key))
	return PutResult{LockedUntil: s.journal.lockedUntil(key)}, nil
}

func sameContent(path string, digest []byte) (bool, error) {
	f, err := os.Open(path)
	if err != nil {
		return false, err
	}
	defer f.Close()
	existing := sha256.New()
	if _, err := io.Copy(existing, f); err != nil {
		return false, err
	}
	return bytes.Equal(existing.Sum(nil), digest), nil
}

func syncDir(dir string) error {
	d, err := os.Open(dir)
	if err != nil {
		return err
	}
	defer d.Close()
	if err := d.Sync(); err != nil && !errors.Is(err, os.ErrInvalid) {
		return err
	}
	return nil
}

// Open opens key for reading, with its size and modification time.
func (s *Store) Open(key string) (*os.File, fs.FileInfo, error) {
	if err := ValidateKey(key); err != nil {
		return nil, nil, err
	}
	f, err := os.Open(s.path(key))
	if err != nil {
		if errors.Is(err, os.ErrNotExist) || isNotDir(err) {
			return nil, nil, ErrNotFound
		}
		return nil, nil, err
	}
	info, err := f.Stat()
	if err != nil {
		f.Close()
		return nil, nil, err
	}
	if info.IsDir() {
		f.Close()
		return nil, nil, ErrNotFound
	}
	return f, info, nil
}

// Head returns key's metadata.
func (s *Store) Head(key string) (fs.FileInfo, error) {
	if err := ValidateKey(key); err != nil {
		return nil, err
	}
	info, err := os.Stat(s.path(key))
	if err != nil {
		if errors.Is(err, os.ErrNotExist) || isNotDir(err) {
			return nil, ErrNotFound
		}
		return nil, err
	}
	if info.IsDir() {
		return nil, ErrNotFound
	}
	return info, nil
}

// Delete removes key, unless its lock date has not passed (LockedError). A missing key is no error.
func (s *Store) Delete(key string) error {
	if err := ValidateKey(key); err != nil {
		return err
	}
	mu := s.stripe(key)
	mu.Lock()
	defer mu.Unlock()
	if until := s.journal.lockedUntil(key); until.After(s.now()) {
		if _, err := os.Stat(s.path(key)); err == nil {
			return &LockedError{Until: until}
		}
	}
	err := os.Remove(s.path(key))
	if err != nil && !errors.Is(err, os.ErrNotExist) && !isNotDir(err) {
		return err
	}
	s.removeEmptyParents(filepath.Dir(s.path(key)))
	return nil
}

func (s *Store) removeEmptyParents(dir string) {
	for dir != s.data && strings.HasPrefix(dir, s.data) {
		if os.Remove(dir) != nil {
			return
		}
		dir = filepath.Dir(dir)
	}
}

// Retention is what the node says about an object's lock.
type Retention struct {
	LockedUntil  time.Time
	Size         int64
	LastModified time.Time
}

// Retention returns key's lock date, size and modification time.
func (s *Store) Retention(key string) (Retention, error) {
	info, err := s.Head(key)
	if err != nil {
		return Retention{}, err
	}
	return Retention{
		LockedUntil:  s.journal.lockedUntil(key),
		Size:         info.Size(),
		LastModified: info.ModTime(),
	}, nil
}

// SetRetention moves key's lock date to until. An earlier date than the current one fails with
// ErrShorten; the same date is no change.
func (s *Store) SetRetention(key string, until time.Time) error {
	if _, err := s.Head(key); err != nil {
		return err
	}
	mu := s.stripe(key)
	mu.Lock()
	defer mu.Unlock()
	if current := s.journal.lockedUntil(key); until.Truncate(time.Second).Before(current) {
		return ErrShorten
	}
	if _, err := s.journal.extend(key, until); err != nil {
		return err
	}
	setLockAttribute(s.path(key), s.journal.lockedUntil(key))
	return nil
}

// Entry is one listed object.
type Entry struct {
	Key  string `json:"key"`
	Size int64  `json:"size"`
}

// List returns the objects whose key starts with prefix, sorted by key.
func (s *Store) List(prefix string) ([]Entry, error) {
	if err := ValidatePrefix(prefix); err != nil {
		return nil, err
	}
	// Walk only the deepest folder the prefix names in full.
	walkRoot := s.data
	if i := strings.LastIndexByte(prefix, '/'); i >= 0 {
		walkRoot = s.path(prefix[:i])
	}
	var entries []Entry
	err := filepath.WalkDir(walkRoot, func(path string, entry fs.DirEntry, err error) error {
		if err != nil {
			if errors.Is(err, os.ErrNotExist) || isNotDir(err) {
				return filepath.SkipDir
			}
			return err
		}
		if entry.IsDir() || strings.HasPrefix(entry.Name(), tempPrefix) {
			return nil
		}
		rel, err := filepath.Rel(s.data, path)
		if err != nil {
			return err
		}
		key := filepath.ToSlash(rel)
		if !strings.HasPrefix(key, prefix) {
			return nil
		}
		info, err := entry.Info()
		if err != nil {
			if errors.Is(err, os.ErrNotExist) {
				return nil
			}
			return err
		}
		entries = append(entries, Entry{Key: key, Size: info.Size()})
		return nil
	})
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return nil, err
	}
	sort.Slice(entries, func(a, b int) bool { return entries[a].Key < entries[b].Key })
	return entries, nil
}

// RootState says whether the data folder exists and holds anything.
func (s *Store) RootState() (string, error) {
	entries, err := os.ReadDir(s.data)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return "missing", nil
		}
		return "", err
	}
	for _, entry := range entries {
		if !strings.HasPrefix(entry.Name(), tempPrefix) {
			return "present", nil
		}
	}
	return "empty", nil
}

// String names the store for logs.
func (s *Store) String() string { return fmt.Sprintf("store(%s)", s.root) }
