// Command restow-store is the storage node's service (docs/STORAGE-NODE.md): it keeps Restow's
// backup data in a directory and enforces the node's rules itself — write once, never overwrite a
// locked object, delete only after its lock date, backup data locked for at least the minimum lock
// — behind HTTPS with pinned client certificates.
//
//	restow-store serve [--root DIR] [--listen ADDR] [--min-lock-days N] [--name HOST]...
//	                   [--pair-code CODE --address URL]
//	restow-store pair --code CODE --address URL [--root DIR]
//	restow-store emergency-access --address URL [--out FILE] [--root DIR]
//	restow-store revoke-emergency-access [--root DIR]
//	restow-store clock confirm [--root DIR]   take the system clock as the node's time
//	restow-store mail test [--root DIR]       send a test mail with the node's own mail setting
//	restow-store status-password [--root DIR] set the read password of the status page (from stdin)
//	restow-store fingerprint [--root DIR]     the node certificate's SHA-256, to compare at pairing
//	restow-store version
//
// emergency-access makes a read-only access for restow-restore when the Restow server is lost
// (docs/STORAGE-NODE.md, section 10): shown once, kept with the master key.
//
// The paired certificates are in <root>/clients.json ([{"fingerprint","role","name"}], role
// "server" or "reader"). The service reloads the file when it changes (and on SIGHUP). Pairing
// with a code from Restow (docs/STORAGE-NODE.md, section 5) writes it: `pair` next to a running
// service, or `serve --pair-code` (RESTOW_STORE_PAIR_CODE, RESTOW_STORE_ADDRESS), which pairs
// once after it started listening — the way of the Docker image.
package main

import (
	"bufio"
	"context"
	"crypto"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"flag"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/restow-backup/restow/agent/internal/appliance/nodeupdate"
	"github.com/restow-backup/restow/agent/internal/appliance/pool"
	"github.com/restow-backup/restow/agent/internal/buildinfo"
	"github.com/restow-backup/restow/agent/internal/cmdrun"
	"github.com/restow-backup/restow/agent/internal/store"
)

const usage = `restow-store %s

Usage:
  restow-store serve [--root DIR] [--listen ADDR] [--min-lock-days N] [--name HOST]...
                     [--pair-code CODE --address URL]
  restow-store pair --code CODE --address URL [--root DIR]
  restow-store emergency-access --address URL [--out FILE] [--root DIR]
  restow-store emergency-code [--root DIR]
  restow-store revoke-emergency-access [--root DIR]
  restow-store clock confirm [--root DIR]
  restow-store mail test [--root DIR]
  restow-store status-password [--root DIR]   (reads the password from standard input)
  restow-store fingerprint [--root DIR]
  restow-store maintain [--state DIR] [--status-file FILE]   (the appliance's disk care, as root)
  restow-store version

--address is where Restow reaches this node (https://host[:port]); the service must be running
while it pairs, because Restow connects to it before it says yes.
`

type names []string

func (n *names) String() string     { return strings.Join(*n, ",") }
func (n *names) Set(v string) error { *n = append(*n, v); return nil }

func main() {
	os.Exit(run(os.Args[1:], os.Stdout, os.Stderr))
}

func run(args []string, stdout, stderr io.Writer) int {
	if len(args) == 0 {
		fmt.Fprintf(stderr, usage, buildinfo.Version)
		return 2
	}
	switch args[0] {
	case "version":
		fmt.Fprintln(stdout, buildinfo.Version)
		return 0
	case "fingerprint":
		flags := flag.NewFlagSet("fingerprint", flag.ContinueOnError)
		flags.SetOutput(stderr)
		root := flags.String("root", defaultRoot(), "data and state folder")
		if flags.Parse(args[1:]) != nil {
			return 2
		}
		cert, err := store.LoadOrCreateIdentity(*root, nil)
		if err != nil {
			fmt.Fprintln(stderr, "restow-store:", err)
			return 1
		}
		fmt.Fprintln(stdout, store.Fingerprint(cert.Leaf))
		return 0
	case "serve":
		return serve(args[1:], stderr)
	case "maintain":
		return maintain(args[1:], stderr)
	case "pair":
		return pairCommand(args[1:], stdout, stderr)
	case "clock":
		flags := flag.NewFlagSet("clock", flag.ContinueOnError)
		flags.SetOutput(stderr)
		root := flags.String("root", defaultRoot(), "data and state folder")
		if len(args) < 2 || args[1] != "confirm" || flags.Parse(args[2:]) != nil {
			fmt.Fprintln(stderr, "usage: restow-store clock confirm [--root DIR]")
			return 2
		}
		// A running service applies it within a minute; the next start finds it as well.
		if err := store.RequestClockConfirmation(*root); err != nil {
			fmt.Fprintln(stderr, "restow-store:", err)
			return 1
		}
		fmt.Fprintln(stdout, "The system clock will be taken as the node's time within a minute.")
		fmt.Fprintln(stdout, "Only confirm when the system clock is right: locks end by this clock.")
		return 0
	case "emergency-access":
		return emergencyAccess(args[1:], stdout, stderr)
	case "emergency-code":
		flags := flag.NewFlagSet("emergency-code", flag.ContinueOnError)
		flags.SetOutput(stderr)
		root := flags.String("root", defaultRoot(), "data and state folder")
		if flags.Parse(args[1:]) != nil {
			return 2
		}
		code, _, err := store.CreateReaderCode(*root, time.Now())
		if err != nil {
			fmt.Fprintln(stderr, "restow-store:", err)
			return 1
		}
		fmt.Fprintln(stderr, "This code reads every backup on this node together with the master key. Write it down and keep it with the master key, offline; it is shown only now.")
		fmt.Fprintln(stdout, code)
		fmt.Fprintln(stderr, "Read with: restow-restore restore --storage node:https://<this node>:8443 ... (it asks for the code)")
		return 0
	case "status-password":
		flags := flag.NewFlagSet("status-password", flag.ContinueOnError)
		flags.SetOutput(stderr)
		root := flags.String("root", defaultRoot(), "data and state folder")
		if flags.Parse(args[1:]) != nil {
			return 2
		}
		fmt.Fprintln(stderr, "The read password of the status page (at least 12 characters), then Enter:")
		line, err := bufio.NewReader(os.Stdin).ReadString('\n')
		if err != nil && line == "" {
			fmt.Fprintln(stderr, "restow-store: no password given")
			return 2
		}
		if err := store.SetStatusPassword(*root, strings.TrimRight(line, "\r\n")); err != nil {
			fmt.Fprintln(stderr, "restow-store:", err)
			return 1
		}
		fmt.Fprintln(stdout, "The read password of the status page is set; it takes effect within a minute.")
		return 0
	case "mail":
		flags := flag.NewFlagSet("mail", flag.ContinueOnError)
		flags.SetOutput(stderr)
		root := flags.String("root", defaultRoot(), "data and state folder")
		if len(args) < 2 || args[1] != "test" || flags.Parse(args[2:]) != nil {
			fmt.Fprintln(stderr, "usage: restow-store mail test [--root DIR]")
			return 2
		}
		config, ok, err := store.LoadMailConfig(*root, nil)
		if err != nil {
			fmt.Fprintln(stderr, "restow-store:", err)
			return 1
		}
		if !ok {
			fmt.Fprintln(stderr, "restow-store: no mail setting (mail.json in the root, or RESTOW_STORE_SMTP_HOST and the others)")
			return 1
		}
		name := config.Name
		if name == "" {
			name = os.Getenv("RESTOW_STORE_ADDRESS")
		}
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
		defer cancel()
		if err := (store.SMTPSender{}).Send(ctx, config, store.TestMail(name, time.Now())); err != nil {
			fmt.Fprintln(stderr, "restow-store: the test mail was not sent:", err)
			return 1
		}
		fmt.Fprintf(stdout, "Test mail sent to %s.\n", strings.Join(config.To, ", "))
		return 0
	case "revoke-emergency-access":
		flags := flag.NewFlagSet("revoke-emergency-access", flag.ContinueOnError)
		flags.SetOutput(stderr)
		root := flags.String("root", defaultRoot(), "data and state folder")
		if flags.Parse(args[1:]) != nil {
			return 2
		}
		removed, err := store.RevokeReaders(*root)
		if err != nil {
			fmt.Fprintln(stderr, "restow-store:", err)
			return 1
		}
		fmt.Fprintf(stdout, "Revoked %d emergency access(es).\n", removed)
		return 0
	default:
		fmt.Fprintf(stderr, usage, buildinfo.Version)
		return 2
	}
}

func defaultRoot() string {
	if root := os.Getenv("RESTOW_STORE_ROOT"); root != "" {
		return root
	}
	return "/var/lib/restow-store"
}

// applianceStatusFile is where restow-store maintain publishes the pool status on the appliance.
const applianceStatusFile = "/run/restow-node/pool.json"

// maintain runs the care of the appliance's disks (scrub, SMART, snapshots) until stopped; it
// needs root and runs in a unit of its own, apart from the service (docs/STORAGE-NODE.md 8).
func maintain(args []string, stderr io.Writer) int {
	flags := flag.NewFlagSet("maintain", flag.ContinueOnError)
	flags.SetOutput(stderr)
	state := flags.String("state", "/var/lib/restow-node/maintain", "the care's own state")
	statusFile := flags.String("status-file", applianceStatusFile, "where the status goes")
	if flags.Parse(args) != nil {
		return 2
	}
	for _, dir := range []string{*state, filepath.Dir(*statusFile)} {
		if err := os.MkdirAll(dir, 0o755); err != nil {
			fmt.Fprintln(stderr, "restow-store:", err)
			return 1
		}
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	maintainer := &pool.Maintainer{
		Pool: pool.Default, Runner: cmdrun.ExecRunner{Timeout: 5 * time.Minute},
		StateDir: *state, StatusFile: *statusFile, Schedule: pool.DefaultSchedule,
	}
	maintainer.Run(ctx)
	return 0
}

func serve(args []string, stderr io.Writer) int {
	flags := flag.NewFlagSet("serve", flag.ContinueOnError)
	flags.SetOutput(stderr)
	root := flags.String("root", defaultRoot(), "data and state folder")
	listen := flags.String("listen", ":8443", "address of the HTTPS interface")
	minLockDays := flags.Int("min-lock-days", 30, "least lock of backup data, in days")
	restartTrust := flags.Duration("restart-clock-trust", store.DefaultRestartTrust, "forward time a restart takes without confirmation")
	var hostNames names
	flags.Var(&hostNames, "name", "a name Restow reaches the node under (repeatable)")
	appliance := flags.Bool("appliance", os.Getenv("RESTOW_STORE_APPLIANCE") == "1", "run as the appliance: report the data pool that restow-store maintain looks after")
	applianceStatus := flags.String("appliance-status", applianceStatusFile, "the status file of restow-store maintain")
	updateStatus := flags.String("update-status", nodeupdate.PublicFile, "the appliance's update state (restow-node-console update)")
	statusListen := flags.String("status-listen", os.Getenv("RESTOW_STORE_STATUS_LISTEN"), "address of the read-only status page (off when empty), e.g. :8444")
	statusAllow := flags.String("status-allow", os.Getenv("RESTOW_STORE_STATUS_ALLOW"), "networks the status page answers, comma separated (all when empty)")
	pairCode := flags.String("pair-code", os.Getenv("RESTOW_STORE_PAIR_CODE"), "pair once with this code from Restow after starting")
	address := flags.String("address", os.Getenv("RESTOW_STORE_ADDRESS"), "where Restow reaches this node (https://host[:port]), for --pair-code")
	if flags.Parse(args) != nil {
		return 2
	}
	log := slog.New(slog.NewJSONHandler(stderr, nil))
	if *minLockDays < 1 {
		log.Error("the minimum lock must be at least one day")
		return 2
	}
	if err := os.MkdirAll(*root, 0o700); err != nil {
		log.Error("cannot create the root", "error", err)
		return 1
	}
	clock, err := store.OpenClock(*root, *restartTrust, nil, nil)
	if err != nil {
		log.Error("cannot read the node's clock", "error", err)
		return 1
	}
	if reading := clock.Read(); reading.Pending > 0 {
		log.Warn("the system clock is ahead of the node's time; locks hold until it is confirmed (restow-store clock confirm)",
			"ahead", reading.Pending.String())
	}
	s, skipped, err := store.Open(*root, store.Options{MinLock: time.Duration(*minLockDays) * 24 * time.Hour, Now: clock.Now})
	if err != nil {
		log.Error("cannot open the store", "error", err)
		return 1
	}
	defer s.Close()
	if skipped > 0 {
		log.Warn("skipped torn lines of the lock journal", "lines", skipped)
	}
	cert, err := store.LoadOrCreateIdentity(*root, hostNames)
	if err != nil {
		log.Error("cannot load the node certificate", "error", err)
		return 1
	}
	clientsPath := filepath.Join(*root, "clients.json")
	paired, err := store.LoadClients(clientsPath)
	if err != nil {
		log.Error("cannot read the paired certificates", "error", err)
		return 1
	}
	clients := store.NewClients(paired)
	log.Info("restow-store starting", "version", buildinfo.Version, "listen", *listen,
		"fingerprint", store.Fingerprint(cert.Leaf), "paired", len(paired), "minLockDays", *minLockDays)

	signer, ok := cert.PrivateKey.(crypto.Signer)
	if !ok {
		log.Error("the node's key cannot sign")
		return 1
	}
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()
	monitor := &store.Monitor{Store: s}
	go monitor.Run(ctx)
	mailConfig, mailOn, mailErr := store.LoadMailConfig(*root, nil)
	if mailErr != nil {
		log.Error("the node's mail setting is not usable; the node sends no mail", "error", mailErr)
		mailOn = false
	}
	api := &store.Server{
		Store: s, Clients: clients, Version: buildinfo.Version, Log: log,
		Clock: clock, Signer: signer, Fingerprint: store.Fingerprint(cert.Leaf),
		Delivery: os.Getenv("RESTOW_STORE_DELIVERY"), StartedAt: time.Now(),
		Counters: store.NewCounters(), Monitor: monitor,
	}
	if *appliance {
		// The appliance's ISO starts the service, without root, with its root in the pool's data
		// subvolume; the disks are looked after by restow-store maintain in a unit of its own.
		statusFile := *applianceStatus
		api.Appliance = func() *pool.Status {
			status := pool.ReadStatus(statusFile, time.Now())
			return &status
		}
		updateFile := *updateStatus
		api.Update = func() *nodeupdate.Public { return nodeupdate.ReadPublic(updateFile) }
		if api.Delivery == "" {
			api.Delivery = "iso"
		}
		log.Info("the appliance looks after its data pool", "mount", pool.MountPoint)
		// The service tries to write outside its data area, in its own sandbox; on the
		// appliance every try must fail (docs/STORAGE-NODE.md 8).
		confinement := store.CheckConfinement(*root, "/proc/self/mountinfo", time.Now())
		api.Confinement = &confinement
		switch {
		case confinement.DataError != "":
			log.Error("the confinement check could not write into the data area", "error", confinement.DataError)
		case len(confinement.Writable) > 0:
			log.Error("the service can write outside its data area", "tried", confinement.Tried, "writable", confinement.Writable)
		default:
			log.Info("the service cannot write outside its data area", "tried", confinement.Tried)
		}
	}
	if mailOn {
		mailer := &store.Mailer{
			Root: *root, Config: mailConfig, Sender: store.SMTPSender{}, Status: api.Snapshot,
			Now: time.Now, Address: os.Getenv("RESTOW_STORE_ADDRESS"),
		}
		api.Mail = mailer.MailStatus
		go mailer.Run(ctx)
		log.Info("the node mails its events itself", "recipients", len(mailConfig.To))
	}
	server := &http.Server{
		Addr:              *listen,
		Handler:           api.Handler(),
		TLSConfig:         store.TLSConfig(cert, clients),
		ReadHeaderTimeout: 30 * time.Second,
		IdleTimeout:       5 * time.Minute,
	}
	reload := make(chan os.Signal, 1)
	signal.Notify(reload, syscall.SIGHUP)
	reloadClients := func() {
		if next, err := store.LoadClients(clientsPath); err != nil {
			log.Error("reloading the paired certificates failed", "error", err)
		} else {
			clients.Replace(next)
			log.Info("paired certificates reloaded", "paired", len(next))
		}
	}
	go func() {
		for range reload {
			reloadClients()
		}
	}()
	// `restow-store pair` next to this service writes clients.json; Restow connects within seconds.
	go watchFile(ctx, clientsPath, time.Second, reloadClients)
	errs := make(chan error, 2)
	go func() { errs <- server.ListenAndServeTLS("", "") }()
	var statusServer *http.Server
	if *statusListen != "" {
		networks, err := store.ParseNetworks(*statusAllow)
		if err != nil {
			log.Error("the networks of the status page are not usable", "error", err)
			return 2
		}
		if store.StatusPasswordMissing(*root) {
			log.Warn("the status page has no read password yet and refuses everyone: restow-store status-password")
		}
		if _, port, err := net.SplitHostPort(*statusListen); err == nil {
			api.StatusPort, _ = strconv.Atoi(port)
		}
		page := &store.StatusPage{Root: *root, Status: api.Snapshot, Allow: networks}
		statusServer = &http.Server{
			Addr: *statusListen, Handler: page.Handler(), TLSConfig: store.StatusTLSConfig(cert),
			ReadHeaderTimeout: 10 * time.Second, IdleTimeout: time.Minute,
		}
		go func() { errs <- statusServer.ListenAndServeTLS("", "") }()
		log.Info("read-only status page", "listen", *statusListen, "networks", *statusAllow)
	}
	if *pairCode != "" {
		go pairOnce(ctx, *root, *pairCode, *address, clients.Replace, log)
	}
	select {
	case err := <-errs:
		if !errors.Is(err, http.ErrServerClosed) {
			log.Error("the interface stopped", "error", err)
			return 1
		}
	case <-ctx.Done():
		shutdown, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		_ = server.Shutdown(shutdown)
		if statusServer != nil {
			_ = statusServer.Shutdown(shutdown)
		}
	}
	return 0
}

// watchFile calls changed whenever the file's size or modification time changes.
func watchFile(ctx context.Context, path string, every time.Duration, changed func()) {
	stamp := func() string {
		info, err := os.Stat(path)
		if err != nil {
			return ""
		}
		return fmt.Sprintf("%d/%d", info.Size(), info.ModTime().UnixNano())
	}
	last := stamp()
	ticker := time.NewTicker(every)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			if now := stamp(); now != last {
				last = now
				changed()
			}
		}
	}
}

// pairOnce pairs with the code given to `serve`, unless that code already paired this node (the
// variable often stays in the container's settings after the first start).
func pairOnce(ctx context.Context, root, rawCode, address string, accepted func([]store.Client), log *slog.Logger) {
	code, err := store.DecodePairingCode(rawCode)
	if err != nil {
		log.Error("pairing code not usable", "error", err)
		return
	}
	marker := filepath.Join(root, "paired-codes")
	sum := sha256.Sum256([]byte(code.Token))
	done := hex.EncodeToString(sum[:])
	if seen, err := os.ReadFile(marker); err == nil && strings.Contains(string(seen), done) {
		log.Info("the pairing code was used before; remove RESTOW_STORE_PAIR_CODE")
		return
	}
	// The interface has just started listening; give it a moment before Restow connects.
	select {
	case <-ctx.Done():
		return
	case <-time.After(time.Second):
	}
	result, err := store.Pair(ctx, store.PairOptions{Root: root, Code: code, Address: address, Accepted: accepted})
	if err != nil {
		log.Error("pairing failed", "error", err)
		return
	}
	if f, err := os.OpenFile(marker, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o600); err == nil {
		_, _ = f.WriteString(done + "\n")
		_ = f.Close()
	}
	log.Info("paired with Restow; save the node in Restow now", "restow", code.URL,
		"nodeFingerprint", result.NodeFingerprint, "restowKey", result.KeyFingerprint)
}

func pairCommand(args []string, stdout, stderr io.Writer) int {
	flags := flag.NewFlagSet("pair", flag.ContinueOnError)
	flags.SetOutput(stderr)
	root := flags.String("root", defaultRoot(), "data and state folder")
	rawCode := flags.String("code", os.Getenv("RESTOW_STORE_PAIR_CODE"), "the code Restow shows")
	address := flags.String("address", os.Getenv("RESTOW_STORE_ADDRESS"), "where Restow reaches this node (https://host[:port])")
	if flags.Parse(args) != nil {
		return 2
	}
	code, err := store.DecodePairingCode(*rawCode)
	if err != nil {
		fmt.Fprintln(stderr, "restow-store:", err)
		return 2
	}
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()
	// The running service rereads clients.json about once a second (watchFile).
	result, err := store.Pair(ctx, store.PairOptions{Root: *root, Code: code, Address: *address, Settle: 2500 * time.Millisecond})
	if err != nil {
		fmt.Fprintln(stderr, "restow-store:", err)
		return 1
	}
	fmt.Fprintf(stdout, "Paired with %s.\n", code.URL)
	fmt.Fprintf(stdout, "  This node:    %s\n", result.NodeFingerprint)
	fmt.Fprintf(stdout, "  Restow's key: %s\n", result.KeyFingerprint)
	fmt.Fprintln(stdout, "Compare both with what Restow shows, then save the node there.")
	return 0
}

func emergencyAccess(args []string, stdout, stderr io.Writer) int {
	flags := flag.NewFlagSet("emergency-access", flag.ContinueOnError)
	flags.SetOutput(stderr)
	root := flags.String("root", defaultRoot(), "data and state folder")
	address := flags.String("address", os.Getenv("RESTOW_STORE_ADDRESS"), "where restow-restore reaches this node (https://host[:port])")
	out := flags.String("out", "", "write the access into this new file (mode 0600) instead of printing it")
	if flags.Parse(args) != nil {
		return 2
	}
	raw, _, err := store.CreateReaderAccess(*root, *address, time.Now())
	if err != nil {
		fmt.Fprintln(stderr, "restow-store:", err)
		return 1
	}
	fmt.Fprintln(stderr, "This access reads every backup on this node together with the master key. Keep it with the master key, offline; it is shown only now.")
	if *out == "" {
		_, _ = stdout.Write(raw)
		return 0
	}
	file, err := os.OpenFile(*out, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
	if err != nil {
		fmt.Fprintln(stderr, "restow-store:", err)
		return 1
	}
	if _, err := file.Write(raw); err != nil {
		_ = file.Close()
		fmt.Fprintln(stderr, "restow-store:", err)
		return 1
	}
	if err := file.Close(); err != nil {
		fmt.Fprintln(stderr, "restow-store:", err)
		return 1
	}
	fmt.Fprintf(stderr, "Wrote %s. Read with: restow-restore restore --storage node:%s ...\n", *out, *out)
	return 0
}
