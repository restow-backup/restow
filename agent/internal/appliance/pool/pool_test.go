package pool

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

func fixture(t *testing.T, name string) []byte {
	t.Helper()
	b, err := os.ReadFile("testdata/" + name)
	if err != nil {
		t.Fatal(err)
	}
	return b
}

func TestTheToolsOutputIsRead(t *testing.T) {
	show, err := ParseShow(string(fixture(t, "show-ok.txt")))
	if err != nil || show.Label != Label || len(show.Devices) != 2 || show.Devices[1].Path == "" || show.Devices[0].Size == 0 {
		t.Fatalf("show: %+v %v", show, err)
	}
	degraded, _ := ParseShow(string(fixture(t, "show-degraded.txt")))
	if !degraded.Devices[1].Missing || degraded.Devices[1].DevID != 2 || degraded.Devices[0].Missing {
		t.Fatalf("degraded: %+v", degraded.Devices)
	}
	stats, err := ParseStats(fixture(t, "stats.json"))
	if err != nil || len(stats) != 2 {
		t.Fatalf("stats: %+v %v", stats, err)
	}
	clean := ParseUsage(string(fixture(t, "usage-raid1.txt")))
	if clean.MixedProfiles() || clean.Unmirrored() || clean.DeviceSize != 629145600 || clean.Profiles["Data"][0] != "RAID1" {
		t.Fatalf("clean usage: %+v", clean)
	}
	// Written while a disk was missing: single chunks beside RAID1, not mirrored.
	mixed := ParseUsage(string(fixture(t, "usage-mixed.txt")))
	if !mixed.MixedProfiles() || !mixed.Unmirrored() {
		t.Fatalf("mixed usage: %+v", mixed)
	}
	scrub, ok := ParseScrub(string(fixture(t, "scrub.txt")), time.UTC)
	if !ok || scrub.Status != "finished" || scrub.Uncorrectable != 0 || scrub.Started.IsZero() || scrub.Bytes == 0 {
		t.Fatalf("scrub: %+v %v", scrub, ok)
	}
	if _, ok := ParseScrub("UUID: x\n\tno stats available\n", time.UTC); ok {
		t.Fatal("no scrub yet must read as none")
	}
}

func TestTheStateOfThePool(t *testing.T) {
	ok, _ := ParseShow(string(fixture(t, "show-ok.txt")))
	degraded, _ := ParseShow(string(fixture(t, "show-degraded.txt")))
	clean := ParseUsage(string(fixture(t, "usage-raid1.txt")))
	mixed := ParseUsage(string(fixture(t, "usage-mixed.txt")))
	if s := stateOf(ok.Devices, clean); s != StateOK {
		t.Fatalf("ok: %s", s)
	}
	if s := stateOf(degraded.Devices, mixed); s != StateDegraded {
		t.Fatalf("degraded: %s", s)
	}
	if s := stateOf(ok.Devices, mixed); s != StateUnmirrored {
		t.Fatalf("unmirrored: %s", s)
	}
	broken := append([]Device(nil), ok.Devices...)
	broken[0].Errors.Corruption = 3
	if s := stateOf(broken, clean); s != StateErrors {
		t.Fatalf("errors: %s", s)
	}
	if (Health{Devices: degraded.Devices}).MissingDevID() != 2 {
		t.Fatal("missing devid")
	}
}

func TestDisksAreFoundWithWhatHoldsThem(t *testing.T) {
	disks, err := ParseDisks(fixture(t, "lsblk.json"), 8<<30)
	if err != nil {
		t.Fatal(err)
	}
	byPath := map[string]Disk{}
	for _, d := range disks {
		byPath[d.Path] = d
	}
	if _, ok := byPath["/dev/sdd"]; ok {
		t.Fatal("the removable install medium is no data disk")
	}
	if _, ok := byPath["/dev/zram0"]; ok {
		t.Fatal("zram is no data disk")
	}
	if byPath["/dev/sda"].InUse != "the data pool" || byPath["/dev/sdb"].InUse != "the data pool" {
		t.Fatalf("pool disks: %+v %+v", byPath["/dev/sda"], byPath["/dev/sdb"])
	}
	if byPath["/dev/sdc"].InUse != "" || byPath["/dev/sdc"].Identity() != "ST4000VN006-3CW1, S/N ZW6012AB" {
		t.Fatalf("free disk: %+v", byPath["/dev/sdc"])
	}
	if !strings.Contains(byPath["/dev/nvme0n1"].InUse, "mounted") || !strings.Contains(byPath["/dev/sde"].InUse, "ext4") {
		t.Fatalf("held disks: %+v %+v", byPath["/dev/nvme0n1"], byPath["/dev/sde"])
	}
}

// claim: NODE-017
func TestPlans(t *testing.T) {
	p := Default
	free := func(path string) Disk { return Disk{Path: path, Model: "m", Serial: path} }
	if _, err := p.PlanCreate([]Disk{free("/dev/sdc")}); err == nil {
		t.Fatal("one disk has no mirror")
	}
	if _, err := p.PlanCreate([]Disk{free("/dev/sdc"), {Path: "/dev/sde", InUse: "holds a ext4 file system"}}); err == nil {
		t.Fatal("a disk in use must be refused")
	}
	plan, err := p.PlanCreate([]Disk{free("/dev/sdb"), free("/dev/sdc")})
	if err != nil {
		t.Fatal(err)
	}
	all := []string{}
	for _, c := range plan {
		all = append(all, c.String())
	}
	joined := strings.Join(all, "\n")
	if !strings.Contains(joined, "mkfs.btrfs --force --label restow-data --data raid1 --metadata raid1 /dev/sdb /dev/sdc") ||
		!strings.Contains(joined, "subvolume create /srv/restow/data") || strings.Contains(joined, "raid5") || strings.Contains(joined, "raid6") {
		t.Fatalf("create:\n%s", joined)
	}
	four, _ := p.PlanCreate([]Disk{free("/dev/a"), free("/dev/b"), free("/dev/c"), free("/dev/d")})
	if !strings.Contains(four[4].String(), "--data raid10 --metadata raid10") {
		t.Fatalf("four disks: %s", four[4])
	}
	add, _ := p.PlanAdd(3, free("/dev/e"))
	if !strings.Contains(add[len(add)-1].String(), "-dconvert=raid10 -mconvert=raid10") {
		t.Fatalf("the fourth disk makes RAID10: %s", add[len(add)-1])
	}
	replace, _ := p.PlanReplace(2, free("/dev/f"), 2)
	if replace[1].String() != "btrfs replace start -B -f 2 /dev/f /srv/restow" ||
		!strings.Contains(replace[2].String(), "-dconvert=raid1,soft -mconvert=raid1,soft") {
		t.Fatalf("replace: %v", replace)
	}
}

func TestSnapshotsAreKeptHourlyThenDaily(t *testing.T) {
	now := time.Date(2026, 12, 22, 12, 0, 0, 0, time.UTC)
	var names []string
	for h := 0; h < 24*40; h++ {
		names = append(names, SnapshotName(now.Add(-time.Duration(h)*time.Hour)))
	}
	names = append(names, "not-a-snapshot")
	remove := SnapshotsToRemove(names, now, 48*time.Hour, 30*24*time.Hour)
	kept := len(names) - 1 - len(remove)
	// 49 hourly (0..48 h), then one a day for the rest of 30 days.
	if kept < 49+27 || kept > 49+30 {
		t.Fatalf("kept %d", kept)
	}
	for _, name := range remove {
		if name == "not-a-snapshot" {
			t.Fatal("a folder that is no snapshot is never removed")
		}
		if at, _ := time.Parse("20060102T150405Z", name); now.Sub(at) <= 48*time.Hour {
			t.Fatalf("an hourly snapshot within 48 h was removed: %s", name)
		}
	}
}

func TestSMARTIsRead(t *testing.T) {
	ata, err := ParseSMART(fixture(t, "smart-ata.json"))
	if err != nil || !ata.Passed || ata.PowerOnHours != 18234 || ata.Pending != 2 || ata.Short == nil || !ata.Short.Passed ||
		ata.Long == nil || ata.Long.Passed || ata.Temperature != 34 {
		t.Fatalf("ata: %+v %v", ata, err)
	}
	if !strings.Contains(ata.Problem(), "long self-test failed") {
		t.Fatalf("problem: %q", ata.Problem())
	}
	nvme, err := ParseSMART(fixture(t, "smart-nvme.json"))
	if err != nil || nvme.PercentUsed != 7 || nvme.Short == nil || !nvme.Short.Passed || nvme.Problem() != "" {
		t.Fatalf("nvme: %+v %v %q", nvme, err, nvme.Problem())
	}
}

func TestTheFindingsOfTheDisks(t *testing.T) {
	now := time.Date(2026, 12, 22, 12, 0, 0, 0, time.UTC)
	ata, _ := ParseSMART(fixture(t, "smart-ata.json"))
	s := Status{
		Pool:      Health{State: StateDegraded, Scrub: &Scrub{Uncorrectable: 1}},
		Disks:     []SMART{ata},
		LastScrub: now.Add(-60 * 24 * time.Hour),
	}
	codes := []string{}
	for _, f := range s.Findings(now, 45*24*time.Hour) {
		codes = append(codes, f.Code+":"+f.Level)
	}
	want := "pool_degraded:error scrub_uncorrectable:error scrub_overdue:warning disk_smart:error"
	if strings.Join(codes, " ") != want {
		t.Fatalf("findings: %v", codes)
	}
	if len((Status{Pool: Health{State: StateOK}}).Findings(now, 45*24*time.Hour)) != 0 {
		t.Fatal("a healthy pool has no findings")
	}
}

func TestTheCarePublishesItsStatus(t *testing.T) {
	dir := t.TempDir()
	file := filepath.Join(dir, "pool.json")
	now := time.Date(2026, 12, 22, 12, 0, 0, 0, time.UTC)
	if got := ReadStatus(file, now); got.Pool.State != StateMissing || len(got.Failures) != 1 {
		t.Fatalf("without a file: %+v", got)
	}
	m := &Maintainer{Pool: Pool{Mount: dir}, StatusFile: file, status: Status{Snapshots: 3, Pool: Health{State: StateOK}}}
	m.publish()
	if got := ReadStatus(file, time.Now()); got.Pool.State != StateOK || got.Snapshots != 3 {
		t.Fatalf("published: %+v", got)
	}
	if got := ReadStatus(file, time.Now().Add(StatusStale+time.Minute)); got.Pool.State != StateMissing {
		t.Fatalf("stale: %+v", got)
	}
}

func TestANewPoolBelongsToTheService(t *testing.T) {
	plan, err := Default.PlanCreate([]Disk{{Path: "/dev/sdb"}, {Path: "/dev/sdc"}})
	if err != nil {
		t.Fatal(err)
	}
	if final := plan[len(plan)-1]; final.String() != "btrfs filesystem sync /srv/restow" {
		t.Fatalf("the plan does not end with a sync: %s", final)
	}
	last := plan[len(plan)-2]
	if last.Name != "chown" || strings.Join(last.Args, " ") != "restow-store:restow-store /srv/restow/data" {
		t.Fatalf("%+v", last)
	}
}

// scriptedBtrfs answers the pool's reads from the fixtures and records every scrub started.
type scriptedBtrfs struct {
	mu       sync.Mutex
	show     string
	scrubbed int
}

func (r *scriptedBtrfs) Run(_ context.Context, name string, args ...string) ([]byte, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	joined := name + " " + strings.Join(args, " ")
	switch {
	case strings.Contains(joined, "filesystem show"):
		return os.ReadFile(filepath.Join("testdata", r.show))
	case strings.Contains(joined, "scrub start"):
		r.scrubbed++
		return nil, nil
	}
	return nil, nil
}

func (r *scriptedBtrfs) scrubs() int {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.scrubbed
}

// A pool that was degraded is scrubbed as soon as it is whole again, not a month later: the
// guided drill "disk failure" waits for that scrub.
// claim: NODE-021
func TestAPoolWholeAgainIsScrubbedAtOnce(t *testing.T) {
	now := time.Date(2026, 12, 22, 12, 0, 0, 0, time.UTC)
	runner := &scriptedBtrfs{show: "show-ok.txt"}
	m := &Maintainer{Pool: Pool{Mount: "/srv/restow"}, Runner: runner, StateDir: t.TempDir(), Schedule: DefaultSchedule,
		Now: func() time.Time { return now }}
	waitFor := func(want int) {
		for i := 0; i < 200 && runner.scrubs() < want; i++ {
			time.Sleep(5 * time.Millisecond)
		}
		if got := runner.scrubs(); got != want {
			t.Fatalf("scrubs: %d, want %d", got, want)
		}
	}
	m.Tick(context.Background())
	waitFor(1) // the first scrub of a new state
	now = now.Add(time.Hour)
	m.Tick(context.Background())
	waitFor(1) // not again within the month

	runner.show = "show-degraded.txt"
	now = now.Add(time.Hour)
	m.Tick(context.Background())
	waitFor(1) // a degraded pool is not scrubbed
	runner.show = "show-ok.txt"
	now = now.Add(time.Hour)
	m.Tick(context.Background())
	waitFor(2) // whole again: at once
	now = now.Add(time.Hour)
	m.Tick(context.Background())
	waitFor(2)
}
