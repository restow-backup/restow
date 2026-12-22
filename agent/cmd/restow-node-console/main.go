// Command restow-node-console is the local console of the storage node appliance
// (docs/STORAGE-NODE.md 8, internal/appliance/console): started on the first virtual terminal
// instead of a login, as root, with no shell behind it. When it ends (the console is locked), it
// is started again.
//
//	restow-node-console [--root DIR] [--state DIR]
package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"net/netip"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/restow-backup/restow/agent/internal/appliance/console"
	"github.com/restow-backup/restow/agent/internal/appliance/pool"
	"github.com/restow-backup/restow/agent/internal/buildinfo"
	"github.com/restow-backup/restow/agent/internal/cmdrun"
	"github.com/restow-backup/restow/agent/internal/store"
)

func main() {
	root := flag.String("root", filepath.Join(pool.MountPoint, pool.DataSubvolume), "the data root of restow-store")
	state := flag.String("state", "/var/lib/restow-node", "the appliance's own state (console password, network)")
	flag.Parse()
	if err := os.MkdirAll(*state, 0o700); err != nil {
		fmt.Fprintln(os.Stderr, "restow-node-console:", err)
		os.Exit(1)
	}
	c := &console.Console{
		In: os.Stdin, Out: os.Stdout, StateDir: *state,
		Deps: &deps{root: *root, state: *state, runner: cmdrun.ExecRunner{Timeout: 10 * time.Minute, OwnProcessGroup: true}},
	}
	if err := c.Run(context.Background()); err != nil {
		fmt.Fprintln(os.Stderr, "restow-node-console:", err)
		os.Exit(1)
	}
}

type deps struct {
	root, state string
	runner      cmdrun.ExecRunner
}

func (d *deps) Summary(ctx context.Context) []string {
	lines := []string{"restow-store appliance " + buildinfo.Version}
	if cert, err := store.LoadOrCreateIdentity(d.root, nil); err == nil {
		lines = append(lines, "Certificate fingerprint: "+store.Fingerprint(cert.Leaf))
	}
	health := pool.Default.Read(ctx, d.runner, time.Now())
	lines = append(lines, fmt.Sprintf("Data pool: %s, %d disks", health.State, len(health.Devices)))
	if clients, err := store.LoadClients(filepath.Join(d.root, "clients.json")); err == nil {
		servers, readers := 0, 0
		for _, c := range clients {
			if c.Role == store.RoleServer {
				servers++
			} else {
				readers++
			}
		}
		lines = append(lines, fmt.Sprintf("Paired: %d server, %d emergency access", servers, readers))
	}
	if pending := store.SavedClockPending(d.root, time.Now()); pending > 0 {
		lines = append(lines, "Clock: a jump of "+pending.Round(time.Minute).String()+" waits for confirmation")
	}
	if requested := console.ResetRequested(d.state); !requested.IsZero() {
		lines = append(lines, "A reset is requested since "+requested.Format(time.RFC3339))
	}
	return lines
}

func (d *deps) Pool(ctx context.Context) pool.Health {
	return pool.Default.Read(ctx, d.runner, time.Now())
}

func (d *deps) Disks(ctx context.Context) ([]pool.Disk, error) {
	out, err := d.runner.Run(ctx, "lsblk", pool.LsblkArgs...)
	if err != nil {
		return nil, err
	}
	return pool.ParseDisks(out, 8<<30)
}

func (d *deps) RunPlan(ctx context.Context, plan pool.Plan) error {
	return pool.Exec(ctx, d.runner, plan, 24*time.Hour)
}

func (d *deps) Network(ctx context.Context) []string {
	out, err := d.runner.Run(ctx, "ip", "-brief", "address")
	if err != nil {
		return []string{"(the network could not be read: " + err.Error() + ")"}
	}
	return strings.Split(strings.TrimSpace(string(out)), "\n")
}

// NetworkFile is the systemd-networkd file of the appliance's network, kept in the state and
// copied to /run/systemd/network at every start (the system itself is read-only).
func NetworkFile(n console.Network) (string, error) {
	var b strings.Builder
	b.WriteString("[Match]\nName=en* eth*\n\n[Network]\n")
	if n.DHCP {
		b.WriteString("DHCP=yes\n")
		return b.String(), nil
	}
	prefix, err := netip.ParsePrefix(n.Address)
	if err != nil {
		return "", fmt.Errorf("address %q: %w", n.Address, err)
	}
	fmt.Fprintf(&b, "Address=%s\n", prefix)
	if n.Gateway != "" {
		gw, err := netip.ParseAddr(n.Gateway)
		if err != nil {
			return "", fmt.Errorf("gateway %q: %w", n.Gateway, err)
		}
		fmt.Fprintf(&b, "Gateway=%s\n", gw)
	}
	for _, dns := range n.DNS {
		addr, err := netip.ParseAddr(dns)
		if err != nil {
			return "", fmt.Errorf("DNS server %q: %w", dns, err)
		}
		fmt.Fprintf(&b, "DNS=%s\n", addr)
	}
	return b.String(), nil
}

func (d *deps) SetNetwork(ctx context.Context, n console.Network) error {
	file, err := NetworkFile(n)
	if err != nil {
		return err
	}
	for _, dir := range []string{filepath.Join(d.state, "network"), "/run/systemd/network"} {
		if err := os.MkdirAll(dir, 0o755); err != nil {
			return err
		}
		if err := os.WriteFile(filepath.Join(dir, "20-restow.network"), []byte(file), 0o644); err != nil {
			return err
		}
	}
	_, err = d.runner.Run(ctx, "networkctl", "reload")
	return err
}

func (d *deps) Pair(ctx context.Context, rawCode, address string) (string, error) {
	code, err := store.DecodePairingCode(rawCode)
	if err != nil {
		return "", err
	}
	result, err := store.Pair(ctx, store.PairOptions{Root: d.root, Code: code, Address: address, Settle: 2500 * time.Millisecond})
	if err != nil {
		return "", err
	}
	return result.NodeFingerprint, nil
}

func (d *deps) ConfirmClock() error { return store.RequestClockConfirmation(d.root) }

func (d *deps) ClockPending() time.Duration { return store.SavedClockPending(d.root, time.Now()) }

func (d *deps) EmergencyAccess(address string) ([]byte, error) {
	raw, _, err := store.CreateReaderAccess(d.root, address, time.Now())
	return raw, err
}

func (d *deps) SetMail(m console.MailSetting) error {
	config := store.MailConfig{Host: m.Host, Port: m.Port, TLS: m.TLS, Username: m.User, Password: m.Password, From: m.From, To: m.To}
	if config.TLS == "" {
		config.TLS = "starttls"
	}
	if config.Port == 0 {
		config.Port = 587
	}
	if err := config.Validate(); err != nil {
		return err
	}
	raw, err := json.MarshalIndent(config, "", "  ")
	if err != nil {
		return err
	}
	return os.WriteFile(filepath.Join(d.root, "mail.json"), raw, 0o600)
}

func (d *deps) TestMail(ctx context.Context) error {
	config, ok, err := store.LoadMailConfig(d.root, func(string) string { return "" })
	if err != nil {
		return err
	}
	if !ok {
		return errors.New("no mail setting yet")
	}
	return store.SMTPSender{}.Send(ctx, config, store.TestMail(config.Name, time.Now()))
}

// SetStatusPage writes the service's environment file (status.env, read by its unit) and the
// read password; the service is restarted to take it.
func (d *deps) SetStatusPage(listen, password string) error {
	env := ""
	if listen != "" {
		if err := store.SetStatusPassword(d.root, password); err != nil {
			return err
		}
		env = "RESTOW_STORE_STATUS_LISTEN=" + listen + "\n"
	}
	if err := os.WriteFile(filepath.Join(d.state, "status.env"), []byte(env), 0o644); err != nil {
		return err
	}
	_, err := d.runner.Run(context.Background(), "systemctl", "restart", "restow-store.service")
	return err
}

// Reset stops the service, erases every disk of the pool and the node's identity; the appliance
// then starts like a new one (the console password stays).
func (d *deps) Reset(ctx context.Context) error {
	health := pool.Default.Read(ctx, d.runner, time.Now())
	plan := pool.Plan{
		{Name: "systemctl", Args: []string{"stop", "restow-store.service"}, Why: "stop the service"},
		{Name: "umount", Args: []string{pool.MountPoint}, Why: "unmount the pool"},
	}
	for _, dev := range health.Devices {
		if !dev.Missing && dev.Path != "" {
			plan = append(plan, pool.Command{Name: "wipefs", Args: []string{"--all", dev.Path}, Why: "erase " + dev.Path})
		}
	}
	if err := pool.Exec(ctx, d.runner, plan, 10*time.Minute); err != nil {
		return err
	}
	for _, name := range []string{"status.env", "network"} {
		_ = os.RemoveAll(filepath.Join(d.state, name))
	}
	return nil
}
