package console

import (
	"bytes"
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/restow-backup/restow/agent/internal/appliance/pool"
)

type fakeDeps struct {
	health           pool.Health
	disks            []pool.Disk
	plans            []pool.Plan
	pending          time.Duration
	confirmed, reset bool
	paired           []string
	window, staged   string
	source           string
	checked          int
	restarted        bool
	codes            int
	revoked, noStick bool
	accessFor        string
	stick            map[string]string
}

func (f *fakeDeps) Summary(context.Context) []string           { return []string{"Node ok"} }
func (f *fakeDeps) Pool(context.Context) pool.Health           { return f.health }
func (f *fakeDeps) Disks(context.Context) ([]pool.Disk, error) { return f.disks, nil }
func (f *fakeDeps) RunPlan(_ context.Context, p pool.Plan) error {
	f.plans = append(f.plans, p)
	return nil
}
func (f *fakeDeps) Network(context.Context) []string          { return []string{"eth0 192.168.10.5/24"} }
func (f *fakeDeps) SetNetwork(context.Context, Network) error { return nil }
func (f *fakeDeps) Pair(_ context.Context, code, address string) (string, error) {
	f.paired = append(f.paired, code, address)
	return "ab12", nil
}
func (f *fakeDeps) ConfirmClock() error         { f.confirmed = true; return nil }
func (f *fakeDeps) ClockPending() time.Duration { return f.pending }
func (f *fakeDeps) EmergencyAccess(address string) ([]byte, error) {
	f.accessFor = address
	return []byte(`{"kind":"restow-node-access"}`), nil
}
func (f *fakeDeps) EmergencyCode() (string, error) {
	f.codes++
	return "0400-20G3-0G2G-C1R8-1450-P30D-1R7H-048J-2CA1-A5GQ-30CH-M6RW-3MF1-YJ8H", nil
}
func (f *fakeDeps) RevokeEmergency() (int, error) { f.revoked = true; return f.codes, nil }
func (f *fakeDeps) WriteToStick(name string, data []byte) (string, error) {
	if f.noStick {
		return "", errors.New("no USB stick with a FAT file system")
	}
	f.stick = map[string]string{name: string(data)}
	return "/dev/sdx1/" + name, nil
}
func (f *fakeDeps) SetMail(MailSetting) error          { return nil }
func (f *fakeDeps) TestMail(context.Context) error     { return nil }
func (f *fakeDeps) SetStatusPage(string, string) error { return nil }
func (f *fakeDeps) Reset(context.Context) error        { f.reset = true; return nil }
func (f *fakeDeps) UpdateStatus() []string             { return []string{"Running 0.7.0"} }
func (f *fakeDeps) UpdateWindow() string               { return f.window }
func (f *fakeDeps) UpdateSource() string               { return f.source }
func (f *fakeDeps) SetUpdateSource(s string) error     { f.source = s; return nil }
func (f *fakeDeps) SetUpdateWindow(w string) error     { f.window = w; return nil }
func (f *fakeDeps) CheckUpdate(context.Context) error  { f.checked++; f.staged = "0.7.1"; return nil }
func (f *fakeDeps) StagedUpdate() string               { return f.staged }
func (f *fakeDeps) Restart(context.Context) error      { f.restarted = true; return nil }

func runConsole(t *testing.T, dir string, deps *fakeDeps, now time.Time, input ...string) (string, []time.Duration) {
	t.Helper()
	var out bytes.Buffer
	var slept []time.Duration
	c := &Console{
		In: strings.NewReader(strings.Join(input, "\n") + "\n"), Out: &out, StateDir: dir, Deps: deps,
		Now: func() time.Time { return now }, Sleep: func(d time.Duration) { slept = append(slept, d) },
	}
	_ = c.Run(context.Background())
	return out.String(), slept
}

// claim: NODE-010
func TestThePasswordAndItsGrowingWait(t *testing.T) {
	dir := t.TempDir()
	deps := &fakeDeps{}
	now := time.Date(2026, 12, 22, 10, 0, 0, 0, time.UTC)
	out, _ := runConsole(t, dir, deps, now, "short", "short", "correct horse battery", "correct horse battery", "q")
	if !strings.Contains(out, "at least 12") || !strings.Contains(out, "Locked.") {
		t.Fatalf("setting the password:\n%s", out)
	}
	_, slept := runConsole(t, dir, deps, now, "wrong", "wrong", "wrong", "correct horse battery", "q")
	if len(slept) != 3 || slept[0] != time.Second || slept[1] != 2*time.Second || slept[2] != 4*time.Second {
		t.Fatalf("waits: %v", slept)
	}
	if f := ReadFailures(dir); f.Count != 0 || f.Total != 3 {
		t.Fatalf("failures: %+v", f)
	}
	if Backoff(30) != 15*time.Minute {
		t.Fatal("the wait stops at 15 minutes")
	}
}

// claim: NODE-010
func TestNoMenuItemOpensAShell(t *testing.T) {
	src, err := os.ReadFile("console.go")
	if err != nil {
		t.Fatal(err)
	}
	for _, forbidden := range []string{"/bin/sh", "/bin/bash", "os/exec", "syscall.Exec"} {
		if bytes.Contains(src, []byte(forbidden)) {
			t.Fatalf("the console must not reach a shell: %s", forbidden)
		}
	}
}

func TestSettingUpThePoolNeedsTheTypedConfirmation(t *testing.T) {
	dir := t.TempDir()
	if err := SetPassword(dir, "correct horse battery"); err != nil {
		t.Fatal(err)
	}
	deps := &fakeDeps{
		health: pool.Health{State: pool.StateMissing},
		disks: []pool.Disk{
			{Path: "/dev/sdb", Model: "ST4000", Serial: "A1", Size: 4e12},
			{Path: "/dev/sdc", Model: "ST4000", Serial: "A2", Size: 4e12},
			{Path: "/dev/sdd", Model: "ST4000", Serial: "A3", Size: 4e12, InUse: "mounted"},
		},
	}
	now := time.Now()
	out, _ := runConsole(t, dir, deps, now, "correct horse battery", "4", "1,2", "yes", "q")
	if len(deps.plans) != 0 || !strings.Contains(out, "Nothing changed.") || strings.Contains(out, "/dev/sdd  ") {
		t.Fatalf("without ERASE nothing runs, and a disk in use is not offered:\n%s", out)
	}
	if !strings.Contains(out, "ST4000, S/N A1") || !strings.Contains(out, "mkfs.btrfs") {
		t.Fatalf("the plan and the disks' identity are shown first:\n%s", out)
	}
	runConsole(t, dir, deps, now, "correct horse battery", "4", "1 2", "ERASE", "q")
	if len(deps.plans) != 1 {
		t.Fatalf("plans: %v", deps.plans)
	}

	// A missing disk is replaced by the chosen one.
	deps.health = pool.Health{State: pool.StateDegraded, Devices: []pool.Device{{DevID: 1, Path: "/dev/sdb"}, {DevID: 2, Missing: true}}}
	deps.disks = []pool.Disk{{Path: "/dev/sde", Model: "ST4000", Serial: "B1", Size: 4e12}}
	runConsole(t, dir, deps, now, "correct horse battery", "4", "1", "ERASE", "q")
	last := deps.plans[len(deps.plans)-1]
	if !strings.Contains(last[1].String(), "replace start -B -f 2 /dev/sde") {
		t.Fatalf("replace: %v", last)
	}
}

func TestTheClockAndPairing(t *testing.T) {
	dir := t.TempDir()
	_ = SetPassword(dir, "correct horse battery")
	deps := &fakeDeps{pending: 30 * 24 * time.Hour}
	runConsole(t, dir, deps, time.Now(), "correct horse battery", "5", "yes", "q")
	if deps.confirmed {
		t.Fatal("the clock is confirmed only with CONFIRM")
	}
	out, _ := runConsole(t, dir, deps, time.Now(), "correct horse battery", "5", "CONFIRM", "3", "rsn1.code", "https://10.0.0.5:8443", "q")
	if !deps.confirmed || len(deps.paired) != 2 || !strings.Contains(out, "ab12") {
		t.Fatalf("clock %v, paired %v:\n%s", deps.confirmed, deps.paired, out)
	}
}

// claim: NODE-019
func TestTheEmergencyAccessAtTheConsole(t *testing.T) {
	dir := t.TempDir()
	_ = SetPassword(dir, "correct horse battery")
	deps := &fakeDeps{}
	// Enter makes nothing.
	runConsole(t, dir, deps, time.Now(), "correct horse battery", "6", "", "q")
	if deps.codes != 0 {
		t.Fatal("an access was made without NEW")
	}
	// NEW shows the code in two lines; Enter at the stick question writes nothing.
	out, _ := runConsole(t, dir, deps, time.Now(), "correct horse battery", "6", "NEW", "", "q")
	if deps.codes != 1 || deps.stick != nil ||
		!strings.Contains(out, "0400-20G3-0G2G-C1R8-1450-P30D-1R7H") || !strings.Contains(out, "048J-2CA1-A5GQ-30CH-M6RW-3MF1-YJ8H") {
		t.Fatalf("code:\n%s", out)
	}
	// USB writes the access file onto the stick.
	out, _ = runConsole(t, dir, deps, time.Now(), "correct horse battery", "6", "NEW", "USB", "https://10.0.0.5:8443", "q")
	if deps.accessFor != "https://10.0.0.5:8443" || len(deps.stick) != 1 || !strings.Contains(out, "Written to /dev/sdx1/restow-node-access-") {
		t.Fatalf("stick %v:\n%s", deps.stick, out)
	}
	// Without a stick the code still stands.
	deps.noStick = true
	out, _ = runConsole(t, dir, deps, time.Now(), "correct horse battery", "6", "NEW", "USB", "https://10.0.0.5:8443", "q")
	if !strings.Contains(out, "Not written: no USB stick") || !strings.Contains(out, "The code above is enough") {
		t.Fatalf("no stick:\n%s", out)
	}
	out, _ = runConsole(t, dir, deps, time.Now(), "correct horse battery", "6", "REVOKE", "q")
	if !deps.revoked || !strings.Contains(out, "withdrawn") {
		t.Fatalf("revoke:\n%s", out)
	}
}

// claim: NODE-010
func TestAResetWaitsSevenDaysAndCanBeCancelled(t *testing.T) {
	dir := t.TempDir()
	_ = SetPassword(dir, "correct horse battery")
	deps := &fakeDeps{}
	day0 := time.Date(2026, 12, 22, 10, 0, 0, 0, time.UTC)
	runConsole(t, dir, deps, day0, "correct horse battery", "9", "RESET", "q")
	if ResetRequested(dir).IsZero() {
		t.Fatal("the reset was not requested")
	}
	out, _ := runConsole(t, dir, deps, day0.Add(3*24*time.Hour), "correct horse battery", "9", "", "q")
	if deps.reset || !strings.Contains(out, "can be done from") {
		t.Fatalf("a reset must wait:\n%s", out)
	}
	runConsole(t, dir, deps, day0.Add(3*24*time.Hour), "correct horse battery", "9", "c", "q")
	if !ResetRequested(dir).IsZero() {
		t.Fatal("cancelling must remove the request")
	}
	runConsole(t, dir, deps, day0, "correct horse battery", "9", "RESET", "q")
	runConsole(t, dir, deps, day0.Add(8*24*time.Hour), "correct horse battery", "9", "ERASE", "q")
	if !deps.reset {
		t.Fatal("after the wait and ERASE the node is reset")
	}
	if _, err := os.Stat(filepath.Join(dir, resetFile)); err == nil {
		t.Fatal("the request ends with the reset")
	}
}

func TestPasswordsAreTypedHidden(t *testing.T) {
	dir := t.TempDir()
	var out bytes.Buffer
	hidden, restored := 0, 0
	c := &Console{
		In:  strings.NewReader("correct horse battery\ncorrect horse battery\nq\ncorrect horse battery\nq\n"),
		Out: &out, StateDir: dir, Deps: &fakeDeps{}, Sleep: func(time.Duration) {},
		HideInput: func() func() { hidden++; return func() { restored++ } },
	}
	_ = c.Run(context.Background())
	_ = c.Run(context.Background())
	if hidden != 3 || restored != 3 {
		t.Fatalf("hidden %d, restored %d (new, again, login)", hidden, restored)
	}
}

func TestNoFreeDiskIsSaid(t *testing.T) {
	dir := t.TempDir()
	out, _ := runConsole(t, dir, &fakeDeps{}, time.Now(), "correct horse battery", "correct horse battery", "4", "q")
	if !strings.Contains(out, "No free disk") {
		t.Fatalf("%s", out)
	}
}

func TestUpdatesAtTheConsole(t *testing.T) {
	dir := t.TempDir()
	_ = SetPassword(dir, "correct horse battery")
	deps := &fakeDeps{window: "03:30"}
	out, _ := runConsole(t, dir, deps, time.Now(), "correct horse battery", "u", "w", "25:00", "u", "w", "off", "q")
	if deps.window != "off" || !strings.Contains(out, "daily at 03:30") || !strings.Contains(out, "Give a time like 03:30") {
		t.Fatalf("window %q:\n%s", deps.window, out)
	}
	out, _ = runConsole(t, dir, deps, time.Now(), "correct horse battery", "u", "c", "u", "r", "no", "u", "r", "RESTART", "q")
	runConsole(t, dir, deps, time.Now(), "correct horse battery", "u", "s", "https://mirror.example/o/r", "q")
	if deps.source != "https://mirror.example/o/r" {
		t.Fatalf("source %q", deps.source)
	}
	if deps.checked != 1 || !deps.restarted || !strings.Contains(out, "restart into 0.7.1 now") || !strings.Contains(out, "only from here") {
		t.Fatalf("checked %d, restarted %v:\n%s", deps.checked, deps.restarted, out)
	}
}
