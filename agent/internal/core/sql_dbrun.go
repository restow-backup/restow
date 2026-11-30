package core

import (
	"context"
	"strings"
	"time"

	"github.com/restow-backup/restow/agent/internal/api"
	"github.com/restow-backup/restow/agent/internal/sqlserver"
)

// A db_backup run of a native SQL Server connection with its own schedule
// (docs/DATABASES.md 16 "D5 SQL Server"): one sql run of the machine, as with
// the job, into the machine's own repository, recorded by the server from that
// run's report. The run of the module only names it (EndpointRunID). The SQL
// login, if the connection has one, signs in over shared memory and is held in
// memory only.

// sqlDBRunReportTimeout bounds the report of the module's run.
const sqlDBRunReportTimeout = 2 * time.Minute

// runSQLDBRunJob runs a queued jobSQLDBRun and reports it.
func (a *Agent) runSQLDBRunJob(ctx context.Context, j job) {
	spec := j.dbRun
	if spec == nil {
		return
	}
	report := a.sqlServerDBRun(ctx, spec)
	a.finishSQLDBRun(ctx, spec, report)
}

// giveUpSQLDBRun reports a run that does not start.
func (a *Agent) giveUpSQLDBRun(ctx context.Context, spec *api.DBRunSpec, msg string) {
	if spec == nil {
		return
	}
	a.finishSQLDBRun(ctx, spec, api.DBRunFinish{Status: api.StatusFailed,
		Error: &api.DBProbeError{Code: "db_snapshot_failed", Message: msg}})
}

func (a *Agent) finishSQLDBRun(ctx context.Context, spec *api.DBRunSpec, report api.DBRunFinish) {
	spec.Connection.User, spec.Connection.Password = nil, nil
	srv, ok := a.d.Server.(DBRunReporter)
	if !ok {
		return
	}
	code := ""
	if report.Error != nil {
		code = report.Error.Code
	}
	a.log.Info("database run done", "run", spec.RunID, "kind", spec.Kind, "engine", "sqlserver", "status", report.Status, "code", code)
	rctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), sqlDBRunReportTimeout)
	defer cancel()
	if err := srv.FinishDBRun(rctx, spec.RunID, report); err != nil {
		a.log.Warn("could not report the database run", "run", spec.RunID, "error", err)
	}
}

// sqlServerDBRun backs up the connection's instance as one sql run.
func (a *Agent) sqlServerDBRun(ctx context.Context, spec *api.DBRunSpec) api.DBRunFinish {
	fail := func(code, msg string) api.DBRunFinish {
		return api.DBRunFinish{Status: api.StatusFailed, Error: &api.DBProbeError{Code: code, Message: msg}}
	}
	if a.sqlSupport() == nil {
		return fail("db_platform_unsupported", "The native SQL Server backup runs on Windows with SQL Server only.")
	}
	c := spec.Connection
	if c.Instance == nil || *c.Instance == "" {
		return fail("db_unreachable", "The connection names no SQL Server instance.")
	}
	inst, found := a.sqlInstanceNamed(*c.Instance)
	if !found {
		return fail("db_unreachable", "This machine reports no SQL Server instance "+*c.Instance+".")
	}
	var login *sqlserver.Login
	if c.AuthMethod == "password" {
		if c.User == nil || c.Password == nil || *c.User == "" {
			return fail("db_login_failed", "The connection's SQL login is not set.")
		}
		login = &sqlserver.Login{User: *c.User, Password: *c.Password}
	}
	cfg := a.currentConfig()
	var base api.Config
	if cfg != nil {
		base = *cfg
	}
	sqlCfg := SQLConfigOfRun(spec, inst.Name)
	base.SQL = sqlCfg
	status, runID, err := a.runOneSQLBackup(ctx, job{kind: jobBackup, trigger: triggerTask}, &base, sqlCfg, inst, login)
	if login != nil {
		login.Password = ""
	}
	if err != nil {
		a.noteServerError("starting a SQL Server backup run", err)
		return fail("db_snapshot_failed", "The machine's SQL Server run could not be started.")
	}
	out := api.DBRunFinish{Status: status, EndpointRunID: &runID}
	if status == api.StatusFailed {
		out.Error = &api.DBProbeError{Code: "db_dump_failed", Message: "The SQL Server backup failed; the machine's run says why."}
	}
	return out
}

// sqlInstanceNamed is the reported instance of that name (case-insensitive).
func (a *Agent) sqlInstanceNamed(name string) (api.SQLInstanceFact, bool) {
	for _, f := range a.sqlInstances(nil) {
		if strings.EqualFold(f.Name, name) {
			return f, true
		}
	}
	return api.SQLInstanceFact{}, false
}

// SQLConfigOfRun is the native backup's configuration of one instance as a
// run of the module names it: its selection, its exceptions and the machine's
// staging folder.
func SQLConfigOfRun(spec *api.DBRunSpec, instance string) *api.SQLConfig {
	c := spec.Connection
	cfg := &api.SQLConfig{
		Enabled:   true,
		Mode:      api.SQLModeAlongside,
		Instances: api.SQLInstanceSelection{Names: []string{instance}},
	}
	if c.Selection.Mode == "selected" {
		cfg.Databases.List = []api.SQLDatabaseRef{}
		for _, n := range c.Selection.Names {
			cfg.Databases.List = append(cfg.Databases.List, api.SQLDatabaseRef{Instance: instance, Name: n})
		}
	} else {
		cfg.Databases.All = true
	}
	for _, n := range c.Selection.Exclude {
		cfg.Exclude = append(cfg.Exclude, api.SQLDatabaseRef{Instance: instance, Name: n})
	}
	if c.SQL != nil {
		cfg.StagingDir = c.SQL.StagingDir
	}
	return cfg
}

// sqlServerHealth is the health check of a native SQL Server connection with
// an SQL login (D5): it signs in over shared memory as a backup run would and
// reads the version and what the login may do. A connection that signs in as
// the agent has none: the SQL inventory is its check.
func (a *Agent) sqlServerHealth(ctx context.Context, spec api.DBProbeSpec) api.DBProbeResult {
	engine := "sqlserver"
	started := a.now()
	out := api.DBProbeResult{Engine: &engine, Login: "skipped"}
	fail := func(code, msg string) api.DBProbeResult {
		out.Error = &api.DBProbeError{Code: code, Message: msg}
		out.DurationMs = a.now().Sub(started).Milliseconds()
		return out
	}
	s := a.sqlSupport()
	if s == nil {
		return fail("db_platform_unsupported", "The native SQL Server backup runs on Windows with SQL Server only.")
	}
	inst, found := a.sqlInstanceNamed(*spec.Instance)
	if !found {
		return fail("db_unreachable", "This machine reports no SQL Server instance "+*spec.Instance+".")
	}
	var login *sqlserver.Login
	if spec.AuthMethod == "password" && spec.User != nil && spec.Password != nil {
		login = &sqlserver.Login{User: *spec.User, Password: *spec.Password}
	}
	res, problem := sqlserver.CheckLogin(ctx, sqlserver.WithLogin(s.Runner, login), inst)
	if login != nil {
		login.Password = ""
	}
	if problem != nil {
		switch problem.Code {
		case api.SQLLoginMissing:
			out.Login = "failed"
			return fail("db_login_failed", problem.Message)
		case api.SQLPermissionMissing:
			out.Login = "ok"
			return fail("db_permission_missing", problem.Message)
		default:
			return fail("db_unreachable", problem.Message)
		}
	}
	out.Login = "ok"
	if res.Version != "" {
		v := res.Version
		out.ServerVersion = &v
	}
	out.DurationMs = a.now().Sub(started).Milliseconds()
	out.Health = &api.DBHealthFacts{LatencyMs: out.DurationMs}
	return out
}
