package store

import (
	"bufio"
	"errors"
	"fmt"
	"hash/crc32"
	"io"
	"os"
	"strconv"
	"strings"
	"sync"
	"time"
)

// journal is the append-only record of lock dates: one line per change,
// `<unix seconds>\t<key>\t<crc32 of the two>`, fsynced before the write it protects. A line whose
// checksum does not match (a torn write at a power cut) is skipped; for a key the latest date wins,
// and a date only ever grows, so replaying the journal in any order gives the same locks.
type journal struct {
	mu    sync.Mutex
	file  *os.File
	until map[string]time.Time
}

func journalLine(key string, until time.Time) string {
	body := strconv.FormatInt(until.Unix(), 10) + "\t" + key
	return fmt.Sprintf("%s\t%08x\n", body, crc32.ChecksumIEEE([]byte(body)))
}

func parseJournalLine(line string) (string, time.Time, bool) {
	last := strings.LastIndexByte(line, '\t')
	if last <= 0 {
		return "", time.Time{}, false
	}
	body, sum := line[:last], line[last+1:]
	want, err := strconv.ParseUint(sum, 16, 32)
	if err != nil || uint32(want) != crc32.ChecksumIEEE([]byte(body)) {
		return "", time.Time{}, false
	}
	first := strings.IndexByte(body, '\t')
	if first <= 0 {
		return "", time.Time{}, false
	}
	seconds, err := strconv.ParseInt(body[:first], 10, 64)
	if err != nil {
		return "", time.Time{}, false
	}
	return body[first+1:], time.Unix(seconds, 0).UTC(), true
}

// openJournal reads every valid line of path and opens it for appending.
func openJournal(path string) (*journal, int, error) {
	j := &journal{until: map[string]time.Time{}}
	skipped := 0
	if existing, err := os.Open(path); err == nil {
		reader := bufio.NewReader(existing)
		for {
			line, err := reader.ReadString('\n')
			if line != "" {
				if key, until, ok := parseJournalLine(strings.TrimSuffix(line, "\n")); ok {
					j.raise(key, until)
				} else {
					skipped++
				}
			}
			if errors.Is(err, io.EOF) {
				break
			}
			if err != nil {
				existing.Close()
				return nil, 0, err
			}
		}
		existing.Close()
	} else if !errors.Is(err, os.ErrNotExist) {
		return nil, 0, err
	}
	file, err := os.OpenFile(path, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o600)
	if err != nil {
		return nil, 0, err
	}
	j.file = file
	return j, skipped, nil
}

func (j *journal) raise(key string, until time.Time) bool {
	if current, ok := j.until[key]; ok && !until.After(current) {
		return false
	}
	j.until[key] = until
	return true
}

// lockedUntil returns the lock date of key, the zero time when it has none.
func (j *journal) lockedUntil(key string) time.Time {
	j.mu.Lock()
	defer j.mu.Unlock()
	return j.until[key]
}

// extend records until for key when it is later than the current date, durably. It reports
// whether the date changed.
func (j *journal) extend(key string, until time.Time) (bool, error) {
	until = until.UTC().Truncate(time.Second)
	j.mu.Lock()
	defer j.mu.Unlock()
	if current, ok := j.until[key]; ok && !until.After(current) {
		return false, nil
	}
	if _, err := j.file.WriteString(journalLine(key, until)); err != nil {
		return false, err
	}
	if err := j.file.Sync(); err != nil {
		return false, err
	}
	j.until[key] = until
	return true, nil
}

func (j *journal) close() error {
	j.mu.Lock()
	defer j.mu.Unlock()
	return j.file.Close()
}
