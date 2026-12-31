package store

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"
)

// claim: NODE-018
func TestTheConfinementCheckFindsWritablePlaces(t *testing.T) {
	base := t.TempDir()
	root := filepath.Join(base, "data")
	open := filepath.Join(base, "open")
	for _, dir := range []string{root, open, filepath.Join(root, "sub")} {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	file := filepath.Join(base, "state.json")
	if err := os.WriteFile(file, []byte("{}"), 0o600); err != nil {
		t.Fatal(err)
	}
	gone := filepath.Join(base, "gone")
	now := time.Date(2026, 12, 31, 10, 0, 0, 0, time.UTC)

	c := checkConfinement(root, []string{open, gone, root, filepath.Join(root, "sub")},
		[]string{file, filepath.Join(gone, "x")}, now)
	if c.Tried != 4 {
		t.Fatalf("tried %d places, want 4 (the data area is not tried): %+v", c.Tried, c)
	}
	if want := []string{open + string(filepath.Separator), file}; !slices.Equal(c.Writable, want) {
		t.Fatalf("writable %v, want %v", c.Writable, want)
	}
	if c.DataError != "" || c.Confined() {
		t.Fatalf("the check wrote into the data area and must not call this confined: %+v", c)
	}
	// Nothing of the check is left behind, and the file opened for writing is unchanged.
	for _, dir := range []string{open, root} {
		entries, _ := os.ReadDir(dir)
		for _, e := range entries {
			if strings.HasPrefix(e.Name(), ".restow-confinement-check-") {
				t.Fatalf("left %s in %s", e.Name(), dir)
			}
		}
	}
	if raw, _ := os.ReadFile(file); string(raw) != "{}" {
		t.Fatalf("the check changed %s: %q", file, raw)
	}
	finding := ConfinementFinding(&c)
	if finding == nil || finding.Code != "confinement_broken" || finding.Level != "error" || !strings.Contains(finding.Text, open+string(filepath.Separator)) {
		t.Fatalf("finding %+v", finding)
	}

	confined := checkConfinement(root, []string{gone}, []string{filepath.Join(gone, "x")}, now)
	if !confined.Confined() || confined.Tried != 2 || ConfinementFinding(&confined) != nil {
		t.Fatalf("nothing writable outside, want confined: %+v", confined)
	}
	// A data area the service cannot write into says nothing about its confinement.
	blind := checkConfinement(filepath.Join(base, "missing"), []string{gone}, nil, now)
	if blind.DataError == "" || blind.Confined() {
		t.Fatalf("want a data error: %+v", blind)
	}
}

func TestMountPointsAreReadFromMountinfo(t *testing.T) {
	path := filepath.Join(t.TempDir(), "mountinfo")
	raw := "22 1 253:0 / / ro,relatime - erofs /dev/mapper/root ro\n" +
		"30 22 0:5 / /dev rw,nosuid - devtmpfs devtmpfs rw\n" +
		"41 22 0:40 /data /srv/restow/data rw - btrfs /dev/vdb rw\n" +
		"42 22 0:41 / /mnt/with\\040space rw - tmpfs tmpfs rw\n" +
		"broken\n"
	if err := os.WriteFile(path, []byte(raw), 0o600); err != nil {
		t.Fatal(err)
	}
	got := mountPoints(path)
	want := []string{"/", "/dev", "/srv/restow/data", "/mnt/with space"}
	if !slices.Equal(got, want) {
		t.Fatalf("got %q, want %q", got, want)
	}
	if mountPoints(filepath.Join(t.TempDir(), "none")) != nil {
		t.Fatal("a missing mountinfo must give nothing")
	}
}

// A service that can write outside its data area says so: its state is no longer confined (Restow
// then shows the node's locks as GOVERNANCE) and its status carries an error finding.
// claim: NODE-018
func TestAnUnconfinedServiceSaysSo(t *testing.T) {
	s, _, err := Open(t.TempDir(), Options{MinLock: 24 * time.Hour})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { s.Close() })
	srv := &Server{Store: s, Clients: NewClients(nil), Version: "test", Delivery: "iso", StartedAt: time.Now()}
	state := func() map[string]any {
		rec := httptest.NewRecorder()
		srv.state(rec, httptest.NewRequest(http.MethodGet, "/v1/state", nil))
		var out map[string]any
		if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
			t.Fatal(err)
		}
		return out
	}
	if _, ok := state()["confined"]; ok {
		t.Fatal("without a check the state says nothing about confinement")
	}
	srv.Confinement = &Confinement{Tried: 40}
	if state()["confined"] != true || len(srv.Snapshot().ApplianceFindings) != 0 {
		t.Fatal("a confined service must say so and have no finding")
	}
	srv.Confinement = &Confinement{Tried: 40, Writable: []string{"/var/tmp/"}}
	status := srv.Snapshot()
	if state()["confined"] != false || status.Confinement == nil || len(status.ApplianceFindings) != 1 ||
		status.ApplianceFindings[0].Code != "confinement_broken" {
		t.Fatalf("an unconfined service: state %v, status %+v", state(), status)
	}
}
