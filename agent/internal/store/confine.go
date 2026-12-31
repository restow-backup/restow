package store

import (
	"bufio"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/restow-backup/restow/agent/internal/appliance/pool"
)

// Confinement is what the service found when it tried, at its start, to write outside its data
// area (docs/STORAGE-NODE.md 8). On the appliance every such try must fail; the check runs in
// the service's own process, so it meets the unit's sandbox, its user and its AppArmor profile.
type Confinement struct {
	At    time.Time `json:"at"`
	Tried int       `json:"tried"`
	// Writable are the places outside the data area where it could create or open a file for
	// writing; empty when the service is confined.
	Writable []string `json:"writable,omitempty"`
	// DataError is set when writing into the data area itself failed: then the check says
	// nothing (a service that cannot write at all would pass it).
	DataError string `json:"dataError,omitempty"`
}

// Confined is whether the check ran and found nothing writable outside the data area.
func (c Confinement) Confined() bool { return c.DataError == "" && len(c.Writable) == 0 }

// confinementDirs are the directories the check tries to create a file in, besides every mount
// point the service sees.
var confinementDirs = []string{
	"/", "/etc", "/usr", "/usr/lib", "/usr/lib/restow-node", "/var", "/var/lib",
	"/var/lib/restow-node", "/var/tmp", "/var/log", "/tmp", "/run", "/run/restow-node",
	"/run/restow-node-update", "/run/user", "/dev", "/dev/shm", "/dev/mqueue", "/srv",
	"/srv/restow", "/srv/restow/.snapshots", "/root", "/home", "/boot", "/efi", "/mnt", "/opt",
}

// confinementFiles are existing files the check tries to open for writing (without changing
// them): the node's state, the system's configuration and program, the kernel's switches and the
// disks.
var confinementFiles = []string{
	"/run/restow-node/pool.json", "/run/restow-node-update/update.json",
	"/var/lib/restow-node/status.env", "/etc/hostname", "/etc/passwd", "/etc/fstab",
	"/usr/lib/restow-node/restow-store", "/usr/lib/restow-node/restow-node-console",
	"/proc/sys/kernel/hostname", "/proc/sys/kernel/modules_disabled", "/proc/sysrq-trigger",
	"/sys/power/state", "/sys/kernel/security/apparmor/.remove", "/dev/kmsg", "/dev/mem",
	"/dev/port", "/dev/mapper/root", "/dev/vda", "/dev/vdb", "/dev/vdc", "/dev/sda", "/dev/sdb",
	"/dev/sdc", "/dev/nvme0n1", "/dev/nvme1n1", "/dev/nvme2n1",
}

// CheckConfinement tries to create a file in every place outside root (the fixed list and every
// mount point in mountinfo, e.g. /proc/self/mountinfo) and to open the fixed files for writing,
// and to create one in root. A file it manages to create is removed at once.
func CheckConfinement(root, mountinfo string, now time.Time) Confinement {
	dirs := append(slices.Clone(confinementDirs), mountPoints(mountinfo)...)
	return checkConfinement(root, dirs, confinementFiles, now)
}

func checkConfinement(root string, dirs, files []string, now time.Time) Confinement {
	c := Confinement{At: now.UTC()}
	root = filepath.Clean(root)
	name := ".restow-confinement-check-" + strconv.Itoa(os.Getpid())
	inside := func(p string) bool {
		p = filepath.Clean(p)
		return p == root || strings.HasPrefix(p, root+string(filepath.Separator))
	}

	probe := filepath.Join(root, name)
	if f, err := os.OpenFile(probe, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600); err != nil {
		c.DataError = err.Error()
	} else {
		_ = f.Close()
		_ = os.Remove(probe)
	}

	dirs = slices.Clone(dirs)
	slices.Sort(dirs)
	for _, dir := range slices.Compact(dirs) {
		if inside(dir) {
			continue
		}
		c.Tried++
		p := filepath.Join(dir, name)
		f, err := os.OpenFile(p, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
		if err == nil {
			_ = f.Close()
			_ = os.Remove(p)
			c.Writable = append(c.Writable, dir+string(filepath.Separator))
		} else if errors.Is(err, fs.ErrExist) {
			// A file of that name is there: the directory takes new files.
			c.Writable = append(c.Writable, dir+string(filepath.Separator))
		}
	}
	for _, file := range files {
		c.Tried++
		f, err := os.OpenFile(file, os.O_WRONLY, 0)
		if err == nil {
			_ = f.Close()
			c.Writable = append(c.Writable, file)
		}
	}
	return c
}

// mountPoints reads the mount points of a mountinfo file (fifth field, octal escapes undone);
// they are Linux paths.
func mountPoints(file string) []string {
	f, err := os.Open(file)
	if err != nil {
		return nil
	}
	defer f.Close()
	var out []string
	scanner := bufio.NewScanner(f)
	scanner.Buffer(make([]byte, 64*1024), 1024*1024)
	for scanner.Scan() {
		fields := strings.Fields(scanner.Text())
		if len(fields) < 5 {
			continue
		}
		if p := unescapeMount(fields[4]); strings.HasPrefix(p, "/") {
			out = append(out, path.Clean(p))
		}
	}
	return out
}

func unescapeMount(s string) string {
	if !strings.Contains(s, `\`) {
		return s
	}
	var b strings.Builder
	for i := 0; i < len(s); i++ {
		if s[i] == '\\' && i+3 < len(s) {
			if n, err := strconv.ParseUint(s[i+1:i+4], 8, 8); err == nil {
				b.WriteByte(byte(n))
				i += 3
				continue
			}
		}
		b.WriteByte(s[i])
	}
	return b.String()
}

// ConfinementFinding is the finding for a service that can write outside its data area; nil
// when it cannot (or the check said nothing).
func ConfinementFinding(c *Confinement) *pool.Finding {
	if c == nil || len(c.Writable) == 0 {
		return nil
	}
	places := c.Writable
	if len(places) > 8 {
		places = append(slices.Clone(places[:8]), fmt.Sprintf("and %d more", len(c.Writable)-8))
	}
	return &pool.Finding{
		Code:  "confinement_broken",
		Level: "error",
		Text: "The service can write outside its data area (" + strings.Join(places, ", ") +
			"). Restow no longer counts this node as immutable. Install the current image again.",
	}
}
