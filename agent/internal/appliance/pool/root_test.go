//go:build linux && agentroot

package pool

// The data pool on real disks made of loop devices (CI job agent-root, root and
// RESTOW_AGENT_ROOT=1 only, as in internal/baremetal): a RAID1 is made, a disk goes missing,
// data is written while degraded (btrfs stores it unmirrored then), the disk is replaced and the
// rest converted back to RAID1, a scrub runs, a snapshot is taken and pruned.

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/restow-backup/restow/agent/internal/cmdrun"
)

func run(t *testing.T, name string, args ...string) string {
	t.Helper()
	out, err := exec.Command(name, args...).CombinedOutput()
	if err != nil {
		t.Fatalf("%s %v: %v\n%s", name, args, err, out)
	}
	return strings.TrimSpace(string(out))
}

func loopDisk(t *testing.T, dir, name string) Disk {
	t.Helper()
	img := filepath.Join(dir, name+".img")
	if err := os.WriteFile(img, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Truncate(img, 512<<20); err != nil {
		t.Fatal(err)
	}
	dev := run(t, "losetup", "--find", "--show", img)
	t.Cleanup(func() { _ = exec.Command("losetup", "-d", dev).Run() })
	return Disk{Path: dev, Size: 512 << 20, Model: "loop", Serial: name}
}

func TestThePoolOnLoopDevices(t *testing.T) {
	if os.Geteuid() != 0 || os.Getenv("RESTOW_AGENT_ROOT") != "1" {
		t.Skip("root and RESTOW_AGENT_ROOT=1 only: the test changes the machine's storage")
	}
	ctx := context.Background()
	dir := t.TempDir()
	p := Pool{Mount: filepath.Join(dir, "pool")}
	r := cmdrun.ExecRunner{Timeout: 5 * time.Minute}
	a, b, c := loopDisk(t, dir, "a"), loopDisk(t, dir, "b"), loopDisk(t, dir, "c")
	t.Cleanup(func() { _ = exec.Command("umount", p.Mount).Run() })

	plan, err := p.PlanCreate([]Disk{a, b})
	if err != nil {
		t.Fatal(err)
	}
	if err := Exec(ctx, r, plan, 5*time.Minute); err != nil {
		t.Fatal(err)
	}
	if h := p.Read(ctx, r, time.Now()); h.State != StateOK || len(h.Devices) != 2 || h.Profiles["Data"][0] != "RAID1" {
		t.Fatalf("new pool: %+v", h)
	}
	data := filepath.Join(p.Mount, DataSubvolume)
	if err := os.WriteFile(filepath.Join(data, "pack"), make([]byte, 8<<20), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := Exec(ctx, r, p.PlanSnapshot(time.Now().Add(-72*time.Hour)), time.Minute); err != nil {
		t.Fatal(err)
	}

	// Disk b goes missing; the pool comes up degraded and takes new data unmirrored.
	run(t, "umount", p.Mount)
	run(t, "losetup", "-d", b.Path)
	run(t, "mount", "-o", "degraded", a.Path, p.Mount)
	if err := os.WriteFile(filepath.Join(data, "written-while-degraded"), make([]byte, 4<<20), 0o600); err != nil {
		t.Fatal(err)
	}
	run(t, "sync")
	degraded := p.Read(ctx, r, time.Now())
	if degraded.State != StateDegraded || degraded.MissingDevID() == 0 {
		t.Fatalf("degraded: %+v", degraded)
	}

	// Replace it with disk c: rebuilt, and what was written unmirrored is converted.
	replace, err := p.PlanReplace(degraded.MissingDevID(), c, 2)
	if err != nil {
		t.Fatal(err)
	}
	if err := Exec(ctx, r, replace, 5*time.Minute); err != nil {
		t.Fatal(err)
	}
	if h := p.Read(ctx, r, time.Now()); h.State != StateOK {
		t.Fatalf("after the replacement: %s %+v", h.State, h.Profiles)
	}

	if err := Exec(ctx, r, p.PlanScrub(), 5*time.Minute); err != nil {
		t.Fatal(err)
	}
	if h := p.Read(ctx, r, time.Now()); h.Scrub == nil || h.Scrub.Status != "finished" || h.Scrub.Uncorrectable != 0 {
		t.Fatalf("scrub: %+v", h.Scrub)
	}

	// The old snapshot is read-only and pruned past its keep.
	entries, _ := os.ReadDir(filepath.Join(p.Mount, SnapshotDir))
	names := []string{}
	for _, e := range entries {
		names = append(names, e.Name())
	}
	if len(names) != 1 {
		t.Fatalf("snapshots: %v", names)
	}
	if err := os.WriteFile(filepath.Join(p.Mount, SnapshotDir, names[0], "x"), []byte("x"), 0o600); err == nil {
		t.Fatal("a snapshot must be read-only")
	}
	remove := SnapshotsToRemove(names, time.Now(), time.Hour, 24*time.Hour)
	if err := Exec(ctx, r, p.PlanRemoveSnapshots(remove), time.Minute); err != nil {
		t.Fatal(err)
	}
	if entries, _ := os.ReadDir(filepath.Join(p.Mount, SnapshotDir)); len(entries) != 0 {
		t.Fatalf("pruned: %v", entries)
	}
}
