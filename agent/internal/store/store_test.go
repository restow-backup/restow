package store

import (
	"bytes"
	"errors"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

type clock struct{ now time.Time }

func (c *clock) Now() time.Time { return c.now }

func openStore(t *testing.T, dir string, c *clock) *Store {
	t.Helper()
	s, _, err := Open(dir, Options{MinLock: 30 * 24 * time.Hour, Now: c.Now})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { s.Close() })
	return s
}

const pack = "tenants/t1/packs/ab/abcdef"

func read(t *testing.T, s *Store, key string) string {
	t.Helper()
	f, _, err := s.Open(key)
	if err != nil {
		t.Fatalf("open %s: %v", key, err)
	}
	defer f.Close()
	b, _ := io.ReadAll(f)
	return string(b)
}

func TestValidateKey(t *testing.T) {
	for _, key := range []string{"a", "tenants/t/packs/ab/x", "endpoints/e/data/00/abc", "a b/c.json"} {
		if err := ValidateKey(key); err != nil {
			t.Errorf("%q: %v", key, err)
		}
	}
	for _, key := range []string{"", "/a", "a/", "a//b", "a/../b", "./a", "a\\b", "a\x00b", "a/.restow-tmp-1", strings.Repeat("x", MaxKeyLength+1)} {
		if err := ValidateKey(key); !errors.Is(err, ErrInvalidKey) {
			t.Errorf("%q: want invalid, got %v", key, err)
		}
	}
}

func TestLockClassOf(t *testing.T) {
	cases := map[string]LockClass{
		"tenants/t/packs/ab/x":                  Backup,
		"tenants/t/manifests/m.json.zst":        Backup,
		"tenants/t/keys/1":                      Backup,
		"tenants/t/archive/2026/r":              Archive,
		"tenants/t/staging/x":                   Transient,
		"tenants/t/checkpoints/x":               Transient,
		"endpoints/e/data/00/abc":               Backup,
		"endpoints/e/config":                    Backup,
		"file-shares/f/snapshots/abc":           Backup,
		"pve-guests/g/keys/abc":                 Backup,
		"endpoints/e/locks/abc":                 Transient,
		"endpoints/e/index/abc":                 Transient,
		"probes/x":                              Transient,
		"tenants/t/manifests/not-a-manifest.js": Transient,
	}
	for key, want := range cases {
		if got := LockClassOf(key); got != want {
			t.Errorf("%s: got %v, want %v", key, got, want)
		}
	}
}

// claim: NODE-001, NODE-002
func TestBackupDataGetsTheMinimumLockAndCannotBeOverwrittenOrDeleted(t *testing.T) {
	c := &clock{now: time.Date(2027, 1, 1, 12, 0, 0, 0, time.UTC)}
	s := openStore(t, t.TempDir(), c)
	// The server sends no lock date: the node locks backup data for its minimum all the same.
	result, err := s.Put(pack, strings.NewReader("one"), time.Time{})
	if err != nil {
		t.Fatal(err)
	}
	want := c.now.Add(30 * 24 * time.Hour)
	if !result.LockedUntil.Equal(want) {
		t.Fatalf("locked until %v, want %v", result.LockedUntil, want)
	}
	// Different bytes: refused, the object stays.
	var locked *LockedError
	if _, err := s.Put(pack, strings.NewReader("two"), time.Time{}); !errors.As(err, &locked) || !locked.Until.Equal(want) {
		t.Fatalf("overwrite: %v", err)
	}
	if got := read(t, s, pack); got != "one" {
		t.Fatalf("object changed to %q", got)
	}
	// The same bytes again (a repeated upload after an interruption): fine, nothing written.
	if result, err := s.Put(pack, strings.NewReader("one"), time.Time{}); err != nil || !result.Unchanged {
		t.Fatalf("repeat: %+v %v", result, err)
	}
	if err := s.Delete(pack); !errors.As(err, &locked) {
		t.Fatalf("delete: %v", err)
	}
	// After the lock date: deletable and overwritable.
	c.now = want.Add(time.Second)
	if _, err := s.Put(pack, strings.NewReader("three"), time.Time{}); err != nil {
		t.Fatalf("overwrite after the lock: %v", err)
	}
	c.now = c.now.Add(31 * 24 * time.Hour)
	if err := s.Delete(pack); err != nil {
		t.Fatalf("delete after the lock: %v", err)
	}
	if _, err := s.Head(pack); !errors.Is(err, ErrNotFound) {
		t.Fatalf("still there: %v", err)
	}
}

// claim: NODE-002
func TestTheServersLockDateAppliesWhenLater(t *testing.T) {
	c := &clock{now: time.Date(2027, 1, 1, 0, 0, 0, 0, time.UTC)}
	s := openStore(t, t.TempDir(), c)
	later := c.now.Add(90 * 24 * time.Hour)
	if result, _ := s.Put(pack, strings.NewReader("x"), later); !result.LockedUntil.Equal(later) {
		t.Fatalf("got %v", result.LockedUntil)
	}
	// Archive records carry their own date; transient keys none unless asked.
	archive := "tenants/t1/archive/2027/r1"
	if result, _ := s.Put(archive, strings.NewReader("r"), time.Time{}); !result.LockedUntil.IsZero() {
		t.Fatalf("archive without a date got %v", result.LockedUntil)
	}
	staging := "tenants/t1/staging/s"
	if _, err := s.Put(staging, strings.NewReader("a"), time.Time{}); err != nil {
		t.Fatal(err)
	}
	if _, err := s.Put(staging, strings.NewReader("b"), time.Time{}); err != nil {
		t.Fatalf("transient overwrite: %v", err)
	}
	if err := s.Delete(staging); err != nil {
		t.Fatalf("transient delete: %v", err)
	}
}

// claim: NODE-001
func TestALockCanOnlyGrow(t *testing.T) {
	c := &clock{now: time.Date(2027, 1, 1, 0, 0, 0, 0, time.UTC)}
	s := openStore(t, t.TempDir(), c)
	if _, err := s.Put(pack, strings.NewReader("x"), time.Time{}); err != nil {
		t.Fatal(err)
	}
	first, _ := s.Retention(pack)
	if err := s.SetRetention(pack, first.LockedUntil.Add(-time.Hour)); !errors.Is(err, ErrShorten) {
		t.Fatalf("shorten: %v", err)
	}
	if err := s.SetRetention(pack, first.LockedUntil); err != nil {
		t.Fatalf("same date: %v", err)
	}
	later := first.LockedUntil.Add(10 * 24 * time.Hour)
	if err := s.SetRetention(pack, later); err != nil {
		t.Fatal(err)
	}
	if got, _ := s.Retention(pack); !got.LockedUntil.Equal(later) || got.Size != 1 {
		t.Fatalf("retention %+v", got)
	}
	if err := s.SetRetention("tenants/t1/packs/zz/none", later); !errors.Is(err, ErrNotFound) {
		t.Fatalf("missing: %v", err)
	}
}

// claim: NODE-004
func TestLocksSurviveARestartAndATornJournalLine(t *testing.T) {
	dir := t.TempDir()
	c := &clock{now: time.Date(2027, 1, 1, 0, 0, 0, 0, time.UTC)}
	s, _, err := Open(dir, Options{MinLock: 24 * time.Hour, Now: c.Now})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := s.Put(pack, strings.NewReader("x"), time.Time{}); err != nil {
		t.Fatal(err)
	}
	s.Close()
	// A power cut tore the last line; a half-written object was left behind.
	journal, _ := os.OpenFile(filepath.Join(dir, "locks.journal"), os.O_APPEND|os.O_WRONLY, 0)
	journal.WriteString("1999999999\ttenants/t1/packs/ab/abcdef\tdeadbeef")
	journal.Close()
	temp := filepath.Join(dir, "data", "tenants", "t1", "packs", "ab", tempPrefix+"123")
	os.WriteFile(temp, []byte("half"), 0o600)

	s2, skipped, err := Open(dir, Options{MinLock: 24 * time.Hour, Now: c.Now})
	if err != nil {
		t.Fatal(err)
	}
	defer s2.Close()
	if skipped != 1 {
		t.Fatalf("skipped %d lines", skipped)
	}
	if err := s2.Delete(pack); err == nil {
		t.Fatal("the lock was lost over the restart")
	}
	if _, err := os.Stat(temp); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("temporary file left: %v", err)
	}
	entries, _ := s2.List("")
	if len(entries) != 1 || entries[0].Key != pack {
		t.Fatalf("listing %+v", entries)
	}
}

func TestListingAPrefix(t *testing.T) {
	c := &clock{now: time.Date(2027, 1, 1, 0, 0, 0, 0, time.UTC)}
	s := openStore(t, t.TempDir(), c)
	for _, key := range []string{"a/b/c", "a/b.d", "a/bc/e", "b/x", "a/b/c2"} {
		if _, err := s.Put(key, bytes.NewReader([]byte(key)), time.Time{}); err != nil {
			t.Fatal(err)
		}
	}
	keys := func(prefix string) []string {
		entries, err := s.List(prefix)
		if err != nil {
			t.Fatal(err)
		}
		var out []string
		for _, entry := range entries {
			out = append(out, entry.Key)
		}
		return out
	}
	if got := strings.Join(keys("a/b"), ","); got != "a/b.d,a/b/c,a/b/c2,a/bc/e" {
		t.Fatalf("a/b: %s", got)
	}
	if got := strings.Join(keys("a/b/"), ","); got != "a/b/c,a/b/c2" {
		t.Fatalf("a/b/: %s", got)
	}
	if got := strings.Join(keys(""), ","); got != "a/b.d,a/b/c,a/b/c2,a/bc/e,b/x" {
		t.Fatalf("all: %s", got)
	}
	if got := keys("nothing/"); len(got) != 0 {
		t.Fatalf("missing prefix: %v", got)
	}
	if state, _ := s.RootState(); state != "present" {
		t.Fatalf("root %s", state)
	}
}
