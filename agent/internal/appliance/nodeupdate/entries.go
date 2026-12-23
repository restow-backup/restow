package nodeupdate

import (
	"fmt"
	"regexp"
	"strconv"
)

// EntryDir is where the kernel images lie on the ESP (systemd-boot's Type #2 entries).
const EntryDir = "EFI/Linux"

// Tries is the number of starts a new entry gets before systemd-boot gives up on it.
const Tries = 3

// Entry is a kernel image on the ESP: restow-node_<v>.efi (good), restow-node_<v>+<left>.efi or
// restow-node_<v>+<left>-<done>.efi (on trial; systemd-boot counts the tries down at each start).
type Entry struct {
	Name    string
	Version string
	// Counting: the entry is on trial. Left: tries left (0: used up, systemd-boot skips it).
	Counting bool
	Left     int
	Done     int
}

var entryRe = regexp.MustCompile(`^restow-node_(.+?)(?:\+(\d+)(?:-(\d+))?)?\.efi$`)

// ParseEntry reads an entry's name; ok is false for any other file.
func ParseEntry(name string) (Entry, bool) {
	m := entryRe.FindStringSubmatch(name)
	if m == nil || !ValidVersion(m[1]) {
		return Entry{}, false
	}
	e := Entry{Name: name, Version: m[1]}
	if m[2] != "" {
		e.Counting = true
		e.Left, _ = strconv.Atoi(m[2])
		if m[3] != "" {
			e.Done, _ = strconv.Atoi(m[3])
		}
	}
	return e, true
}

// Good reports whether the entry was marked good.
func (e Entry) Good() bool { return !e.Counting }

// UsedUp reports whether the entry used all its tries without being marked good.
func (e Entry) UsedUp() bool { return e.Counting && e.Left == 0 }

// GoodName is the name of the entry once marked good.
func GoodName(version string) string { return fmt.Sprintf("restow-node_%s.efi", version) }

// TrialName is the name of a new entry with all its tries.
func TrialName(version string) string { return fmt.Sprintf("restow-node_%s+%d.efi", version, Tries) }
