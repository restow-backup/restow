package store

import (
	"crypto"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"encoding/hex"
	"encoding/json"
	"errors"
	"github.com/restow-backup/restow/agent/internal/appliance/nodeupdate"
	"github.com/restow-backup/restow/agent/internal/appliance/pool"
	"io"
	"log/slog"
	"net/http"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"
)

// ProtocolVersion is the version of the node's HTTP interface; Restow speaks the node's version
// (docs/STORAGE-NODE.md, section 9).
const ProtocolVersion = 1

// Role is what a client certificate may do.
type Role string

const (
	// RoleServer is the Restow instance the node belongs to: everything the rules allow.
	RoleServer Role = "server"
	// RoleReader is the emergency read access (section 10): read and list, nothing else.
	RoleReader Role = "reader"
)

// Client is one certificate the node accepts, by the SHA-256 of its DER encoding.
type Client struct {
	Fingerprint string `json:"fingerprint,omitempty"`
	// Key, for a reader made from an emergency access code, is the SHA-256 of its public key
	// (KeyFingerprint); any certificate carrying that key is that reader.
	Key  string `json:"key,omitempty"`
	Role Role   `json:"role"`
	Name string `json:"name,omitempty"`
}

// Fingerprint is the lowercase hex SHA-256 of a certificate's DER bytes.
func Fingerprint(cert *x509.Certificate) string {
	sum := sha256.Sum256(cert.Raw)
	return hex.EncodeToString(sum[:])
}

// Clients is the set of accepted certificates; it can be replaced while the node runs (pairing).
type Clients struct {
	mu      sync.RWMutex
	byPrint map[string]Client
	byKey   map[string]Client
	// refused counts handshakes with a certificate that is not paired.
	refused atomic.Int64
}

// NewClients builds the accepted set.
func NewClients(clients []Client) *Clients {
	c := &Clients{}
	c.Replace(clients)
	return c
}

// Replace swaps the accepted set.
func (c *Clients) Replace(clients []Client) {
	byPrint := make(map[string]Client, len(clients))
	byKey := map[string]Client{}
	for _, client := range clients {
		switch {
		case client.Role != RoleServer && client.Role != RoleReader:
		case client.Key != "" && client.Role == RoleReader:
			byKey[strings.ToLower(client.Key)] = client
		case client.Fingerprint != "":
			byPrint[strings.ToLower(client.Fingerprint)] = client
		}
	}
	c.mu.Lock()
	c.byPrint, c.byKey = byPrint, byKey
	c.mu.Unlock()
}

// lookup finds the client a certificate belongs to: by the certificate itself, or, for a reader
// made from an access code, by its public key.
func (c *Clients) lookup(cert *x509.Certificate) (Client, bool) {
	c.mu.RLock()
	defer c.mu.RUnlock()
	if client, ok := c.byPrint[Fingerprint(cert)]; ok {
		return client, true
	}
	client, ok := c.byKey[KeyFingerprint(cert)]
	return client, ok
}

// TLSConfig is the node's TLS: its own certificate, a client certificate required, and only the
// pinned ones accepted (any issuer; the pin is the trust, as both sides keep the other's
// certificate after pairing).
func TLSConfig(certificate tls.Certificate, clients *Clients) *tls.Config {
	return &tls.Config{
		MinVersion:   tls.VersionTLS13,
		Certificates: []tls.Certificate{certificate},
		ClientAuth:   tls.RequireAnyClientCert,
		VerifyPeerCertificate: func(raw [][]byte, _ [][]*x509.Certificate) error {
			if len(raw) == 0 {
				return errors.New("no client certificate")
			}
			cert, err := x509.ParseCertificate(raw[0])
			if err != nil {
				return err
			}
			if _, ok := clients.lookup(cert); !ok {
				clients.refused.Add(1)
				return errors.New("client certificate not paired with this node")
			}
			now := time.Now()
			if now.Before(cert.NotBefore) || now.After(cert.NotAfter) {
				return errors.New("client certificate outside its validity")
			}
			return nil
		},
	}
}

// Server is the node's HTTP interface over a Store.
type Server struct {
	Store   *Store
	Clients *Clients
	Version string
	Log     *slog.Logger
	// The status (GET /v1/status, metrics.go); a nil Clock or Signer leaves it unanswered.
	Clock       *TrustedClock
	Signer      crypto.Signer
	Fingerprint string
	// Delivery is how the node runs: "image", "iso" or "binary".
	Delivery  string
	StartedAt time.Time
	Counters  *Counters
	Monitor   *Monitor
	Mail      func() *MailStatus
	// StatusPort is the port of the status page (0: off); Restow links to it.
	StatusPort int
	// Appliance reports the appliance's disks (nil for a container or program).
	Appliance func() *pool.Status
	// Update reports the appliance's updates (nil for a container or program).
	Update func() *nodeupdate.Public
	// Confinement is the appliance service's check at its start that it cannot write outside
	// its data area (confine.go); nil for a container or program.
	Confinement *Confinement
	// MaxObjectBytes bounds one upload (restic packs and chunk packs stay far below it).
	MaxObjectBytes int64
}

const retainHeader = "X-Restow-Retain-Until"

func (s *Server) roleOf(r *http.Request) (Role, bool) {
	if r.TLS == nil || len(r.TLS.PeerCertificates) == 0 {
		return "", false
	}
	client, ok := s.Clients.lookup(r.TLS.PeerCertificates[0])
	return client.Role, ok
}

func writeJSON(w http.ResponseWriter, status int, value any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(value)
}

func (s *Server) fail(w http.ResponseWriter, err error) {
	var locked *LockedError
	switch {
	case errors.As(err, &locked):
		writeJSON(w, http.StatusConflict, map[string]any{
			"error": "locked", "lockedUntil": locked.Until.UTC().Format(time.RFC3339),
		})
	case errors.Is(err, ErrNotFound):
		writeJSON(w, http.StatusNotFound, map[string]any{"error": "not_found"})
	case errors.Is(err, ErrInvalidKey):
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "invalid_key"})
	case errors.Is(err, ErrShorten):
		writeJSON(w, http.StatusConflict, map[string]any{"error": "cannot_shorten"})
	case errors.Is(err, syscall.ENOSPC):
		writeJSON(w, http.StatusInsufficientStorage, map[string]any{"error": "no_space"})
	default:
		var tooLarge *http.MaxBytesError
		if errors.As(err, &tooLarge) {
			writeJSON(w, http.StatusRequestEntityTooLarge, map[string]any{"error": "too_large"})
			return
		}
		if s.Log != nil {
			s.Log.Error("request failed", "error", err)
		}
		writeJSON(w, http.StatusInternalServerError, map[string]any{"error": "internal"})
	}
}

// Handler routes the interface. Every route needs a paired certificate; writes need the server
// role.
//
//	GET    /v1/state                 version, protocol, minimum lock, root state
//	GET    /v1/space                 free and total bytes
//	GET    /v1/list?prefix=          NDJSON lines {"key","size"}, sorted
//	GET    /v1/objects/<key>         the object (Range supported); HEAD for its metadata
//	PUT    /v1/objects/<key>         write it; X-Restow-Retain-Until (RFC 3339) asks for a lock
//	DELETE /v1/objects/<key>         delete it, refused while locked
//	GET    /v1/retention/<key>       {"lockedUntil","size","lastModified"}
//	PUT    /v1/retention/<key>       {"until"}: extend the lock, never shorten it
func (s *Server) Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /v1/state", s.state)
	mux.HandleFunc("GET /v1/status", s.status)
	mux.HandleFunc("GET /v1/space", s.space)
	mux.HandleFunc("GET /v1/list", s.list)
	mux.HandleFunc("GET /v1/objects/{key...}", s.getObject)
	mux.HandleFunc("HEAD /v1/objects/{key...}", s.getObject)
	mux.HandleFunc("PUT /v1/objects/{key...}", s.writer(s.putObject))
	mux.HandleFunc("DELETE /v1/objects/{key...}", s.writer(s.deleteObject))
	mux.HandleFunc("GET /v1/retention/{key...}", s.getRetention)
	mux.HandleFunc("PUT /v1/retention/{key...}", s.writer(s.setRetention))
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		role, ok := s.roleOf(r)
		if !ok {
			writeJSON(w, http.StatusUnauthorized, map[string]any{"error": "not_paired"})
			return
		}
		if s.Counters == nil {
			mux.ServeHTTP(w, r)
			return
		}
		started := time.Now()
		recorder := &countingWriter{ResponseWriter: w, status: http.StatusOK}
		body := &countingReader{ReadCloser: r.Body}
		r.Body = body
		mux.ServeHTTP(recorder, r)
		s.count(r, role, recorder, body.n, time.Since(started))
	})
}

func (s *Server) writer(next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if role, _ := s.roleOf(r); role != RoleServer {
			writeJSON(w, http.StatusForbidden, map[string]any{"error": "read_only"})
			return
		}
		next(w, r)
	}
}

// countingWriter remembers the status and counts the bytes of an answer.
type countingWriter struct {
	http.ResponseWriter
	status int
	n      int64
}

func (w *countingWriter) WriteHeader(status int) {
	w.status = status
	w.ResponseWriter.WriteHeader(status)
}

func (w *countingWriter) Write(p []byte) (int, error) {
	n, err := w.ResponseWriter.Write(p)
	w.n += int64(n)
	return n, err
}

type countingReader struct {
	io.ReadCloser
	n int64
}

func (r *countingReader) Read(p []byte) (int, error) {
	n, err := r.ReadCloser.Read(p)
	r.n += int64(n)
	return n, err
}

func kindOf(r *http.Request) string {
	path := r.URL.Path
	switch {
	case strings.HasPrefix(path, "/v1/objects/"):
		switch r.Method {
		case http.MethodPut:
			return "write"
		case http.MethodDelete:
			return "delete"
		default:
			return "read"
		}
	case strings.HasPrefix(path, "/v1/retention/"):
		return "retention"
	case path == "/v1/list":
		return "list"
	default:
		return "state"
	}
}

func (s *Server) count(r *http.Request, role Role, w *countingWriter, in int64, took time.Duration) {
	kind := kindOf(r)
	s.Counters.record(kind, w.status, took)
	s.Counters.bytesIn.Add(in)
	s.Counters.bytesOut.Add(w.n)
	now := time.Now().UnixNano()
	if role == RoleServer {
		s.Counters.lastServerContact.Store(now)
	}
	// The emergency access read something: the guided drill "new instance" looks for this.
	if role == RoleReader && (kind == "read" || kind == "list") && w.status < 300 {
		s.Counters.lastReaderContact.Store(now)
	}
	if kind == "write" && w.status < 300 {
		s.Counters.lastWrite.Store(now)
	}
	if (kind == "write" || kind == "delete") && w.status == http.StatusConflict {
		s.Counters.refusedLocked.Add(1)
	}
}

// Snapshot is the node's status now (GET /v1/status and the status page).
func (s *Server) Snapshot() Status {
	status := Status{
		Protocol:       ProtocolVersion,
		Version:        s.Version,
		Delivery:       s.Delivery,
		Fingerprint:    s.Fingerprint,
		StartedAt:      s.StartedAt.UTC(),
		MinLockSeconds: int64(s.Store.MinLock() / time.Second),
		Paired:         s.Clients.pairedCounts(),
	}
	status.Delivery = s.delivery()
	if s.Clock != nil {
		reading := s.Clock.Read()
		status.Time = reading.Trusted
		status.Clock = ClockStatus{
			Trusted:        reading.Trusted,
			System:         reading.System,
			PendingSeconds: int64(reading.Pending / time.Second),
			BehindSeconds:  int64(reading.Behind / time.Second),
		}
		if err := s.Clock.SaveError(); err != nil {
			status.Clock.SaveError = err.Error()
		}
	} else {
		status.Time = time.Now().UTC()
	}
	if space, err := s.Store.FreeSpace(); err == nil {
		status.Space = &space
	}
	if s.Monitor != nil {
		status.Occupancy, status.OccupancyError = s.Monitor.Latest()
	}
	if s.Counters != nil {
		status.Interface = s.Counters.Read()
	}
	status.Interface.RefusedCertificates = s.Clients.refused.Load()
	if s.Mail != nil {
		status.Mail = s.Mail()
	}
	status.StatusPort = s.StatusPort
	if s.Appliance != nil {
		if appliance := s.Appliance(); appliance != nil {
			status.Appliance = appliance
			status.ApplianceFindings = appliance.Findings(time.Now(), ScrubOverdue)
		}
	}
	if s.Update != nil {
		status.Update = s.Update()
	}
	if s.Confinement != nil {
		status.Confinement = s.Confinement
		if finding := ConfinementFinding(s.Confinement); finding != nil {
			status.ApplianceFindings = append(status.ApplianceFindings, *finding)
		}
	}
	return status
}

func (s *Server) status(w http.ResponseWriter, _ *http.Request) {
	if s.Signer == nil {
		writeJSON(w, http.StatusNotFound, map[string]any{"error": "not_found"})
		return
	}
	signed, err := Sign(s.Snapshot(), s.Signer)
	if err != nil {
		s.fail(w, err)
		return
	}
	writeJSON(w, http.StatusOK, signed)
}

func (s *Server) state(w http.ResponseWriter, _ *http.Request) {
	root, err := s.Store.RootState()
	if err != nil {
		s.fail(w, err)
		return
	}
	state := map[string]any{
		"protocol":       ProtocolVersion,
		"version":        s.Version,
		"minLockSeconds": int64(s.Store.MinLock() / time.Second),
		"root":           root,
		"delivery":       s.delivery(),
		"time":           s.now().UTC().Format(time.RFC3339),
	}
	// An appliance whose service can write outside its data area is not immutable; Restow
	// reads this when it judges the node's locks.
	if s.Confinement != nil {
		state["confined"] = len(s.Confinement.Writable) == 0
	}
	writeJSON(w, http.StatusOK, state)
}

func (s *Server) space(w http.ResponseWriter, _ *http.Request) {
	space, err := s.Store.FreeSpace()
	if err != nil {
		s.fail(w, err)
		return
	}
	writeJSON(w, http.StatusOK, space)
}

func (s *Server) list(w http.ResponseWriter, r *http.Request) {
	entries, err := s.Store.List(r.URL.Query().Get("prefix"))
	if err != nil {
		s.fail(w, err)
		return
	}
	w.Header().Set("Content-Type", "application/x-ndjson")
	encoder := json.NewEncoder(w)
	for _, entry := range entries {
		if err := encoder.Encode(entry); err != nil {
			return
		}
	}
}

func (s *Server) getObject(w http.ResponseWriter, r *http.Request) {
	f, info, err := s.Store.Open(r.PathValue("key"))
	if err != nil {
		s.fail(w, err)
		return
	}
	defer f.Close()
	w.Header().Set("Content-Type", "application/octet-stream")
	http.ServeContent(w, r, "", info.ModTime(), f)
}

func (s *Server) putObject(w http.ResponseWriter, r *http.Request) {
	var until time.Time
	if raw := r.Header.Get(retainHeader); raw != "" {
		parsed, err := time.Parse(time.RFC3339, raw)
		if err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": "invalid_retain_until"})
			return
		}
		until = parsed
	}
	body := http.MaxBytesReader(w, r.Body, s.maxObjectBytes())
	result, err := s.Store.Put(r.PathValue("key"), body, until)
	if err != nil {
		s.fail(w, err)
		return
	}
	response := map[string]any{"unchanged": result.Unchanged}
	if !result.LockedUntil.IsZero() {
		response["lockedUntil"] = result.LockedUntil.UTC().Format(time.RFC3339)
	}
	writeJSON(w, http.StatusOK, response)
}

func (s *Server) maxObjectBytes() int64 {
	if s.MaxObjectBytes > 0 {
		return s.MaxObjectBytes
	}
	return 8 << 30
}

func (s *Server) deleteObject(w http.ResponseWriter, r *http.Request) {
	if err := s.Store.Delete(r.PathValue("key")); err != nil {
		s.fail(w, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (s *Server) getRetention(w http.ResponseWriter, r *http.Request) {
	retention, err := s.Store.Retention(r.PathValue("key"))
	if err != nil {
		s.fail(w, err)
		return
	}
	response := map[string]any{
		"size":         retention.Size,
		"lastModified": retention.LastModified.UTC().Format(time.RFC3339),
		"lockedUntil":  nil,
	}
	if !retention.LockedUntil.IsZero() {
		response["lockedUntil"] = retention.LockedUntil.UTC().Format(time.RFC3339)
	}
	writeJSON(w, http.StatusOK, response)
}

func (s *Server) setRetention(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Until string `json:"until"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 4096)).Decode(&body); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "invalid_body"})
		return
	}
	until, err := time.Parse(time.RFC3339, body.Until)
	if err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "invalid_until"})
		return
	}
	if err := s.Store.SetRetention(r.PathValue("key"), until); err != nil {
		s.fail(w, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

// now is the node's trusted time when it has a clock.
func (s *Server) now() time.Time {
	if s.Clock != nil {
		return s.Clock.Now()
	}
	return time.Now()
}

// delivery is how the node runs: "image", "iso" or "binary" (the default).
func (s *Server) delivery() string {
	if s.Delivery == "" {
		return "binary"
	}
	return s.Delivery
}

// ScrubOverdue: a scrub older than this is reported (monthly, with two weeks of slack).
const ScrubOverdue = 45 * 24 * time.Hour
