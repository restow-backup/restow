package pool

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"sync"
	"time"

	"github.com/restow-backup/restow/agent/internal/cmdrun"
)

// The appliance's own care of its disks (docs/STORAGE-NODE.md 7), run by restow-store serve
// --appliance: the pool's health every few minutes, SMART every hour, a read-only snapshot of the
// data every hour (kept 48 hours, then one a day for SnapshotDays), a scrub every month, a short
// SMART self-test every week and a long one every month. Nothing of it can be started from
// Restow; the times are kept in <state>/maintenance.json so a restart does not repeat them.

// Schedule are the intervals of the care.
type Schedule struct {
	Health       time.Duration
	SMART        time.Duration
	Snapshot     time.Duration
	Scrub        time.Duration
	ShortTest    time.Duration
	LongTest     time.Duration
	HourlyKeep   time.Duration
	SnapshotDays int
}

// DefaultSchedule is the draft's proposal.
var DefaultSchedule = Schedule{
	Health: 5 * time.Minute, SMART: time.Hour, Snapshot: time.Hour,
	Scrub: 30 * 24 * time.Hour, ShortTest: 7 * 24 * time.Hour, LongTest: 30 * 24 * time.Hour,
	HourlyKeep: 48 * time.Hour, SnapshotDays: 30,
}

// Status is what the appliance reports about its disks in the node's signed status.
type Status struct {
	Pool         Health    `json:"pool"`
	Disks        []SMART   `json:"disks"`
	Snapshots    int       `json:"snapshots"`
	LastSnapshot time.Time `json:"lastSnapshot,omitzero"`
	LastScrub    time.Time `json:"lastScrub,omitzero"`
	// Failures are care steps that failed, newest last (at most ten).
	Failures []string `json:"failures,omitempty"`
}

type maintenanceState struct {
	LastSnapshot time.Time `json:"lastSnapshot"`
	LastScrub    time.Time `json:"lastScrub"`
	// ScrubWhenWhole is set while the pool runs degraded: once it is whole again, it is scrubbed
	// at once, not at the next monthly scrub (the guided drill "disk failure" waits for it).
	ScrubWhenWhole bool                 `json:"scrubWhenWhole,omitempty"`
	ShortTests     map[string]time.Time `json:"shortTests"`
	LongTests      map[string]time.Time `json:"longTests"`
}

// Maintainer runs the care and keeps the latest status.
type Maintainer struct {
	Pool     Pool
	Runner   cmdrun.Runner
	StateDir string
	// StatusFile, when set, receives the status after every round (JSON, readable by all): the
	// care runs as root in a unit of its own, restow-store reads the file (ReadStatus).
	StatusFile string
	Schedule   Schedule
	Now        func() time.Time

	mu        sync.Mutex
	status    Status
	state     *maintenanceState
	lastSMART time.Time
}

func (m *Maintainer) now() time.Time {
	if m.Now != nil {
		return m.Now()
	}
	return time.Now()
}

func (m *Maintainer) load() *maintenanceState {
	if m.state != nil {
		return m.state
	}
	m.state = &maintenanceState{ShortTests: map[string]time.Time{}, LongTests: map[string]time.Time{}}
	if raw, err := os.ReadFile(filepath.Join(m.StateDir, "maintenance.json")); err == nil {
		_ = json.Unmarshal(raw, m.state)
	}
	if m.state.ShortTests == nil {
		m.state.ShortTests = map[string]time.Time{}
	}
	if m.state.LongTests == nil {
		m.state.LongTests = map[string]time.Time{}
	}
	return m.state
}

func (m *Maintainer) save() {
	raw, err := json.Marshal(m.state)
	if err != nil {
		return
	}
	path := filepath.Join(m.StateDir, "maintenance.json")
	if os.WriteFile(path+".tmp", raw, 0o600) == nil {
		_ = os.Rename(path+".tmp", path)
	}
}

func (m *Maintainer) fail(step string, err error) {
	entry := m.now().UTC().Format(time.RFC3339) + " " + step + ": " + err.Error()
	m.status.Failures = append(m.status.Failures, entry)
	if len(m.status.Failures) > 10 {
		m.status.Failures = m.status.Failures[len(m.status.Failures)-10:]
	}
}

// Tick does what is due. It is called every minute; each step looks at its own interval.
func (m *Maintainer) Tick(ctx context.Context) {
	m.mu.Lock()
	defer m.mu.Unlock()
	defer m.publish()
	state := m.load()
	now := m.now()
	s := m.Schedule
	health := m.Pool.Read(ctx, m.Runner, now)
	m.status.Pool = health
	if health.State == StateMissing {
		return
	}

	if now.Sub(m.lastSMART) >= s.SMART {
		m.lastSMART = now
		disks := []SMART{}
		for _, d := range health.Devices {
			if d.Missing || d.Path == "" {
				continue
			}
			report, err := ReadSMART(ctx, m.Runner, d.Path)
			if err != nil {
				disks = append(disks, SMART{Device: d.Path})
				continue
			}
			disks = append(disks, report)
		}
		m.status.Disks = disks
	}

	if now.Sub(state.LastSnapshot) >= s.Snapshot {
		if err := Exec(ctx, m.Runner, m.Pool.PlanSnapshot(now), 5*time.Minute); err != nil {
			m.fail("snapshot", err)
		} else {
			state.LastSnapshot = now
		}
		m.prune(ctx, now)
	}

	// A degraded pool is not scrubbed and not tested: the rebuild comes first.
	if health.State == StateDegraded || health.MissingDevID() != 0 {
		state.ScrubWhenWhole = true
	}
	if health.State == StateOK || health.State == StateErrors {
		if now.Sub(state.LastScrub) >= s.Scrub || state.ScrubWhenWhole {
			state.ScrubWhenWhole = false
			// The scrub of a large pool takes hours: it runs in the background of this tick.
			state.LastScrub = now
			go func() {
				if err := Exec(context.WithoutCancel(ctx), m.Runner, m.Pool.PlanScrub(), 48*time.Hour); err != nil {
					m.mu.Lock()
					m.fail("scrub", err)
					m.mu.Unlock()
				}
			}()
		}
		for _, d := range health.Devices {
			if d.Missing || d.Path == "" {
				continue
			}
			if now.Sub(state.LongTests[d.Path]) >= s.LongTest {
				if err := Exec(ctx, m.Runner, PlanSelfTest(d.Path, "long"), time.Minute); err != nil {
					m.fail("long self-test "+d.Path, err)
				}
				state.LongTests[d.Path], state.ShortTests[d.Path] = now, now
			} else if now.Sub(state.ShortTests[d.Path]) >= s.ShortTest {
				if err := Exec(ctx, m.Runner, PlanSelfTest(d.Path, "short"), time.Minute); err != nil {
					m.fail("short self-test "+d.Path, err)
				}
				state.ShortTests[d.Path] = now
			}
		}
	}
	m.status.LastSnapshot, m.status.LastScrub = state.LastSnapshot, state.LastScrub
	m.save()
}

func (m *Maintainer) prune(ctx context.Context, now time.Time) {
	entries, err := os.ReadDir(filepath.Join(m.Pool.Mount, SnapshotDir))
	if err != nil {
		return
	}
	names := []string{}
	for _, e := range entries {
		if e.IsDir() {
			names = append(names, e.Name())
		}
	}
	remove := SnapshotsToRemove(names, now, m.Schedule.HourlyKeep, time.Duration(m.Schedule.SnapshotDays)*24*time.Hour)
	if err := Exec(ctx, m.Runner, m.Pool.PlanRemoveSnapshots(remove), 5*time.Minute); err != nil {
		m.fail("remove snapshots", err)
	}
	m.status.Snapshots = len(names) - len(remove)
}

func (m *Maintainer) publish() {
	if m.StatusFile == "" {
		return
	}
	raw, err := json.Marshal(m.status)
	if err != nil {
		return
	}
	tmp := m.StatusFile + ".tmp"
	if os.WriteFile(tmp, raw, 0o644) == nil {
		_ = os.Rename(tmp, m.StatusFile)
	}
}

// StatusStale is how old a published status may be before ReadStatus no longer believes it:
// the care writes it every minute, so a much older file means the care has stopped.
const StatusStale = 10 * time.Minute

// ReadStatus reads the status the care published. A missing, unreadable or stale file gives a
// status whose pool is missing, with the reason as a failure, so the node reports it.
func ReadStatus(file string, now time.Time) Status {
	info, err := os.Stat(file)
	if err == nil && now.Sub(info.ModTime()) > StatusStale {
		err = fmt.Errorf("the care of the disks has not reported since %s", info.ModTime().UTC().Format(time.RFC3339))
	}
	var status Status
	if err == nil {
		var raw []byte
		if raw, err = os.ReadFile(file); err == nil {
			err = json.Unmarshal(raw, &status)
		}
	}
	if err != nil {
		return Status{Pool: Health{State: StateMissing}, Failures: []string{err.Error()}}
	}
	return status
}

// Status is the latest status.
func (m *Maintainer) Status() Status {
	m.mu.Lock()
	defer m.mu.Unlock()
	out := m.status
	out.Disks = append([]SMART(nil), m.status.Disks...)
	sort.Slice(out.Disks, func(i, j int) bool { return out.Disks[i].Device < out.Disks[j].Device })
	return out
}

// Run ticks every minute until ctx ends.
func (m *Maintainer) Run(ctx context.Context) {
	m.Tick(ctx)
	ticker := time.NewTicker(time.Minute)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			m.Tick(ctx)
		}
	}
}

// Findings are the problems of the appliance's disks, as codes with a level and a short text:
// what the node mails and Restow announces.
type Finding struct {
	Code  string `json:"code"`
	Level string `json:"level"`
	Text  string `json:"text"`
}

// Findings reads a status for problems.
func (s Status) Findings(now time.Time, scrubOverdue time.Duration) []Finding {
	var out []Finding
	switch s.Pool.State {
	case StateMissing:
		out = append(out, Finding{"pool_missing", "error", "The data pool is not mounted: " + s.Pool.Error})
	case StateDegraded:
		out = append(out, Finding{"pool_degraded", "error", "A disk of the data pool is missing; the pool runs on the mirror alone. Replace the disk at the console."})
	case StateUnmirrored:
		out = append(out, Finding{"pool_unmirrored", "warning", "Some data is stored without a mirror (written while a disk was missing). The node converts it; if this stays, check the pool at the console."})
	case StateErrors:
		out = append(out, Finding{"disk_errors", "warning", "A disk of the data pool counts read, write or checksum errors. Watch its SMART values and plan its replacement."})
	}
	if scrub := s.Pool.Scrub; scrub != nil && scrub.Uncorrectable > 0 {
		out = append(out, Finding{"scrub_uncorrectable", "error", "The last scrub found errors it could not repair from the mirror."})
	}
	if s.Pool.State != StateMissing && !s.LastScrub.IsZero() && now.Sub(s.LastScrub) > scrubOverdue {
		out = append(out, Finding{"scrub_overdue", "warning", "The last scrub of the data pool is overdue."})
	}
	for _, d := range s.Disks {
		if problem := d.Problem(); problem != "" {
			name := d.Device
			if d.Serial != "" {
				name += " (S/N " + d.Serial + ")"
			}
			out = append(out, Finding{"disk_smart", "error", "Disk " + name + ": " + problem + ". Plan its replacement."})
		}
	}
	return out
}
