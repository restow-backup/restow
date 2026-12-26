package nodeupdate

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/restow-backup/restow/agent/internal/release"
)

func sum(b []byte) string { h := sha256.Sum256(b); return hex.EncodeToString(h[:]) }

// fakeRelease is one version's four parts.
type fakeRelease struct {
	version                    string
	root, verity, kernel, hash []byte
}

func newFakeRelease(version string) fakeRelease {
	h := sha256.Sum256([]byte("root hash of " + version))
	return fakeRelease{
		version: version,
		root:    bytes.Repeat([]byte("R"+version), 3000),
		verity:  bytes.Repeat([]byte("V"+version), 300),
		kernel:  []byte("kernel image " + version),
		hash:    []byte(hex.EncodeToString(h[:]) + "\n"),
	}
}

func (f fakeRelease) rootHash() string { return strings.TrimSpace(string(f.hash)) }

func (f fakeRelease) sums() string {
	v := f.version
	return fmt.Sprintf("%s  linux-amd64/restow-agent\n%s  node/restow-node-root_%s_amd64.erofs\n%s  node/restow-node-verity_%s_amd64.img\n%s  node/restow-node_%s_amd64.roothash\n%s  node/restow-node_%s_amd64.efi\n%s  node/restow-node-installer_%s_amd64.iso\n",
		strings.Repeat("a", 64), sum(f.root), v, sum(f.verity), v, sum(f.hash), v, sum(f.kernel), v, strings.Repeat("b", 64), v)
}

func (f fakeRelease) assets() map[string][]byte {
	v := f.version
	return map[string][]byte{
		"restow-node-root_" + v + "_amd64.erofs": f.root,
		"restow-node-verity_" + v + "_amd64.img": f.verity,
		"restow-node_" + v + "_amd64.roothash":   f.hash,
		"restow-node_" + v + "_amd64.efi":        f.kernel,
	}
}

// memSource serves releases from memory; tamper replaces an asset's bytes.
type memSource struct {
	latest fakeRelease
	tamper map[string][]byte
	err    error
}

func (s *memSource) Latest(context.Context) (*Release, error) {
	if s.err != nil {
		return nil, s.err
	}
	return ParseSums(s.latest.sums())
}

func (s *memSource) Open(_ context.Context, rel *Release, f File) (io.ReadCloser, int64, error) {
	body, ok := s.tamper[f.Name]
	if !ok {
		body, ok = s.latest.assets()[f.Name]
	}
	if !ok || rel.Version != s.latest.version {
		return nil, 0, errors.New("HTTP 404")
	}
	return io.NopCloser(bytes.NewReader(body)), int64(len(body)), nil
}

// fakeSystem: partitions are files, the ESP a folder; lsblk describes them.
type fakeSystem struct {
	t        *testing.T
	dir      string
	running  string // root hash on the command line
	parts    map[int]*Partition
	state    string
	rebooted int
	mounted  int
}

const diskSize = 1 << 20

func newFakeSystem(t *testing.T, running fakeRelease) *fakeSystem {
	dir := t.TempDir()
	s := &fakeSystem{t: t, dir: dir, running: running.rootHash(), state: "running", parts: map[int]*Partition{}}
	rootUUID, verityUUID, _ := PartitionUUIDs(running.rootHash())
	s.parts[1] = &Partition{Number: 1, PartUUID: "11111111-1111-1111-1111-111111111111", Label: "ESP", Size: diskSize}
	s.parts[2] = &Partition{Number: 2, PartUUID: rootUUID, Label: SlotLabel(running.version), Size: diskSize}
	s.parts[3] = &Partition{Number: 3, PartUUID: verityUUID, Label: SlotLabel(running.version), Size: diskSize}
	s.parts[4] = &Partition{Number: 4, PartUUID: "44444444-4444-4444-4444-444444444444", Label: EmptyLabel, Size: diskSize}
	s.parts[5] = &Partition{Number: 5, PartUUID: "55555555-5555-5555-5555-555555555555", Label: EmptyLabel, Size: diskSize}
	for n, p := range s.parts {
		p.Path = filepath.Join(dir, fmt.Sprintf("sda%d", n))
		if err := os.WriteFile(p.Path, nil, 0o600); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.MkdirAll(filepath.Join(dir, "esp", EntryDir), 0o755); err != nil {
		t.Fatal(err)
	}
	// The installed system, already marked good.
	s.putEntry(GoodName(running.version), running.kernel)
	return s
}

func (s *fakeSystem) putEntry(name string, body []byte) {
	if err := os.WriteFile(filepath.Join(s.dir, "esp", EntryDir, name), body, 0o644); err != nil {
		s.t.Fatal(err)
	}
}

func (s *fakeSystem) entries() []string {
	names, _ := os.ReadDir(filepath.Join(s.dir, "esp", EntryDir))
	var out []string
	for _, n := range names {
		out = append(out, n.Name())
	}
	slices.Sort(out)
	return out
}

func (s *fakeSystem) Cmdline() (string, error) {
	return "roothash=" + s.running + " root=/dev/mapper/root ro quiet", nil
}

func (s *fakeSystem) Lsblk(context.Context) ([]byte, error) {
	types := map[int]string{1: TypeESP, 2: TypeRoot, 3: TypeRootVerity, 4: TypeRoot, 5: TypeRootVerity}
	var children []string
	for n := 1; n <= 5; n++ {
		p := s.parts[n]
		children = append(children, fmt.Sprintf(`{"path":%q,"pkname":"sda","type":"part","partn":%d,"parttype":%q,"partuuid":%q,"partlabel":%q,"size":%d}`,
			p.Path, n, types[n], p.PartUUID, p.Label, p.Size))
	}
	return []byte(`{"blockdevices":[{"path":"/dev/sda","pkname":null,"type":"disk","partn":null,"parttype":null,"partuuid":null,"partlabel":null,"size":5242880,"children":[` +
		strings.Join(children, ",") + `]}]}`), nil
}

func (s *fakeSystem) SetPartition(_ context.Context, disk string, n int, uuid, label string) error {
	if disk != "/dev/sda" {
		return fmt.Errorf("disk %s", disk)
	}
	s.parts[n].PartUUID, s.parts[n].Label = uuid, label
	return nil
}

type fileDevice struct{ *os.File }

func (s *fakeSystem) OpenPartition(path string, write bool) (Device, error) {
	if write {
		f, err := os.OpenFile(path, os.O_WRONLY, 0)
		return fileDevice{f}, err
	}
	f, err := os.Open(path)
	return fileDevice{f}, err
}

func (s *fakeSystem) DropCache(string) {}

func (s *fakeSystem) MountESP(_ context.Context, dev string) (string, func() error, error) {
	if dev != s.parts[1].Path {
		return "", nil, fmt.Errorf("ESP %s", dev)
	}
	s.mounted++
	return filepath.Join(s.dir, "esp"), func() error { s.mounted--; return nil }, nil
}

func (s *fakeSystem) SystemState(context.Context) (string, error) { return s.state, nil }

func (s *fakeSystem) Reboot(context.Context) error { s.rebooted++; return nil }

// boot simulates a start of the newest entry with tries left (systemd-boot counts one down).
func (s *fakeSystem) boot(rels ...fakeRelease) {
	entries := s.entries()
	var best *Entry
	for _, n := range entries {
		e, _ := ParseEntry(n)
		if e.UsedUp() {
			continue
		}
		if best == nil || CompareVersions(e.Version, best.Version) > 0 {
			c := e
			best = &c
		}
	}
	if best == nil {
		s.t.Fatal("nothing to boot")
	}
	if best.Counting {
		next := fmt.Sprintf("restow-node_%s+%d-%d.efi", best.Version, best.Left-1, best.Done+1)
		if err := os.Rename(filepath.Join(s.dir, "esp", EntryDir, best.Name), filepath.Join(s.dir, "esp", EntryDir, next)); err != nil {
			s.t.Fatal(err)
		}
	}
	for _, r := range rels {
		if r.version == best.Version {
			s.running = r.rootHash()
		}
	}
}

func updater(sys *fakeSystem, src Source, running string, state string) *Updater {
	return &Updater{Sys: sys, Src: src, StateDir: state, Running: running, Now: func() time.Time {
		return time.Date(2027, 1, 10, 3, 35, 0, 0, time.Local)
	}}
}

func TestParseSums(t *testing.T) {
	r := newFakeRelease("0.7.1")
	rel, err := ParseSums(r.sums())
	if err != nil {
		t.Fatal(err)
	}
	if rel.Version != "0.7.1" || rel.Kernel.Name != "restow-node_0.7.1_amd64.efi" || rel.Root.SHA256 != sum(r.root) {
		t.Fatalf("%+v", rel)
	}
	if _, err := ParseSums(strings.Repeat("a", 64) + "  linux-amd64/restow-agent\n"); err == nil {
		t.Fatal("a release without the node must be refused")
	}
	mixed := strings.Replace(r.sums(), "restow-node_0.7.1_amd64.efi", "restow-node_0.7.2_amd64.efi", 1)
	if _, err := ParseSums(mixed); err == nil {
		t.Fatal("parts of two versions must be refused")
	}
	incomplete := strings.Replace(r.sums(), "node/restow-node_0.7.1_amd64.roothash", "other/x", 1)
	if _, err := ParseSums(incomplete); err == nil {
		t.Fatal("an incomplete release must be refused")
	}
}

func TestCompareVersions(t *testing.T) {
	for _, c := range []struct {
		a, b string
		want int
	}{
		{"0.7.1", "0.7.0", 1}, {"0.7.0", "0.7.0", 0}, {"0.10.0", "0.9.9", 1},
		{"1.0.0-rc.1", "1.0.0", -1}, {"1.0.0-rc.2", "1.0.0-rc.10", -1}, {"x", "0.1.0", -1},
	} {
		if got := CompareVersions(c.a, c.b); got != c.want {
			t.Errorf("CompareVersions(%s, %s) = %d, want %d", c.a, c.b, got, c.want)
		}
	}
}

func TestEntriesAndWindow(t *testing.T) {
	for name, want := range map[string]Entry{
		"restow-node_0.7.1.efi":     {Name: "restow-node_0.7.1.efi", Version: "0.7.1"},
		"restow-node_0.7.1+3.efi":   {Name: "restow-node_0.7.1+3.efi", Version: "0.7.1", Counting: true, Left: 3},
		"restow-node_0.7.1+0-3.efi": {Name: "restow-node_0.7.1+0-3.efi", Version: "0.7.1", Counting: true, Done: 3},
	} {
		got, ok := ParseEntry(name)
		if !ok || got != want {
			t.Errorf("ParseEntry(%s) = %+v %v", name, got, ok)
		}
	}
	if _, ok := ParseEntry("grubx64.efi"); ok {
		t.Error("another file is no entry")
	}
	at := func(h, m int) time.Time { return time.Date(2027, 1, 10, h, m, 0, 0, time.Local) }
	if !InWindow("03:30", at(3, 30)) || !InWindow("03:30", at(3, 44)) || InWindow("03:30", at(3, 45)) || InWindow("03:30", at(3, 29)) {
		t.Error("the window is 15 minutes from its start")
	}
	if !InWindow("23:55", at(0, 5)) {
		t.Error("a window across midnight")
	}
	if InWindow("off", at(3, 30)) || !ValidWindow("off") || ValidWindow("24:00") {
		t.Error("off and invalid windows")
	}
}

func TestUpdateStartsAndIsMarkedGood(t *testing.T) {
	v0, v1 := newFakeRelease("0.7.0"), newFakeRelease("0.7.1")
	sys := newFakeSystem(t, v0)
	state := t.TempDir()
	src := &memSource{latest: v1}

	outcome, err := updater(sys, src, "0.7.0", state).Check(context.Background())
	if err != nil || outcome != OutcomeStaged {
		t.Fatalf("check: %v %v", outcome, err)
	}
	rootUUID, verityUUID, _ := PartitionUUIDs(v1.rootHash())
	if sys.parts[4].PartUUID != rootUUID || sys.parts[5].PartUUID != verityUUID ||
		sys.parts[4].Label != "restow-node_0.7.1" || sys.parts[5].Label != "restow-node_0.7.1" {
		t.Fatalf("slot B: %+v %+v", sys.parts[4], sys.parts[5])
	}
	if got, _ := os.ReadFile(sys.parts[4].Path); !bytes.Equal(got, v1.root) {
		t.Fatal("the root was not written")
	}
	if got, _ := os.ReadFile(sys.parts[5].Path); !bytes.Equal(got, v1.verity) {
		t.Fatal("the verity tree was not written")
	}
	if !slices.Equal(sys.entries(), []string{"restow-node_0.7.0.efi", "restow-node_0.7.1+3.efi"}) {
		t.Fatalf("entries: %v", sys.entries())
	}
	if sys.parts[2].Label != "restow-node_0.7.0" {
		t.Fatal("the running slot must stay as it is")
	}
	st, _ := LoadState(state)
	if st.Staged != "0.7.1" || st.Latest != "0.7.1" || st.LastError != "" {
		t.Fatalf("state %+v", st)
	}
	// A second check finds it staged and writes nothing again.
	if outcome, err := updater(sys, src, "0.7.0", state).Check(context.Background()); err != nil || outcome != OutcomeStaged {
		t.Fatalf("second check: %v %v", outcome, err)
	}

	// The restart window restarts it.
	if due, err := updater(sys, src, "0.7.0", state).RestartIfDue(context.Background()); !due || err != nil || sys.rebooted != 1 {
		t.Fatalf("restart: %v %v %d", due, err, sys.rebooted)
	}
	sys.boot(v0, v1)
	result, err := updater(sys, src, "0.7.1", state).Bless(context.Background())
	if err != nil || !result.Blessed {
		t.Fatalf("bless: %+v %v", result, err)
	}
	if !slices.Equal(sys.entries(), []string{"restow-node_0.7.0.efi", "restow-node_0.7.1.efi"}) {
		t.Fatalf("entries: %v", sys.entries())
	}
	st, _ = LoadState(state)
	if st.Staged != "" || st.Running != "0.7.1" {
		t.Fatalf("state %+v", st)
	}
	if sys.mounted != 0 {
		t.Fatal("the ESP stayed mounted")
	}

	// The next update goes into slot A, and the old version's entry goes first.
	v2 := newFakeRelease("0.7.2")
	src.latest = v2
	if outcome, err := updater(sys, src, "0.7.1", state).Check(context.Background()); err != nil || outcome != OutcomeStaged {
		t.Fatalf("check 0.7.2: %v %v", outcome, err)
	}
	if sys.parts[2].Label != "restow-node_0.7.2" || sys.parts[4].Label != "restow-node_0.7.1" {
		t.Fatalf("slots: %s %s", sys.parts[2].Label, sys.parts[4].Label)
	}
	if !slices.Equal(sys.entries(), []string{"restow-node_0.7.1.efi", "restow-node_0.7.2+3.efi"}) {
		t.Fatalf("entries: %v", sys.entries())
	}
}

// claim: NODE-014
func TestAFailingUpdateFallsBackAndIsNotTriedAgain(t *testing.T) {
	v0, v1 := newFakeRelease("0.7.0"), newFakeRelease("0.7.1")
	sys := newFakeSystem(t, v0)
	state := t.TempDir()
	src := &memSource{latest: v1}
	if _, err := updater(sys, src, "0.7.0", state).Check(context.Background()); err != nil {
		t.Fatal(err)
	}
	// Three starts of 0.7.1 that never come up cleanly: each one restarts.
	sys.state = "degraded"
	for try := 1; try <= Tries; try++ {
		sys.boot(v0, v1)
		if _, err := updater(sys, src, "0.7.1", state).Bless(context.Background()); !errors.Is(err, ErrUnhealthy) {
			t.Fatalf("try %d: %v", try, err)
		}
	}
	// systemd-boot now starts 0.7.0 again.
	sys.state = "running"
	sys.boot(v0, v1)
	result, err := updater(sys, src, "0.7.0", state).Bless(context.Background())
	if err != nil || result.Blessed || !slices.Equal(result.FellBack, []string{"0.7.1"}) {
		t.Fatalf("bless after the fallback: %+v %v", result, err)
	}
	if !slices.Equal(sys.entries(), []string{"restow-node_0.7.0.efi"}) || sys.parts[4].Label != EmptyLabel {
		t.Fatalf("entries %v, slot B %q", sys.entries(), sys.parts[4].Label)
	}
	st, _ := LoadState(state)
	if !slices.Equal(st.Failed, []string{"0.7.1"}) || st.LastFallback == nil || st.Staged != "" {
		t.Fatalf("state %+v", st)
	}
	if outcome, err := updater(sys, src, "0.7.0", state).Check(context.Background()); err != nil || outcome != OutcomeSkipped {
		t.Fatalf("check after the fallback: %v %v", outcome, err)
	}
	if due, _ := updater(sys, src, "0.7.0", state).RestartIfDue(context.Background()); due {
		t.Fatal("nothing is staged")
	}
}

// claim: NODE-014
func TestTheFirstStartIsNeverRestartedInALoop(t *testing.T) {
	v0 := newFakeRelease("0.7.0")
	sys := newFakeSystem(t, v0)
	// As installed: the only entry, on trial.
	os.Rename(filepath.Join(sys.dir, "esp", EntryDir, GoodName("0.7.0")), filepath.Join(sys.dir, "esp", EntryDir, TrialName("0.7.0")))
	sys.state = "degraded"
	sys.boot(v0)
	if _, err := updater(sys, nil, "0.7.0", t.TempDir()).Bless(context.Background()); !errors.Is(err, ErrUnhealthyNoFallback) {
		t.Fatalf("bless: %v", err)
	}
	sys.state = "running"
	if result, err := updater(sys, nil, "0.7.0", t.TempDir()).Bless(context.Background()); err != nil || !result.Blessed {
		t.Fatalf("bless: %+v %v", result, err)
	}
	if !slices.Equal(sys.entries(), []string{"restow-node_0.7.0.efi"}) {
		t.Fatalf("entries %v", sys.entries())
	}
}

// claim: NODE-013
func TestNothingIsStagedFromABadDownload(t *testing.T) {
	v0, v1 := newFakeRelease("0.7.0"), newFakeRelease("0.7.1")
	sys := newFakeSystem(t, v0)
	state := t.TempDir()
	src := &memSource{latest: v1, tamper: map[string][]byte{"restow-node-root_0.7.1_amd64.erofs": bytes.Repeat([]byte("X"), 100)}}
	if _, err := updater(sys, src, "0.7.0", state).Check(context.Background()); !errors.Is(err, ErrHashMismatch) {
		t.Fatalf("check: %v", err)
	}
	if !slices.Equal(sys.entries(), []string{"restow-node_0.7.0.efi"}) || sys.parts[4].Label != EmptyLabel {
		t.Fatalf("entries %v, slot B %q", sys.entries(), sys.parts[4].Label)
	}
	st, _ := LoadState(state)
	if st.Staged != "" || !strings.Contains(st.LastError, "signed checksum") {
		t.Fatalf("state %+v", st)
	}
	// A kernel image that does not match is refused before any partition is touched.
	src.tamper = map[string][]byte{"restow-node_0.7.1_amd64.efi": []byte("other kernel")}
	before := sys.parts[4].Label
	sys.parts[4].Label = "kept"
	if _, err := updater(sys, src, "0.7.0", state).Check(context.Background()); !errors.Is(err, ErrHashMismatch) {
		t.Fatalf("check: %v", err)
	}
	if sys.parts[4].Label != "kept" {
		t.Fatal("slot B was touched for a kernel image that does not match")
	}
	sys.parts[4].Label = before
}

func TestCurrentAndOlderReleasesChangeNothing(t *testing.T) {
	v0 := newFakeRelease("0.7.0")
	sys := newFakeSystem(t, v0)
	state := t.TempDir()
	for _, latest := range []fakeRelease{v0, newFakeRelease("0.6.9")} {
		outcome, err := updater(sys, &memSource{latest: latest}, "0.7.0", state).Check(context.Background())
		if err != nil || outcome != OutcomeCurrent {
			t.Fatalf("%s: %v %v", latest.version, outcome, err)
		}
	}
	if !slices.Equal(sys.entries(), []string{"restow-node_0.7.0.efi"}) {
		t.Fatalf("entries %v", sys.entries())
	}
	if due, _ := updater(sys, &memSource{latest: v0}, "0.7.0", state).RestartIfDue(context.Background()); due {
		t.Fatal("no restart without a staged version")
	}
}

// claim: NODE-015
func TestRestartOnlyInTheWindow(t *testing.T) {
	v0, v1 := newFakeRelease("0.7.0"), newFakeRelease("0.7.1")
	sys := newFakeSystem(t, v0)
	state := t.TempDir()
	if _, err := updater(sys, &memSource{latest: v1}, "0.7.0", state).Check(context.Background()); err != nil {
		t.Fatal(err)
	}
	if err := SaveSettings(state, Settings{Window: "off"}); err != nil {
		t.Fatal(err)
	}
	if due, _ := updater(sys, nil, "0.7.0", state).RestartIfDue(context.Background()); due {
		t.Fatal("off: no restart")
	}
	if err := SaveSettings(state, Settings{Window: "02:00"}); err != nil {
		t.Fatal(err)
	}
	if due, _ := updater(sys, nil, "0.7.0", state).RestartIfDue(context.Background()); due {
		t.Fatal("outside the window: no restart")
	}
	if err := SaveSettings(state, Settings{Window: "25:00"}); err == nil {
		t.Fatal("an invalid window must be refused")
	}
	if LoadSettings(t.TempDir()).Window != DefaultWindow {
		t.Fatal("default window")
	}
	for source, ok := range map[string]bool{
		"": true, "https://mirror.example/o/r": true, "http://10.0.2.100:443/o/r": true,
		"ftp://x/y": false, "https://u:p@x/y": false, "https://x/y?a=1": false, "mirror": false,
	} {
		if ValidSource(source) != ok {
			t.Errorf("ValidSource(%q) != %v", source, ok)
		}
	}
	if err := SaveSettings(state, Settings{Window: "03:30", Source: "https://x/y?a=1"}); err == nil {
		t.Fatal("an invalid source must be refused")
	}
	if err := SaveSettings(state, Settings{Window: "off", Source: "https://mirror.example/o/r"}); err != nil {
		t.Fatal(err)
	}
	if got := LoadSettings(state); got.Window != "off" || got.Source != "https://mirror.example/o/r" {
		t.Fatalf("settings %+v", got)
	}
}

// claim: NODE-013
func TestHTTPSourceChecksTheSignature(t *testing.T) {
	pub, priv, _ := ed25519.GenerateKey(rand.Reader)
	key := release.NewPublicKey(pub, "test")
	v1 := newFakeRelease("0.7.1")
	sums := []byte(v1.sums())
	sig := release.Sign(priv, sums)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/o/r/releases/latest/download/agent-SHA256SUMS":
			w.Write(sums)
		case "/o/r/releases/latest/download/agent-SHA256SUMS.sig":
			w.Write(sig)
		case "/o/r/releases/download/v0.7.1/restow-node_0.7.1_amd64.efi":
			w.Write(v1.kernel)
		default:
			http.NotFound(w, r)
		}
	}))
	defer server.Close()
	src := &HTTPSource{Client: server.Client(), Base: server.URL + "/o/r", Key: key}
	rel, err := src.Latest(context.Background())
	if err != nil || rel.Version != "0.7.1" {
		t.Fatalf("latest: %+v %v", rel, err)
	}
	body, _, err := src.Open(context.Background(), rel, rel.Kernel)
	if err != nil {
		t.Fatal(err)
	}
	got, _ := io.ReadAll(body)
	body.Close()
	if !bytes.Equal(got, v1.kernel) {
		t.Fatal("kernel")
	}
	otherPub, _, _ := ed25519.GenerateKey(rand.Reader)
	src.Key = release.NewPublicKey(otherPub, "other")
	if _, err := src.Latest(context.Background()); err == nil {
		t.Fatal("checksums signed with another key must be refused")
	}
	src.Key = nil
	if _, err := src.Latest(context.Background()); !errors.Is(err, release.ErrNoKey) {
		t.Fatalf("no key: %v", err)
	}
}

func TestThePublicState(t *testing.T) {
	v0, v1 := newFakeRelease("0.7.0"), newFakeRelease("0.7.1")
	sys := newFakeSystem(t, v0)
	state := t.TempDir()
	public := filepath.Join(t.TempDir(), "run", "update.json")
	if ReadPublic(public) != nil {
		t.Fatal("nothing published yet")
	}
	u := updater(sys, &memSource{latest: v1}, "0.7.0", state)
	u.PublicFile = public
	if _, err := u.Check(context.Background()); err != nil {
		t.Fatal(err)
	}
	p := ReadPublic(public)
	if p == nil || p.Running != "0.7.0" || p.Staged != "0.7.1" || p.Window != DefaultWindow || p.Mirror || p.LastCheck.IsZero() {
		t.Fatalf("public %+v", p)
	}
	// Windows has no Unix modes; the node runs Linux.
	if info, _ := os.Stat(public); runtime.GOOS != "windows" && info.Mode().Perm() != 0o644 {
		t.Fatalf("mode %v", info.Mode())
	}
	if PublicOf(State{Running: "0.7.1", Staged: "0.7.1"}, Settings{Window: "off", Source: "https://m/x"}).Staged != "" {
		t.Fatal("a staged version that runs is no longer staged")
	}
}

func TestParseLayout(t *testing.T) {
	v0 := newFakeRelease("0.7.0")
	sys := newFakeSystem(t, v0)
	raw, _ := sys.Lsblk(context.Background())
	layout, err := ParseLayout(raw, v0.rootHash())
	if err != nil {
		t.Fatal(err)
	}
	if layout.Disk != "/dev/sda" || layout.Running.Root.Number != 2 || layout.Other.Root.Number != 4 ||
		layout.Other.Verity.Number != 5 || layout.ESP.Number != 1 || layout.Running.Version() != "0.7.0" || layout.Other.Version() != "" {
		t.Fatalf("%+v", layout)
	}
	if _, err := ParseLayout(raw, newFakeRelease("9.9.9").rootHash()); err == nil {
		t.Fatal("a root hash no partition carries must be refused")
	}
	if h, err := RootHashOf("quiet roothash=" + strings.ToUpper(v0.rootHash()) + " ro"); err != nil || h != v0.rootHash() {
		t.Fatalf("RootHashOf: %s %v", h, err)
	}
}
