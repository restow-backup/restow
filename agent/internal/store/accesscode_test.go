package store

import (
	"bytes"
	"crypto/ecdsa"
	"crypto/rand"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/hex"
	"errors"
	"math/big"
	"net/http"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// The vectors are shared with packages/core/src/storage/node-access-code.test.ts: both sides
// must read the same code and derive the same key.
const (
	vectorSeed = "000102030405060708090a0b0c0d0e0f"
	vectorPin  = "101112131415161718191a1b1c1d1e1f"
	vectorKey  = "9ff69d62b486d32c2a43460b9b3ec0a0d703fa24d776585461f9380e03f08b04"
	vectorCode = "0400-20G3-0G2G-C1R8-1450-P30D-1R7H-048J-2CA1-A5GQ-30CH-M6RW-3MF1-YJ8H"
)

func vector(t *testing.T) (seed, pin []byte) {
	t.Helper()
	seed, _ = hex.DecodeString(vectorSeed)
	pin, _ = hex.DecodeString(vectorPin)
	return seed, pin
}

func TestTheAccessCodeIsReadAsTyped(t *testing.T) {
	seed, pin := vector(t)
	code, err := FormatAccessCode(seed, pin)
	if err != nil {
		t.Fatal(err)
	}
	if code != vectorCode {
		t.Fatalf("code %q, want %q", code, vectorCode)
	}
	typed := strings.ToLower(strings.ReplaceAll(code, "-", " "))
	typed = strings.ReplaceAll(strings.ReplaceAll(typed, "0", "o"), "1", "l")
	for _, in := range []string{code, typed} {
		gotSeed, gotPin, err := ParseAccessCode(in)
		if err != nil || !bytes.Equal(gotSeed, seed) || !bytes.Equal(gotPin, pin) {
			t.Fatalf("%q: %x %x %v", in, gotSeed, gotPin, err)
		}
	}
	// One wrong character, a character missing, another version: refused.
	wrong := []byte(code)
	if wrong[5] == 'A' {
		wrong[5] = 'B'
	} else {
		wrong[5] = 'A'
	}
	for _, in := range []string{string(wrong), code[:len(code)-1], "2" + code[1:], "", "U" + code[1:]} {
		if _, _, err := ParseAccessCode(in); !errors.Is(err, ErrAccessCode) {
			t.Fatalf("%q was taken", in)
		}
	}
}

func TestTheKeyFromACodeIsAlwaysTheSame(t *testing.T) {
	seed, _ := vector(t)
	a, err := DeriveAccessKey(seed)
	if err != nil {
		t.Fatal(err)
	}
	b, _ := DeriveAccessKey(seed)
	if !a.Equal(b) {
		t.Fatal("two keys from one seed")
	}
	print, _ := PublicKeyFingerprint(&a.PublicKey)
	if print != vectorKey {
		t.Fatalf("key %s, want %s", print, vectorKey)
	}
	other, _ := DeriveAccessKey(bytes.Repeat([]byte{7}, 16))
	if other.Equal(a) {
		t.Fatal("another seed gave the same key")
	}
}

// certForKey is what restow-restore does with a code: a certificate of its own for the key.
func certForKey(t *testing.T, key *ecdsa.PrivateKey) tls.Certificate {
	t.Helper()
	template := &x509.Certificate{
		SerialNumber: big.NewInt(1),
		Subject:      pkix.Name{CommonName: "restow-restore"},
		NotBefore:    time.Now().Add(-time.Hour),
		NotAfter:     time.Now().Add(time.Hour),
	}
	der, err := x509.CreateCertificate(rand.Reader, template, template, &key.PublicKey, key)
	if err != nil {
		t.Fatal(err)
	}
	return tls.Certificate{Certificate: [][]byte{der}, PrivateKey: key}
}

// claim: NODE-006
func TestAnAccessCodeReadsButNeverWrites(t *testing.T) {
	root, address, clients := startPairableNode(t)
	code, reader, err := CreateReaderCode(root, time.Now())
	if err != nil {
		t.Fatal(err)
	}
	if reader.Role != RoleReader || reader.Key == "" || reader.Fingerprint != "" {
		t.Fatalf("reader %+v", reader)
	}
	paired, _ := LoadClients(filepath.Join(root, "clients.json"))
	clients.Replace(paired)

	seed, pin, err := ParseAccessCode(code)
	if err != nil {
		t.Fatal(err)
	}
	key, _ := DeriveAccessKey(seed)
	node, _ := LoadOrCreateIdentity(root, nil)
	if sum := sha256.Sum256(node.Leaf.Raw); !bytes.Equal(sum[:16], pin) {
		t.Fatal("the pin does not name the node's certificate")
	}
	pool := x509.NewCertPool()
	pool.AddCert(node.Leaf)
	connect := func(cert tls.Certificate) *http.Client {
		return &http.Client{Transport: &http.Transport{TLSClientConfig: &tls.Config{
			RootCAs: pool, ServerName: "localhost", Certificates: []tls.Certificate{cert},
		}}}
	}
	client := connect(certForKey(t, key))
	if res, body := do(t, client, http.MethodGet, address+"/v1/list?prefix=", nil, nil); res == nil || res.StatusCode != http.StatusOK {
		t.Fatalf("list: %v %s", res, body)
	}
	res, body := do(t, client, http.MethodPut, address+"/v1/objects/tenants/t/packs/p", strings.NewReader("x"), nil)
	if res == nil || res.StatusCode != http.StatusForbidden || !strings.Contains(body, "read_only") {
		t.Fatalf("a reader must not write: %v %s", res, body)
	}

	// A certificate for another key is not let in, whoever signed it.
	stranger, _ := DeriveAccessKey(bytes.Repeat([]byte{9}, 16))
	if res, _ := do(t, connect(certForKey(t, stranger)), http.MethodGet, address+"/v1/list?prefix=", nil, nil); res != nil {
		t.Fatalf("a stranger got in: %d", res.StatusCode)
	}

	if removed, err := RevokeReaders(root); err != nil || removed != 1 {
		t.Fatalf("revoke: %d %v", removed, err)
	}
	paired, _ = LoadClients(filepath.Join(root, "clients.json"))
	clients.Replace(paired)
	if res, _ := do(t, connect(certForKey(t, key)), http.MethodGet, address+"/v1/list?prefix=", nil, nil); res != nil {
		t.Fatalf("a revoked code still reads: %d", res.StatusCode)
	}
}
