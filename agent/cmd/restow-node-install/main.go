// Command restow-node-install is the installer on the storage node appliance's ISO
// (internal/appliance/install): started on the first terminal of the live system instead of a
// login, it writes the appliance onto the system disk and prepares the enrolment of the Restow
// Secure Boot key. There is no shell behind it; when it ends, it starts again.
//
//	restow-node-install [--dir DIR]
//
// DIR holds restow-node.img, restow-node.img.sha256, restow-node.crt and VERSION.
package main

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/pem"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/restow-backup/restow/agent/internal/appliance/install"
	"github.com/restow-backup/restow/agent/internal/appliance/pool"
	"github.com/restow-backup/restow/agent/internal/cmdrun"
)

func main() {
	dir := flag.String("dir", "/usr/share/restow-node", "where the image, its checksum, the certificate and VERSION are")
	flag.Parse()
	if err := run(*dir); err != nil {
		if errors.Is(err, install.ErrStopped) {
			fmt.Println("Stopped; nothing was written. The installer starts again.")
		} else {
			fmt.Fprintln(os.Stderr, "The installation failed:", err)
		}
		time.Sleep(5 * time.Second)
		os.Exit(1)
	}
}

func run(dir string) error {
	read := func(name string) (string, error) {
		raw, err := os.ReadFile(filepath.Join(dir, name))
		return strings.TrimSpace(string(raw)), err
	}
	version, err := read("VERSION")
	if err != nil {
		return err
	}
	sumLine, err := read("restow-node.img.sha256")
	if err != nil {
		return err
	}
	sum, _, _ := strings.Cut(sumLine, " ")
	image := filepath.Join(dir, "restow-node.img")
	info, err := os.Stat(image)
	if err != nil {
		return err
	}
	certFile := filepath.Join(dir, "restow-node.crt")
	certPEM, err := os.ReadFile(certFile)
	if err != nil {
		return err
	}
	inst := &install.Installer{
		In: os.Stdin, Out: os.Stdout, Version: version,
		Image: image, ImageSize: info.Size(), ImageSHA256: sum, CertFile: certFile, CertPEM: certPEM,
		Deps: &deps{runner: cmdrun.ExecRunner{Timeout: 2 * time.Minute}, work: "/run/restow-node-install"},
	}
	return inst.Run(context.Background())
}

type deps struct {
	runner cmdrun.ExecRunner
	work   string
}

func (d *deps) Disks(ctx context.Context) ([]pool.Disk, error) {
	out, err := d.runner.Run(ctx, "lsblk", pool.LsblkArgs...)
	if err != nil {
		return nil, err
	}
	return pool.ParseDisks(out, 0)
}

func (d *deps) SecureBoot(ctx context.Context) (bool, error) {
	out, err := d.runner.Run(ctx, "mokutil", "--sb-state")
	if err != nil && len(out) == 0 {
		return false, err
	}
	return strings.Contains(string(out), "SecureBoot enabled"), nil
}

// der writes the certificate as DER, which mokutil wants.
func (d *deps) der(certFile string) (string, error) {
	raw, err := os.ReadFile(certFile)
	if err != nil {
		return "", err
	}
	block, _ := pem.Decode(raw)
	if block == nil {
		return "", errors.New("no certificate in " + certFile)
	}
	if err := os.MkdirAll(d.work, 0o700); err != nil {
		return "", err
	}
	path := filepath.Join(d.work, "restow-node.cer")
	return path, os.WriteFile(path, block.Bytes, 0o600)
}

func (d *deps) KeyEnrolled(ctx context.Context, certFile string) (bool, error) {
	cer, err := d.der(certFile)
	if err != nil {
		return false, err
	}
	out, _ := d.runner.Run(ctx, "mokutil", "--test-key", cer)
	return strings.Contains(string(out), "already enrolled"), nil
}

func (d *deps) ImportKey(ctx context.Context, certFile, password string) error {
	cer, err := d.der(certFile)
	if err != nil {
		return err
	}
	hash, err := d.runner.Run(ctx, "mokutil", "--generate-hash="+password)
	if err != nil {
		return err
	}
	hashFile := filepath.Join(d.work, "mok.hash")
	if err := os.WriteFile(hashFile, hash, 0o600); err != nil {
		return err
	}
	defer os.Remove(hashFile)
	_, err = d.runner.Run(ctx, "mokutil", "--import", cer, "--hash-file", hashFile)
	return err
}

func (d *deps) Write(_ context.Context, image, disk string, progress func(done, total int64)) error {
	src, err := os.Open(image)
	if err != nil {
		return err
	}
	defer src.Close()
	info, err := src.Stat()
	if err != nil {
		return err
	}
	dst, err := os.OpenFile(disk, os.O_WRONLY, 0)
	if err != nil {
		return err
	}
	buf := make([]byte, 4<<20)
	var done int64
	for {
		n, rerr := src.Read(buf)
		if n > 0 {
			if _, err := dst.Write(buf[:n]); err != nil {
				dst.Close()
				return err
			}
			done += int64(n)
			progress(done, info.Size())
		}
		if rerr == io.EOF {
			break
		}
		if rerr != nil {
			dst.Close()
			return rerr
		}
	}
	if err := dst.Sync(); err != nil {
		dst.Close()
		return err
	}
	return dst.Close()
}

func (d *deps) Hash(_ context.Context, disk string, size int64) (string, error) {
	f, err := os.Open(disk)
	if err != nil {
		return "", err
	}
	defer f.Close()
	h := sha256.New()
	if _, err := io.CopyN(h, f, size); err != nil {
		return "", err
	}
	return hex.EncodeToString(h.Sum(nil)), nil
}

func (d *deps) Reboot(ctx context.Context) error {
	_, err := d.runner.Run(ctx, "systemctl", "reboot")
	return err
}
