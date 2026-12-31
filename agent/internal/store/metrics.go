package store

import (
	"context"
	"crypto"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"github.com/restow-backup/restow/agent/internal/appliance/nodeupdate"
	"github.com/restow-backup/restow/agent/internal/appliance/pool"
	"net/http"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

// What the node says about itself (docs/STORAGE-NODE.md, sections 11 and 14): occupancy and locks,
// the interface's counters, the clock, version and delivery. Restow fetches it signed with the
// node's key (GET /v1/status) and checks the signature against the certificate it kept at pairing;
// the status page shows the same.

// Occupancy is a scan of the stored objects.
type Occupancy struct {
	ScannedAt     time.Time `json:"scannedAt"`
	Objects       int64     `json:"objects"`
	Bytes         int64     `json:"bytes"`
	LockedObjects int64     `json:"lockedObjects"`
	LockedBytes   int64     `json:"lockedBytes"`
	// LockedUntil is the latest lock date of any object; zero when nothing is locked.
	LockedUntil time.Time `json:"lockedUntil,omitzero"`
	// ByPrefix is the bytes per area: `tenants/<id>/`, `endpoints/<id>/` and so on, never a name.
	ByPrefix map[string]int64 `json:"byPrefix"`
}

// areaOf is the area a key counts to: its first two segments for tenants, endpoints and other
// per-owner folders, else its first.
func areaOf(key string) string {
	parts := strings.SplitN(key, "/", 3)
	if len(parts) >= 3 {
		return parts[0] + "/" + parts[1] + "/"
	}
	return parts[0] + "/"
}

// Occupancy scans every object and its lock (a walk of the data folder).
func (s *Store) Occupancy() (Occupancy, error) {
	entries, err := s.List("")
	if err != nil {
		return Occupancy{}, err
	}
	now := s.now()
	o := Occupancy{ScannedAt: now.UTC(), ByPrefix: map[string]int64{}}
	for _, entry := range entries {
		o.Objects++
		o.Bytes += entry.Size
		o.ByPrefix[areaOf(entry.Key)] += entry.Size
		if until := s.journal.lockedUntil(entry.Key); until.After(now) {
			o.LockedObjects++
			o.LockedBytes += entry.Size
			if until.After(o.LockedUntil) {
				o.LockedUntil = until.UTC()
			}
		}
	}
	return o, nil
}

// KindCounts are the calls of one kind.
type KindCounts struct {
	Requests int64   `json:"requests"`
	Errors   int64   `json:"errors"`
	AvgMs    float64 `json:"avgMs"`
}

type kindCounter struct {
	requests, errors atomic.Int64
	nanos            atomic.Int64
}

// Counters count the interface's calls since the start.
type Counters struct {
	kinds               map[string]*kindCounter
	refusedLocked       atomic.Int64
	refusedCertificates atomic.Int64
	bytesIn, bytesOut   atomic.Int64
	lastServerContact   atomic.Int64 // unix nanoseconds
	lastReaderContact   atomic.Int64
	lastWrite           atomic.Int64
}

var callKinds = []string{"write", "read", "delete", "list", "retention", "state"}

// NewCounters makes the counters for every kind of call.
func NewCounters() *Counters {
	c := &Counters{kinds: map[string]*kindCounter{}}
	for _, kind := range callKinds {
		c.kinds[kind] = &kindCounter{}
	}
	return c
}

func (c *Counters) record(kind string, status int, took time.Duration) {
	k := c.kinds[kind]
	if k == nil {
		return
	}
	k.requests.Add(1)
	k.nanos.Add(int64(took))
	if status >= 500 || (status >= 400 && status != http.StatusNotFound && status != http.StatusConflict) {
		k.errors.Add(1)
	}
}

// InterfaceCounts is a reading of the counters.
type InterfaceCounts struct {
	Calls               map[string]KindCounts `json:"calls"`
	RefusedLocked       int64                 `json:"refusedLocked"`
	RefusedCertificates int64                 `json:"refusedCertificates"`
	BytesIn             int64                 `json:"bytesIn"`
	BytesOut            int64                 `json:"bytesOut"`
	LastServerContact   time.Time             `json:"lastServerContact,omitzero"`
	// The last read or listing with the emergency access (a reader), since the node started.
	LastReaderContact time.Time `json:"lastReaderContact,omitzero"`
	LastWrite         time.Time `json:"lastWrite,omitzero"`
}

func unixTime(nanos int64) time.Time {
	if nanos == 0 {
		return time.Time{}
	}
	return time.Unix(0, nanos).UTC()
}

// Read reads the counters.
func (c *Counters) Read() InterfaceCounts {
	out := InterfaceCounts{
		Calls:               map[string]KindCounts{},
		RefusedLocked:       c.refusedLocked.Load(),
		RefusedCertificates: c.refusedCertificates.Load(),
		BytesIn:             c.bytesIn.Load(),
		BytesOut:            c.bytesOut.Load(),
		LastServerContact:   unixTime(c.lastServerContact.Load()),
		LastReaderContact:   unixTime(c.lastReaderContact.Load()),
		LastWrite:           unixTime(c.lastWrite.Load()),
	}
	for kind, k := range c.kinds {
		requests := k.requests.Load()
		counts := KindCounts{Requests: requests, Errors: k.errors.Load()}
		if requests > 0 {
			counts.AvgMs = float64(k.nanos.Load()) / float64(requests) / 1e6
		}
		out.Calls[kind] = counts
	}
	return out
}

// Monitor keeps the latest occupancy scan; Run scans on start and then every interval.
type Monitor struct {
	Store    *Store
	Interval time.Duration

	mu        sync.RWMutex
	occupancy *Occupancy
	scanErr   string
}

// Run scans until ctx ends.
func (m *Monitor) Run(ctx context.Context) {
	interval := m.Interval
	if interval <= 0 {
		interval = 15 * time.Minute
	}
	for {
		m.Scan()
		select {
		case <-ctx.Done():
			return
		case <-time.After(interval):
		}
	}
}

// Scan scans once.
func (m *Monitor) Scan() {
	o, err := m.Store.Occupancy()
	m.mu.Lock()
	defer m.mu.Unlock()
	if err != nil {
		m.scanErr = err.Error()
		return
	}
	m.occupancy, m.scanErr = &o, ""
}

// Latest is the last scan, nil before the first.
func (m *Monitor) Latest() (*Occupancy, string) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	return m.occupancy, m.scanErr
}

// ClockStatus is the clock in the status.
type ClockStatus struct {
	Trusted        time.Time `json:"trusted"`
	System         time.Time `json:"system"`
	PendingSeconds int64     `json:"pendingSeconds"`
	BehindSeconds  int64     `json:"behindSeconds"`
	SaveError      string    `json:"saveError,omitempty"`
}

// Status is the signed payload of GET /v1/status.
type Status struct {
	Protocol       int             `json:"protocol"`
	Version        string          `json:"version"`
	Delivery       string          `json:"delivery"`
	Fingerprint    string          `json:"fingerprint"`
	StartedAt      time.Time       `json:"startedAt"`
	Time           time.Time       `json:"time"`
	MinLockSeconds int64           `json:"minLockSeconds"`
	Clock          ClockStatus     `json:"clock"`
	Space          *Space          `json:"space,omitempty"`
	Occupancy      *Occupancy      `json:"occupancy,omitempty"`
	OccupancyError string          `json:"occupancyError,omitempty"`
	Interface      InterfaceCounts `json:"interface"`
	Paired         map[string]int  `json:"paired"`
	Mail           *MailStatus     `json:"mail,omitempty"`
	// Appliance is the appliance's disks and pool (docs/STORAGE-NODE.md 7), and what is wrong with
	// them; absent for a node in a container or as a program.
	Appliance         *pool.Status   `json:"appliance,omitempty"`
	ApplianceFindings []pool.Finding `json:"applianceFindings,omitempty"`
	// Update is the appliance's own updates (docs/STORAGE-NODE.md 9): a version waiting for the
	// restart, the last check and its error, the last fallback; absent outside the appliance.
	Update *nodeupdate.Public `json:"update,omitempty"`
	// StatusPort is the port of the read-only status page, 0 when it is off.
	StatusPort int `json:"statusPort,omitempty"`
	// Confinement is the appliance service's check at its start that it cannot write outside
	// its data area (docs/STORAGE-NODE.md 8); absent outside the appliance.
	Confinement *Confinement   `json:"confinement,omitempty"`
	Extra       map[string]any `json:"extra,omitempty"`
}

// SignedStatus is the answer of GET /v1/status: the payload as sent, and the node's signature
// over it (ECDSA with SHA-256, ASN.1), both base64.
type SignedStatus struct {
	Payload   string `json:"payload"`
	Signature string `json:"signature"`
}

// Sign signs a status with the node's key.
func Sign(status Status, signer crypto.Signer) (SignedStatus, error) {
	payload, err := json.Marshal(status)
	if err != nil {
		return SignedStatus{}, err
	}
	digest := sha256.Sum256(payload)
	signature, err := signer.Sign(rand.Reader, digest[:], crypto.SHA256)
	if err != nil {
		return SignedStatus{}, err
	}
	return SignedStatus{
		Payload:   base64.StdEncoding.EncodeToString(payload),
		Signature: base64.StdEncoding.EncodeToString(signature),
	}, nil
}

// pairedCounts counts the accepted certificates by role.
func (c *Clients) pairedCounts() map[string]int {
	c.mu.RLock()
	defer c.mu.RUnlock()
	counts := map[string]int{string(RoleServer): 0, string(RoleReader): 0}
	for _, client := range c.byPrint {
		counts[string(client.Role)]++
	}
	for _, client := range c.byKey {
		counts[string(client.Role)]++
	}
	return counts
}

// sortedAreas returns the areas of an occupancy largest first (status page).
func sortedAreas(o *Occupancy) []string {
	areas := make([]string, 0, len(o.ByPrefix))
	for area := range o.ByPrefix {
		areas = append(areas, area)
	}
	sort.Slice(areas, func(i, j int) bool { return o.ByPrefix[areas[i]] > o.ByPrefix[areas[j]] })
	return areas
}
