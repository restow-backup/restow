package pool

import (
	"context"
	"time"

	"github.com/restow-backup/restow/agent/internal/cmdrun"
)

// State is the pool's state in one word, for the console, the status and Restow.
type State string

const (
	// StateOK: every disk present, no errors, everything mirrored.
	StateOK State = "ok"
	// StateDegraded: a disk is missing; the pool runs on the mirror alone.
	StateDegraded State = "degraded"
	// StateUnmirrored: every disk is back, but some data is stored without a mirror (written
	// while degraded); a balance converts it.
	StateUnmirrored State = "unmirrored"
	// StateErrors: every disk present, but the error counters of a disk are not zero.
	StateErrors State = "errors"
	// StateMissing: there is no pool (the appliance is not set up yet).
	StateMissing State = "missing"
)

// Health is the pool as the node reports it (docs/STORAGE-NODE.md 11, "Verbund").
type Health struct {
	State     State               `json:"state"`
	Label     string              `json:"label"`
	UUID      string              `json:"uuid"`
	Devices   []Device            `json:"devices"`
	Profiles  map[string][]string `json:"profiles"`
	SizeBytes int64               `json:"sizeBytes"`
	UsedBytes int64               `json:"usedBytes"`
	FreeBytes int64               `json:"freeBytes"`
	Scrub     *Scrub              `json:"scrub,omitempty"`
	CheckedAt time.Time           `json:"checkedAt"`
	// Error says why the pool could not be read (with StateMissing).
	Error string `json:"error,omitempty"`
}

// Read reads the pool's health from the tools.
func (p Pool) Read(ctx context.Context, r cmdrun.Runner, now time.Time) Health {
	h := Health{CheckedAt: now.UTC(), Profiles: map[string][]string{}}
	out, err := r.Run(ctx, "btrfs", "filesystem", "show", "--raw", p.Mount)
	if err != nil {
		h.State, h.Error = StateMissing, err.Error()
		return h
	}
	show, err := ParseShow(string(out))
	if err != nil {
		h.State, h.Error = StateMissing, err.Error()
		return h
	}
	h.Label, h.UUID, h.Devices = show.Label, show.UUID, show.Devices
	if out, err := r.Run(ctx, "btrfs", "--format", "json", "device", "stats", p.Mount); err == nil {
		if stats, err := ParseStats(out); err == nil {
			for i := range h.Devices {
				h.Devices[i].Errors = stats[h.Devices[i].DevID]
			}
		}
	}
	if out, err := r.Run(ctx, "btrfs", "filesystem", "usage", "-b", p.Mount); err == nil {
		usage := ParseUsage(string(out))
		h.Profiles = usage.Profiles
		h.SizeBytes, h.UsedBytes, h.FreeBytes = usage.DeviceSize, usage.Used, usage.FreeEstimated
		h.State = stateOf(h.Devices, usage)
	} else {
		h.State = stateOf(h.Devices, Usage{})
	}
	if out, err := r.Run(ctx, "btrfs", "scrub", "status", "-R", p.Mount); err == nil {
		if scrub, ok := ParseScrub(string(out), time.Local); ok {
			h.Scrub = &scrub
		}
	}
	return h
}

func stateOf(devices []Device, usage Usage) State {
	for _, d := range devices {
		if d.Missing {
			return StateDegraded
		}
	}
	if usage.DeviceMissing > 0 {
		return StateDegraded
	}
	if usage.Unmirrored() {
		return StateUnmirrored
	}
	for _, d := range devices {
		if d.Errors.Total() > 0 {
			return StateErrors
		}
	}
	return StateOK
}

// MissingDevID is the devid of the first missing disk, 0 when none is missing (the console offers
// it for a replacement).
func (h Health) MissingDevID() int {
	for _, d := range h.Devices {
		if d.Missing {
			return d.DevID
		}
	}
	return 0
}
