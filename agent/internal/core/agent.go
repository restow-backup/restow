// Package core is the agent's engine: the service loop (heartbeat, config,
// scheduler, task dispatch, self-update) and the execution of backup, restore
// and sample-verification runs with reporting to the Restow instance.
package core

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"math/rand/v2"
	"strings"
	"sync"
	"time"

	"github.com/restow-backup/restow/agent/internal/api"
	"github.com/restow-backup/restow/agent/internal/buildinfo"
	"github.com/restow-backup/restow/agent/internal/hooks"
	"github.com/restow-backup/restow/agent/internal/lock"
	"github.com/restow-backup/restow/agent/internal/paths"
	"github.com/restow-backup/restow/agent/internal/power"
	"github.com/restow-backup/restow/agent/internal/release"
	"github.com/restow-backup/restow/agent/internal/restic"
	"github.com/restow-backup/restow/agent/internal/schedule"
	"github.com/restow-backup/restow/agent/internal/sqlserver"
	"github.com/restow-backup/restow/agent/internal/state"
	"github.com/restow-backup/restow/agent/internal/status"
	"github.com/restow-backup/restow/agent/internal/sysinfo"
)

// Sentinel results of Run.
var (
	// ErrRestart asks the caller to exit so the service manager starts the
	// updated binary.
	ErrRestart = errors.New("restart requested after a self-update")
	// ErrUninstalled means the agent removed itself on the server's request.
	ErrUninstalled = errors.New("the agent was uninstalled on the server's request")
)

// Server is the Restow instance as the engine needs it. *api.Client implements it.
type Server interface {
	BaseURL() string
	Config(ctx context.Context) (*api.Config, error)
	Heartbeat(ctx context.Context, req api.HeartbeatRequest) (*api.HeartbeatResponse, error)
	StartRun(ctx context.Context, req api.StartRunRequest) (api.Flex, error)
	SendProgress(ctx context.Context, runID api.Flex, p api.Progress) error
	FinishRun(ctx context.Context, runID api.Flex, f api.FinishRequest) error
	CheckUpdate(ctx context.Context) (*api.UpdateInfo, error)
	Download(ctx context.Context, rawURL string, w io.Writer, maxBytes int64) (string, error)
}

// Options tunes timings. The zero value selects the production defaults from
// the specification; tests shorten them.
type Options struct {
	HeartbeatInterval time.Duration // default 5 min
	HeartbeatJitter   time.Duration // default +-60 s
	// HeartbeatRetryBase is the first wait after a failed heartbeat (30 s);
	// it doubles up to 5 min while the server stays unreachable.
	HeartbeatRetryBase time.Duration
	Tick               time.Duration // scheduler resolution, default 30 s
	ConfigRefresh      time.Duration // default 1 h
	UpdateInterval     time.Duration // default 6 h
	ProgressInterval   time.Duration // default 5 s
	SampleTimeout      time.Duration // default 10 min
	// PauseRecheck is how often the agent asks again while the server
	// pauses new runs for an update (default 1 min).
	PauseRecheck time.Duration
	// BusyHeartbeat is the time between heartbeats while a job runs (default
	// 1 min), so a run stopped in the Restow UI ends soon.
	BusyHeartbeat time.Duration
	// SelfUpdate enables GET /agent/v1/update polling.
	SelfUpdate bool
	// Now replaces the clock (tests).
	Now func() time.Time
}

func (o *Options) defaults() {
	if o.HeartbeatInterval == 0 {
		o.HeartbeatInterval = 5 * time.Minute
	}
	if o.HeartbeatJitter == 0 {
		o.HeartbeatJitter = 60 * time.Second
	}
	if o.HeartbeatRetryBase == 0 {
		o.HeartbeatRetryBase = 30 * time.Second
	}
	if o.Tick == 0 {
		o.Tick = 30 * time.Second
	}
	if o.ConfigRefresh == 0 {
		o.ConfigRefresh = time.Hour
	}
	if o.UpdateInterval == 0 {
		o.UpdateInterval = 6 * time.Hour
	}
	if o.ProgressInterval == 0 {
		o.ProgressInterval = defaultProgressInterval
	}
	if o.SampleTimeout == 0 {
		o.SampleTimeout = 10 * time.Minute
	}
	if o.PauseRecheck == 0 {
		o.PauseRecheck = time.Minute
	}
	if o.BusyHeartbeat == 0 {
		o.BusyHeartbeat = time.Minute
	}
	if o.Now == nil {
		o.Now = time.Now
	}
}

// Deps are the collaborators of the engine.
type Deps struct {
	Layout paths.Layout
	State  *state.State
	Server Server
	Restic *restic.Runner
	Status *status.Store
	Logger *slog.Logger
	// Power reports the power source; nil selects power.Detect.
	Power func() power.Status
	// BinDir is where the self-update installs; empty selects the
	// root-owned install folder (tests point it elsewhere).
	BinDir string
	// UpdateKey verifies release signatures; nil selects the compiled-in key.
	UpdateKey *release.PublicKey
	// Uninstall removes the agent from this machine (service, files). It is
	// called for the uninstall task and may terminate the process.
	Uninstall func(ctx context.Context) error
	// Machine looks at the machine (virtualization, desktop, data folders)
	// for the heartbeat; nil selects sysinfo.DetectMachine.
	Machine func() sysinfo.Machine
	// SQL returns the native SQL Server backup of this machine (sql.go);
	// nil selects the script runner and file system of the system, which
	// exist on Windows only (sqlserver.ErrUnsupported elsewhere). Tests pass
	// fakes.
	SQL func() (*SQLSupport, error)
	// DBProbe runs a database connection test (databases.go); nil selects
	// dbprobe.Run. Tests pass fakes.
	DBProbe func(ctx context.Context, spec api.DBProbeSpec) api.DBProbeResult
	// DBPeer runs the PostgreSQL socket sign-in as another system user (the
	// agent's own binary as that user); nil: not available.
	DBPeer func(ctx context.Context, osUser string, spec api.DBProbeSpec) (*api.DBProbeResult, error)
	// DBHealth runs one database health check (databases.go); nil selects
	// dbprobe.Health.
	DBHealth func(ctx context.Context, spec api.DBProbeSpec) api.DBProbeResult
	// DBInventory finds the database instances of the machine; nil selects
	// dbprobe.Inventory on Linux and none elsewhere.
	DBInventory func(ctx context.Context) []api.DBInventoryInstance
}

// machineRefresh is how long the facts of the machine are reused before the
// agent looks again (a folder that gets data shows up within this time).
const machineRefresh = time.Hour

const (
	triggerSchedule = "schedule"
	triggerTask     = "task"
	triggerCLI      = "cli"

	jobBackup     = "backup"
	jobRestore    = "restore"
	jobVerify     = "verify_sample"
	jobSQLRestore = "sql_restore"
	jobSQLVerify  = "sql_verify"
	// jobSQLDBRun is a db_backup run of a native SQL Server connection with
	// its own schedule (D5): it holds the machine's run lock like a backup.
	jobSQLDBRun = "sql_db_run"
)

type job struct {
	kind     string
	trigger  string
	task     *api.Task
	attempts int
	// dbRun is the fetched run of a jobSQLDBRun, with its credentials (in
	// memory only).
	dbRun *api.DBRunSpec
}

func (j job) taskID() api.Flex {
	if j.task == nil {
		return ""
	}
	return j.task.ID
}

// Agent runs the service loop.
type Agent struct {
	d   Deps
	o   Options
	log *slog.Logger
	out *outbox

	jobs chan job
	wake chan struct{}

	mu        sync.Mutex
	cfg       *api.Config
	sched     schedule.Config
	reachable bool
	// paused: the server pauses new runs for an update (config or heartbeat),
	// as last learned at pauseSeenAt.
	paused      bool
	pauseSeenAt time.Time
	// awakeSince is since when the agent runs without a break (start, or
	// waking up from sleep); a slot before it was missed (schedule package).
	awakeSince time.Time
	busy       bool
	queued     int
	cancelJob  context.CancelCauseFunc
	// The task and the run of the job that runs now, for cancel orders ("" when none).
	currentTask string
	currentRun  string
	resticVer   string
	osVersion   string
	machine     *sysinfo.Machine
	machineAt   time.Time
	uninstall   bool
	restart     bool
	logSeen     map[string]time.Time
	// machineSnap is the latest look at the machine for other goroutines
	// (machine is the loop's own).
	machineSnap *machineSnapshot

	// The native SQL Server backup (sql.go): its support (looked up once),
	// the cached inventory, when it was last collected, whether a fresh one
	// waits for the heartbeat, and the single-flight state of a collection.
	sqlOnce  sync.Once
	sql      *SQLSupport
	sqlInv   *sqlserver.Inventory
	sqlInvAt time.Time
	// dbInvAt is when the database inventory was last collected (databases.go).
	dbInvAt time.Time
	// dbHealthStop ends the running db_health task when a newer one arrives.
	dbHealthStop  context.CancelFunc
	sqlInvPending bool
	// sqlInvGen counts changes of the cache (a heartbeat marks only the
	// inventory it sent as delivered).
	sqlInvGen     int
	sqlInvRunning bool
	sqlInvAgain   bool
	sqlInvForce   bool
	// heartbeatSoon asks the loop for a heartbeat at once (a fresh inventory).
	heartbeatSoon bool

	// Loop-owned timers (only touched by the loop goroutine).
	lastHeartbeat     time.Time
	nextHeartbeat     time.Time
	hbFailures        int
	nextConfigRefresh time.Time
	nextUpdateCheck   time.Time
	updateFailures    int
	lastTick          time.Time

	// testUpdateCheckAfterStart makes the first update check happen at once
	// instead of one minute after start (tests only).
	testUpdateCheckAfterStart bool
}

// New creates an agent.
func New(d Deps, o Options) *Agent {
	o.defaults()
	if d.Power == nil {
		d.Power = power.Detect
	}
	if d.Logger == nil {
		d.Logger = slog.Default()
	}
	if d.Machine == nil {
		d.Machine = sysinfo.DetectMachine
	}
	if d.SQL == nil {
		d.SQL = defaultSQLSupport(d.Layout, d.Logger)
	}
	return &Agent{
		d: d, o: o, log: d.Logger,
		out:     &outbox{dir: d.Layout.OutboxDir(), logger: d.Logger},
		jobs:    make(chan job, 32),
		wake:    make(chan struct{}, 1),
		logSeen: map[string]time.Time{},
	}
}

func (a *Agent) now() time.Time { return a.o.Now() }

// Run blocks until ctx is cancelled (returns nil) or the agent has to leave:
// ErrRestart after a self-update, ErrUninstalled after an uninstall task.
func (a *Agent) Run(ctx context.Context) error {
	st := a.d.State
	a.osVersion = sysinfo.OSVersion()
	_ = a.d.Status.Update(func(s *status.Status) {
		s.PID = pidOf()
		s.AgentVersion = buildinfo.Version
		s.ServerURL = st.ServerURL
		s.EndpointID = st.EndpointID
		s.Profile = st.Profile
		s.Hostname = st.Hostname
		s.EnrolledAt = st.EnrolledAt
		s.Service = "starting"
	})
	if v, err := a.d.Restic.Version(ctx); err != nil {
		a.log.Error("restic is not usable; backups will fail until this is fixed", "error", err,
			"hint", "re-run the install script to repair the installation")
	} else {
		a.resticVer = v
		a.log.Info("agent started", "version", buildinfo.Version, "restic", v, "endpoint", st.EndpointID, "server", st.ServerURL)
	}

	a.recoverInterrupted(ctx)
	// Snapshots a run left behind when the agent or the machine stopped.
	a.cleanupStaleSnapshots(ctx)
	_ = a.d.Status.Update(func(s *status.Status) { s.Service = "idle" })

	workerDone := make(chan struct{})
	go func() {
		defer close(workerDone)
		a.worker(ctx)
	}()

	result := a.loop(ctx)

	close(a.jobs)
	<-workerDone
	if !errors.Is(result, ErrUninstalled) {
		// After an uninstall the directories are gone; do not recreate them.
		_ = a.d.Status.Update(func(s *status.Status) { s.Service = "stopped" })
	}
	a.log.Info("agent stopped")
	return result
}

// ---- main loop ------------------------------------------------------------

func (a *Agent) loop(ctx context.Context) error {
	now := a.now()
	a.lastTick = now
	a.setAwakeSince(now)
	a.nextUpdateCheck = now.Add(time.Minute)
	if a.testUpdateCheckAfterStart {
		a.nextUpdateCheck = now
	}
	// The configuration first, so the first heartbeat reports its version and
	// tasks that arrive with it find a configuration to work with.
	a.refreshConfig(ctx, "startup")
	a.doHeartbeat(ctx)
	a.checkSchedule(ctx)

	t := time.NewTicker(a.o.Tick)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return nil
		case <-t.C:
		case <-a.wake:
		}
		now = a.now()
		// A gap much longer than a tick means the machine was suspended (the
		// wall clock keeps running, timers do not): check the server right away.
		if now.Round(0).Sub(a.lastTick.Round(0)) > 3*a.o.Tick {
			a.log.Info("the system was suspended or the clock jumped; contacting the server now")
			a.nextHeartbeat = now
			a.setAwakeSince(now)
		}
		a.lastTick = now
		a.mu.Lock()
		soon, forceInventory := a.heartbeatSoon, a.sqlInvForce
		a.heartbeatSoon, a.sqlInvForce = false, false
		a.mu.Unlock()
		if soon {
			a.nextHeartbeat = now
		}

		// While a job runs the server is asked more often: a stop in the UI reaches it soon.
		if !a.idle() && a.hbFailures == 0 {
			if soon := a.lastHeartbeat.Add(a.o.BusyHeartbeat); soon.Before(a.nextHeartbeat) {
				a.nextHeartbeat = soon
			}
		}
		if !now.Before(a.nextHeartbeat) {
			a.doHeartbeat(ctx)
		}
		if a.currentConfig() == nil || !now.Before(a.nextConfigRefresh) || a.pauseRecheckDue(now) {
			if a.isReachable() {
				a.refreshConfig(ctx, "periodic")
			}
		}
		a.checkSchedule(ctx)
		a.maybeSQLInventory(ctx, forceInventory)

		if a.uninstallRequested() {
			return a.performUninstall(ctx)
		}
		a.maybeUpdate(ctx)
		if a.restartRequested() {
			return ErrRestart
		}
	}
}

func (a *Agent) signalWake() {
	select {
	case a.wake <- struct{}{}:
	default:
	}
}

func (a *Agent) isReachable() bool {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.reachable
}

func (a *Agent) setReachable(v bool) {
	a.mu.Lock()
	a.reachable = v
	a.mu.Unlock()
}

func (a *Agent) setAwakeSince(t time.Time) {
	a.mu.Lock()
	a.awakeSince = t
	a.mu.Unlock()
}

func (a *Agent) isPaused() bool {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.paused
}

// setPaused records whether the server pauses new runs for an update. While
// it does, the loop asks again every PauseRecheck (pauseRecheckDue), so a due
// backup starts soon after the pause ends.
func (a *Agent) setPaused(v bool) {
	a.mu.Lock()
	was := a.paused
	a.paused, a.pauseSeenAt = v, a.now()
	a.mu.Unlock()
	switch {
	case v && !was:
		a.log.Info("the Restow instance pauses new backups while it is updated; due backups wait until it is over")
	case !v && was:
		a.log.Info("the Restow instance starts backups again")
	}
	_ = a.d.Status.Update(func(s *status.Status) { s.StartsPaused = v })
}

// pauseRecheckDue: the server paused new runs and has not been asked for a
// while.
func (a *Agent) pauseRecheckDue(now time.Time) bool {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.paused && now.Sub(a.pauseSeenAt) >= a.o.PauseRecheck
}

func (a *Agent) idle() bool {
	a.mu.Lock()
	defer a.mu.Unlock()
	return !a.busy && a.queued == 0
}

// ensureConfig returns the cached configuration, fetching it when none is
// loaded yet (a task can arrive before the first fetch succeeded). It may
// return nil when the server cannot be reached.
func (a *Agent) ensureConfig(ctx context.Context) *api.Config {
	if cfg := a.currentConfig(); cfg != nil {
		return cfg
	}
	if fresh, err := a.fetchConfig(ctx); err == nil {
		a.applyConfig(fresh, "task")
		return fresh
	}
	return nil
}

func (a *Agent) currentConfig() *api.Config {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.cfg
}

// logRateLimited logs at most once per period per key (repeated connection
// errors while offline would otherwise fill the log).
func (a *Agent) logRateLimited(key string, period time.Duration, level slog.Level, msg string, args ...any) {
	a.mu.Lock()
	last := a.logSeen[key]
	now := a.now()
	if !last.IsZero() && now.Sub(last) < period {
		a.mu.Unlock()
		a.log.Debug(msg, args...)
		return
	}
	a.logSeen[key] = now
	a.mu.Unlock()
	a.log.Log(context.Background(), level, msg, args...)
}

// noteServerError updates reachability and logs what to do about an error.
func (a *Agent) noteServerError(op string, err error) {
	if api.IsNetworkError(err) {
		a.setReachable(false)
	} else if api.IsServerReachable(err) {
		a.setReachable(true)
	}
	explain := api.Explain(err, a.d.State.ServerURL)
	a.logRateLimited("server-error:"+op+":"+explain, 30*time.Minute, slog.LevelWarn,
		fmt.Sprintf("%s failed: %s", op, explain))
	_ = a.d.Status.Update(func(s *status.Status) { s.LastError = fmt.Sprintf("%s: %s", op, explain) })
}

// ---- heartbeat ------------------------------------------------------------

func heartbeatRetryDelay(base time.Duration, failures int, err error) time.Duration {
	if api.IsAuthError(err) {
		return 15 * time.Minute
	}
	d := base << min(failures-1, 4)
	if d > 5*time.Minute {
		d = 5 * time.Minute
	}
	return d
}

func (a *Agent) jitter() time.Duration {
	j := a.o.HeartbeatJitter
	if j <= 0 {
		return 0
	}
	return time.Duration(rand.Int64N(int64(2*j)+1)) - j
}

func (a *Agent) doHeartbeat(ctx context.Context) {
	hbState := "idle"
	if !a.idle() {
		hbState = "running"
	}
	a.mu.Lock()
	cfgVersion := api.Flex("0")
	if a.cfg != nil && a.cfg.ConfigVersion != "" {
		cfgVersion = a.cfg.ConfigVersion
	}
	a.mu.Unlock()
	mode, dir := a.hooksPolicy()
	req := api.HeartbeatRequest{
		AgentVersion: buildinfo.Version, OSVersion: a.osVersion, State: hbState,
		ConfigVersion: cfgVersion, Hooks: mode,
	}
	if mode == hooks.ModeScripts {
		req.HookScripts = hooks.ListScripts(dir)
	}
	req.Machine, req.DataFolders = a.machineFacts()
	req.Capabilities = Capabilities(a.sqlSupport() != nil)
	var inventorySent func()
	req.SQLInventory, inventorySent = a.sqlInventoryForHeartbeat()
	req.DatabaseInventory = a.dbInventoryForHeartbeat(ctx)
	st := a.d.Status.Snapshot()
	if !st.NextRunAt.IsZero() {
		t := st.NextRunAt
		req.NextRunAt = &t
	}
	// What a due backup waits for; always sent ("" = nothing waits), so the
	// server can tell it from an older agent that does not report it. A wait
	// for the server itself is over once this heartbeat goes through.
	waiting := st.WaitingCode
	if waiting == schedule.WaitServer {
		waiting = ""
	}
	req.Waiting = &waiting
	hctx, cancel := context.WithTimeout(ctx, 2*time.Minute)
	defer cancel()
	resp, err := a.d.Server.Heartbeat(hctx, req)
	now := a.now()
	if err != nil {
		if ctx.Err() != nil {
			return
		}
		a.hbFailures++
		a.noteServerError("heartbeat", err)
		a.nextHeartbeat = now.Add(heartbeatRetryDelay(a.o.HeartbeatRetryBase, a.hbFailures, err))
		_ = a.d.Status.Update(func(s *status.Status) {
			s.Heartbeat = status.Heartbeat{At: now.UTC(), OK: false, Error: api.Explain(err, a.d.State.ServerURL)}
		})
		return
	}
	if a.hbFailures > 0 {
		a.log.Info("connection to the Restow instance restored")
	}
	a.hbFailures = 0
	inventorySent()
	a.setReachable(true)
	a.lastHeartbeat = now
	a.nextHeartbeat = now.Add(a.o.HeartbeatInterval + a.jitter())
	a.setPaused(resp.StartsPaused)
	a.applyCancel(resp.Cancel)
	if resp.UpdateNow && a.o.SelfUpdate && a.nextUpdateCheck.After(now) {
		// Looked for at once; installed when idle (maybeUpdate).
		a.log.Info("the Restow instance asks this agent to update now")
		a.nextUpdateCheck = now
	}
	_ = a.d.Status.Update(func(s *status.Status) {
		s.Heartbeat = status.Heartbeat{At: now.UTC(), OK: true}
		s.LastError = ""
	})
	if n := a.out.flush(ctx, a.d.Server); n > 0 {
		a.log.Info("delivered run reports that were waiting in the outbox", "count", n)
	}
	a.dispatchTasks(ctx, resp.Tasks)
}

// machineFacts returns what the heartbeat says about the machine, looking
// again once machineRefresh has passed. Only called from the loop goroutine.
func (a *Agent) machineFacts() (*api.MachineFacts, []string) {
	if now := a.now(); a.machine == nil || now.Sub(a.machineAt) >= machineRefresh {
		m := a.d.Machine()
		a.machine, a.machineAt = &m, now
		a.mu.Lock()
		a.machineSnap = &machineSnapshot{windows: m.Windows}
		a.mu.Unlock()
	}
	return MachineFactsOf(*a.machine)
}

// machineSnapshot is what the worker needs of the facts of the machine.
type machineSnapshot struct {
	windows *api.WindowsFacts
}

// MachineFactsOf turns the facts of the machine into their wire form.
func MachineFactsOf(m sysinfo.Machine) (*api.MachineFacts, []string) {
	return &api.MachineFacts{Virtualization: m.Virtualization, Technology: m.Technology, Desktop: m.Desktop, Windows: m.Windows}, m.DataFolders
}

// hooksPolicy returns the machine's hook mode and hooks folder. The mode is
// read from state.json each time, so `restow-agent hooks ...` takes effect
// without a restart; without a readable file the enrollment in memory counts.
func (a *Agent) hooksPolicy() (string, string) {
	mode := a.d.State.Hooks
	if st, _, err := state.Load(a.d.Layout.StateFile()); err == nil {
		mode = st.Hooks
	}
	return hooks.NormalizeMode(mode), a.d.Layout.HooksDir()
}

// ---- configuration --------------------------------------------------------

func (a *Agent) fetchConfig(ctx context.Context) (*api.Config, error) {
	cctx, cancel := context.WithTimeout(ctx, 3*time.Minute)
	defer cancel()
	cfg, err := a.d.Server.Config(cctx)
	if err != nil {
		return nil, err
	}
	if cfg.Profile == "" {
		cfg.Profile = a.d.State.Profile
	}
	if cfg.Profile == "" {
		cfg.Profile = api.ProfileServer
	}
	return cfg, nil
}

func (a *Agent) refreshConfig(ctx context.Context, why string) bool {
	cfg, err := a.fetchConfig(ctx)
	if err != nil {
		if ctx.Err() == nil {
			a.noteServerError("fetching the configuration", err)
		}
		a.nextConfigRefresh = a.now().Add(2 * time.Minute)
		return false
	}
	a.setReachable(true)
	a.nextConfigRefresh = a.now().Add(a.o.ConfigRefresh)
	a.applyConfig(cfg, why)
	return true
}

func (a *Agent) applyConfig(cfg *api.Config, why string) {
	jit := schedule.JitterFor(a.d.State.EndpointID, schedule.MaxDailyJitter)
	sc, warnings := schedule.FromAPI(cfg.Schedule, cfg.Profile, jit)
	pol, pwarn := schedule.PolicyFromAPI(cfg.Policy, sc.Location)
	sc.Policy = pol
	for _, w := range append(warnings, pwarn...) {
		a.log.Warn("configuration: " + w)
	}
	a.mu.Lock()
	changed := a.cfg == nil || a.cfg.ConfigVersion != cfg.ConfigVersion
	a.cfg, a.sched = cfg, sc
	a.mu.Unlock()
	if changed {
		a.log.Info("configuration loaded", "version", cfg.ConfigVersion.String(), "profile", cfg.Profile,
			"schedule", describe(sc), "policy", describePolicy(sc.Policy), "paths", len(cfg.Paths), "reason", why)
	}
	a.setPaused(cfg.StartsPaused)
	waiting := sc.Kind == api.ScheduleNone
	if changed && waiting {
		a.log.Info("this machine is in no backup job; no backups run until an administrator adds it to one in the Restow UI")
	}
	_ = a.d.Status.Update(func(s *status.Status) {
		s.ConfigVersion = cfg.ConfigVersion.String()
		s.Schedule = describe(sc)
		s.Policy = describePolicy(sc.Policy)
		s.Profile = cfg.Profile
		s.WaitingForJob = waiting
	})
}

func describe(sc schedule.Config) string {
	switch sc.Kind {
	case api.ScheduleInterval:
		return fmt.Sprintf("every %s", sc.Interval)
	case api.ScheduleDaily:
		h := int(sc.TimeOfDay / time.Hour)
		m := int((sc.TimeOfDay % time.Hour) / time.Minute)
		return fmt.Sprintf("daily at %02d:%02d %s", h, m, sc.Location)
	case api.ScheduleOnConnect:
		return fmt.Sprintf("on connect, at most once per %s", sc.Interval)
	case api.ScheduleNone:
		return schedule.WaitingForJob
	}
	return sc.Kind
}

// describePolicy says in one line what the policy changes against the
// default; empty for the default.
func describePolicy(p schedule.Policy) string {
	var parts []string
	if w := p.Window; w != nil {
		days := ""
		for d := 1; d <= 7; d++ {
			if w.Days[d] {
				days += []string{"", "Mo", "Tu", "We", "Th", "Fr", "Sa", "Su"}[d]
			}
		}
		parts = append(parts, fmt.Sprintf("backup window %s %s-%s %s", days, clock(w.From), clock(w.To), w.Location))
	}
	switch {
	case !p.CatchUp:
		parts = append(parts, "missed backups are not caught up")
	case p.CatchUpMode == api.CatchUpNextWindow && p.Window != nil:
		parts = append(parts, "missed backups are caught up in the next backup window")
	}
	if p.CatchUp && p.CatchUpMaxAge > 0 {
		parts = append(parts, fmt.Sprintf("catch-up only within %s", p.CatchUpMaxAge))
	}
	if p.MaxRetries != schedule.MaxRetries {
		parts = append(parts, fmt.Sprintf("%d retries", p.MaxRetries))
	}
	return strings.Join(parts, "; ")
}

func clock(d time.Duration) string {
	return fmt.Sprintf("%02d:%02d", int(d/time.Hour), int((d%time.Hour)/time.Minute))
}

// ---- scheduling -----------------------------------------------------------

// WaitingForACPower is the status reason of a due backup held back on battery
// power (OnlyOnACPower).
const WaitingForACPower = "due, waiting for AC power"

func (a *Agent) checkSchedule(ctx context.Context) {
	a.mu.Lock()
	cfg, sc, reachable, paused, awake := a.cfg, a.sched, a.reachable, a.paused, a.awakeSince
	a.mu.Unlock()
	if cfg == nil {
		return
	}
	st := a.d.Status.Snapshot()
	hist := schedule.History{
		EnrolledAt:          a.d.State.EnrolledAt,
		LastAttemptAt:       st.LastAttemptAt,
		Interrupted:         st.Interrupted,
		ConsecutiveFailures: st.ConsecutiveFailures,
		AwakeSince:          awake,
	}
	now := a.now()
	d := schedule.EvaluateIn(sc, hist, now, schedule.Conditions{Reachable: reachable, Paused: paused})
	waiting, code := "", ""
	if !d.Due && d.Reason != "not due" && d.Reason != schedule.WaitingForJob {
		waiting, code = d.Reason, d.Wait
	}
	// A due backup on battery power waits for AC power when the configuration
	// asks for it; the reason goes into the status like the scheduler's.
	onBattery := false
	if d.Due && cfg.OnlyOnACPower {
		if p := a.d.Power(); !p.OnAC {
			onBattery = true
			waiting, code = WaitingForACPower, schedule.WaitACPower
			a.logRateLimited("battery", 30*time.Minute, slog.LevelInfo,
				"a backup is due but this device runs on battery power; waiting for AC power ("+p.Detail+")")
		} else if !p.Known {
			a.logRateLimited("power-unknown", 24*time.Hour, slog.LevelWarn,
				"the power source cannot be determined on this system; assuming AC power ("+p.Detail+")")
		}
	}
	if !d.Next.Equal(st.NextRunAt) || waiting != st.Waiting || code != st.WaitingCode {
		_ = a.d.Status.Update(func(s *status.Status) { s.NextRunAt, s.Waiting, s.WaitingCode = d.Next, waiting, code })
	}
	if !d.Due || onBattery || !a.idle() || ctx.Err() != nil {
		return
	}
	a.log.Info("starting a scheduled backup", "reason", d.Reason)
	a.enqueue(job{kind: jobBackup, trigger: triggerSchedule})
}

// ---- tasks ----------------------------------------------------------------

func (a *Agent) dispatchTasks(ctx context.Context, tasks []api.Task) {
	for i := range tasks {
		t := tasks[i]
		if t.ID != "" {
			known := false
			_ = a.d.Status.Update(func(s *status.Status) { known = !status.RememberTask(s, t.ID.String()) })
			if known {
				a.log.Info("ignoring a task that was already handled", "task", t.ID.String(), "kind", t.Kind)
				continue
			}
		}
		a.log.Info("task received", "task", t.ID.String(), "kind", t.Kind)
		switch t.Kind {
		case api.TaskBackupNow:
			if cfg := a.currentConfig(); cfg != nil && cfg.Schedule.Kind == api.ScheduleNone {
				// The server does not ask a machine in no job to back up; a request that
				// crossed the change of its configuration is dropped here.
				a.log.Warn("ignoring a backup request: this machine is in no backup job", "task", t.ID.String())
				continue
			}
			a.enqueue(job{kind: jobBackup, trigger: triggerTask, task: &t})
		case api.TaskRestore:
			a.enqueue(job{kind: jobRestore, trigger: triggerTask, task: &t})
		case api.TaskVerifySample:
			a.enqueue(job{kind: jobVerify, trigger: triggerTask, task: &t})
		case api.TaskSQLVerify:
			a.enqueue(job{kind: jobSQLVerify, trigger: triggerTask, task: &t})
		case api.TaskSQLRestore:
			a.enqueue(job{kind: jobSQLRestore, trigger: triggerTask, task: &t})
		case api.TaskDBHealth:
			// Ends on delivery; the samples go to the task, a newer task replaces it.
			a.runDBHealth(ctx, t)
		case api.TaskDBProbe:
			// Ends on delivery; the result goes to the probe, not into a run.
			a.runDBProbe(ctx, t)
		case api.TaskDBBackup, api.TaskDBRestore:
			// Ends on delivery; the run fetches its credentials once and
			// reports to the database run (D3), beside a running backup.
			a.runDBRun(ctx, t)
		case api.TaskSQLInventory:
			// Ends on delivery (like update_config); the inventory goes out with
			// the next heartbeat once it is collected.
			a.maybeSQLInventory(ctx, true)
		case api.TaskUpdateConfig:
			a.refreshConfig(ctx, "update_config task")
		case api.TaskUninstall:
			a.log.Warn("the Restow instance asked this agent to uninstall itself")
			a.mu.Lock()
			a.uninstall = true
			a.mu.Unlock()
		default:
			a.log.Warn("ignoring a task of an unknown kind (the agent may be older than the server)", "kind", t.Kind)
		}
	}
}

// applyCancel stops the running job when the server lists its run or its task (it was stopped
// in the Restow UI): restic gets SIGINT and ends cleanly, the run is reported as failed with
// the code `cancelled`, which the server records as cancelled. A queued job of a withdrawn task
// is refused by the server when it starts (409) and dropped then.
func (a *Agent) applyCancel(orders *api.CancelOrders) {
	if orders == nil {
		return
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	if a.cancelJob == nil {
		return
	}
	match := false
	for _, id := range orders.Runs {
		match = match || (a.currentRun != "" && id.String() == a.currentRun)
	}
	for _, id := range orders.Tasks {
		match = match || (a.currentTask != "" && id.String() == a.currentTask)
	}
	if match {
		a.log.Info("the running job was cancelled in Restow; stopping it", "run", a.currentRun, "task", a.currentTask)
		a.cancelJob(ErrCancelledByServer)
	}
}

func (a *Agent) enqueue(j job) bool {
	a.mu.Lock()
	a.queued++
	a.mu.Unlock()
	select {
	case a.jobs <- j:
		return true
	default:
		a.mu.Lock()
		a.queued--
		a.mu.Unlock()
		a.log.Error("the job queue is full; dropping a job", "kind", j.kind)
		return false
	}
}

func (a *Agent) worker(ctx context.Context) {
	for j := range a.jobs {
		a.mu.Lock()
		a.queued--
		a.busy = true
		jctx, cancel := context.WithCancelCause(ctx)
		a.cancelJob = cancel
		a.currentTask = j.taskID().String()
		a.mu.Unlock()

		a.execute(jctx, j)

		cancel(nil)
		a.mu.Lock()
		a.busy = false
		a.cancelJob = nil
		a.currentTask, a.currentRun = "", ""
		a.mu.Unlock()
		a.signalWake()
	}
}

func (a *Agent) execute(ctx context.Context, j job) {
	if ctx.Err() != nil {
		return
	}
	// One run at a time per machine: `backup-now` in a terminal holds the same lock.
	lk, err := lock.TryAcquire(a.d.Layout.LockFile())
	if err != nil {
		if !errors.Is(err, lock.ErrLocked) {
			a.log.Error("cannot take the run lock", "error", err)
			return
		}
		if j.trigger == triggerSchedule || j.attempts >= 40 {
			a.log.Info("another run is in progress on this machine; skipping this start", "kind", j.kind)
			if j.kind == jobSQLDBRun {
				a.giveUpSQLDBRun(ctx, j.dbRun, "Another run on this machine did not end in time; this run did not start.")
			}
			return
		}
		j.attempts++
		a.log.Info("another run is in progress on this machine; the task waits", "kind", j.kind)
		time.AfterFunc(30*time.Second, func() { a.enqueue(j); a.signalWake() })
		return
	}
	defer lk.Release()
	switch j.kind {
	case jobBackup:
		a.runBackup(ctx, j)
	case jobRestore:
		a.runRestore(ctx, j)
	case jobVerify:
		a.runVerify(ctx, j)
	case jobSQLVerify:
		a.runSQLVerify(ctx, j)
	case jobSQLRestore:
		a.runSQLRestore(ctx, j)
	case jobSQLDBRun:
		a.runSQLDBRunJob(ctx, j)
	}
}

// ---- uninstall and update -------------------------------------------------

func (a *Agent) uninstallRequested() bool {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.uninstall
}

func (a *Agent) restartRequested() bool {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.restart
}

func (a *Agent) performUninstall(ctx context.Context) error {
	a.mu.Lock()
	cancel := a.cancelJob
	a.mu.Unlock()
	if cancel != nil {
		a.log.Info("stopping the running job before uninstalling")
		cancel(nil)
	}
	deadline := time.Now().Add(2 * time.Minute)
	for !a.idle() && time.Now().Before(deadline) {
		time.Sleep(200 * time.Millisecond)
	}
	if a.d.Uninstall == nil {
		a.log.Error("uninstall requested but no uninstaller is configured")
		return nil
	}
	if err := a.d.Uninstall(context.WithoutCancel(ctx)); err != nil {
		a.log.Error("uninstall failed; run `restow-agent uninstall` on the machine", "error", err)
		a.mu.Lock()
		a.uninstall = false
		a.mu.Unlock()
		return nil
	}
	return ErrUninstalled
}

func (a *Agent) maybeUpdate(ctx context.Context) {
	if !a.o.SelfUpdate || ctx.Err() != nil {
		return
	}
	now := a.now()
	if now.Before(a.nextUpdateCheck) || !a.idle() || !a.isReachable() {
		return
	}
	a.nextUpdateCheck = now.Add(a.o.UpdateInterval)
	if err := a.tryUpdate(ctx); err != nil {
		a.updateFailures++
		a.nextUpdateCheck = now.Add(time.Hour)
		a.logRateLimited("update-error", 6*time.Hour, slog.LevelWarn, "agent self-update failed: "+err.Error())
	}
}
