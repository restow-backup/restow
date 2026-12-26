package main

import (
	"bytes"
	"path/filepath"
	"regexp"
	"strings"
	"testing"

	"github.com/restow-backup/restow/agent/internal/store"
)

func TestCommands(t *testing.T) {
	var out, errOut bytes.Buffer
	if code := run(nil, &out, &errOut); code != 2 || !strings.Contains(errOut.String(), "Usage:") {
		t.Fatalf("no command: %d %q", code, errOut.String())
	}
	out.Reset()
	// A root that does not exist yet is created.
	if code := run([]string{"fingerprint", "--root", t.TempDir() + "/new"}, &out, &errOut); code != 0 {
		t.Fatalf("fingerprint: %d %s", code, errOut.String())
	}
	if !regexp.MustCompile(`^[0-9a-f]{64}\n$`).MatchString(out.String()) {
		t.Fatalf("fingerprint output %q", out.String())
	}
	root := t.TempDir()
	out.Reset()
	if code := run([]string{"emergency-code", "--root", root}, &out, &errOut); code != 0 {
		t.Fatalf("emergency-code: %d %s", code, errOut.String())
	}
	if _, _, err := store.ParseAccessCode(strings.TrimSpace(out.String())); err != nil {
		t.Fatalf("emergency-code printed %q: %v", out.String(), err)
	}
	if clients, _ := store.LoadClients(filepath.Join(root, "clients.json")); len(clients) != 1 || clients[0].Key == "" {
		t.Fatalf("clients after the code: %+v", clients)
	}
	errOut.Reset()
	if code := run([]string{"serve", "--root", t.TempDir(), "--min-lock-days", "0"}, &out, &errOut); code != 2 {
		t.Fatalf("zero minimum lock: %d", code)
	}
}

func TestTheIdentityStaysTheSame(t *testing.T) {
	root := t.TempDir()
	var first, second, errOut bytes.Buffer
	run([]string{"fingerprint", "--root", root}, &first, &errOut)
	run([]string{"fingerprint", "--root", root}, &second, &errOut)
	if first.String() != second.String() {
		t.Fatalf("the node certificate changed: %q %q", first.String(), second.String())
	}
}
