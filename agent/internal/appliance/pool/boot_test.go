package pool

import (
	"context"
	"errors"
	"strings"
	"testing"
	"time"
)

// bootRunner answers btrfs filesystem show from a list (one answer per call, the last repeats)
// and records the mount.
type bootRunner struct {
	shows  []string
	calls  int
	mounts []string
}

func (b *bootRunner) Run(_ context.Context, name string, args ...string) ([]byte, error) {
	switch {
	case name == "btrfs" && len(args) > 1 && args[1] == "show":
		i := min(b.calls, len(b.shows)-1)
		b.calls++
		if b.shows[i] == "" {
			return nil, errors.New("no file system")
		}
		return []byte(b.shows[i]), nil
	case name == "mount":
		b.mounts = append(b.mounts, strings.Join(args, " "))
	}
	return nil, nil
}

const showBoth = "Label: 'restow-data'  uuid: 3aa7\n\tTotal devices 2 FS bytes used 1\n\tdevid 1 size 10 used 1 path /dev/vdb\n\tdevid 2 size 10 used 1 path /dev/vdc\n"
const showOne = "Label: 'restow-data'  uuid: 3aa7\n\tTotal devices 2 FS bytes used 1\n\tdevid 1 size 10 used 1 path /dev/vdb\n\t*** Some devices missing\n"

func TestThePoolMountsAtBoot(t *testing.T) {
	none := func() (string, error) { return "", nil }
	var slept time.Duration
	sleep := func(d time.Duration) { slept += d }
	p := Pool{Mount: "/srv/restow"}

	// A slow second disk: it comes after two rounds, and the pool mounts whole.
	r := &bootRunner{shows: []string{showOne, showOne, showBoth}}
	got, err := p.MountAtBoot(context.Background(), r, none, BootWait, sleep)
	if err != nil || got != BootMounted || len(r.mounts) != 1 || strings.Contains(r.mounts[0], "degraded") {
		t.Fatalf("slow disk: %v %v %v", got, err, r.mounts)
	}

	// A broken disk: after the wait, degraded.
	slept = 0
	r = &bootRunner{shows: []string{showOne}}
	got, err = p.MountAtBoot(context.Background(), r, none, BootWait, sleep)
	if err != nil || got != BootMountedDegraded || slept != BootWait || !strings.Contains(r.mounts[0], "noatime,nodev,nosuid,noexec,degraded /dev/vdb /srv/restow") {
		t.Fatalf("broken disk: %v %v %v %v", got, err, r.mounts, slept)
	}

	// No pool yet: nothing is mounted, after the shorter wait.
	slept = 0
	r = &bootRunner{shows: []string{""}}
	if got, _ := p.MountAtBoot(context.Background(), r, none, BootWait, sleep); got != BootNoPool || len(r.mounts) != 0 || slept != BootWaitNone {
		t.Fatalf("no pool: %v %v %v", got, r.mounts, slept)
	}

	// Mounted already (the console made it just now).
	mounted := func() (string, error) {
		return "36 25 0:31 / /srv/restow rw,noatime - btrfs /dev/vdb rw\n", nil
	}
	r = &bootRunner{shows: []string{showBoth}}
	if got, _ := p.MountAtBoot(context.Background(), r, mounted, BootWait, sleep); got != BootAlreadyMounted || len(r.mounts) != 0 {
		t.Fatalf("mounted: %v %v", got, r.mounts)
	}
}
