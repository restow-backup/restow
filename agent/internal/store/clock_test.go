package store

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// fakeTime drives a TrustedClock: the system clock and the real passage of time separately.
type fakeTime struct {
	wall    time.Time
	elapsed time.Duration
}

func (f *fakeTime) Wall() time.Time        { return f.wall }
func (f *fakeTime) Elapsed() time.Duration { return f.elapsed }
func (f *fakeTime) pass(d time.Duration)   { f.wall = f.wall.Add(d); f.elapsed += d }
func (f *fakeTime) jump(d time.Duration)   { f.wall = f.wall.Add(d) }
func (f *fakeTime) open(t *testing.T, root string) *TrustedClock {
	t.Helper()
	c, err := OpenClock(root, DefaultRestartTrust, f.Wall, f.Elapsed)
	if err != nil {
		t.Fatal(err)
	}
	return c
}

var start = time.Date(2026, 12, 22, 10, 0, 0, 0, time.UTC)

func TestTheClockFollowsRealTime(t *testing.T) {
	f := &fakeTime{wall: start}
	c := f.open(t, t.TempDir())
	f.pass(3 * time.Hour)
	if got := c.Now(); !got.Equal(start.Add(3 * time.Hour)) {
		t.Fatalf("now: %v", got)
	}
}

// claim: NODE-003
func TestAJumpForwardIsCaughtUpAnHourADayOrConfirmed(t *testing.T) {
	root := t.TempDir()
	f := &fakeTime{wall: start}
	c := f.open(t, root)
	f.jump(30 * 24 * time.Hour) // someone sets the clock a month ahead
	if got := c.Now(); !got.Equal(start) {
		t.Fatalf("a jump must not move the trusted time: %v", got)
	}
	if r := c.Read(); r.Pending < 29*24*time.Hour {
		t.Fatalf("the jump must be reported as pending: %+v", r)
	}
	f.pass(24 * time.Hour)
	want := start.Add(24*time.Hour + time.Hour)
	if got := c.Now(); !got.Equal(want) {
		t.Fatalf("after a day: %v, want %v", got, want)
	}
	c.Confirm()
	if r := c.Read(); r.Pending != 0 || !r.Trusted.Equal(f.wall) {
		t.Fatalf("confirmed: %+v", r)
	}
}

// claim: NODE-003
func TestAClockThatGoesBackChangesNothing(t *testing.T) {
	f := &fakeTime{wall: start}
	c := f.open(t, t.TempDir())
	f.jump(-48 * time.Hour)
	f.pass(time.Hour)
	if got := c.Now(); !got.Equal(start.Add(time.Hour)) {
		t.Fatalf("now: %v", got)
	}
	if r := c.Read(); r.Behind < 47*time.Hour {
		t.Fatalf("behind: %+v", r)
	}
}

func TestARestartTakesAShortGapButNotAMonth(t *testing.T) {
	root := t.TempDir()
	f := &fakeTime{wall: start}
	f.open(t, root)

	// A day later the node starts again: taken as it is.
	f.wall = start.Add(24 * time.Hour)
	f.elapsed = 0
	if got := f.open(t, root).Now(); !got.Equal(start.Add(24 * time.Hour)) {
		t.Fatalf("after a day off: %v", got)
	}

	// A system clock a year ahead at the next start: only the restart allowance is taken.
	f.wall = start.Add(365 * 24 * time.Hour)
	c := f.open(t, root)
	if got := c.Now(); !got.Equal(start.Add(24*time.Hour + DefaultRestartTrust)) {
		t.Fatalf("after a jump across a restart: %v", got)
	}
	if c.Read().Pending == 0 {
		t.Fatal("the rest must be pending")
	}

	// And a system clock behind the saved time never takes the time back.
	f.wall = start
	if got := f.open(t, root).Now(); got.Before(start.Add(24*time.Hour + DefaultRestartTrust)) {
		t.Fatalf("went back: %v", got)
	}
}

func TestARunningServiceTakesTheConfirmationFromTheFile(t *testing.T) {
	root := t.TempDir()
	f := &fakeTime{wall: start}
	c := f.open(t, root)
	f.jump(10 * 24 * time.Hour)
	if err := RequestClockConfirmation(root); err != nil {
		t.Fatal(err)
	}
	f.pass(2 * time.Minute)
	if r := c.Read(); r.Pending != 0 {
		t.Fatalf("the confirmation was not applied: %+v", r)
	}
}

// claim: NODE-003
func TestLocksHoldWhileAJumpIsPending(t *testing.T) {
	root := t.TempDir()
	f := &fakeTime{wall: start}
	c := f.open(t, root)
	s, _, err := Open(root, Options{MinLock: 30 * 24 * time.Hour, Now: c.Now})
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	if _, err := s.Put("tenants/t1/packs/aa/p1", strings.NewReader("data"), time.Time{}); err != nil {
		t.Fatal(err)
	}
	f.jump(60 * 24 * time.Hour)
	if err := s.Delete("tenants/t1/packs/aa/p1"); err == nil {
		t.Fatal("a clock set forward must not let a lock run out")
	}
}

func TestTheConsoleReadsAPendingJumpFromTheSavedState(t *testing.T) {
	root := t.TempDir()
	trusted := time.Date(2026, 12, 1, 12, 0, 0, 0, time.UTC)
	raw, _ := json.Marshal(clockState{Trusted: trusted, Saved: trusted.Add(3 * time.Hour)})
	if err := os.WriteFile(filepath.Join(root, clockFile), raw, 0o600); err != nil {
		t.Fatal(err)
	}
	if got := SavedClockPending(root, trusted.Add(3*time.Hour+30*time.Second)); got < 3*time.Hour-time.Second || got > 3*time.Hour+time.Second {
		t.Fatalf("pending %v", got)
	}
	raw, _ = json.Marshal(clockState{Trusted: trusted, Saved: trusted.Add(time.Minute)})
	_ = os.WriteFile(filepath.Join(root, clockFile), raw, 0o600)
	if got := SavedClockPending(root, trusted.Add(2*time.Minute)); got != 0 {
		t.Fatalf("pending %v", got)
	}
	if SavedClockPending(t.TempDir(), trusted) != 0 {
		t.Fatal("pending without a state")
	}
}
