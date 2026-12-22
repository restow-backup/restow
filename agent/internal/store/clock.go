package store

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"sync"
	"time"
)

// The node's own clock (docs/STORAGE-NODE.md, section 6). Whoever sets the clock forward lets
// locks run out, so the node trusts neither the server nor blindly its system clock:
//
//   - It keeps a time of its own that only runs forward, by the real time that passed (the
//     monotonic clock), and follows the system clock forward by at most an hour a day.
//   - A larger jump forward (an empty clock battery, a wrong time after a swap) is pending until it
//     is confirmed at the node (`restow-store clock confirm`). Until then every lock holds, and
//     nothing is deleted early.
//   - A system clock that goes back changes nothing: the trusted time keeps running.
//   - Across a restart the time cannot be measured; up to RestartTrust forward is taken as it
//     is (a reboot, a short outage), more is pending like a jump.
//
// The trusted time is saved to <root>/clock.json about once a minute.

const (
	clockFile        = "clock.json"
	clockConfirmFile = "clock.confirm"
	// catchUpPerDay is how far the trusted time may follow the system clock ahead of the real
	// passage of time, per day of it.
	catchUpPerDay = time.Hour
	// PendingTolerance: a difference below it is not reported as pending.
	PendingTolerance = 5 * time.Minute
	saveEvery        = time.Minute
)

// DefaultRestartTrust is how much forward time a restart takes without confirmation.
const DefaultRestartTrust = 72 * time.Hour

// TrustedClock is the node's clock; see the comment above.
type TrustedClock struct {
	mu      sync.Mutex
	root    string
	wall    func() time.Time
	elapsed func() time.Duration // monotonic, since an arbitrary start

	trusted     time.Time
	lastElapsed time.Duration
	lastSaved   time.Duration
	saveErr     error
}

type clockState struct {
	Trusted time.Time `json:"trusted"`
	Saved   time.Time `json:"saved"`
}

// ClockReading is what the node says about its clock (state and status page).
type ClockReading struct {
	Trusted time.Time
	System  time.Time
	// Pending is how far the system clock is ahead of the trusted time beyond the tolerance; a
	// jump that waits for confirmation, or a gap still being caught up.
	Pending time.Duration
	// Behind is how far the system clock is behind the trusted time.
	Behind time.Duration
}

// OpenClock loads the saved trusted time. wall and elapsed are time.Now and a monotonic source
// when nil.
func OpenClock(root string, restartTrust time.Duration, wall func() time.Time, elapsed func() time.Duration) (*TrustedClock, error) {
	if wall == nil {
		wall = time.Now
	}
	if elapsed == nil {
		start := time.Now()
		elapsed = func() time.Duration { return time.Since(start) }
	}
	c := &TrustedClock{root: root, wall: wall, elapsed: elapsed}
	now := wall().Round(0).UTC()
	c.trusted = now
	raw, err := os.ReadFile(filepath.Join(root, clockFile))
	switch {
	case errors.Is(err, os.ErrNotExist):
		// First start: the system clock is all there is.
	case err != nil:
		return nil, err
	default:
		var saved clockState
		if err := json.Unmarshal(raw, &saved); err != nil {
			return nil, err
		}
		saved.Trusted = saved.Trusted.UTC()
		switch {
		case now.Before(saved.Trusted):
			c.trusted = saved.Trusted
		case now.Sub(saved.Trusted) > restartTrust:
			c.trusted = saved.Trusted.Add(restartTrust)
		}
	}
	c.lastElapsed = elapsed()
	c.lastSaved = c.lastElapsed
	c.saveErr = c.save()
	return c, nil
}

// Now is the trusted time.
func (c *TrustedClock) Now() time.Time {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.advance()
	return c.trusted
}

// Read reports the clock.
func (c *TrustedClock) Read() ClockReading {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.advance()
	system := c.wall().Round(0).UTC()
	reading := ClockReading{Trusted: c.trusted, System: system}
	if diff := system.Sub(c.trusted); diff > PendingTolerance {
		reading.Pending = diff
	} else if diff < -PendingTolerance {
		reading.Behind = -diff
	}
	return reading
}

// SaveError is the last error saving the trusted time, if any.
func (c *TrustedClock) SaveError() error {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.saveErr
}

// Confirm takes the system clock as the trusted time (`restow-store clock confirm`, or the file it
// leaves for a running service).
func (c *TrustedClock) Confirm() {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.advance()
	if system := c.wall().Round(0).UTC(); system.After(c.trusted) {
		c.trusted = system
	}
	c.saveErr = c.save()
}

func (c *TrustedClock) advance() {
	elapsed := c.elapsed()
	passed := elapsed - c.lastElapsed
	if passed < 0 {
		passed = 0
	}
	c.lastElapsed = elapsed
	c.trusted = c.trusted.Add(passed)
	if ahead := c.wall().Round(0).UTC().Sub(c.trusted); ahead > 0 {
		// passed × (catchUpPerDay / day), divided first: the product overflows a Duration.
		step := passed / (24 * time.Hour / catchUpPerDay)
		if step > ahead {
			step = ahead
		}
		c.trusted = c.trusted.Add(step)
	}
	if elapsed-c.lastSaved >= saveEvery {
		c.lastSaved = elapsed
		if c.confirmRequested() {
			if system := c.wall().Round(0).UTC(); system.After(c.trusted) {
				c.trusted = system
			}
		}
		c.saveErr = c.save()
	}
}

// confirmRequested consumes the file `restow-store clock confirm` leaves for a running service.
func (c *TrustedClock) confirmRequested() bool {
	path := filepath.Join(c.root, clockConfirmFile)
	if _, err := os.Stat(path); err != nil {
		return false
	}
	return os.Remove(path) == nil
}

func (c *TrustedClock) save() error {
	raw, err := json.Marshal(clockState{Trusted: c.trusted, Saved: c.wall().Round(0).UTC()})
	if err != nil {
		return err
	}
	path := filepath.Join(c.root, clockFile)
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, raw, 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, path)
}

// RequestClockConfirmation leaves the confirmation for a running service (it applies it within a
// minute) and confirms the saved time for the next start.
func RequestClockConfirmation(root string) error {
	return os.WriteFile(filepath.Join(root, clockConfirmFile), []byte(time.Now().UTC().Format(time.RFC3339)+"\n"), 0o600)
}

// SavedClockPending reads the saved trusted time (for the console, a process of its own): how far
// the system clock is ahead of it, beyond the tolerance; 0 when nothing waits.
func SavedClockPending(root string, now time.Time) time.Duration {
	raw, err := os.ReadFile(filepath.Join(root, clockFile))
	if err != nil {
		return 0
	}
	var saved clockState
	if json.Unmarshal(raw, &saved) != nil {
		return 0
	}
	// The saved time is at most a minute old while the service runs.
	ahead := now.Sub(saved.Trusted.Add(now.Sub(saved.Saved)))
	if ahead > PendingTolerance {
		return ahead
	}
	return 0
}
