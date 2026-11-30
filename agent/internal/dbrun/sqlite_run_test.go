//go:build !windows

package dbrun

import (
	"context"
	"database/sql"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"github.com/restow-backup/restow/agent/internal/api"
	"github.com/restow-backup/restow/agent/internal/dbprobe"
	"github.com/restow-backup/restow/agent/internal/restic"
)

// SQLite backups and restores on the agent (docs/DATABASES.md 5.4, D5 S4)
// against the real restic: the online copy of a database in WAL mode while a
// connection keeps changes in the WAL, a folder with patterns, the restore
// into a new file and its refusals. Skipped without restic.

func sqliteRepo(t *testing.T) (restic.Runner, string) {
	t.Helper()
	if _, err := exec.LookPath("restic"); err != nil {
		t.Skip("restic is not installed")
	}
	repo := t.TempDir()
	runner := restic.Runner{Bin: "restic", CacheDir: t.TempDir(), TmpDir: t.TempDir()}
	init := runner
	init.Repo, init.Password = repo, "repo-pass"
	if res, err := init.Command(context.Background(), restic.CommandOptions{Name: "init", Args: []string{"init"}}); err != nil || res.Err() != nil {
		t.Fatalf("restic init: %v %v", err, res.Err())
	}
	return runner, repo
}

func sqliteExec(t *testing.T, db *sql.DB, statements ...string) {
	t.Helper()
	for _, s := range statements {
		if _, err := db.Exec(s); err != nil {
			t.Fatalf("%s: %v", s, err)
		}
	}
}

func sqliteOpen(t *testing.T, path string) *sql.DB {
	t.Helper()
	db, err := sql.Open("sqlite", sqliteURI(path, false))
	if err != nil {
		t.Fatal(err)
	}
	db.SetMaxOpenConns(1)
	t.Cleanup(func() { _ = db.Close() })
	return db
}

func sqliteRows(t *testing.T, path string) []string {
	t.Helper()
	db, err := sql.Open("sqlite", sqliteURI(path, true))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	rows, err := db.Query("SELECT item FROM orders ORDER BY id")
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	var out []string
	for rows.Next() {
		var s string
		_ = rows.Scan(&s)
		out = append(out, s)
	}
	return out
}

// claim: DB-009
func TestAgentCopiesAnSQLiteFileInWALModeAndRestoresItIntoANewFile(t *testing.T) {
	runner, repo := sqliteRepo(t)
	dir := t.TempDir()
	path := filepath.Join(dir, "app.db")
	live := sqliteOpen(t, path)
	sqliteExec(t, live,
		"PRAGMA journal_mode=WAL",
		"PRAGMA wal_autocheckpoint=0",
		"CREATE TABLE orders (id INTEGER PRIMARY KEY, item TEXT)",
		"CREATE INDEX orders_item ON orders (item)",
		"CREATE VIEW cheap AS SELECT * FROM orders",
		"CREATE TRIGGER orders_ai AFTER INSERT ON orders BEGIN SELECT 1; END",
		"INSERT INTO orders VALUES (1, 'tea'), (2, 'cake')",
	)
	// The rows are in the WAL only (no checkpoint): the copy must hold them.
	if info, err := os.Stat(path + "-wal"); err != nil || info.Size() == 0 {
		t.Fatalf("no WAL: %v", err)
	}
	facts, err := dbprobe.ProbeSQLite(path)
	if err != nil {
		t.Fatal(err)
	}
	key := SQLiteInstanceKey(facts)
	self, _ := os.Executable()
	spec := &api.DBRunSpec{RunID: "r1", Kind: "backup", MaxDurationSeconds: 600, Repository: &api.DBRunRepository{URL: repo, RepositoryPassword: "repo-pass"}}
	spec.Connection = api.DBRunConnection{ConnectionID: "c1", Engine: "sqlite", Path: &path, InstanceKey: &key}
	spec.Connection.Selection.Mode = "all"
	deps := Deps{Restic: runner, Self: self, CopyDir: t.TempDir()}
	report := Backup(context.Background(), spec, deps)
	if report.Status != "succeeded" || report.Error != nil || len(report.Backups) != 1 {
		t.Fatalf("backup: %+v %+v", report, report.Error)
	}
	b := report.Backups[0]
	if b.Name != "app.db" || b.FileName != "sqlite/app.db" || len(b.SnapshotID) != 64 || b.OID == nil || *b.OID != *facts.Inode {
		t.Fatalf("backup %+v", b)
	}
	if b.Objects["table"] != 1 || b.Objects["index"] != 1 || b.Objects["view"] != 1 || b.Objects["trigger"] != 1 {
		t.Fatalf("objects %v", b.Objects)
	}
	if report.Instance == nil || report.Instance.SQLite == nil || report.Instance.SQLite.Path != path || !strings.HasPrefix(report.Instance.ServerVersion, "SQLite 3.") {
		t.Fatalf("instance %+v", report.Instance)
	}
	// The source stays as it was: no new file beside it, the WAL still there.
	entries, _ := os.ReadDir(dir)
	if len(entries) != 3 {
		t.Fatalf("the folder holds %v", entries)
	}
	// And the copy is gone from the agent's folder.
	if left, _ := os.ReadDir(deps.CopyDir); len(left) != 0 {
		t.Fatalf("left behind %v", left)
	}

	dumper := runner
	dumper.Repo, dumper.Password = repo, "repo-pass"
	deps.ReadDump = func(ctx context.Context, w io.Writer) error {
		return dumper.Dump(ctx, b.SnapshotID, "/"+b.FileName, w, 0, restic.DumpOptions{})
	}
	restore := *spec
	restore.Kind, restore.Repository = "restore", nil
	restore.Restore = &api.DBRunRestore{FileName: b.FileName, SHA256: b.SHA256, TargetName: "app.restored.db"}
	done := Restore(context.Background(), &restore, deps)
	if done.Status != "succeeded" || done.TargetOID == nil {
		t.Fatalf("restore: %+v %+v", done, done.Error)
	}
	if rows := sqliteRows(t, filepath.Join(dir, "app.restored.db")); strings.Join(rows, ",") != "tea,cake" {
		t.Fatalf("restored rows %v", rows)
	}
	info, _ := os.Stat(filepath.Join(dir, "app.restored.db"))
	orig, _ := os.Stat(path)
	if info.Mode().Perm() != orig.Mode().Perm()&0o666 {
		t.Fatalf("mode %v, the original's %v", info.Mode(), orig.Mode())
	}

	// Never over a file, never under a name with a folder in it, never a
	// backup with another hash: and nothing is left of a refused restore.
	for name, want := range map[string]string{"app.db": "db_restore_name_taken", "../x.db": "db_restore_failed", "a\\b.db": "db_restore_failed"} {
		r := restore
		r.Restore = &api.DBRunRestore{FileName: b.FileName, SHA256: b.SHA256, TargetName: name}
		if got := Restore(context.Background(), &r, deps); got.Error == nil || got.Error.Code != want {
			t.Fatalf("%s: %+v", name, got.Error)
		}
	}
	wrong := restore
	wrong.Restore = &api.DBRunRestore{FileName: b.FileName, SHA256: strings.Repeat("0", 64), TargetName: "wrong.db"}
	if got := Restore(context.Background(), &wrong, deps); got.Error == nil || got.Error.Code != "db_backup_mismatch" {
		t.Fatalf("mismatch: %+v", got.Error)
	}
	if _, err := os.Lstat(filepath.Join(dir, "wrong.db")); !os.IsNotExist(err) {
		t.Fatalf("the refused restore left its file: %v", err)
	}
	// A link in the target's place is not written through.
	victim := filepath.Join(t.TempDir(), "victim")
	_ = os.WriteFile(victim, []byte("keep"), 0o600)
	_ = os.Symlink(victim, filepath.Join(dir, "linked.db"))
	linked := restore
	linked.Restore = &api.DBRunRestore{FileName: b.FileName, SHA256: b.SHA256, TargetName: "linked.db"}
	if got := Restore(context.Background(), &linked, deps); got.Error == nil || got.Error.Code != "db_restore_name_taken" {
		t.Fatalf("link: %+v", got.Error)
	}
	if raw, _ := os.ReadFile(victim); string(raw) != "keep" {
		t.Fatal("the restore wrote through a link")
	}

	// A file replaced under the path (renamed over it) is another database.
	_ = live.Close()
	again := sqliteOpen(t, path+".new")
	sqliteExec(t, again, "CREATE TABLE other (id INTEGER)")
	_ = again.Close()
	if err := os.Rename(path+".new", path); err != nil {
		t.Fatal(err)
	}
	if got := Backup(context.Background(), spec, deps); got.Error == nil || got.Error.Code != "db_instance_changed" || len(got.Backups) != 0 {
		t.Fatalf("replaced: %+v", got.Error)
	}
}

// claim: DB-009
func TestAgentBacksUpTheSQLiteFilesOfAFolderThatMatchItsPatterns(t *testing.T) {
	runner, repo := sqliteRepo(t)
	dir := t.TempDir()
	for _, name := range []string{"one.db", "two.SQLITE"} {
		sqliteExec(t, sqliteOpen(t, filepath.Join(dir, name)), "CREATE TABLE orders (id INTEGER PRIMARY KEY, item TEXT)", "INSERT INTO orders VALUES (1, '"+name+"')")
	}
	// Named like a database but no SQLite file, and an SQLite file of another name.
	_ = os.WriteFile(filepath.Join(dir, "notes.db"), []byte("not a database"), 0o600)
	sqliteExec(t, sqliteOpen(t, filepath.Join(dir, "cache.bin")), "CREATE TABLE c (id INTEGER)")
	_ = os.Symlink(filepath.Join(dir, "one.db"), filepath.Join(dir, "link.db"))
	self, _ := os.Executable()
	spec := &api.DBRunSpec{RunID: "r2", Kind: "backup", MaxDurationSeconds: 600, Repository: &api.DBRunRepository{URL: repo, RepositoryPassword: "repo-pass"}}
	spec.Connection = api.DBRunConnection{ConnectionID: "c2", Engine: "sqlite", Path: &dir, PathPatterns: []string{"*.db", "*.sqlite"}}
	spec.Connection.Selection.Mode = "all"
	report := Backup(context.Background(), spec, Deps{Restic: runner, Self: self, CopyDir: t.TempDir()})
	if report.Status != "succeeded" || len(report.Backups) != 2 {
		t.Fatalf("backup: %+v %+v", report, report.Error)
	}
	if report.Backups[0].Name != "one.db" || report.Backups[1].Name != "two.SQLITE" || report.Backups[1].FileName != "sqlite/two.SQLITE" {
		t.Fatalf("backups %+v", report.Backups)
	}
	if len(report.Instance.Databases) != 2 || report.Instance.SQLite.Path != dir {
		t.Fatalf("instance %+v", report.Instance)
	}
	// Excluded by the selection: not copied.
	spec.Connection.Selection.Mode = "all"
	spec.Connection.Selection.Exclude = []string{"one.db"}
	if r := Backup(context.Background(), spec, Deps{Restic: runner, Self: self, CopyDir: t.TempDir()}); len(r.Backups) != 1 || r.Backups[0].Name != "two.SQLITE" {
		t.Fatalf("exclude: %+v", r.Backups)
	}
}

func TestSQLiteRestoreNames(t *testing.T) {
	for name, ok := range map[string]bool{
		"app.db": true, "app.restored-20261130T101500Z.db": true, "ä.db": true,
		"": false, ".": false, "..": false, "a/b": false, `a\b`: false, "a:b": false, " a": false, "a.": false, "a\x00b": false, strings.Repeat("a", 256): false,
	} {
		if ValidSQLiteName(name) != ok {
			t.Errorf("%q: want %v", name, ok)
		}
	}
}
