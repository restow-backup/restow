package dbrun

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"strings"

	sqlite "modernc.org/sqlite"

	"github.com/restow-backup/restow/agent/internal/api"
	"github.com/restow-backup/restow/agent/internal/dbprobe"
	"github.com/restow-backup/restow/agent/internal/restic"
)

// SQLite backups and restores on the agent (docs/DATABASES.md 5.4, D5 S4).
// A file is copied with SQLite's online backup API (consistent while the
// application writes, also in WAL mode) into a private folder of the agent's
// temporary folder, passed to restic and deleted. The source is opened read
// only, never through a link, and must be the same file before and after the
// copy. A restore writes a new file, never over an existing one.

// SQLiteMaxBytes is the largest file the agent copies (5.4).
const SQLiteMaxBytes int64 = 20 << 30

// sqliteSpaceMargin: the copy needs the file's size plus this much free.
const sqliteSpaceMargin int64 = 64 << 20

// sqliteBusyMs is how long SQLite waits for a lock before it reports busy.
const sqliteBusyMs = 10000

// sqliteFile is one file of a run.
type sqliteFile struct {
	name  string // its name in the connection (the base name)
	path  string
	facts *api.DBSQLiteFacts
}

// sqliteURI is the URI SQLite opens a file under (read only for a source).
func sqliteURI(path string, readOnly bool) string {
	p := filepath.ToSlash(path)
	if runtime.GOOS == "windows" && !strings.HasPrefix(p, "/") {
		p = "/" + p
	}
	q := url.Values{}
	if readOnly {
		q.Set("mode", "ro")
	}
	q.Add("_pragma", fmt.Sprintf("busy_timeout(%d)", sqliteBusyMs))
	return (&url.URL{Scheme: "file", Path: p, RawQuery: q.Encode()}).String()
}

// sqliteFileName is a backup's file in the snapshot (core dbDumpFileName).
func sqliteFileName(name string) string {
	return "sqlite/" + strings.NewReplacer("/", "_", `\`, "_").Replace(name)
}

// sqliteInstance reads what a run works on: the file, or the folder and its
// files (at most dbprobe.SQLiteFolderMax).
func sqliteInstance(c api.DBRunConnection) (*api.DBSQLiteFacts, []sqliteFile, error) {
	if c.Path == nil || *c.Path == "" {
		return nil, nil, failf("db_engine_unsupported", "the connection names no file")
	}
	path := *c.Path
	if c.PathPatterns != nil {
		facts, err := dbprobe.ProbeSQLiteFolder(path, c.PathPatterns)
		if err != nil {
			return nil, nil, sqliteOpenFailure(err)
		}
		files := make([]sqliteFile, 0, len(facts.Files))
		for _, f := range facts.Files {
			files = append(files, sqliteFile{name: f.Name, path: filepath.Join(path, f.Name)})
		}
		return facts, files, nil
	}
	facts, err := dbprobe.ProbeSQLite(path)
	if err != nil {
		return nil, nil, sqliteOpenFailure(err)
	}
	return facts, []sqliteFile{{name: filepath.Base(path), path: path, facts: facts}}, nil
}

func sqliteOpenFailure(err error) error {
	switch {
	case errors.Is(err, dbprobe.ErrNotSQLite), errors.Is(err, dbprobe.ErrNotRegular):
		return failf("db_not_a_database", "%s", err.Error())
	case os.IsNotExist(err), os.IsPermission(err):
		return failf("db_unreachable", "%s", err.Error())
	}
	return failf("db_probe_failed", "%s", err.Error())
}

func sqliteIdentity(f *api.DBSQLiteFacts) *api.DBSQLiteIdentity {
	return &api.DBSQLiteIdentity{Path: f.Path, Device: f.Device, Inode: f.Inode, CreatedAt: f.CreatedAt}
}

// SQLiteInstanceKey is core dbInstanceKey of an SQLite file or folder.
func SQLiteInstanceKey(f *api.DBSQLiteFacts) string {
	return "sqlite:" + f.Path + ":" + deref(f.Device) + ":" + deref(f.Inode) + ":" + deref(f.CreatedAt)
}

func sameSQLiteFile(a, b *api.DBSQLiteFacts) bool {
	return a != nil && b != nil && deref(a.Device) == deref(b.Device) && deref(a.Inode) == deref(b.Inode) && a.Inode != nil
}

// sqliteVersion is the library's SQLite version.
func sqliteVersion() string {
	db, err := sql.Open("sqlite", ":memory:")
	if err != nil {
		return ""
	}
	defer db.Close()
	var v string
	_ = db.QueryRow("SELECT sqlite_version()").Scan(&v)
	return v
}

func (d Deps) copyBase() string {
	if d.CopyDir != "" {
		return d.CopyDir
	}
	if d.Restic.TmpDir != "" {
		return d.Restic.TmpDir
	}
	return os.TempDir()
}

// backupSqlite runs an SQLite backup run.
func backupSqlite(ctx context.Context, spec *api.DBRunSpec, d Deps) api.DBRunFinish {
	out := api.DBRunFinish{Status: "failed", Backups: []api.DBRunBackup{}, Notes: []map[string]any{}}
	fail := func(err error, fallback string) api.DBRunFinish {
		code, msg := codeOf(err, fallback)
		out.Error = &api.DBProbeError{Code: code, Message: msg}
		return out
	}
	base := d.copyBase()
	SweepStale(base, staleAfter, d.now())
	instance, files, err := sqliteInstance(spec.Connection)
	if err != nil {
		return fail(err, "db_unreachable")
	}
	version := sqliteVersion()
	out.Instance = &api.DBRunInstance{SQLite: sqliteIdentity(instance), ServerVersion: "SQLite " + version}
	for i, f := range files {
		oid := instance.Inode
		if f.facts == nil {
			oid = instance.Files[i].Inode
		}
		out.Instance.Databases = append(out.Instance.Databases, struct {
			Name string  `json:"name"`
			OID  *string `json:"oid"`
		}{f.name, oid})
	}
	if key := spec.Connection.InstanceKey; key != nil && *key != "" && *key != SQLiteInstanceKey(instance) {
		return fail(failf("db_instance_changed", "another file or folder lies under the path"), "")
	}
	if instance.Truncated {
		names := make([]string, 0, len(instance.Files))
		for _, f := range instance.Files {
			names = append(names, f.Name)
		}
		out.Notes = append(out.Notes, map[string]any{"code": "db_sqlite_too_many_files", "max": dbprobe.SQLiteFolderMax, "files": names})
	}
	if spec.Repository == nil {
		return fail(failf("db_snapshot_failed", "the run has no repository"), "")
	}
	tmp, err := PrivateDir(base, "restow-db-sqlite-")
	if err != nil {
		return fail(err, "db_dump_failed")
	}
	defer os.RemoveAll(tmp)
	r := d.runner(spec, tmp)
	tags := []string{"restow-db", "restow-db-engine=sqlite", "restow-db-connection=" + spec.Connection.ConnectionID, "restow-db-run=" + spec.RunID}
	failed, done, wanted := 0, 0, 0
	for i, f := range files {
		if !selected(spec.Connection, f.name) {
			continue
		}
		wanted++
		oid := out.Instance.Databases[i].OID
		b, err := copyOne(ctx, d, r, tmp, f, tags)
		if err != nil {
			code, msg := codeOf(err, "db_dump_failed")
			if code == "db_too_large_for_sqlite_copy" {
				wanted--
				out.Notes = append(out.Notes, map[string]any{"database": f.name, "result": "skipped", "code": code, "message": clip(msg, 500)})
				continue
			}
			failed++
			out.Notes = append(out.Notes, map[string]any{"database": f.name, "result": "failed", "code": code, "message": clip(msg, 500)})
			continue
		}
		b.Kind, b.Name, b.OID = "database", f.name, oid
		v := version
		b.ToolVersion = &v
		out.Backups = append(out.Backups, *b)
		out.Notes = append(out.Notes, map[string]any{"database": f.name, "result": "backed_up", "snapshotId": b.SnapshotID})
		done++
	}
	switch {
	case failed == 0:
		out.Status = "succeeded"
	case done > 0:
		out.Status = "partial"
		out.Error = &api.DBProbeError{Code: "db_dump_failed", Message: fmt.Sprintf("%d of %d copies failed", failed, wanted)}
	default:
		out.Error = &api.DBProbeError{Code: "db_dump_failed", Message: fmt.Sprintf("%d of %d copies failed", failed, wanted)}
	}
	return out
}

// copyOne copies one file with the online backup API and backs the copy up.
func copyOne(ctx context.Context, d Deps, r *restic.Runner, tmp string, f sqliteFile, tags []string) (*api.DBRunBackup, error) {
	started := d.now().UTC()
	before, err := dbprobe.ProbeSQLite(f.path)
	if err != nil {
		return nil, sqliteOpenFailure(err)
	}
	if before.SizeBytes > SQLiteMaxBytes {
		return nil, failf("db_too_large_for_sqlite_copy", "the file has %d bytes, more than the %d a copy may have", before.SizeBytes, SQLiteMaxBytes)
	}
	if free, err := freeBytes(tmp); err == nil && free < before.SizeBytes+sqliteSpaceMargin {
		return nil, failf("db_no_space", "the copy needs %d bytes in %s, %d are free", before.SizeBytes+sqliteSpaceMargin, tmp, free)
	}
	copyPath := filepath.Join(tmp, "copy-"+randomName()+".sqlite")
	defer os.Remove(copyPath)
	defer os.Remove(copyPath + "-journal")
	if err := onlineCopy(ctx, f.path, copyPath); err != nil {
		return nil, err
	}
	after, err := dbprobe.ProbeSQLite(f.path)
	if err != nil || !sameSQLiteFile(before, after) {
		return nil, failf("db_instance_changed", "the file was replaced while it was copied")
	}
	objects, err := sqliteObjects(copyPath)
	if err != nil {
		return nil, failf("db_dump_failed", "the copy cannot be read: %v", err)
	}
	statsPath := filepath.Join(tmp, "stats-"+randomName()+".json")
	specPath := filepath.Join(tmp, "spec-"+randomName()+".json")
	defer os.Remove(statsPath)
	defer os.Remove(specPath)
	b, _ := json.Marshal(StreamSpec{InputFile: copyPath, StatsPath: statsPath})
	if err := os.WriteFile(specPath, b, 0o600); err != nil {
		return nil, err
	}
	file := sqliteFileName(f.name)
	argv := []string{"backup", "--json", "--host", "restow-db", "--stdin-from-command", "--stdin-filename", file}
	for _, tag := range tags {
		argv = append(argv, "--tag", tag)
	}
	argv = append(argv, "--", d.Self, "db-stream", "--spec", specPath)
	snapshot := ""
	res, err := r.Command(ctx, restic.CommandOptions{Name: "backup", Args: argv, OnStdoutLine: func(line []byte) {
		if sum, ok := restic.ParseBackupSummary(line); ok {
			snapshot = sum.SnapshotID
		}
	}})
	var stats StreamStats
	raw, rerr := os.ReadFile(statsPath)
	if rerr != nil || json.Unmarshal(raw, &stats) != nil || !stats.OK {
		msg := stats.Stderr
		if msg == "" {
			msg = "the copy could not be read"
		}
		return nil, failf("db_dump_failed", "%s", msg)
	}
	if err != nil || res.Err() != nil || snapshot == "" {
		return nil, failf("db_snapshot_failed", "restic kept no snapshot of the copy")
	}
	return &api.DBRunBackup{SnapshotID: snapshot, FileName: file, SHA256: stats.SHA256, Bytes: stats.Bytes, Objects: objects, StartedAt: started, FinishedAt: d.now().UTC()}, nil
}

// backuper is the driver connection's online backup (modernc.org/sqlite).
type backuper interface {
	NewBackup(dstURI string) (*sqlite.Backup, error)
}

// onlineCopy copies src into dst in one step: SQLite holds one read
// transaction for the whole copy, so the copy is one consistent state.
func onlineCopy(ctx context.Context, src, dst string) error {
	db, err := sql.Open("sqlite", sqliteURI(src, true))
	if err != nil {
		return failf("db_dump_failed", "%v", err)
	}
	defer db.Close()
	conn, err := db.Conn(ctx)
	if err != nil {
		return failf("db_unreachable", "the file cannot be opened: %v", err)
	}
	defer conn.Close()
	return conn.Raw(func(dc any) error {
		bk, ok := dc.(backuper)
		if !ok {
			return failf("db_dump_failed", "the SQLite library has no online backup")
		}
		b, err := bk.NewBackup(sqliteURI(dst, false))
		if err != nil {
			return failf("db_dump_failed", "the copy cannot be created: %v", err)
		}
		for {
			if err := ctx.Err(); err != nil {
				_ = b.Finish()
				return err
			}
			more, err := b.Step(-1)
			if err != nil {
				_ = b.Finish()
				if strings.Contains(err.Error(), "busy") || strings.Contains(err.Error(), "locked") {
					return failf("db_sqlite_busy", "the file stayed locked: %v", err)
				}
				return failf("db_dump_failed", "the copy failed: %v", err)
			}
			if !more {
				break
			}
		}
		if err := b.Finish(); err != nil {
			return failf("db_dump_failed", "the copy failed: %v", err)
		}
		return nil
	})
}

// sqliteObjects counts the copy's tables, indexes, triggers and views (5.5).
func sqliteObjects(path string) (map[string]int, error) {
	db, err := sql.Open("sqlite", sqliteURI(path, true))
	if err != nil {
		return nil, err
	}
	defer db.Close()
	rows, err := db.Query("SELECT type, count(*) FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' GROUP BY type")
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := map[string]int{}
	for rows.Next() {
		var kind string
		var n int
		if err := rows.Scan(&kind, &n); err != nil {
			return nil, err
		}
		out[kind] = n
	}
	return out, rows.Err()
}

// ValidSQLiteName: a restored file's name is one plain name of at most 255
// bytes, without folder, control character or a character Windows refuses.
func ValidSQLiteName(name string) bool {
	if name == "" || len(name) > 255 || name == "." || name == ".." || strings.TrimSpace(name) != name || strings.HasSuffix(name, ".") {
		return false
	}
	for _, r := range name {
		if r < 0x20 || r == 0x7f || strings.ContainsRune(`/\:*?"<>|`, r) {
			return false
		}
	}
	return true
}

// restoreSqlite writes a backup into a new file (S4): in the target folder,
// or the folder of the connection; never over an existing file.
func restoreSqlite(ctx context.Context, spec *api.DBRunSpec, d Deps) api.DBRunFinish {
	out := api.DBRunFinish{Status: "failed", Backups: []api.DBRunBackup{}, Notes: []map[string]any{}}
	fail := func(err error, fallback string) api.DBRunFinish {
		code, msg := codeOf(err, fallback)
		out.Error = &api.DBProbeError{Code: code, Message: msg}
		return out
	}
	if spec.Restore == nil {
		return fail(failf("db_restore_failed", "the run has no backup to restore"), "")
	}
	name := spec.Restore.TargetName
	if !ValidSQLiteName(name) {
		return fail(failf("db_restore_failed", "the new file's name is not valid"), "")
	}
	c := spec.Connection
	if c.Path == nil || *c.Path == "" {
		return fail(failf("db_engine_unsupported", "the connection names no file"), "")
	}
	folder := spec.Restore.TargetFolder
	like := ""
	if folder == "" {
		if c.PathPatterns != nil {
			folder = *c.Path
		} else {
			folder = filepath.Dir(*c.Path)
			like = *c.Path
		}
	}
	if !filepath.IsAbs(folder) {
		return fail(failf("db_restore_failed", "the target folder is not an absolute path"), "")
	}
	if d.ReadDump == nil {
		return fail(failf("db_restore_failed", "the agent cannot read the backup from the server"), "")
	}
	dir, err := dbprobe.OpenFolder(folder)
	if err != nil {
		return fail(failf("db_restore_failed", "the target folder cannot be used: %v", err), "")
	}
	defer dir.Close()
	target := filepath.Join(folder, name)
	f, err := createNew(dir, name, target)
	if err != nil {
		if os.IsExist(err) {
			return fail(failf("db_restore_name_taken", "a file of that name exists"), "")
		}
		return fail(failf("db_restore_failed", "the new file cannot be created: %v", err), "")
	}
	created, _ := f.Stat()
	hash := sha256.New()
	dumpErr := d.ReadDump(ctx, io.MultiWriter(hash, f))
	syncErr := f.Sync()
	closeErr := f.Close()
	remove := func() {
		// Only the file this run created: the same file, still under the name.
		if now, err := os.Lstat(target); err == nil && created != nil && os.SameFile(now, created) {
			_ = os.Remove(target)
		}
	}
	switch {
	case dumpErr != nil:
		remove()
		return fail(failf("db_restore_failed", "the backup could not be read: %v", dumpErr), "")
	case hex.EncodeToString(hash.Sum(nil)) != spec.Restore.SHA256:
		remove()
		return fail(failf("db_backup_mismatch", "the backup's SHA-256 differs from the one recorded"), "")
	case syncErr != nil || closeErr != nil:
		remove()
		return fail(failf("db_restore_failed", "the new file could not be written"), "")
	}
	if err := sqliteCheck(target); err != nil {
		remove()
		return fail(failf("db_restore_failed", "the restored file is not a sound SQLite database: %v", err), "")
	}
	matchOwner(target, like, dir)
	facts, err := dbprobe.ProbeSQLite(target)
	if err == nil {
		out.TargetOID = facts.Inode
	}
	out.Notes = append(out.Notes, map[string]any{"path": target})
	out.Status = "succeeded"
	return out
}

// sqliteCheck runs SQLite's quick check on a restored file.
func sqliteCheck(path string) error {
	db, err := sql.Open("sqlite", sqliteURI(path, true))
	if err != nil {
		return err
	}
	defer db.Close()
	var result string
	if err := db.QueryRow("PRAGMA quick_check").Scan(&result); err != nil {
		return err
	}
	if result != "ok" {
		return errors.New(clip(result, 300))
	}
	return nil
}
