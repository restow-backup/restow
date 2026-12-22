package pool

import (
	"bufio"
	"encoding/json"
	"fmt"
	"strconv"
	"strings"
	"time"
)

// Readers of the tools' output, as btrfs-progs 6.x and lsblk print it (fixtures in testdata are
// recorded from them).

// Device is one device of the pool (`btrfs filesystem show --raw`).
type Device struct {
	DevID   int    `json:"devid"`
	Path    string `json:"path"`
	Size    int64  `json:"size"`
	Used    int64  `json:"used"`
	Missing bool   `json:"missing"`
	// Errors are its counters from `btrfs device stats`.
	Errors DeviceErrors `json:"errors"`
}

// DeviceErrors are the error counters of one device since the pool was made.
type DeviceErrors struct {
	Write      int64 `json:"write"`
	Read       int64 `json:"read"`
	Flush      int64 `json:"flush"`
	Corruption int64 `json:"corruption"`
	Generation int64 `json:"generation"`
}

// Total is the sum of all counters.
func (e DeviceErrors) Total() int64 {
	return e.Write + e.Read + e.Flush + e.Corruption + e.Generation
}

// Show is what `btrfs filesystem show --raw <mount>` says.
type Show struct {
	Label   string
	UUID    string
	Total   int
	Devices []Device
}

// ParseShow reads `btrfs filesystem show --raw`.
func ParseShow(out string) (Show, error) {
	var s Show
	scanner := bufio.NewScanner(strings.NewReader(out))
	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		switch {
		case strings.HasPrefix(line, "Label:"):
			// Label: 'restow-data'  uuid: 3aa7…
			if i := strings.Index(line, "uuid:"); i >= 0 {
				s.UUID = strings.TrimSpace(line[i+len("uuid:"):])
				s.Label = strings.Trim(strings.TrimSpace(line[len("Label:"):i]), "'")
			}
		case strings.HasPrefix(line, "Total devices"):
			fields := strings.Fields(line)
			if len(fields) >= 3 {
				s.Total, _ = strconv.Atoi(fields[2])
			}
		case strings.HasPrefix(line, "devid"):
			// devid    1 size 314572800 used 109051904 path /dev/loop0
			// devid    2 size 0 used 0 path <missing disk> MISSING
			fields := strings.Fields(line)
			d := Device{}
			for i := 0; i+1 < len(fields); i++ {
				switch fields[i] {
				case "devid":
					d.DevID, _ = strconv.Atoi(fields[i+1])
				case "size":
					d.Size, _ = strconv.ParseInt(fields[i+1], 10, 64)
				case "used":
					d.Used, _ = strconv.ParseInt(fields[i+1], 10, 64)
				case "path":
					d.Path = strings.Join(fields[i+1:], " ")
				}
			}
			if strings.HasSuffix(d.Path, "MISSING") || strings.Contains(d.Path, "<missing disk>") {
				d.Missing = true
				d.Path = ""
			}
			s.Devices = append(s.Devices, d)
		}
	}
	if s.UUID == "" {
		return s, fmt.Errorf("btrfs filesystem show: no file system in the output")
	}
	return s, nil
}

// ParseStats reads `btrfs --format json device stats`, by devid.
func ParseStats(out []byte) (map[int]DeviceErrors, error) {
	var doc struct {
		Stats []struct {
			DevID      int   `json:"devid"`
			Write      int64 `json:"write_io_errs"`
			Read       int64 `json:"read_io_errs"`
			Flush      int64 `json:"flush_io_errs"`
			Corruption int64 `json:"corruption_errs"`
			Generation int64 `json:"generation_errs"`
		} `json:"device-stats"`
	}
	if err := json.Unmarshal(out, &doc); err != nil {
		return nil, fmt.Errorf("btrfs device stats: %w", err)
	}
	stats := map[int]DeviceErrors{}
	for _, s := range doc.Stats {
		stats[s.DevID] = DeviceErrors{Write: s.Write, Read: s.Read, Flush: s.Flush, Corruption: s.Corruption, Generation: s.Generation}
	}
	return stats, nil
}

// Usage is what `btrfs filesystem usage -b` says about the pool as a whole.
type Usage struct {
	DeviceSize    int64
	DeviceMissing int64
	Used          int64
	FreeEstimated int64
	// Profiles per block group type ("Data", "Metadata", "System"), e.g. ["RAID1"] or, after a
	// degraded write, ["single", "RAID1"].
	Profiles map[string][]string
}

// MixedProfiles is true when a type has more than one profile: data written while degraded is
// not mirrored until a balance converts it.
func (u Usage) MixedProfiles() bool {
	for _, profiles := range u.Profiles {
		if len(profiles) > 1 {
			return true
		}
	}
	return false
}

// Unmirrored is true when any type is stored without a mirror (single or DUP on one disk).
func (u Usage) Unmirrored() bool {
	for kind, profiles := range u.Profiles {
		if kind == "System" {
			continue
		}
		for _, p := range profiles {
			if p == "single" || p == "DUP" {
				return true
			}
		}
	}
	return false
}

// ParseUsage reads `btrfs filesystem usage -b`.
func ParseUsage(out string) Usage {
	u := Usage{Profiles: map[string][]string{}}
	num := func(value string) int64 {
		fields := strings.Fields(value)
		if len(fields) == 0 {
			return 0
		}
		n, _ := strconv.ParseInt(fields[0], 10, 64)
		return n
	}
	scanner := bufio.NewScanner(strings.NewReader(out))
	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		key, value, ok := strings.Cut(line, ":")
		if !ok {
			continue
		}
		switch strings.TrimSpace(key) {
		case "Device size":
			u.DeviceSize = num(value)
		case "Device missing":
			u.DeviceMissing = num(value)
		case "Used":
			u.Used = num(value)
		case "Free (estimated)":
			u.FreeEstimated = num(value)
		default:
			// Data,RAID1: Size:67108864, Used:0 (0.00%)
			if kind, profile, ok := strings.Cut(key, ","); ok && !strings.Contains(kind, " ") {
				u.Profiles[kind] = append(u.Profiles[kind], profile)
			}
		}
	}
	return u
}

// Scrub is the last scrub (`btrfs scrub status -R`).
type Scrub struct {
	Started       time.Time `json:"started"`
	Status        string    `json:"status"`
	Duration      string    `json:"duration"`
	Bytes         int64     `json:"bytes"`
	Corrected     int64     `json:"corrected"`
	Uncorrectable int64     `json:"uncorrectable"`
	// Errors are the errors found (checksum, read, verify, super).
	Errors int64 `json:"errors"`
}

// ParseScrub reads `btrfs scrub status -R`; ok is false when no scrub ran yet.
func ParseScrub(out string, location *time.Location) (Scrub, bool) {
	var s Scrub
	found := false
	scanner := bufio.NewScanner(strings.NewReader(out))
	for scanner.Scan() {
		key, value, ok := strings.Cut(strings.TrimSpace(scanner.Text()), ":")
		if !ok {
			continue
		}
		value = strings.TrimSpace(value)
		n, _ := strconv.ParseInt(value, 10, 64)
		switch strings.TrimSpace(key) {
		case "Scrub started":
			if t, err := time.ParseInLocation("Mon Jan _2 15:04:05 2006", value, location); err == nil {
				s.Started, found = t.UTC(), true
			}
		case "Status":
			s.Status = value
		case "Duration":
			s.Duration = value
		case "data_bytes_scrubbed", "tree_bytes_scrubbed":
			s.Bytes += n
		case "corrected_errors":
			s.Corrected = n
		case "uncorrectable_errors":
			s.Uncorrectable = n
		case "csum_errors", "read_errors", "verify_errors", "super_errors":
			s.Errors += n
		}
	}
	return s, found
}

// lsblk is the part of `lsblk -J -b -o …` the discovery reads.
type lsblkDevice struct {
	Name        string        `json:"name"`
	Path        string        `json:"path"`
	Size        int64         `json:"size"`
	Type        string        `json:"type"`
	Model       *string       `json:"model"`
	Serial      *string       `json:"serial"`
	WWN         *string       `json:"wwn"`
	Rota        bool          `json:"rota"`
	Tran        *string       `json:"tran"`
	RM          bool          `json:"rm"`
	RO          bool          `json:"ro"`
	FSType      *string       `json:"fstype"`
	Label       *string       `json:"label"`
	Mountpoints []*string     `json:"mountpoints"`
	Children    []lsblkDevice `json:"children"`
}

// LsblkArgs are the arguments the discovery runs lsblk with.
var LsblkArgs = []string{"-J", "-b", "-o", "NAME,PATH,SIZE,TYPE,MODEL,SERIAL,WWN,ROTA,TRAN,RM,RO,FSTYPE,LABEL,MOUNTPOINTS"}

func str(p *string) string {
	if p == nil {
		return ""
	}
	return strings.TrimSpace(*p)
}

// ParseDisks reads `lsblk` (LsblkArgs) into whole disks: no partitions, no removable or
// read-only media, nothing smaller than minSize. A disk that is mounted, carries a file system or
// has partitions is listed with what holds it (InUse); the pool's own disks name the pool.
func ParseDisks(out []byte, minSize int64) ([]Disk, error) {
	var doc struct {
		Devices []lsblkDevice `json:"blockdevices"`
	}
	if err := json.Unmarshal(out, &doc); err != nil {
		return nil, fmt.Errorf("lsblk: %w", err)
	}
	var disks []Disk
	for _, d := range doc.Devices {
		if d.Type != "disk" || d.RM || d.RO || d.Size < minSize {
			continue
		}
		disk := Disk{
			Path: d.Path, Size: d.Size, Model: str(d.Model), Serial: str(d.Serial), WWN: str(d.WWN),
			Rotational: d.Rota, Transport: str(d.Tran),
		}
		switch {
		case str(d.Label) == Label && str(d.FSType) == "btrfs":
			disk.InUse = "the data pool"
		case mounted(d):
			disk.InUse = "mounted"
		case len(d.Children) > 0:
			disk.InUse = fmt.Sprintf("%d partitions", len(d.Children))
		case str(d.FSType) != "":
			disk.InUse = "holds a " + str(d.FSType) + " file system"
		}
		disks = append(disks, disk)
	}
	return disks, nil
}

func mounted(d lsblkDevice) bool {
	for _, m := range d.Mountpoints {
		if m != nil && *m != "" {
			return true
		}
	}
	for _, c := range d.Children {
		if mounted(c) {
			return true
		}
	}
	return false
}
