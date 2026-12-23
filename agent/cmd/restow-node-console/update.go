package main

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"net"
	"net/http"
	"os"
	"os/exec"
	"strconv"
	"strings"
	"time"

	"github.com/restow-backup/restow/agent/internal/appliance/nodeupdate"
	"github.com/restow-backup/restow/agent/internal/buildinfo"
	"github.com/restow-backup/restow/agent/internal/cmdrun"
	"github.com/restow-backup/restow/agent/internal/release"
)

// espMount is where the updater mounts the EFI system partition while it changes the boot menu.
const espMount = "/run/restow-node-esp"

// nodeSystem is the updater's view of the machine (nodeupdate.System).
type nodeSystem struct {
	runner cmdrun.ExecRunner
}

func (nodeSystem) Cmdline() (string, error) {
	raw, err := os.ReadFile("/proc/cmdline")
	return string(raw), err
}

func (s nodeSystem) Lsblk(ctx context.Context) ([]byte, error) {
	return s.runner.Run(ctx, "lsblk", nodeupdate.LsblkArgs...)
}

func (s nodeSystem) SetPartition(ctx context.Context, disk string, number int, uuid, label string) error {
	n := strconv.Itoa(number)
	// The kernel keeps using the partitions as they are; the names count at the next start.
	for _, args := range [][]string{
		{"--no-reread", "--no-tell-kernel", "--part-uuid", disk, n, uuid},
		{"--no-reread", "--no-tell-kernel", "--part-label", disk, n, label},
	} {
		if _, err := s.runner.Run(ctx, "sfdisk", args...); err != nil {
			return err
		}
	}
	// udev reads the partition table again, so lsblk shows the new names.
	_, _ = s.runner.Run(ctx, "udevadm", "trigger", "--settle", "--action=change", disk)
	return nil
}

type partitionFile struct{ *os.File }

func (nodeSystem) OpenPartition(path string, write bool) (nodeupdate.Device, error) {
	flags := os.O_RDONLY
	if write {
		flags = os.O_WRONLY
	}
	f, err := os.OpenFile(path, flags, 0)
	if err != nil {
		return nil, err
	}
	return partitionFile{f}, nil
}

func (nodeSystem) DropCache(path string) { dropCache(path) }

func (s nodeSystem) MountESP(ctx context.Context, dev string) (string, func() error, error) {
	if err := os.MkdirAll(espMount, 0o700); err != nil {
		return "", nil, err
	}
	if _, err := s.runner.Run(ctx, "mount", "-t", "vfat",
		"-o", "nodev,nosuid,noexec,umask=0077,codepage=437,iocharset=ascii", dev, espMount); err != nil {
		return "", nil, fmt.Errorf("mount the EFI system partition: %w", err)
	}
	unmount := func() error {
		_, err := s.runner.Run(context.WithoutCancel(ctx), "umount", espMount)
		return err
	}
	return espMount, unmount, nil
}

func (nodeSystem) SystemState(ctx context.Context) (string, error) {
	ctx, cancel := context.WithTimeout(ctx, 10*time.Minute)
	defer cancel()
	var out bytes.Buffer
	cmd := exec.CommandContext(ctx, "systemctl", "is-system-running", "--wait")
	cmd.Stdout = &out
	err := cmd.Run()
	state := strings.TrimSpace(out.String())
	var exit *exec.ExitError
	if state != "" && (err == nil || errors.As(err, &exit)) {
		return state, nil
	}
	return "", fmt.Errorf("systemctl is-system-running: %w", err)
}

func (s nodeSystem) Reboot(ctx context.Context) error {
	_, err := s.runner.Run(ctx, "systemctl", "reboot")
	return err
}

func newUpdater(state string) *nodeupdate.Updater {
	var key *release.PublicKey
	if k, err := release.TrustedKey(); err == nil {
		key = k
	}
	transport := http.DefaultTransport.(*http.Transport).Clone()
	transport.DialContext = (&net.Dialer{Timeout: 30 * time.Second, KeepAlive: 30 * time.Second}).DialContext
	transport.TLSHandshakeTimeout = 30 * time.Second
	transport.ResponseHeaderTimeout = 2 * time.Minute
	// A mirror set at the console, else the project's release page.
	base := nodeupdate.LoadSettings(state).Source
	return &nodeupdate.Updater{
		Sys:        nodeSystem{runner: cmdrun.ExecRunner{Timeout: 5 * time.Minute}},
		Src:        &nodeupdate.HTTPSource{Client: &http.Client{Transport: transport}, Base: base, Key: key},
		StateDir:   state,
		Running:    buildinfo.Version,
		Log:        os.Stdout,
		PublicFile: nodeupdate.PublicFile,
	}
}

// runUpdate is `restow-node-console update check|bless|restart-if-due`, run by the units
// restow-node-update.service, restow-node-bless.service and restow-node-restart.service.
func runUpdate(args []string, state string) int {
	if len(args) != 1 {
		fmt.Fprintln(os.Stderr, "usage: restow-node-console update check|bless|restart-if-due")
		return 2
	}
	u := newUpdater(state)
	ctx, cancel := context.WithTimeout(context.Background(), 6*time.Hour)
	defer cancel()
	switch args[0] {
	case "check":
		outcome, err := u.Check(ctx)
		if err != nil {
			fmt.Fprintln(os.Stderr, "restow-node-console update check:", err)
			return 1
		}
		fmt.Println("update:", outcome)
	case "bless":
		result, err := u.Bless(ctx)
		for _, v := range result.FellBack {
			kmsg(fmt.Sprintf("<3>restow-node: version %s did not start cleanly; the node runs %s again", v, buildinfo.Version))
		}
		switch {
		case errors.Is(err, nodeupdate.ErrUnhealthy):
			// The try counts: restart, so that the machine falls back after the third.
			kmsg("<3>restow-node: version " + buildinfo.Version + " did not start cleanly; restarting")
			fmt.Fprintln(os.Stderr, "restow-node-console update bless:", err)
			if rerr := u.Sys.Reboot(ctx); rerr != nil {
				fmt.Fprintln(os.Stderr, "restart:", rerr)
			}
			return 1
		case err != nil:
			fmt.Fprintln(os.Stderr, "restow-node-console update bless:", err)
			return 1
		}
		if result.Blessed {
			fmt.Println("version", buildinfo.Version, "started cleanly")
		}
	case "restart-if-due":
		if _, err := u.RestartIfDue(ctx); err != nil {
			fmt.Fprintln(os.Stderr, "restow-node-console update restart-if-due:", err)
			return 1
		}
	default:
		fmt.Fprintln(os.Stderr, "restow-node-console update: unknown step", args[0])
		return 2
	}
	return 0
}

// kmsg writes a line to the kernel log, so it shows on the machine's screen and serial console.
func kmsg(line string) {
	if f, err := os.OpenFile("/dev/kmsg", os.O_WRONLY, 0); err == nil {
		fmt.Fprintln(f, line)
		f.Close()
	}
}

// --- The console's update menu (console.Deps) -----------------------------------------------

func (d *deps) UpdateStatus() []string {
	st, err := nodeupdate.LoadState(d.state)
	if err != nil {
		return []string{"Update state unreadable: " + err.Error()}
	}
	lines := []string{"Running version: " + buildinfo.Version}
	if st.Staged != "" && nodeupdate.CompareVersions(st.Staged, buildinfo.Version) > 0 {
		lines = append(lines, "Waiting for the restart: version "+st.Staged)
	}
	if st.LastCheck.IsZero() {
		lines = append(lines, "Not looked for an update yet (an hour after the start, then daily).")
	} else {
		line := "Last look: " + st.LastCheck.Local().Format("2006-01-02 15:04")
		if st.Latest != "" {
			line += ", newest release " + st.Latest
		}
		lines = append(lines, line)
	}
	if st.LastError != "" {
		lines = append(lines, "The last look failed: "+st.LastError)
	}
	if st.LastFallback != nil {
		lines = append(lines, fmt.Sprintf("Version %s did not start cleanly (%s); the node went back and does not try it again.",
			st.LastFallback.Version, st.LastFallback.At.Local().Format("2006-01-02 15:04")))
	}
	return lines
}

func (d *deps) UpdateWindow() string { return nodeupdate.LoadSettings(d.state).Window }

func (d *deps) SetUpdateWindow(window string) error {
	s := nodeupdate.LoadSettings(d.state)
	s.Window = window
	if err := nodeupdate.SaveSettings(d.state, s); err != nil {
		return err
	}
	d.publishUpdate()
	return nil
}

// publishUpdate refreshes what the service reports after a change at the console.
func (d *deps) publishUpdate() {
	if st, err := nodeupdate.LoadState(d.state); err == nil {
		st.Running = buildinfo.Version
		_ = nodeupdate.WritePublic(nodeupdate.PublicFile, st, nodeupdate.LoadSettings(d.state))
	}
}

func (d *deps) UpdateSource() string { return nodeupdate.LoadSettings(d.state).Source }

func (d *deps) SetUpdateSource(source string) error {
	s := nodeupdate.LoadSettings(d.state)
	s.Source = source
	if err := nodeupdate.SaveSettings(d.state, s); err != nil {
		return err
	}
	d.publishUpdate()
	return nil
}

// CheckUpdate runs the update unit (in its own sandbox) and waits for it.
func (d *deps) CheckUpdate(ctx context.Context) error {
	ctx, cancel := context.WithTimeout(ctx, 6*time.Hour)
	defer cancel()
	_, err := cmdrun.ExecRunner{Timeout: 6 * time.Hour}.Run(ctx, "systemctl", "start", "restow-node-update.service")
	if err != nil {
		if st, serr := nodeupdate.LoadState(d.state); serr == nil && st.LastError != "" {
			return errors.New(st.LastError)
		}
	}
	return err
}

func (d *deps) StagedUpdate() string {
	st, err := nodeupdate.LoadState(d.state)
	if err != nil || nodeupdate.CompareVersions(st.Staged, buildinfo.Version) <= 0 {
		return ""
	}
	return st.Staged
}

func (d *deps) Restart(ctx context.Context) error {
	_, err := d.runner.Run(ctx, "systemctl", "reboot")
	return err
}
