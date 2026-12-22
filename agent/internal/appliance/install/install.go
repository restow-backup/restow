// Package install is the installer of the storage node appliance (docs/STORAGE-NODE.md 9.1):
// started from its ISO, it shows the fingerprint of the key the appliance is signed with and
// asks the owner to compare it, writes the appliance's disk image onto the disk the owner
// names and checks it, and prepares the key's enrolment for Secure Boot (MOK) with a one-time
// password the owner types at the next start. Like the console, it has no shell behind it.
package install

import (
	"bufio"
	"context"
	"crypto/rand"
	"crypto/sha1"
	"crypto/sha256"
	"crypto/x509"
	"encoding/pem"
	"errors"
	"fmt"
	"io"
	"math/big"
	"strconv"
	"strings"

	"github.com/restow-backup/restow/agent/internal/appliance/pool"
)

// MinDiskSize is the least size of the system disk: the image, a second slot of the same size
// for updates and the state partition.
const MinDiskSize = 16 << 30

// Deps is what the installer does on the machine; the tests fake it.
type Deps interface {
	// Disks lists the machine's whole disks (pool.ParseDisks).
	Disks(ctx context.Context) ([]pool.Disk, error)
	// SecureBoot says whether the firmware enforces Secure Boot.
	SecureBoot(ctx context.Context) (bool, error)
	// KeyEnrolled says whether the certificate is enrolled as MOK already.
	KeyEnrolled(ctx context.Context, certFile string) (bool, error)
	// ImportKey asks shim to enrol the certificate at the next start, with the password.
	ImportKey(ctx context.Context, certFile, password string) error
	// Write copies the image onto the disk and syncs it; progress gets the bytes written.
	Write(ctx context.Context, image, disk string, progress func(done, total int64)) error
	// Hash reads the first size bytes of the disk back and returns their SHA-256 (hex).
	Hash(ctx context.Context, disk string, size int64) (string, error)
	// Reboot restarts the machine.
	Reboot(ctx context.Context) error
}

// Installer runs the installation on a terminal.
type Installer struct {
	In      io.Reader
	Out     io.Writer
	Deps    Deps
	Version string
	// Image is the appliance's disk image, ImageSize its size and ImageSHA256 its SHA-256 (hex)
	// as the release lists it.
	Image       string
	ImageSize   int64
	ImageSHA256 string
	// CertFile is the Secure Boot certificate (PEM) the image's kernel is signed with.
	CertFile string
	CertPEM  []byte

	reader *bufio.Reader
}

func (i *Installer) say(format string, args ...any) { fmt.Fprintf(i.Out, format+"\n", args...) }

func (i *Installer) ask(prompt string) (string, error) {
	if i.reader == nil {
		i.reader = bufio.NewReader(i.In)
	}
	fmt.Fprint(i.Out, prompt)
	line, err := i.reader.ReadString('\n')
	if err != nil && line == "" {
		return "", err
	}
	return strings.TrimSpace(line), nil
}

// Fingerprint is the SHA-256 of the certificate (DER) in pairs of hex digits, as the release
// notes and the README print it.
func Fingerprint(certPEM []byte) (string, error) {
	block, _ := pem.Decode(certPEM)
	if block == nil || block.Type != "CERTIFICATE" {
		return "", errors.New("no certificate")
	}
	if _, err := x509.ParseCertificate(block.Bytes); err != nil {
		return "", err
	}
	sum := sha256.Sum256(block.Bytes)
	pairs := make([]string, len(sum))
	for n, b := range sum {
		pairs[n] = fmt.Sprintf("%02X", b)
	}
	return strings.Join(pairs, ":"), nil
}

// MokFingerprint is the SHA-1 of the certificate (DER), as MokManager shows it under "View key".
func MokFingerprint(certPEM []byte) (string, error) {
	block, _ := pem.Decode(certPEM)
	if block == nil || block.Type != "CERTIFICATE" {
		return "", errors.New("no certificate")
	}
	sum := sha1.Sum(block.Bytes) // shown to compare, not trusted
	return fmt.Sprintf("% x", sum[:]), nil
}

// OneTimePassword is the password for the key's enrolment: digits only, because MokManager
// reads the keyboard as US layout, and eight of them.
func OneTimePassword() (string, error) {
	var b strings.Builder
	for range 8 {
		n, err := rand.Int(rand.Reader, big.NewInt(10))
		if err != nil {
			return "", err
		}
		b.WriteString(strconv.FormatInt(n.Int64(), 10))
	}
	return b.String(), nil
}

// ErrStopped means the owner stopped the installation; nothing was written.
var ErrStopped = errors.New("installation stopped")

// Run walks through the installation. It returns ErrStopped when the owner stops before a disk
// is touched.
func (i *Installer) Run(ctx context.Context) error {
	// A clean screen: the graphics driver may switch the console's size after the start, and
	// what was written before is cut off.
	fmt.Fprint(i.Out, "\x1b[H\x1b[2J")
	i.say("Restow storage node %s: installation", i.Version)
	i.say("")
	fingerprint, err := Fingerprint(i.CertPEM)
	if err != nil {
		return fmt.Errorf("the Secure Boot certificate: %w", err)
	}
	i.say("This appliance is signed with the Restow Secure Boot key with the SHA-256 fingerprint")
	i.say("  %s", fingerprint)
	i.say("Compare it with the fingerprint in the README and the release notes on GitHub, not with")
	i.say("one shown by a Restow server. If they differ, stop: this medium is not Restow's.")
	for {
		answer, err := i.ask("Type the first four characters of the fingerprint to go on (or q to stop): ")
		if err != nil {
			return err
		}
		if strings.EqualFold(answer, "q") {
			return ErrStopped
		}
		if strings.EqualFold(strings.ReplaceAll(answer, ":", ""), strings.ReplaceAll(fingerprint, ":", "")[:4]) {
			break
		}
		i.say("That is not the start of the fingerprint above.")
	}

	disk, err := i.chooseDisk(ctx)
	if err != nil {
		return err
	}
	i.say("")
	i.say("Writing the appliance to %s ...", disk.Path)
	last := int64(-1)
	err = i.Deps.Write(ctx, i.Image, disk.Path, func(done, total int64) {
		if total <= 0 {
			return
		}
		if percent := done * 100 / total; percent/10 != last/10 {
			last = percent
			i.say("  %d %%", percent)
		}
	})
	if err != nil {
		return fmt.Errorf("writing %s: %w", disk.Path, err)
	}
	i.say("Checking what was written ...")
	sum, err := i.Deps.Hash(ctx, disk.Path, i.ImageSize)
	if err != nil {
		return fmt.Errorf("reading %s back: %w", disk.Path, err)
	}
	if !strings.EqualFold(sum, i.ImageSHA256) {
		return fmt.Errorf("%s does not hold the image as written (SHA-256 %s, expected %s); the disk may be failing", disk.Path, sum, i.ImageSHA256)
	}
	i.say("Written and checked.")
	i.say("")

	if err := i.enrolKey(ctx); err != nil {
		return err
	}
	i.say("")
	if _, err := i.ask("Remove the installation medium, then press Enter to restart: "); err != nil {
		return err
	}
	return i.Deps.Reboot(ctx)
}

func (i *Installer) chooseDisk(ctx context.Context) (pool.Disk, error) {
	disks, err := i.Deps.Disks(ctx)
	if err != nil {
		return pool.Disk{}, err
	}
	var free []pool.Disk
	for _, d := range disks {
		// The medium the installer runs from is mounted; a disk with partitions or a file
		// system is offered, with what is on it said.
		if d.InUse != "mounted" && d.Size >= MinDiskSize {
			free = append(free, d)
		}
	}
	if len(free) == 0 {
		i.say("No disk for the system: it needs at least %d GB and must not be the installation medium.", MinDiskSize/1e9)
		return pool.Disk{}, ErrStopped
	}
	i.say("")
	i.say("The system disk holds the appliance only (about 8 GB are used); the data pool is made")
	i.say("later at the node's console from other disks.")
	for n, d := range free {
		what := ""
		if d.InUse != "" {
			what = "  (" + d.InUse + ")"
		}
		i.say("  %d) %s  %s  %d GB%s", n+1, d.Path, d.Identity(), d.Size/1e9, what)
	}
	for {
		answer, err := i.ask("System disk (number, or q to stop): ")
		if err != nil {
			return pool.Disk{}, err
		}
		if strings.EqualFold(answer, "q") {
			return pool.Disk{}, ErrStopped
		}
		n, err := strconv.Atoi(answer)
		if err != nil || n < 1 || n > len(free) {
			i.say("Give one of the numbers above.")
			continue
		}
		chosen := free[n-1]
		i.say("Everything on %s (%s) will be erased.", chosen.Path, chosen.Identity())
		if chosen.InUse == "the data pool" {
			i.say("This disk belongs to a node's data pool. Erasing it loses its copy of the backups.")
		}
		confirm, err := i.ask("Type ERASE to go on: ")
		if err != nil {
			return pool.Disk{}, err
		}
		if confirm != "ERASE" {
			i.say("Not erased.")
			return pool.Disk{}, ErrStopped
		}
		return chosen, nil
	}
}

func (i *Installer) enrolKey(ctx context.Context) error {
	secure, err := i.Deps.SecureBoot(ctx)
	if err != nil {
		i.say("Whether Secure Boot is on cannot be read (%v).", err)
	}
	enrolled, err := i.Deps.KeyEnrolled(ctx, i.CertFile)
	if err == nil && enrolled {
		i.say("The Restow Secure Boot key is enrolled on this machine already.")
		if !secure {
			i.say("Secure Boot is off: the node starts, but its start is not verified, and Restow shows it")
			i.say("as separate storage, not as immutable. Turn Secure Boot on in the firmware settings.")
		}
		return nil
	}
	mokPrint, err := MokFingerprint(i.CertPEM)
	if err != nil {
		return err
	}
	password, err := OneTimePassword()
	if err != nil {
		return err
	}
	if err := i.Deps.ImportKey(ctx, i.CertFile, password); err != nil {
		return fmt.Errorf("preparing the key's enrolment: %w", err)
	}
	i.say("At the next start a blue screen (MokManager) asks to enrol the Restow key. There:")
	i.say("  1. press a key within 10 seconds;")
	i.say("  2. choose \"Enroll MOK\", then \"View key 0\" and compare its SHA1 fingerprint with")
	i.say("     %s,", mokPrint)
	i.say("     then \"Continue\" and \"Yes\";")
	i.say("  3. type the one-time password  %s  and choose \"Reboot\".", password)
	i.say("Write the password down now; it is not shown again. If the 10 seconds pass, MokManager")
	i.say("comes up again at the next start: choose \"Enroll key from disk\", the first disk, then")
	i.say("EFI, restow and restow-node.cer, and compare the fingerprint as above.")
	if !secure {
		i.say("Secure Boot is off: the key is enrolled all the same, so you can turn Secure Boot on")
		i.say("later in the firmware settings. Until then Restow shows the node as separate storage.")
	}
	return nil
}
