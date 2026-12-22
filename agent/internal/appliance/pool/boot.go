package pool

import (
	"context"
	"strings"
	"time"

	"github.com/restow-backup/restow/agent/internal/cmdrun"
)

// BootMount is what MountAtBoot did.
type BootMount string

const (
	BootMounted         BootMount = "mounted"
	BootMountedDegraded BootMount = "mounted degraded"
	BootAlreadyMounted  BootMount = "already mounted"
	BootNoPool          BootMount = "no pool"
)

// MountOptions are the pool's mount options; "degraded" is added only when a disk is missing.
const MountOptions = "noatime,nodev,nosuid,noexec"

// BootWait is how long MountAtBoot waits for every disk of the pool before it mounts without
// the missing ones: a disk that is only slow must not turn the pool degraded (writes would then
// land on one disk only).
const BootWait = 90 * time.Second

// BootWaitNone is how long it waits when no disk of a pool is there at all: a new node has no
// pool, and its start should not wait the full time for one.
const BootWaitNone = 20 * time.Second

// MountAtBoot mounts the pool at start. udev holds a btrfs device back until all of its disks
// are there, so a mount by label never comes up with a disk missing; this waits for every
// disk up to wait, then mounts with the ones present and "degraded", so a node with a broken
// disk still runs, reports it and can have it replaced at the console.
func (p Pool) MountAtBoot(ctx context.Context, r cmdrun.Runner, mountinfo func() (string, error), wait time.Duration, sleep func(time.Duration)) (BootMount, error) {
	if info, err := mountinfo(); err == nil && IsMounted(info, p.Mount) {
		return BootAlreadyMounted, nil
	}
	var waited time.Duration
	for {
		_, _ = r.Run(ctx, "btrfs", "device", "scan")
		present, missing := []string{}, 0
		if out, err := r.Run(ctx, "btrfs", "filesystem", "show", "--raw", Label); err == nil {
			if show, err := ParseShow(string(out)); err == nil {
				for _, d := range show.Devices {
					if d.Missing || d.Path == "" {
						missing++
					} else {
						present = append(present, d.Path)
					}
				}
				missing += show.Total - len(show.Devices)
			}
		}
		if len(present) > 0 && missing == 0 {
			_, err := r.Run(ctx, "mount", "-t", "btrfs", "-o", MountOptions, present[0], p.Mount)
			if err != nil {
				return "", err
			}
			return BootMounted, nil
		}
		if len(present) == 0 && waited >= min(wait, BootWaitNone) {
			return BootNoPool, nil
		}
		if waited >= wait {
			_, err := r.Run(ctx, "mount", "-t", "btrfs", "-o", MountOptions+",degraded", present[0], p.Mount)
			if err != nil {
				return "", err
			}
			return BootMountedDegraded, nil
		}
		step := 5 * time.Second
		sleep(step)
		waited += step
	}
}

// IsMounted says whether /proc/self/mountinfo lists a mount at path.
func IsMounted(mountinfo, path string) bool {
	for line := range strings.SplitSeq(mountinfo, "\n") {
		fields := strings.Fields(line)
		if len(fields) > 4 && fields[4] == path {
			return true
		}
	}
	return false
}
