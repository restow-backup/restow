// Package nodeupdate keeps the storage node appliance up to date (docs/STORAGE-NODE.md 9): A/B
// system slots, a release the node fetches itself and checks against the release key compiled
// into it, boot counting with a fallback to the slot that ran before.
//
// Restow cannot install anything on the node: the node asks the release page, never the server
// that writes backups to it, so a server that is taken over is not a node that is taken over.
//
// The parts of a release, each listed with its SHA-256 in the release's signed agent-SHA256SUMS:
//
//	node/restow-node-root_<v>_amd64.erofs   the read-only system (dm-verity protected)
//	node/restow-node-verity_<v>_amd64.img   its verity hash tree
//	node/restow-node_<v>_amd64.roothash     the root hash, which names the slot's partitions
//	node/restow-node_<v>_amd64.efi          the kernel image signed for Secure Boot, with the
//	                                        root hash in its command line
//
// An update writes the root and its hash tree into the slot that is not running, gives the slot's
// partitions the UUIDs derived from the root hash and the label restow-node_<v>, and puts the kernel
// image onto the EFI system partition as restow-node_<v>+3.efi: systemd-boot starts the newest
// entry and counts its tries down. Once the new system has started cleanly, the node marks its
// entry good (renames it to restow-node_<v>.efi). An entry that used up its three tries is not
// started again: the machine falls back to the other slot, and the version is not tried again.
package nodeupdate

import (
	"bufio"
	"fmt"
	"regexp"
	"strconv"
	"strings"
)

// File is one part of a release with its signed SHA-256.
type File struct {
	Name   string // the asset name, without the node/ folder
	SHA256 string
}

// Release is a version of the appliance with all four parts.
type Release struct {
	Version  string
	Root     File
	Verity   File
	RootHash File
	Kernel   File
}

var nodeLine = regexp.MustCompile(`^([0-9a-fA-F]{64})\s+\*?node/(\S+)$`)

var partNames = []struct {
	re  *regexp.Regexp
	set func(*Release, File)
}{
	{regexp.MustCompile(`^restow-node-root_(.+)_amd64\.erofs$`), func(r *Release, f File) { r.Root = f }},
	{regexp.MustCompile(`^restow-node-verity_(.+)_amd64\.img$`), func(r *Release, f File) { r.Verity = f }},
	{regexp.MustCompile(`^restow-node_(.+)_amd64\.roothash$`), func(r *Release, f File) { r.RootHash = f }},
	{regexp.MustCompile(`^restow-node_(.+)_amd64\.efi$`), func(r *Release, f File) { r.Kernel = f }},
}

// ParseSums reads the appliance's parts from a release's checksum list. A list without them (a
// release built without the node) or with parts of two versions is an error.
func ParseSums(text string) (*Release, error) {
	rel := &Release{}
	scanner := bufio.NewScanner(strings.NewReader(text))
	for scanner.Scan() {
		match := nodeLine.FindStringSubmatch(strings.TrimSpace(scanner.Text()))
		if match == nil {
			continue
		}
		for _, part := range partNames {
			name := part.re.FindStringSubmatch(match[2])
			if name == nil {
				continue
			}
			if !ValidVersion(name[1]) {
				return nil, fmt.Errorf("checksums: %s names no version", match[2])
			}
			if rel.Version != "" && rel.Version != name[1] {
				return nil, fmt.Errorf("checksums: parts of versions %s and %s", rel.Version, name[1])
			}
			rel.Version = name[1]
			part.set(rel, File{Name: match[2], SHA256: strings.ToLower(match[1])})
		}
	}
	if rel.Version == "" {
		return nil, fmt.Errorf("checksums: this release has no storage node system")
	}
	for _, f := range []File{rel.Root, rel.Verity, rel.RootHash, rel.Kernel} {
		if f.Name == "" {
			return nil, fmt.Errorf("checksums: the storage node system of %s is incomplete", rel.Version)
		}
	}
	return rel, nil
}

var versionRe = regexp.MustCompile(`^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$`)

// ValidVersion reports whether v is a release version (1.2.3 or 1.2.3-rc.1).
func ValidVersion(v string) bool { return versionRe.MatchString(v) }

// CompareVersions orders two release versions like semantic versioning: -1, 0 or 1. A version
// that is not one sorts below every version.
func CompareVersions(a, b string) int {
	ma, mb := versionRe.FindStringSubmatch(a), versionRe.FindStringSubmatch(b)
	switch {
	case ma == nil && mb == nil:
		return 0
	case ma == nil:
		return -1
	case mb == nil:
		return 1
	}
	for i := 1; i <= 3; i++ {
		x, _ := strconv.Atoi(ma[i])
		y, _ := strconv.Atoi(mb[i])
		if x != y {
			if x < y {
				return -1
			}
			return 1
		}
	}
	// A pre-release sorts below its release.
	switch {
	case ma[4] == mb[4]:
		return 0
	case ma[4] == "":
		return 1
	case mb[4] == "":
		return -1
	}
	return comparePre(ma[4], mb[4])
}

func comparePre(a, b string) int {
	pa, pb := strings.Split(a, "."), strings.Split(b, ".")
	for i := 0; i < len(pa) && i < len(pb); i++ {
		na, ea := strconv.Atoi(pa[i])
		nb, eb := strconv.Atoi(pb[i])
		switch {
		case ea == nil && eb == nil:
			if na != nb {
				if na < nb {
					return -1
				}
				return 1
			}
		case ea == nil:
			return -1
		case eb == nil:
			return 1
		default:
			if c := strings.Compare(pa[i], pb[i]); c != 0 {
				return c
			}
		}
	}
	switch {
	case len(pa) < len(pb):
		return -1
	case len(pa) > len(pb):
		return 1
	}
	return 0
}
