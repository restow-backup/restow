package store

import (
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"encoding/hex"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"strings"
	"sync"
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
	Fingerprint string `json:"fingerprint"`
	Role        Role   `json:"role"`
	Name        string `json:"name,omitempty"`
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
	for _, client := range clients {
		if client.Role != RoleServer && client.Role != RoleReader {
			continue
		}
		byPrint[strings.ToLower(client.Fingerprint)] = client
	}
	c.mu.Lock()
	c.byPrint = byPrint
	c.mu.Unlock()
}

func (c *Clients) lookup(fingerprint string) (Client, bool) {
	c.mu.RLock()
	defer c.mu.RUnlock()
	client, ok := c.byPrint[fingerprint]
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
			if _, ok := clients.lookup(Fingerprint(cert)); !ok {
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
	// MaxObjectBytes bounds one upload (restic packs and chunk packs stay far below it).
	MaxObjectBytes int64
}

const retainHeader = "X-Restow-Retain-Until"

func (s *Server) roleOf(r *http.Request) (Role, bool) {
	if r.TLS == nil || len(r.TLS.PeerCertificates) == 0 {
		return "", false
	}
	client, ok := s.Clients.lookup(Fingerprint(r.TLS.PeerCertificates[0]))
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
	mux.HandleFunc("GET /v1/space", s.space)
	mux.HandleFunc("GET /v1/list", s.list)
	mux.HandleFunc("GET /v1/objects/{key...}", s.getObject)
	mux.HandleFunc("HEAD /v1/objects/{key...}", s.getObject)
	mux.HandleFunc("PUT /v1/objects/{key...}", s.writer(s.putObject))
	mux.HandleFunc("DELETE /v1/objects/{key...}", s.writer(s.deleteObject))
	mux.HandleFunc("GET /v1/retention/{key...}", s.getRetention)
	mux.HandleFunc("PUT /v1/retention/{key...}", s.writer(s.setRetention))
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if _, ok := s.roleOf(r); !ok {
			writeJSON(w, http.StatusUnauthorized, map[string]any{"error": "not_paired"})
			return
		}
		mux.ServeHTTP(w, r)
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

func (s *Server) state(w http.ResponseWriter, _ *http.Request) {
	root, err := s.Store.RootState()
	if err != nil {
		s.fail(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"protocol":       ProtocolVersion,
		"version":        s.Version,
		"minLockSeconds": int64(s.Store.MinLock() / time.Second),
		"root":           root,
		"time":           time.Now().UTC().Format(time.RFC3339),
	})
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
