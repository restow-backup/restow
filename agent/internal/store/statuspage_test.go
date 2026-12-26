package store

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/restow-backup/restow/agent/internal/appliance/nodeupdate"
)

// claim: NODE-009
func TestTheStatusPageOnlyReadsWithItsPassword(t *testing.T) {
	root := t.TempDir()
	if err := SetStatusPassword(root, "short"); err == nil {
		t.Fatal("a short password must be refused")
	}
	if err := SetStatusPassword(root, "correct horse battery"); err != nil {
		t.Fatal(err)
	}
	status := Status{
		Version: "0.7.0", Delivery: "image", Fingerprint: "ab12", MinLockSeconds: 30 * 86400,
		Paired: map[string]int{"server": 1, "reader": 0},
		Space:  &Space{FreeBytes: 100, TotalBytes: 1000},
		Occupancy: &Occupancy{Objects: 2, Bytes: 900, LockedObjects: 2, LockedBytes: 900,
			LockedUntil: time.Now().Add(30 * 24 * time.Hour), ByPrefix: map[string]int64{"tenants/t1/": 900}},
	}
	page := &StatusPage{Root: root, Status: func() Status { return status }}
	srv := httptest.NewTLSServer(page.Handler())
	t.Cleanup(srv.Close)
	client := srv.Client()
	get := func(method, path, password string) *http.Response {
		req, _ := http.NewRequest(method, srv.URL+path, nil)
		if password != "" {
			req.SetBasicAuth("", password)
		}
		res, err := client.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		return res
	}

	if res := get("GET", "/", ""); res.StatusCode != http.StatusUnauthorized || res.Header.Get("WWW-Authenticate") == "" {
		t.Fatalf("without password: %d", res.StatusCode)
	}
	res := get("GET", "/", "correct horse battery")
	if res.StatusCode != http.StatusOK {
		t.Fatalf("with password: %d", res.StatusCode)
	}
	if csp := res.Header.Get("Content-Security-Policy"); !strings.Contains(csp, "default-src 'none'") || !strings.Contains(csp, "form-action 'none'") {
		t.Fatalf("csp: %s", csp)
	}
	if len(res.Header.Values("Set-Cookie")) != 0 {
		t.Fatal("the page sets no cookie")
	}
	body := readAll(t, res)
	if !strings.Contains(body, "ab12") || !strings.Contains(body, "90 %") || strings.Contains(body, "<form") || strings.Contains(body, "<script") {
		t.Fatalf("page: %s", body)
	}
	if res := get("GET", "/metrics", "correct horse battery"); !strings.Contains(readAll(t, res), "restow_store_space_free_bytes 100") {
		t.Fatal("metrics")
	}
	if res := get("POST", "/", "correct horse battery"); res.StatusCode != http.StatusMethodNotAllowed {
		t.Fatalf("a change must be refused: %d", res.StatusCode)
	}

	// Five wrong tries lock the address out, also for the right password.
	for i := 0; i < statusMaxFailures; i++ {
		get("GET", "/", "wrong password!!")
	}
	if res := get("GET", "/", "correct horse battery"); res.StatusCode != http.StatusTooManyRequests {
		t.Fatalf("lockout: %d", res.StatusCode)
	}

	// Limited to another network: refused before anything else.
	networks, err := ParseNetworks("10.0.0.0/8, 192.168.1.5")
	if err != nil || len(networks) != 2 {
		t.Fatalf("networks: %v %v", networks, err)
	}
	page.Allow = networks
	if res := get("GET", "/", "correct horse battery"); res.StatusCode != http.StatusForbidden {
		t.Fatalf("network: %d", res.StatusCode)
	}
}

func readAll(t *testing.T, res *http.Response) string {
	t.Helper()
	defer res.Body.Close()
	var b strings.Builder
	buf := make([]byte, 4096)
	for {
		n, err := res.Body.Read(buf)
		b.Write(buf[:n])
		if err != nil {
			return b.String()
		}
	}
}

func TestTheStatusPageShowsTheUpdates(t *testing.T) {
	now := time.Date(2027, 1, 10, 12, 0, 0, 0, time.UTC)
	page := renderStatusPage(Status{Version: "0.7.0", Update: &nodeupdate.Public{
		Running: "0.7.0", Staged: "0.7.2", Latest: "0.7.2", LastCheck: now, Window: "03:30",
		LastFallback: &nodeupdate.Fallback{Version: "0.7.1", At: now.Add(-time.Hour)},
		LastError:    "release <page> unreachable",
	}}, now)
	for _, want := range []string{
		"<h2>Updates</h2>", "Waiting for the restart</th><td>0.7.2", "daily at 03:30",
		"version 0.7.1 did not start cleanly", "release &lt;page&gt; unreachable", "the project&#39;s release page",
	} {
		if !strings.Contains(page, want) {
			t.Errorf("the page lacks %q", want)
		}
	}
	if strings.Contains(renderStatusPage(Status{Version: "0.7.0"}, now), "<h2>Updates</h2>") {
		t.Error("a node without the appliance's updates shows none")
	}
}
