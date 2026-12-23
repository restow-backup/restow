package nodeupdate

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"time"
)

// Fallback is an update whose system did not start cleanly three times; the node went back to
// the slot that ran before and does not try that version again.
type Fallback struct {
	Version string    `json:"version"`
	At      time.Time `json:"at"`
}

// State is what the updater knows between its runs (StateFile in the appliance's state).
type State struct {
	// Running: the version running when the updater last ran.
	Running string `json:"running"`
	// Staged: a newer version written to the other slot, waiting for the restart.
	Staged string `json:"staged,omitempty"`
	// Latest: the newest release at the last check.
	Latest    string    `json:"latest,omitempty"`
	LastCheck time.Time `json:"lastCheck,omitzero"`
	// LastError: why the last check or update failed ("" after one that worked).
	LastError string `json:"lastError,omitempty"`
	// Failed: versions that fell back; they are not tried again.
	Failed       []string  `json:"failed,omitempty"`
	LastFallback *Fallback `json:"lastFallback,omitempty"`
}

// Settings are what the owner sets at the console.
type Settings struct {
	// Window: the time of day (HH:MM, local) at which a node with a staged update restarts, or
	// "off": the update waits for a restart from the console.
	Window string `json:"window"`
	// Source: a mirror of the release page for nodes without internet ("" = the project's). The
	// checksums are checked against the release key all the same, so a mirror can only hold
	// updates back, never change them.
	Source string `json:"source,omitempty"`
}

// DefaultWindow is the restart time of a new node.
const DefaultWindow = "03:30"

// WindowLength is how long after the window's start the timer may still restart the node.
const WindowLength = 15 * time.Minute

const (
	stateFile    = "update.json"
	settingsFile = "update-settings.json"
)

var windowRe = regexp.MustCompile(`^([01]\d|2[0-3]):([0-5]\d)$`)

// ValidSource reports whether s is "" or an http(s) URL without query or fragment.
func ValidSource(s string) bool {
	if s == "" {
		return true
	}
	u, err := url.Parse(s)
	return err == nil && (u.Scheme == "https" || u.Scheme == "http") && u.Host != "" &&
		u.RawQuery == "" && u.Fragment == "" && u.User == nil
}

// ValidWindow reports whether w is HH:MM or "off".
func ValidWindow(w string) bool { return w == "off" || windowRe.MatchString(w) }

// InWindow reports whether now lies in the restart window that starts at w (HH:MM local).
func InWindow(w string, now time.Time) bool {
	m := windowRe.FindStringSubmatch(w)
	if m == nil {
		return false
	}
	var h, min int
	fmt.Sscanf(m[1]+" "+m[2], "%d %d", &h, &min)
	start := time.Date(now.Year(), now.Month(), now.Day(), h, min, 0, 0, now.Location())
	for _, s := range []time.Time{start, start.AddDate(0, 0, -1)} {
		if !now.Before(s) && now.Before(s.Add(WindowLength)) {
			return true
		}
	}
	return false
}

func readJSON(path string, v any) error {
	raw, err := os.ReadFile(path)
	if err != nil {
		return err
	}
	return json.Unmarshal(raw, v)
}

// writeJSON writes durably: a temporary file, fsync, rename, fsync of the folder.
func writeJSON(path string, v any, mode os.FileMode) error {
	raw, err := json.MarshalIndent(v, "", "  ")
	if err != nil {
		return err
	}
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return err
	}
	tmp, err := os.CreateTemp(dir, "."+filepath.Base(path)+".*")
	if err != nil {
		return err
	}
	defer os.Remove(tmp.Name())
	if _, err := tmp.Write(append(raw, '\n')); err != nil {
		tmp.Close()
		return err
	}
	if err := tmp.Chmod(mode); err != nil {
		tmp.Close()
		return err
	}
	if err := tmp.Sync(); err != nil {
		tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	if err := os.Rename(tmp.Name(), path); err != nil {
		return err
	}
	if d, err := os.Open(dir); err == nil {
		_ = d.Sync()
		d.Close()
	}
	return nil
}

// LoadState reads the state; a missing file is the empty state.
func LoadState(dir string) (State, error) {
	var s State
	err := readJSON(filepath.Join(dir, stateFile), &s)
	if errors.Is(err, os.ErrNotExist) {
		return State{}, nil
	}
	return s, err
}

// SaveState writes the state, readable by the node's own service (it reports it to Restow).
func SaveState(dir string, s State) error {
	return writeJSON(filepath.Join(dir, stateFile), s, 0o644)
}

// LoadSettings reads the settings; missing or unreadable ones are the defaults.
func LoadSettings(dir string) Settings {
	var s Settings
	if err := readJSON(filepath.Join(dir, settingsFile), &s); err != nil {
		return Settings{Window: DefaultWindow}
	}
	if !ValidWindow(s.Window) {
		s.Window = DefaultWindow
	}
	if !ValidSource(s.Source) {
		s.Source = ""
	}
	return s
}

// SaveSettings writes the settings.
func SaveSettings(dir string, s Settings) error {
	if !ValidWindow(s.Window) {
		return fmt.Errorf("restart window %q: give HH:MM or off", s.Window)
	}
	if !ValidSource(s.Source) {
		return fmt.Errorf("update source %q: give an http or https address, or nothing", s.Source)
	}
	return writeJSON(filepath.Join(dir, settingsFile), s, 0o644)
}

func (s *State) failed(v string) bool { return slices.Contains(s.Failed, v) }
