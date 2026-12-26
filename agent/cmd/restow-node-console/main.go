// Command restow-node-console is the local console of the storage node appliance
// (docs/STORAGE-NODE.md 8, internal/appliance/console): started on the first virtual terminal
// instead of a login, as root, with no shell behind it. When it ends (the console is locked), it
// is started again.
//
//	restow-node-console [--root DIR] [--state DIR]
//	restow-node-console firewall [--print] [--root DIR] [--state DIR]
//	restow-node-console mount-pool
//
// The second form writes the firewall from the settings (at start, by its own unit, and after
// every change at the console); the third mounts the data pool at start (pool.MountAtBoot).
package main

import (
	"context"
	"crypto/tls"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"net/netip"
	"os"
	"os/user"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"github.com/restow-backup/restow/agent/internal/appliance/console"
	"github.com/restow-backup/restow/agent/internal/appliance/pool"
	"github.com/restow-backup/restow/agent/internal/buildinfo"
	"github.com/restow-backup/restow/agent/internal/cmdrun"
	"github.com/restow-backup/restow/agent/internal/store"
)

func main() {
	if len(os.Args) > 1 && os.Args[1] == "update" {
		os.Exit(runUpdate(os.Args[2:], "/var/lib/restow-node"))
	}
	if len(os.Args) > 1 && os.Args[1] == "mount-pool" {
		runner := cmdrun.ExecRunner{Timeout: 5 * time.Minute}
		mountinfo := func() (string, error) {
			raw, err := os.ReadFile("/proc/self/mountinfo")
			return string(raw), err
		}
		result, err := pool.Default.MountAtBoot(context.Background(), runner, mountinfo, pool.BootWait, time.Sleep)
		if err != nil {
			fmt.Fprintln(os.Stderr, "restow-node-console mount-pool:", err)
			os.Exit(1)
		}
		fmt.Println("data pool:", result)
		if result == pool.BootMountedDegraded {
			// On the machine's screen and serial console too, also with "quiet" (an error).
			if kmsg, err := os.OpenFile("/dev/kmsg", os.O_WRONLY, 0); err == nil {
				fmt.Fprintln(kmsg, "<3>restow-node: the data pool is mounted degraded, a disk is missing; replace it at the console")
				kmsg.Close()
			}
		}
		return
	}
	firewall := len(os.Args) > 1 && os.Args[1] == "firewall"
	if firewall {
		os.Args = append(os.Args[:1], os.Args[2:]...)
	}
	printOnly := flag.Bool("print", false, "firewall: print the rules instead of loading them")
	root := flag.String("root", filepath.Join(pool.MountPoint, pool.DataSubvolume), "the data root of restow-store")
	state := flag.String("state", "/var/lib/restow-node", "the appliance's own state (console password, network)")
	flag.Parse()
	if err := os.MkdirAll(*state, 0o700); err != nil {
		fmt.Fprintln(os.Stderr, "restow-node-console:", err)
		os.Exit(1)
	}
	d := &deps{root: *root, state: *state, runner: cmdrun.ExecRunner{Timeout: 10 * time.Minute, OwnProcessGroup: true}}
	if firewall {
		rules, err := d.firewallRules()
		if err == nil {
			if *printOnly {
				fmt.Print(rules)
				return
			}
			err = loadFirewall(rules)
		}
		if err != nil {
			fmt.Fprintln(os.Stderr, "restow-node-console firewall:", err)
			os.Exit(1)
		}
		return
	}
	c := &console.Console{In: os.Stdin, Out: os.Stdout, StateDir: *state, Deps: d, HideInput: hideInput}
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
	// Read only: the service makes the identity at its first start, as its own user.
	if cert, err := tls.LoadX509KeyPair(filepath.Join(d.root, "node.crt"), filepath.Join(d.root, "node.key")); err == nil && cert.Leaf != nil {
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
	lines = append(lines, d.serviceLines(ctx)...)
	if requested := console.ResetRequested(d.state); !requested.IsZero() {
		lines = append(lines, "A reset is requested since "+requested.Format(time.RFC3339))
	}
	return lines
}

// serviceLines say whether restow-store runs and, when it does not, its last log lines: the
// owner at the console has no other way to see why.
func (d *deps) serviceLines(ctx context.Context) []string {
	out, _ := d.runner.Run(ctx, "systemctl", "show", "--property=ActiveState,SubState,Result", "restow-store.service")
	state := map[string]string{}
	for line := range strings.SplitSeq(string(out), "\n") {
		if key, value, ok := strings.Cut(strings.TrimSpace(line), "="); ok {
			state[key] = value
		}
	}
	lines := []string{fmt.Sprintf("Service: %s (%s, %s)", state["ActiveState"], state["SubState"], state["Result"])}
	if state["ActiveState"] != "active" {
		if log, err := d.runner.Run(ctx, "journalctl", "--unit=restow-store.service", "--lines=5", "--output=cat", "--no-pager"); err == nil {
			for line := range strings.SplitSeq(strings.TrimSpace(string(log)), "\n") {
				if line != "" {
					lines = append(lines, "  "+line)
				}
			}
		}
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
	if err := pool.Exec(ctx, d.runner, plan, 24*time.Hour); err != nil {
		return err
	}
	// A new pool lets the service and the care start; for a running one this changes nothing.
	_, err := d.runner.Run(ctx, "systemctl", "start", "restow-node-maintain.service", "restow-store.service")
	return err
}

// handOver gives the files the console wrote into the service's folder (as root) to the
// service's user; only the files at the top, never the backup data below.
func (d *deps) handOver() error {
	account, err := user.Lookup(pool.StoreUser)
	if err != nil {
		return err
	}
	uid, _ := strconv.Atoi(account.Uid)
	gid, _ := strconv.Atoi(account.Gid)
	entries, err := os.ReadDir(d.root)
	if err != nil {
		return err
	}
	for _, e := range entries {
		if !e.Type().IsRegular() {
			continue
		}
		path := filepath.Join(d.root, e.Name())
		if err := os.Lchown(path, uid, gid); err != nil {
			return err
		}
		// The new owner must reach the disk with the file: after a power cut, a file of root's
		// keeps the service from starting ("permission denied" on clients.json).
		if err := syncPath(path); err != nil {
			return err
		}
	}
	return syncPath(d.root)
}

// syncPath flushes a file's or a directory's data and metadata (owner included) to the disk.
func syncPath(path string) error {
	f, err := os.Open(path)
	if err != nil {
		return err
	}
	if err := f.Sync(); err != nil {
		_ = f.Close()
		return err
	}
	return f.Close()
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
	return result.NodeFingerprint, d.handOver()
}

func (d *deps) ConfirmClock() error {
	if err := store.RequestClockConfirmation(d.root); err != nil {
		return err
	}
	return d.handOver()
}

func (d *deps) ClockPending() time.Duration { return store.SavedClockPending(d.root, time.Now()) }

func (d *deps) EmergencyAccess(address string) ([]byte, error) {
	raw, _, err := store.CreateReaderAccess(d.root, address, time.Now())
	if err != nil {
		return nil, err
	}
	return raw, d.handOver()
}

func (d *deps) EmergencyCode() (string, error) {
	code, _, err := store.CreateReaderCode(d.root, time.Now())
	if err != nil {
		return "", err
	}
	return code, d.handOver()
}

func (d *deps) RevokeEmergency() (int, error) {
	n, err := store.RevokeReaders(d.root)
	if err != nil {
		return 0, err
	}
	return n, d.handOver()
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
	if err := os.WriteFile(filepath.Join(d.root, "mail.json"), raw, 0o600); err != nil {
		return err
	}
	if err := d.handOver(); err != nil {
		return err
	}
	return d.applyFirewall()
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
		if _, err := statusPort(listen); err != nil {
			return err
		}
		if err := store.SetStatusPassword(d.root, password); err != nil {
			return err
		}
		if err := d.handOver(); err != nil {
			return err
		}
		env = "RESTOW_STORE_STATUS_LISTEN=" + listen + "\n"
	}
	if err := os.WriteFile(filepath.Join(d.state, "status.env"), []byte(env), 0o644); err != nil {
		return err
	}
	if err := d.applyFirewall(); err != nil {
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
