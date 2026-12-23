package nodeupdate

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"time"
)

// Device is a partition opened for writing or reading (an *os.File on the node).
type Device interface {
	io.Reader
	io.Writer
	io.Closer
	Sync() error
}

// System is what the updater does on the machine.
type System interface {
	// Cmdline is the kernel command line (/proc/cmdline).
	Cmdline() (string, error)
	// Lsblk runs lsblk with LsblkArgs.
	Lsblk(ctx context.Context) ([]byte, error)
	// SetPartition gives partition `number` of `disk` a UUID and a label.
	SetPartition(ctx context.Context, disk string, number int, uuid, label string) error
	// OpenPartition opens a partition: for writing from its start, or for reading.
	OpenPartition(path string, write bool) (Device, error)
	// DropCache asks the kernel to forget its cached pages of a partition, so that reading it
	// back reads the disk (best effort).
	DropCache(path string)
	// MountESP mounts the EFI system partition read-write and returns its folder.
	MountESP(ctx context.Context, dev string) (dir string, unmount func() error, err error)
	// SystemState waits for the start to finish and returns systemd's state ("running",
	// "degraded", ...).
	SystemState(ctx context.Context) (string, error)
	Reboot(ctx context.Context) error
}

// Updater keeps one node up to date.
type Updater struct {
	Sys      System
	Src      Source
	StateDir string
	// Running is the version of the running system (/usr/share/restow-node/VERSION).
	Running string
	Now     func() time.Time
	// Log gets one line per step (the journal).
	Log io.Writer
	// PublicFile: where the state is published for the node's service ("" = nowhere).
	PublicFile string
}

// save writes the state and publishes it.
func (u *Updater) save(st State) error {
	if err := SaveState(u.StateDir, st); err != nil {
		return err
	}
	if u.PublicFile != "" {
		if err := WritePublic(u.PublicFile, st, LoadSettings(u.StateDir)); err != nil {
			u.logf("publishing the update state: %v", err)
		}
	}
	return nil
}

func (u *Updater) now() time.Time {
	if u.Now != nil {
		return u.Now()
	}
	return time.Now()
}

func (u *Updater) logf(format string, args ...any) {
	if u.Log != nil {
		fmt.Fprintf(u.Log, format+"\n", args...)
	}
}

func (u *Updater) layout(ctx context.Context) (*Layout, error) {
	cmdline, err := u.Sys.Cmdline()
	if err != nil {
		return nil, err
	}
	hash, err := RootHashOf(cmdline)
	if err != nil {
		return nil, err
	}
	raw, err := u.Sys.Lsblk(ctx)
	if err != nil {
		return nil, fmt.Errorf("lsblk: %w", err)
	}
	return ParseLayout(raw, hash)
}

// Outcome is what a check did.
type Outcome string

const (
	OutcomeCurrent Outcome = "current" // nothing newer
	OutcomeStaged  Outcome = "staged"  // a newer version waits in the other slot
	OutcomeSkipped Outcome = "skipped" // the newer version fell back before; not tried again
)

// Check asks the release page for the newest version and, when it is newer than the running one,
// writes it into the other slot and adds its kernel image to the boot menu on trial. The machine
// starts it at the next restart (RestartIfDue). The state records the result, also a failure.
func (u *Updater) Check(ctx context.Context) (Outcome, error) {
	st, err := LoadState(u.StateDir)
	if err != nil {
		return "", err
	}
	st.Running = u.Running
	st.LastCheck = u.now().UTC()
	outcome, err := u.check(ctx, &st)
	if err != nil {
		st.LastError = err.Error()
	} else {
		st.LastError = ""
	}
	if saveErr := u.save(st); saveErr != nil && err == nil {
		err = saveErr
	}
	return outcome, err
}

func (u *Updater) check(ctx context.Context, st *State) (Outcome, error) {
	if st.Staged != "" && CompareVersions(st.Staged, u.Running) <= 0 {
		st.Staged = ""
	}
	layout, err := u.layout(ctx)
	if err != nil {
		return "", err
	}
	rel, err := u.Src.Latest(ctx)
	if err != nil {
		return "", err
	}
	st.Latest = rel.Version
	if CompareVersions(rel.Version, u.Running) <= 0 {
		u.logf("version %s is current (newest release %s)", u.Running, rel.Version)
		return OutcomeCurrent, nil
	}
	if st.failed(rel.Version) {
		u.logf("version %s did not start here before; it is not tried again", rel.Version)
		return OutcomeSkipped, nil
	}
	if st.Staged == rel.Version && layout.Other.Version() == rel.Version {
		if ok, err := u.hasTrialEntry(ctx, layout, rel.Version); err != nil {
			return "", err
		} else if ok {
			return OutcomeStaged, nil
		}
	}
	if err := u.stage(ctx, layout, rel); err != nil {
		st.Staged = ""
		return "", err
	}
	st.Staged = rel.Version
	u.logf("version %s is written to %s and starts at the next restart", rel.Version, layout.Other.Root.Path)
	return OutcomeStaged, nil
}

func (u *Updater) hasTrialEntry(ctx context.Context, layout *Layout, version string) (bool, error) {
	dir, unmount, err := u.Sys.MountESP(ctx, layout.ESP.Path)
	if err != nil {
		return false, err
	}
	defer unmount()
	entries, err := listEntries(dir)
	if err != nil {
		return false, err
	}
	for _, e := range entries {
		if e.Version == version && !e.UsedUp() {
			return true, nil
		}
	}
	return false, nil
}

func listEntries(espDir string) ([]Entry, error) {
	names, err := os.ReadDir(filepath.Join(espDir, EntryDir))
	if err != nil {
		return nil, err
	}
	var entries []Entry
	for _, n := range names {
		if e, ok := ParseEntry(n.Name()); ok && n.Type().IsRegular() {
			entries = append(entries, e)
		}
	}
	return entries, nil
}

// stage writes rel into the other slot. Order matters for a power cut at any point: the boot menu
// first loses every entry but the running one, the slot is marked empty while it is written, and
// the new entry is added last, only after everything it needs is on disk and checked.
func (u *Updater) stage(ctx context.Context, layout *Layout, rel *Release) error {
	other := layout.Other
	kernel, err := u.fetchKernel(ctx, rel)
	if err != nil {
		return err
	}
	defer os.Remove(kernel)
	rootHash, err := u.fetchRootHash(ctx, rel)
	if err != nil {
		return err
	}
	rootUUID, verityUUID, err := PartitionUUIDs(rootHash)
	if err != nil {
		return err
	}

	if err := u.pruneEntries(ctx, layout); err != nil {
		return err
	}
	for _, p := range []Partition{other.Root, other.Verity} {
		if err := u.Sys.SetPartition(ctx, layout.Disk, p.Number, p.PartUUID, EmptyLabel); err != nil {
			return fmt.Errorf("mark %s empty: %w", p.Path, err)
		}
	}
	if err := u.writePartition(ctx, rel, rel.Root, other.Root); err != nil {
		return err
	}
	if err := u.writePartition(ctx, rel, rel.Verity, other.Verity); err != nil {
		return err
	}
	label := SlotLabel(rel.Version)
	if err := u.Sys.SetPartition(ctx, layout.Disk, other.Root.Number, rootUUID, label); err != nil {
		return fmt.Errorf("name %s: %w", other.Root.Path, err)
	}
	if err := u.Sys.SetPartition(ctx, layout.Disk, other.Verity.Number, verityUUID, label); err != nil {
		return fmt.Errorf("name %s: %w", other.Verity.Path, err)
	}
	return u.addEntry(ctx, layout, rel.Version, kernel)
}

// pruneEntries removes every kernel image but the running system's (an older version's, whose
// slot is about to be written, and a staged one that was never started).
func (u *Updater) pruneEntries(ctx context.Context, layout *Layout) error {
	dir, unmount, err := u.Sys.MountESP(ctx, layout.ESP.Path)
	if err != nil {
		return err
	}
	defer unmount()
	entries, err := listEntries(dir)
	if err != nil {
		return err
	}
	for _, e := range entries {
		if e.Version == u.Running {
			continue
		}
		if err := os.Remove(filepath.Join(dir, EntryDir, e.Name)); err != nil {
			return err
		}
	}
	return syncDir(filepath.Join(dir, EntryDir))
}

func (u *Updater) addEntry(ctx context.Context, layout *Layout, version, kernel string) error {
	dir, unmount, err := u.Sys.MountESP(ctx, layout.ESP.Path)
	if err != nil {
		return err
	}
	defer unmount()
	target := filepath.Join(dir, EntryDir, TrialName(version))
	tmp := target + ".tmp"
	if err := copyFile(kernel, tmp); err != nil {
		os.Remove(tmp)
		return err
	}
	if err := os.Rename(tmp, target); err != nil {
		return err
	}
	return syncDir(filepath.Join(dir, EntryDir))
}

func copyFile(from, to string) error {
	in, err := os.Open(from)
	if err != nil {
		return err
	}
	defer in.Close()
	out, err := os.OpenFile(to, os.O_WRONLY|os.O_CREATE|os.O_TRUNC, 0o644)
	if err != nil {
		return err
	}
	if _, err := io.Copy(out, in); err != nil {
		out.Close()
		return err
	}
	if err := out.Sync(); err != nil {
		out.Close()
		return err
	}
	return out.Close()
}

func syncDir(dir string) error {
	d, err := os.Open(dir)
	if err != nil {
		return err
	}
	defer d.Close()
	_ = d.Sync()
	return nil
}

// ErrHashMismatch: a downloaded part is not the one the signed checksums name.
var ErrHashMismatch = errors.New("does not match the signed checksum")

func (u *Updater) open(ctx context.Context, rel *Release, f File, limit int64) (io.ReadCloser, error) {
	body, size, err := u.Src.Open(ctx, rel, f)
	if err != nil {
		return nil, fmt.Errorf("%s: %w", f.Name, err)
	}
	if size > limit {
		body.Close()
		return nil, fmt.Errorf("%s: %d bytes, more than the %d that fit", f.Name, size, limit)
	}
	return body, nil
}

// copyChecked copies at most limit bytes and fails unless they hash to f.SHA256.
func copyChecked(w io.Writer, r io.Reader, f File, limit int64) (int64, error) {
	h := sha256.New()
	n, err := io.Copy(io.MultiWriter(w, h), io.LimitReader(r, limit+1))
	if err != nil {
		return n, fmt.Errorf("%s: %w", f.Name, err)
	}
	if n > limit {
		return n, fmt.Errorf("%s: more than the %d bytes that fit", f.Name, limit)
	}
	if hex.EncodeToString(h.Sum(nil)) != f.SHA256 {
		return n, fmt.Errorf("%s %w", f.Name, ErrHashMismatch)
	}
	return n, nil
}

// writePartition streams a part into a partition, then reads the written bytes back.
func (u *Updater) writePartition(ctx context.Context, rel *Release, f File, p Partition) error {
	body, err := u.open(ctx, rel, f, p.Size)
	if err != nil {
		return err
	}
	defer body.Close()
	dev, err := u.Sys.OpenPartition(p.Path, true)
	if err != nil {
		return err
	}
	n, err := copyChecked(dev, body, f, p.Size)
	if err == nil {
		err = dev.Sync()
	}
	if cerr := dev.Close(); err == nil {
		err = cerr
	}
	if err != nil {
		return err
	}
	u.Sys.DropCache(p.Path)
	back, err := u.Sys.OpenPartition(p.Path, false)
	if err != nil {
		return err
	}
	defer back.Close()
	if _, err := copyChecked(io.Discard, io.LimitReader(back, n), f, n); err != nil {
		return fmt.Errorf("reading %s back: %w", p.Path, err)
	}
	u.logf("%s written to %s and read back (%d bytes)", f.Name, p.Path, n)
	return nil
}

const maxKernelBytes = 256 << 20

func (u *Updater) fetchKernel(ctx context.Context, rel *Release) (string, error) {
	body, err := u.open(ctx, rel, rel.Kernel, maxKernelBytes)
	if err != nil {
		return "", err
	}
	defer body.Close()
	dir := filepath.Join(u.StateDir, "update-download")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return "", err
	}
	tmp, err := os.CreateTemp(dir, "kernel-*.efi")
	if err != nil {
		return "", err
	}
	_, err = copyChecked(tmp, body, rel.Kernel, maxKernelBytes)
	if err == nil {
		err = tmp.Sync()
	}
	if cerr := tmp.Close(); err == nil {
		err = cerr
	}
	if err != nil {
		os.Remove(tmp.Name())
		return "", err
	}
	return tmp.Name(), nil
}

func (u *Updater) fetchRootHash(ctx context.Context, rel *Release) (string, error) {
	body, err := u.open(ctx, rel, rel.RootHash, 1024)
	if err != nil {
		return "", err
	}
	defer body.Close()
	var buf strings.Builder
	if _, err := copyChecked(&buf, body, rel.RootHash, 1024); err != nil {
		return "", err
	}
	return strings.TrimSpace(buf.String()), nil
}

// ErrUnhealthy: the system on trial did not start cleanly and another, good entry is there to
// fall back to; the caller restarts so that the try counts.
var ErrUnhealthy = errors.New("the system did not start cleanly")

// ErrUnhealthyNoFallback: the system on trial did not start cleanly, but there is nothing to fall
// back to (the first start after the installation): it keeps running and is not restarted, which
// would only start it again.
var ErrUnhealthyNoFallback = errors.New("the system did not start cleanly and has nothing to fall back to")

// BlessResult is what Bless found.
type BlessResult struct {
	// Blessed: the running system was on trial and is now marked good.
	Blessed bool
	// FellBack: versions whose tries were used up (the machine went back to this slot).
	FellBack []string
}

// Bless runs after every start. A version whose tries were used up is recorded as fallen back,
// its entry removed and its slot marked empty. When the running system itself is on trial, it is
// marked good once systemd reports a clean start; otherwise ErrUnhealthy (the caller restarts, so
// the try counts and the machine falls back after the third).
func (u *Updater) Bless(ctx context.Context) (BlessResult, error) {
	var result BlessResult
	st, err := LoadState(u.StateDir)
	if err != nil {
		return result, err
	}
	st.Running = u.Running
	layout, err := u.layout(ctx)
	if err != nil {
		return result, err
	}
	dir, unmount, err := u.Sys.MountESP(ctx, layout.ESP.Path)
	if err != nil {
		return result, err
	}
	defer unmount()
	entries, err := listEntries(dir)
	if err != nil {
		return result, err
	}
	var trial *Entry
	fallback := false
	for i, e := range entries {
		if e.Version != u.Running && e.Good() {
			fallback = true
		}
		switch {
		case e.Version == u.Running:
			if e.Counting {
				trial = &entries[i]
			}
		case e.UsedUp():
			result.FellBack = append(result.FellBack, e.Version)
			if !st.failed(e.Version) {
				st.Failed = append(st.Failed, e.Version)
			}
			st.LastFallback = &Fallback{Version: e.Version, At: u.now().UTC()}
			if st.Staged == e.Version {
				st.Staged = ""
			}
			if err := os.Remove(filepath.Join(dir, EntryDir, e.Name)); err != nil {
				return result, err
			}
			if layout.Other.Version() == e.Version {
				for _, p := range []Partition{layout.Other.Root, layout.Other.Verity} {
					if err := u.Sys.SetPartition(ctx, layout.Disk, p.Number, p.PartUUID, EmptyLabel); err != nil {
						return result, err
					}
				}
			}
			u.logf("version %s did not start cleanly %d times; the node runs %s again", e.Version, Tries, u.Running)
		}
	}
	if st.Staged != "" && CompareVersions(st.Staged, u.Running) <= 0 {
		st.Staged = ""
	}
	if err := syncDir(filepath.Join(dir, EntryDir)); err != nil {
		return result, err
	}
	if trial != nil {
		state, err := u.Sys.SystemState(ctx)
		if err != nil || state != "running" {
			_ = u.save(st)
			if err == nil {
				reason := ErrUnhealthy
				if !fallback {
					reason = ErrUnhealthyNoFallback
				}
				err = fmt.Errorf("%w: systemd reports %q", reason, state)
			}
			return result, err
		}
		if err := os.Rename(filepath.Join(dir, EntryDir, trial.Name), filepath.Join(dir, EntryDir, GoodName(u.Running))); err != nil {
			return result, err
		}
		if err := syncDir(filepath.Join(dir, EntryDir)); err != nil {
			return result, err
		}
		result.Blessed = true
		u.logf("version %s started cleanly and is marked good", u.Running)
	}
	return result, u.save(st)
}

// RestartIfDue restarts the node when a staged version waits and now lies in the restart window.
func (u *Updater) RestartIfDue(ctx context.Context) (bool, error) {
	st, err := LoadState(u.StateDir)
	if err != nil {
		return false, err
	}
	if st.Staged == "" || CompareVersions(st.Staged, u.Running) <= 0 {
		return false, nil
	}
	if !InWindow(LoadSettings(u.StateDir).Window, u.now()) {
		return false, nil
	}
	u.logf("restarting into version %s", st.Staged)
	return true, u.Sys.Reboot(ctx)
}
