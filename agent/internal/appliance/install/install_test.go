package install

import (
	"bytes"
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/pem"
	"errors"
	"math/big"
	"os"
	"regexp"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/restow-backup/restow/agent/internal/appliance/pool"
)

type fakeDeps struct {
	disks      []pool.Disk
	secure     bool
	enrolled   bool
	imported   string
	written    string
	hash       string
	rebooted   bool
	writeCalls int
}

func (f *fakeDeps) Disks(context.Context) ([]pool.Disk, error)        { return f.disks, nil }
func (f *fakeDeps) SecureBoot(context.Context) (bool, error)          { return f.secure, nil }
func (f *fakeDeps) KeyEnrolled(context.Context, string) (bool, error) { return f.enrolled, nil }
func (f *fakeDeps) ImportKey(_ context.Context, _, password string) error {
	f.imported = password
	return nil
}
func (f *fakeDeps) Write(_ context.Context, _, disk string, progress func(int64, int64)) error {
	f.writeCalls++
	f.written = disk
	progress(50, 100)
	progress(100, 100)
	return nil
}
func (f *fakeDeps) Hash(context.Context, string, int64) (string, error) { return f.hash, nil }
func (f *fakeDeps) Reboot(context.Context) error                        { f.rebooted = true; return nil }

var (
	certOnce sync.Once
	certPEM  []byte
)

// testCert is one certificate for the whole test run, so a probe run shows the same
// fingerprint as the run after it.
func testCert(t *testing.T) []byte {
	t.Helper()
	certOnce.Do(func() { certPEM = makeCert(t) })
	return certPEM
}

func makeCert(t *testing.T) []byte {
	key, _ := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	tpl := &x509.Certificate{SerialNumber: big.NewInt(1), Subject: pkix.Name{CommonName: "test"}, NotBefore: time.Now(), NotAfter: time.Now().Add(time.Hour)}
	der, err := x509.CreateCertificate(rand.Reader, tpl, tpl, &key.PublicKey, key)
	if err != nil {
		t.Fatal(err)
	}
	return pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der})
}

func run(t *testing.T, deps *fakeDeps, input ...string) (string, error) {
	t.Helper()
	var out bytes.Buffer
	i := &Installer{
		In: strings.NewReader(strings.Join(input, "\n") + "\n"), Out: &out, Deps: deps, Version: "0.7.0",
		Image: "/img", ImageSize: 100, ImageSHA256: "abc", CertFile: "/cert", CertPEM: testCert(t),
	}
	err := i.Run(context.Background())
	return out.String(), err
}

func disks() []pool.Disk {
	return []pool.Disk{
		{Path: "/dev/sda", Size: 32 << 30, Serial: "SYS1"},
		{Path: "/dev/sdb", Size: 32 << 30, Serial: "USB1", InUse: "mounted"},
		{Path: "/dev/sdc", Size: 8 << 30, Serial: "SMALL"},
		{Path: "/dev/sdd", Size: 64 << 30, Serial: "OLD1", InUse: "3 partitions"},
	}
}

func fingerprintStart(t *testing.T, out string) string {
	t.Helper()
	m := regexp.MustCompile(`(?m)^  ([0-9A-F]{2}):([0-9A-F]{2}):`).FindStringSubmatch(out)
	if m == nil {
		t.Fatalf("no fingerprint in\n%s", out)
	}
	return m[1] + m[2]
}

// claim: NODE-011
func TestNothingIsWrittenWithoutTheFingerprintAndERASE(t *testing.T) {
	deps := &fakeDeps{disks: disks(), hash: "abc"}
	out, err := run(t, deps, "zzzz", "q")
	if !errors.Is(err, ErrStopped) || deps.writeCalls != 0 || !strings.Contains(out, "not the start of the fingerprint") {
		t.Fatalf("%v %d\n%s", err, deps.writeCalls, out)
	}
	// The right start, a disk, but no ERASE.
	probe, _ := run(t, &fakeDeps{disks: disks()}, "q")
	start := fingerprintStart(t, probe)
	deps = &fakeDeps{disks: disks(), hash: "abc"}
	out, err = run(t, deps, start, "1", "erase")
	if !errors.Is(err, ErrStopped) || deps.writeCalls != 0 || !strings.Contains(out, "Not erased.") {
		t.Fatalf("%v %d\n%s", err, deps.writeCalls, out)
	}
}

func TestTheInstallationOffersTheRightDisksAndEnrolsTheKey(t *testing.T) {
	probe, _ := run(t, &fakeDeps{disks: disks()}, "q")
	start := fingerprintStart(t, probe)
	deps := &fakeDeps{disks: disks(), hash: "ABC", secure: true}
	out, err := run(t, deps, strings.ToLower(start), "2", "ERASE", "")
	if err != nil || deps.written != "/dev/sdd" || !deps.rebooted {
		t.Fatalf("%v %q %v\n%s", err, deps.written, deps.rebooted, out)
	}
	// The medium (mounted) and the small disk are not offered; the old disk says what is on it.
	if strings.Contains(out, "/dev/sdb") || strings.Contains(out, "/dev/sdc") || !strings.Contains(out, "(3 partitions)") {
		t.Fatalf("offered disks:\n%s", out)
	}
	if !regexp.MustCompile(`^[0-9]{8}$`).MatchString(deps.imported) || !strings.Contains(out, deps.imported) {
		t.Fatalf("one-time password %q\n%s", deps.imported, out)
	}
	if !strings.Contains(out, "50 %") || !strings.Contains(out, "Written and checked.") {
		t.Fatalf("progress:\n%s", out)
	}
}

// claim: NODE-011
func TestAWrongReadBackStops(t *testing.T) {
	probe, _ := run(t, &fakeDeps{disks: disks()}, "q")
	deps := &fakeDeps{disks: disks(), hash: "def"}
	out, err := run(t, deps, fingerprintStart(t, probe), "1", "ERASE")
	if err == nil || !strings.Contains(err.Error(), "does not hold the image") || deps.imported != "" || deps.rebooted {
		t.Fatalf("%v\n%s", err, out)
	}
}

func TestAnEnrolledKeyIsNotImportedAgain(t *testing.T) {
	probe, _ := run(t, &fakeDeps{disks: disks()}, "q")
	deps := &fakeDeps{disks: disks(), hash: "abc", enrolled: true}
	out, err := run(t, deps, fingerprintStart(t, probe), "1", "ERASE", "")
	if err != nil || deps.imported != "" || !strings.Contains(out, "enrolled on this machine already") || !strings.Contains(out, "Secure Boot is off") {
		t.Fatalf("%v\n%s", err, out)
	}
}

// claim: NODE-010
func TestNoShellInTheInstaller(t *testing.T) {
	src, err := os.ReadFile("install.go")
	if err != nil {
		t.Fatal(err)
	}
	for _, banned := range []string{"/bin/sh", "/bin/bash", "os/exec", "syscall.Exec"} {
		if strings.Contains(string(src), banned) {
			t.Fatalf("install.go mentions %s", banned)
		}
	}
}
