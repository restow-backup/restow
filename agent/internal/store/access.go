package store

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/x509"
	"encoding/json"
	"encoding/pem"
	"errors"
	"fmt"
	"path/filepath"
	"strings"
	"time"
)

// Emergency read access (docs/STORAGE-NODE.md, section 10): when the Restow server is lost, nobody
// has its client certificate any more. A reader certificate, made here and shown once, lets
// `restow-restore` read the node directly with the master key. It may read and list, nothing
// else: the role "reader" is refused every write (server.go). Only its fingerprint stays on the
// node; the key exists only in the file handed to the operator.

// AccessVersion is the version of the access file's format.
const AccessVersion = 1

// Access is the content of an emergency access file (JSON), as `restow-restore --storage
// node:<file>` reads it.
type Access struct {
	Version         int    `json:"version"`
	Kind            string `json:"kind"`
	URL             string `json:"url"`
	NodeCertificate string `json:"nodeCertificate"`
	Certificate     string `json:"certificate"`
	PrivateKey      string `json:"privateKey"`
	CreatedAt       string `json:"createdAt"`
}

// CreateReaderAccess makes a reader certificate signed by the node, accepts it (clients.json; a
// running service picks it up within a second) and returns the access file.
func CreateReaderAccess(root, address string, now time.Time) ([]byte, Client, error) {
	url, err := nodeAddress(address)
	if err != nil {
		return nil, Client{}, err
	}
	node, err := LoadOrCreateIdentity(root, nil)
	if err != nil {
		return nil, Client{}, fmt.Errorf("node certificate: %w", err)
	}
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return nil, Client{}, err
	}
	der, err := signClientCertificate(node, &key.PublicKey, now)
	if err != nil {
		return nil, Client{}, err
	}
	cert, err := x509.ParseCertificate(der)
	if err != nil {
		return nil, Client{}, err
	}
	keyDER, err := x509.MarshalPKCS8PrivateKey(key)
	if err != nil {
		return nil, Client{}, err
	}
	reader := Client{
		Fingerprint: Fingerprint(cert),
		Role:        RoleReader,
		Name:        "emergency access " + now.UTC().Format("2006-01-02"),
	}
	access := Access{
		Version:         AccessVersion,
		Kind:            "restow-node-access",
		URL:             url,
		NodeCertificate: string(pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: node.Leaf.Raw})),
		Certificate:     string(pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der})),
		PrivateKey:      string(pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: keyDER})),
		CreatedAt:       now.UTC().Format(time.RFC3339),
	}
	raw, err := json.MarshalIndent(access, "", "  ")
	if err != nil {
		return nil, Client{}, err
	}
	if err := updateClients(filepath.Join(root, "clients.json"), func(list []Client) []Client {
		return append(list, reader)
	}, nil); err != nil {
		return nil, Client{}, fmt.Errorf("accepting the reader certificate: %w", err)
	}
	return append(raw, '\n'), reader, nil
}

// RevokeReaders removes every reader certificate (the emergency accesses); Restow's own
// certificate stays. It returns how many were removed.
func RevokeReaders(root string) (int, error) {
	path := filepath.Join(root, "clients.json")
	removed := 0
	err := updateClients(path, func(list []Client) []Client {
		kept := list[:0]
		for _, c := range list {
			if c.Role == RoleReader {
				removed++
				continue
			}
			kept = append(kept, c)
		}
		return kept
	}, nil)
	return removed, err
}

// ParseAccess reads an access file (used by tests; restow-restore reads it in TypeScript).
func ParseAccess(raw []byte) (Access, error) {
	var access Access
	if err := json.Unmarshal(raw, &access); err != nil {
		return Access{}, err
	}
	if access.Version != AccessVersion || access.Kind != "restow-node-access" ||
		!strings.HasPrefix(access.URL, "https://") || access.PrivateKey == "" {
		return Access{}, errors.New("not an emergency access file of a storage node")
	}
	return access, nil
}
