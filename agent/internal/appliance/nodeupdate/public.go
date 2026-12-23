package nodeupdate

import (
	"encoding/json"
	"os"
	"time"
)

// PublicFile is where the updater publishes its state for the node's service, which reports it
// to Restow in its signed status (a folder of its own in /run, readable by the service).
const PublicFile = "/run/restow-node-update/update.json"

// Public is the update state as Restow and the status page see it.
type Public struct {
	Running   string    `json:"running"`
	Staged    string    `json:"staged,omitempty"`
	Latest    string    `json:"latest,omitempty"`
	LastCheck time.Time `json:"lastCheck,omitzero"`
	LastError string    `json:"lastError,omitempty"`
	// LastFallback: the last version that did not start cleanly; the node went back.
	LastFallback *Fallback `json:"lastFallback,omitempty"`
	// Window: the restart time (HH:MM) or "off".
	Window string `json:"window"`
	// Mirror: updates come from a mirror set at the console, not from the release page.
	Mirror bool `json:"mirror,omitempty"`
}

// PublicOf is the public part of the state and the settings.
func PublicOf(st State, settings Settings) Public {
	p := Public{
		Running: st.Running, Latest: st.Latest, LastCheck: st.LastCheck, LastError: st.LastError,
		LastFallback: st.LastFallback, Window: settings.Window, Mirror: settings.Source != "",
	}
	if st.Staged != "" && CompareVersions(st.Staged, st.Running) > 0 {
		p.Staged = st.Staged
	}
	return p
}

// WritePublic writes the public state (readable by everyone; it holds nothing secret).
func WritePublic(path string, st State, settings Settings) error {
	return writeJSON(path, PublicOf(st, settings), 0o644)
}

// ReadPublic reads the public state; nil when there is none (the updater has not run yet, or a
// node that is not the appliance).
func ReadPublic(path string) *Public {
	raw, err := os.ReadFile(path)
	if err != nil || len(raw) > 64<<10 {
		return nil
	}
	var p Public
	if json.Unmarshal(raw, &p) != nil {
		return nil
	}
	if len(p.LastError) > 300 {
		p.LastError = p.LastError[:300]
	}
	return &p
}
