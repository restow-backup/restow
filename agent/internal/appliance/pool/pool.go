// Package pool manages the disks of the storage node appliance (docs/STORAGE-NODE.md, section 7):
// one btrfs file system over all data disks, RAID1 for data and metadata, RAID10 from four disks
// on. Checksums find silent errors on read and the monthly scrub repairs them from the mirror;
// hourly read-only snapshots of the data are a second line behind the service's own locks.
//
// Every change is a planned list of commands (Plan*) that the console shows before it runs, and
// that the tests check without touching a disk; Exec runs a plan. The state is read from the
// tools' own output (parse.go), never guessed. RAID5/6 of btrfs is never used, ZFS is not shipped.
//
// The layout below the mount point (MountPoint, by default /srv/restow):
//
//	data/              the subvolume restow-store keeps its root in (DataDir)
//	.snapshots/<time>/ read-only snapshots of data/, made and removed only by the node
package pool

import (
	"context"
	"errors"
	"fmt"
	"path"
	"sort"
	"strings"
	"time"

	"github.com/restow-backup/restow/agent/internal/cmdrun"
)

// Label is the file system label of the data pool.
const Label = "restow-data"

// MountPoint is where the appliance mounts the pool.
const MountPoint = "/srv/restow"

// Pool is the data pool at its mount point (MountPoint on the appliance; a temporary folder in
// the tests on loop devices).
type Pool struct {
	Mount string
	// Owner is the user that gets the data subvolume after it is made (restow-store runs as
	// it, without root); empty leaves it to root.
	Owner string
}

// StoreUser is the user restow-store runs as on the appliance.
const StoreUser = "restow-store"

// Default is the appliance's pool.
var Default = Pool{Mount: MountPoint, Owner: StoreUser}

// DataSubvolume and SnapshotDir are the layout below the mount point.
const (
	DataSubvolume = "data"
	SnapshotDir   = ".snapshots"
)

// Profile is a btrfs block group profile.
type Profile string

const (
	RAID1  Profile = "raid1"
	RAID10 Profile = "raid10"
)

// ProfileFor is the profile for n data disks: RAID1 for two and three, RAID10 from four.
func ProfileFor(n int) (Profile, error) {
	switch {
	case n < 2:
		return "", errors.New("the data pool needs at least two disks: one disk has no mirror to repair from")
	case n < 4:
		return RAID1, nil
	default:
		return RAID10, nil
	}
}

// Command is one step of a plan.
type Command struct {
	Name string
	Args []string
	// Why says in a few words what the step does (the console shows it).
	Why string
}

func (c Command) String() string {
	return strings.TrimSpace(c.Name + " " + strings.Join(c.Args, " "))
}

// Plan is the steps of one change.
type Plan []Command

// Exec runs a plan step by step; a step that fails ends it. State-changing commands run without
// being killed on cancellation (cmdrun.RunNoKill): a half-done mkfs or replace is worse.
func Exec(ctx context.Context, r cmdrun.Runner, plan Plan, timeout time.Duration) error {
	for _, step := range plan {
		if _, err := cmdrun.RunNoKill(ctx, r, timeout, step.Name, step.Args...); err != nil {
			return fmt.Errorf("%s: %w", step, err)
		}
	}
	return nil
}

// Disk is a block device the appliance can use.
type Disk struct {
	Path   string `json:"path"`
	Size   int64  `json:"size"`
	Model  string `json:"model,omitempty"`
	Serial string `json:"serial,omitempty"`
	WWN    string `json:"wwn,omitempty"`
	// Rotational is a spinning disk.
	Rotational bool   `json:"rotational"`
	Transport  string `json:"transport,omitempty"`
	// InUse names what holds it (a mount, a file system, partitions); empty when it is free.
	InUse string `json:"inUse,omitempty"`
}

// Identity is how the console names a disk unmistakably: model and serial, or its WWN.
func (d Disk) Identity() string {
	parts := []string{}
	if d.Model != "" {
		parts = append(parts, d.Model)
	}
	if d.Serial != "" {
		parts = append(parts, "S/N "+d.Serial)
	} else if d.WWN != "" {
		parts = append(parts, d.WWN)
	}
	if len(parts) == 0 {
		return d.Path
	}
	return strings.Join(parts, ", ")
}

// PlanCreate makes the pool over the given disks, which the console had confirmed as to be
// erased. Every disk is wiped first, so no old signature confuses the next start.
func (p Pool) PlanCreate(disks []Disk) (Plan, error) {
	profile, err := ProfileFor(len(disks))
	if err != nil {
		return nil, err
	}
	paths := make([]string, 0, len(disks))
	seen := map[string]bool{}
	for _, d := range disks {
		if d.InUse != "" {
			return nil, fmt.Errorf("%s (%s) is in use: %s", d.Path, d.Identity(), d.InUse)
		}
		if seen[d.Path] {
			return nil, fmt.Errorf("%s is named twice", d.Path)
		}
		seen[d.Path] = true
		paths = append(paths, d.Path)
	}
	plan := Plan{}
	for _, path := range paths {
		plan = append(plan, Command{Name: "wipefs", Args: []string{"--all", path}, Why: "erase old signatures on " + path})
	}
	plan = append(plan,
		Command{
			Name: "mkfs.btrfs",
			Args: append([]string{"--force", "--label", Label, "--data", string(profile), "--metadata", string(profile)}, paths...),
			Why:  fmt.Sprintf("one file system over %d disks, %s for data and metadata", len(paths), strings.ToUpper(string(profile))),
		},
		Command{Name: "mkdir", Args: []string{"-p", p.Mount}, Why: "the mount point"},
		Command{Name: "mount", Args: []string{"-o", "noatime", paths[0], p.Mount}, Why: "mount the pool"},
		Command{Name: "btrfs", Args: []string{"subvolume", "create", path.Join(p.Mount, DataSubvolume)}, Why: "the data area of restow-store"},
		Command{Name: "mkdir", Args: []string{"-p", path.Join(p.Mount, SnapshotDir)}, Why: "the folder of the snapshots"},
	)
	if p.Owner != "" {
		plan = append(plan, Command{Name: "chown", Args: []string{p.Owner + ":" + p.Owner, path.Join(p.Mount, DataSubvolume)}, Why: "the data area belongs to " + p.Owner})
	}
	// btrfs writes its changes every 30 seconds; a power cut right after this must not lose
	// the data area.
	plan = append(plan, Command{Name: "btrfs", Args: []string{"filesystem", "sync", p.Mount}, Why: "write it all to the disks"})
	return plan, nil
}

// PlanAdd adds a disk to a mounted pool and spreads the data over it; at four disks the pool
// becomes RAID10.
func (p Pool) PlanAdd(current int, disk Disk) (Plan, error) {
	if disk.InUse != "" {
		return nil, fmt.Errorf("%s (%s) is in use: %s", disk.Path, disk.Identity(), disk.InUse)
	}
	profile, err := ProfileFor(current + 1)
	if err != nil {
		return nil, err
	}
	return Plan{
		{Name: "wipefs", Args: []string{"--all", disk.Path}, Why: "erase old signatures on " + disk.Path},
		{Name: "btrfs", Args: []string{"device", "add", "--force", disk.Path, p.Mount}, Why: "add the disk to the pool"},
		p.convertStep(profile, false),
	}, nil
}

// convertStep spreads every block group to the profile; soft skips those already in it, so it
// only converts what is left over (the "single" chunks written while degraded).
func (p Pool) convertStep(profile Profile, soft bool) Command {
	data, meta := "-dconvert="+string(profile), "-mconvert="+string(profile)
	if soft {
		data += ",soft"
		meta += ",soft"
	}
	return Command{
		Name: "btrfs",
		Args: []string{"balance", "start", "--full-balance", data, meta, p.Mount},
		Why:  "spread the data as " + strings.ToUpper(string(profile)),
	}
}

// PlanReplace puts a new disk in the place of a failed or missing one (by its devid), then
// converts what was written unmirrored while the pool ran degraded.
func (p Pool) PlanReplace(devid int, disk Disk, disks int) (Plan, error) {
	if disk.InUse != "" {
		return nil, fmt.Errorf("%s (%s) is in use: %s", disk.Path, disk.Identity(), disk.InUse)
	}
	profile, err := ProfileFor(disks)
	if err != nil {
		return nil, err
	}
	return Plan{
		{Name: "wipefs", Args: []string{"--all", disk.Path}, Why: "erase old signatures on " + disk.Path},
		{Name: "btrfs", Args: []string{"replace", "start", "-B", "-f", fmt.Sprint(devid), disk.Path, p.Mount}, Why: fmt.Sprintf("rebuild disk %d onto %s", devid, disk.Path)},
		p.convertStep(profile, true),
	}, nil
}

// PlanScrub reads every block and repairs what does not match its checksum from the mirror.
func (p Pool) PlanScrub() Plan {
	return Plan{{Name: "btrfs", Args: []string{"scrub", "start", "-B", p.Mount}, Why: "read and check every block, repair from the mirror"}}
}

// SnapshotName is the folder name of a snapshot taken at t.
func SnapshotName(t time.Time) string {
	return t.UTC().Format("20060102T150405Z")
}

// PlanSnapshot takes a read-only snapshot of the data area.
func (p Pool) PlanSnapshot(t time.Time) Plan {
	return Plan{{
		Name: "btrfs",
		Args: []string{"subvolume", "snapshot", "-r", path.Join(p.Mount, DataSubvolume), path.Join(p.Mount, SnapshotDir, SnapshotName(t))},
		Why:  "read-only snapshot of the data",
	}}
}

// SnapshotsToRemove picks the snapshots past their keep: hourly ones for HourlyKeep, then one a
// day for DailyKeep. Names that are not snapshot times are never touched.
func SnapshotsToRemove(names []string, now time.Time, hourlyKeep, dailyKeep time.Duration) []string {
	type snap struct {
		name string
		at   time.Time
	}
	var snaps []snap
	for _, name := range names {
		at, err := time.Parse("20060102T150405Z", name)
		if err != nil {
			continue
		}
		snaps = append(snaps, snap{name, at})
	}
	sort.Slice(snaps, func(i, j int) bool { return snaps[i].at.Before(snaps[j].at) })
	keptDay := map[string]bool{}
	var remove []string
	for i := len(snaps) - 1; i >= 0; i-- {
		s := snaps[i]
		age := now.Sub(s.at)
		switch {
		case age <= hourlyKeep:
			continue
		case age <= dailyKeep:
			day := s.at.Format("2006-01-02")
			if !keptDay[day] {
				keptDay[day] = true
				continue
			}
		}
		remove = append(remove, s.name)
	}
	sort.Strings(remove)
	return remove
}

// PlanRemoveSnapshots deletes the given snapshots.
func (p Pool) PlanRemoveSnapshots(names []string) Plan {
	plan := Plan{}
	for _, name := range names {
		plan = append(plan, Command{
			Name: "btrfs", Args: []string{"subvolume", "delete", path.Join(p.Mount, SnapshotDir, name)},
			Why: "remove the snapshot " + name,
		})
	}
	return plan
}
