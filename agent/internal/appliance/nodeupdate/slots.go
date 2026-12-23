package nodeupdate

import (
	"encoding/json"
	"fmt"
	"regexp"
	"sort"
	"strings"
)

// The GPT partition types of the appliance (UAPI Discoverable Partitions, x86-64).
const (
	TypeESP        = "c12a7328-f81f-11d2-ba4b-00a0c93ec93b"
	TypeRoot       = "4f68bce3-e8cd-4db1-96e7-fbcaf984b709"
	TypeRootVerity = "2c7357ed-ebd2-46d9-aec1-23d437ec2bf5"
)

// EmptyLabel marks a slot that holds no complete system (UAPI convention, as systemd-repart
// creates slot B and as an update leaves a slot while it writes it).
const EmptyLabel = "_empty"

// SlotLabel is the label of a slot that holds version v (as the image names slot A).
func SlotLabel(v string) string { return "restow-node_" + v }

// LsblkArgs are the arguments of the lsblk call ParseLayout reads.
var LsblkArgs = []string{"--json", "--bytes", "--output", "PATH,PKNAME,TYPE,PARTN,PARTTYPE,PARTUUID,PARTLABEL,SIZE"}

// Partition is one partition of the system disk.
type Partition struct {
	Path     string
	Number   int
	PartUUID string
	Label    string
	Size     int64
}

// Slot is a root partition with its verity partition.
type Slot struct {
	Root, Verity Partition
}

// Version is the version the slot's label names, or "" for an empty slot.
func (s Slot) Version() string {
	v, ok := strings.CutPrefix(s.Root.Label, "restow-node_")
	if !ok || !ValidVersion(v) || s.Verity.Label != s.Root.Label {
		return ""
	}
	return v
}

// Layout is the system disk as the update sees it.
type Layout struct {
	Disk    string
	ESP     Partition
	Running Slot
	Other   Slot
}

type lsblkDevice struct {
	Path      string        `json:"path"`
	PKName    *string       `json:"pkname"`
	Type      string        `json:"type"`
	PartN     json.Number   `json:"partn"`
	PartType  *string       `json:"parttype"`
	PartUUID  *string       `json:"partuuid"`
	PartLabel *string       `json:"partlabel"`
	Size      json.Number   `json:"size"`
	Children  []lsblkDevice `json:"children"`
}

func str(p *string) string {
	if p == nil {
		return ""
	}
	return strings.ToLower(strings.TrimSpace(*p))
}

func flatten(devices []lsblkDevice, out *[]lsblkDevice) {
	for _, d := range devices {
		*out = append(*out, d)
		flatten(d.Children, out)
	}
}

var rootHashRe = regexp.MustCompile(`(?:^|\s)roothash=([0-9a-fA-F]{64})(?:\s|$)`)

// RootHashOf reads the root hash the running system was started with from its kernel command line.
func RootHashOf(cmdline string) (string, error) {
	m := rootHashRe.FindStringSubmatch(cmdline)
	if m == nil {
		return "", fmt.Errorf("the kernel command line names no root hash")
	}
	return strings.ToLower(m[1]), nil
}

var hexRe = regexp.MustCompile(`^[0-9a-f]{64}$`)

// PartitionUUIDs are the UUIDs of a slot's root and verity partitions, derived from its root hash
// (the first and the second half), as the image build sets them and as the initrd finds them.
func PartitionUUIDs(rootHash string) (root, verity string, err error) {
	h := strings.ToLower(strings.TrimSpace(rootHash))
	if !hexRe.MatchString(h) {
		return "", "", fmt.Errorf("not a root hash: %q", rootHash)
	}
	format := func(s string) string {
		return s[0:8] + "-" + s[8:12] + "-" + s[12:16] + "-" + s[16:20] + "-" + s[20:32]
	}
	return format(h[:32]), format(h[32:]), nil
}

// ParseLayout finds the running slot (its root partition carries the UUID of the root hash the
// system started with), the other slot and the ESP on the same disk.
func ParseLayout(lsblkJSON []byte, runningRootHash string) (*Layout, error) {
	var doc struct {
		Blockdevices []lsblkDevice `json:"blockdevices"`
	}
	if err := json.Unmarshal(lsblkJSON, &doc); err != nil {
		return nil, fmt.Errorf("lsblk: %w", err)
	}
	var all []lsblkDevice
	flatten(doc.Blockdevices, &all)
	rootUUID, _, err := PartitionUUIDs(runningRootHash)
	if err != nil {
		return nil, err
	}
	disk := ""
	for _, d := range all {
		if d.Type == "part" && str(d.PartType) == TypeRoot && str(d.PartUUID) == rootUUID {
			disk = str(d.PKName)
		}
	}
	if disk == "" {
		return nil, fmt.Errorf("no partition carries the running root hash's UUID %s", rootUUID)
	}
	var esps, roots, verities []Partition
	for _, d := range all {
		if d.Type != "part" || str(d.PKName) != disk {
			continue
		}
		n, _ := d.PartN.Int64()
		size, _ := d.Size.Int64()
		p := Partition{Path: d.Path, Number: int(n), PartUUID: str(d.PartUUID), Label: strings.TrimSpace(deref(d.PartLabel)), Size: size}
		switch str(d.PartType) {
		case TypeESP:
			esps = append(esps, p)
		case TypeRoot:
			roots = append(roots, p)
		case TypeRootVerity:
			verities = append(verities, p)
		}
	}
	byNumber := func(ps []Partition) {
		sort.Slice(ps, func(i, j int) bool { return ps[i].Number < ps[j].Number })
	}
	byNumber(roots)
	byNumber(verities)
	if len(esps) != 1 || len(roots) != 2 || len(verities) != 2 {
		return nil, fmt.Errorf("the system disk has %d ESP, %d root and %d verity partitions, not 1, 2 and 2 (is the second slot made yet?)",
			len(esps), len(roots), len(verities))
	}
	layout := &Layout{Disk: "/dev/" + strings.TrimPrefix(disk, "/dev/"), ESP: esps[0]}
	for i := range roots {
		slot := Slot{Root: roots[i], Verity: verities[i]}
		if roots[i].PartUUID == rootUUID {
			layout.Running = slot
		} else {
			layout.Other = slot
		}
	}
	if layout.Running.Root.Path == "" || layout.Other.Root.Path == "" {
		return nil, fmt.Errorf("both root partitions carry the running root hash's UUID")
	}
	return layout, nil
}

func deref(p *string) string {
	if p == nil {
		return ""
	}
	return *p
}
