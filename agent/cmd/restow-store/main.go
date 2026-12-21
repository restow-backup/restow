// Command restow-store is the storage node's service (docs/STORAGE-NODE.md): it keeps Restow's
// backup data in a directory and enforces the node's rules itself — write once, never overwrite a
// locked object, delete only after its lock date, backup data locked for at least the minimum lock
// — behind HTTPS with pinned client certificates.
//
//	restow-store serve [--root DIR] [--listen ADDR] [--min-lock-days N] [--name HOST]...
//	restow-store fingerprint [--root DIR]     the node certificate's SHA-256, to compare at pairing
//	restow-store version
//
// The paired certificates are in <root>/clients.json ([{"fingerprint","role","name"}], role
// "server" or "reader"); SIGHUP reloads them. Pairing with a code (milestone N2) writes this file.
package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"strings"
	"syscall"
	"time"

	"github.com/restow-backup/restow/agent/internal/buildinfo"
	"github.com/restow-backup/restow/agent/internal/store"
)

const usage = `restow-store %s

Usage:
  restow-store serve [--root DIR] [--listen ADDR] [--min-lock-days N] [--name HOST]...
  restow-store fingerprint [--root DIR]
  restow-store version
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

func serve(args []string, stderr io.Writer) int {
	flags := flag.NewFlagSet("serve", flag.ContinueOnError)
	flags.SetOutput(stderr)
	root := flags.String("root", defaultRoot(), "data and state folder")
	listen := flags.String("listen", ":8443", "address of the HTTPS interface")
	minLockDays := flags.Int("min-lock-days", 30, "least lock of backup data, in days")
	var hostNames names
	flags.Var(&hostNames, "name", "a name Restow reaches the node under (repeatable)")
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
	s, skipped, err := store.Open(*root, store.Options{MinLock: time.Duration(*minLockDays) * 24 * time.Hour})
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

	server := &http.Server{
		Addr:              *listen,
		Handler:           (&store.Server{Store: s, Clients: clients, Version: buildinfo.Version, Log: log}).Handler(),
		TLSConfig:         store.TLSConfig(cert, clients),
		ReadHeaderTimeout: 30 * time.Second,
		IdleTimeout:       5 * time.Minute,
	}
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()
	reload := make(chan os.Signal, 1)
	signal.Notify(reload, syscall.SIGHUP)
	go func() {
		for range reload {
			if next, err := store.LoadClients(clientsPath); err != nil {
				log.Error("reloading the paired certificates failed", "error", err)
			} else {
				clients.Replace(next)
				log.Info("paired certificates reloaded", "paired", len(next))
			}
		}
	}()
	errs := make(chan error, 1)
	go func() { errs <- server.ListenAndServeTLS("", "") }()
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
	}
	return 0
}
