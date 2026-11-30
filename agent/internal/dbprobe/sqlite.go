package dbprobe

import (
	"bytes"
	"encoding/binary"
	"errors"
	"io"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"

	"github.com/restow-backup/restow/agent/internal/api"
)

// An SQLite database is a file recognised by its header "SQLite format 3\0"
// (docs/DATABASES.md 3.1). Its identity is its path, device and inode, and its
// birth time where the system has one (3.3): a replaced file is another
// database. The probe only reads headers; the backup through the online
// backup API is dbrun's (D5). A folder (S4) is an instance of its own: its
// identity is the folder's, its databases are the SQLite files in it whose
// names match one of the patterns, not recursive, at most SQLiteFolderMax.

var sqliteMagic = []byte("SQLite format 3\x00")

// errNotSQLite: the file is no SQLite database.
var errNotSQLite = errors.New("the file is not an SQLite 3 database")

// errNotRegular: the path is a link, a device, a pipe or a directory. The
// agent opens only a regular file: a link could lead it to a file the
// administrator did not name, and a pipe or device could block the probe.
var errNotRegular = errors.New("the path is not a regular file (links, devices and pipes are not opened)")

// SQLiteFolderMax is how many files of a folder a connection keeps (S4).
const SQLiteFolderMax = 50

// SQLiteDefaultPatterns are a folder's patterns when the connection names none.
var SQLiteDefaultPatterns = []string{"*.db", "*.sqlite", "*.sqlite3"}

// ErrNotSQLite and ErrNotRegular for dbrun.
var (
	ErrNotSQLite  = errNotSQLite
	ErrNotRegular = errNotRegular
)

// errNotFolder: a connection with patterns names a path that is no folder.
var errNotFolder = errors.New("the path is not a folder")

// ProbeSQLite reads an SQLite file's facts (dbrun: before and after a copy).
func ProbeSQLite(path string) (*api.DBSQLiteFacts, error) { return probeSQLite(path) }

// SQLiteMatch says whether a file name matches one of the patterns (without
// regard to case: the same folder may be read on Windows and macOS).
func SQLiteMatch(name string, patterns []string) bool {
	if len(patterns) == 0 {
		patterns = SQLiteDefaultPatterns
	}
	lower := strings.ToLower(name)
	for _, p := range patterns {
		if ok, err := filepath.Match(strings.ToLower(p), lower); err == nil && ok {
			return true
		}
	}
	return false
}

// OpenFolder opens a folder without following a link anywhere on its path
// (dbrun: the folder a restore writes into).
func OpenFolder(path string) (*os.File, error) {
	before, err := os.Lstat(path)
	if err != nil {
		return nil, err
	}
	if !before.IsDir() {
		return nil, errNotFolder
	}
	dir, err := openNoFollow(path)
	if err != nil {
		return nil, err
	}
	info, err := dir.Stat()
	if err != nil || !info.IsDir() || !os.SameFile(before, info) {
		_ = dir.Close()
		return nil, errNotFolder
	}
	return dir, nil
}

// ProbeSQLiteFolder lists a folder's SQLite files (S4): regular files only,
// no link followed, recognised by the header, not by the name alone.
func ProbeSQLiteFolder(path string, patterns []string) (*api.DBSQLiteFacts, error) {
	dir, err := OpenFolder(path)
	if err != nil {
		return nil, err
	}
	defer func() { _ = dir.Close() }()
	info, err := dir.Stat()
	if err != nil {
		return nil, err
	}
	entries, err := dir.ReadDir(-1)
	if err != nil {
		return nil, err
	}
	sort.Slice(entries, func(i, j int) bool { return entries[i].Name() < entries[j].Name() })
	facts := &api.DBSQLiteFacts{Path: path, Kind: "folder", Files: []api.DBSQLiteFile{}}
	modified := info.ModTime().UTC().Format(time.RFC3339)
	facts.ModifiedAt = &modified
	facts.Inode, facts.Device, facts.CreatedAt = fileIdentity(dir, info)
	for _, e := range entries {
		if !e.Type().IsRegular() || !SQLiteMatch(e.Name(), patterns) {
			continue
		}
		file, err := probeSQLite(filepath.Join(path, e.Name()))
		if err != nil {
			continue
		}
		if len(facts.Files) == SQLiteFolderMax {
			facts.Truncated = true
			break
		}
		facts.SizeBytes += file.SizeBytes
		facts.Files = append(facts.Files, api.DBSQLiteFile{Name: e.Name(), SizeBytes: file.SizeBytes, Inode: file.Inode, ModifiedAt: file.ModifiedAt})
	}
	return facts, nil
}

func probeSQLite(path string) (*api.DBSQLiteFacts, error) {
	before, err := os.Lstat(path)
	if err != nil {
		return nil, err
	}
	if !before.Mode().IsRegular() {
		return nil, errNotRegular
	}
	f, err := openNoFollow(path)
	if err != nil {
		return nil, err
	}
	defer func() { _ = f.Close() }()
	info, err := f.Stat()
	if err != nil {
		return nil, err
	}
	// The file opened is the file looked at (not replaced in between).
	if !info.Mode().IsRegular() || !os.SameFile(before, info) {
		return nil, errNotRegular
	}
	header := make([]byte, 100)
	if _, err := io.ReadFull(f, header); err != nil {
		return nil, errNotSQLite
	}
	if !bytes.Equal(header[:16], sqliteMagic) {
		return nil, errNotSQLite
	}
	pageSize := int(binary.BigEndian.Uint16(header[16:18]))
	if pageSize == 1 {
		pageSize = 65536
	}
	facts := &api.DBSQLiteFacts{Path: path, SizeBytes: info.Size(), PageSize: pageSize}
	modified := info.ModTime().UTC().Format(time.RFC3339)
	facts.ModifiedAt = &modified
	facts.Inode, facts.Device, facts.CreatedAt = fileIdentity(f, info)
	return facts, nil
}
