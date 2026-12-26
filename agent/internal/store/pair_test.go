package store

import (
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"encoding/pem"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func code(u, token, fingerprint string) string {
	raw, _ := json.Marshal(map[string]string{"u": u, "t": token, "k": fingerprint})
	return codePrefix + base64.RawURLEncoding.EncodeToString(raw)
}

// fakeRestow plays Restow's side of the pairing: it hands out its public key and, on the second
// call, connects to the node with the client certificate the node signed, as Restow does.
type fakeRestow struct {
	key         *ecdsa.PrivateKey
	publicPEM   string
	fingerprint string
	refuse      bool
	stateStatus int
}

func newFakeRestow(t *testing.T) *fakeRestow {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	der, _ := x509.MarshalPKIXPublicKey(&key.PublicKey)
	sum := sha256.Sum256(der)
	return &fakeRestow{
		key:         key,
		publicPEM:   string(pem.EncodeToMemory(&pem.Block{Type: "PUBLIC KEY", Bytes: der})),
		fingerprint: hex.EncodeToString(sum[:]),
	}
}

func (f *fakeRestow) handler(t *testing.T) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/v1/storage-node-pairing" || r.Header.Get("Authorization") != "Bearer rsn_token" {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		if r.Method == http.MethodGet {
			_ = json.NewEncoder(w).Encode(map[string]any{"publicKey": f.publicPEM, "protocol": ProtocolVersion})
			return
		}
		var body struct{ Address, Certificate, ClientCertificate string }
		raw, _ := io.ReadAll(r.Body)
		if err := json.Unmarshal(raw, &body); err != nil {
			t.Errorf("pairing body: %v", err)
		}
		if f.refuse {
			w.WriteHeader(http.StatusBadGateway)
			_, _ = w.Write([]byte(`{"title":"Node not reachable from Restow","detail":"Check the firewall."}`))
			return
		}
		nodeBlock, _ := pem.Decode([]byte(body.Certificate))
		clientBlock, _ := pem.Decode([]byte(body.ClientCertificate))
		nodeCert, err1 := x509.ParseCertificate(nodeBlock.Bytes)
		clientCert, err2 := x509.ParseCertificate(clientBlock.Bytes)
		if err1 != nil || err2 != nil {
			t.Fatalf("certificates: %v %v", err1, err2)
		}
		if err := nodeCert.CheckSignature(clientCert.SignatureAlgorithm, clientCert.RawTBSCertificate, clientCert.Signature); err != nil {
			t.Errorf("the client certificate is not signed by the node: %v", err)
		}
		// Connect to the node as Restow will: pinned node certificate, the new client certificate.
		pool := x509.NewCertPool()
		pool.AddCert(nodeCert)
		client := &http.Client{Timeout: 5 * time.Second, Transport: &http.Transport{TLSClientConfig: &tls.Config{
			RootCAs: pool, ServerName: "localhost",
			Certificates: []tls.Certificate{{Certificate: [][]byte{clientCert.Raw}, PrivateKey: f.key}},
		}}}
		res, err := client.Get(body.Address + "/v1/state")
		if err != nil {
			t.Errorf("connecting to the node: %v", err)
			w.WriteHeader(http.StatusBadGateway)
			return
		}
		res.Body.Close()
		f.stateStatus = res.StatusCode
		_ = json.NewEncoder(w).Encode(map[string]any{"status": "paired"})
	})
}

func startPairableNode(t *testing.T) (root string, address string, clients *Clients) {
	t.Helper()
	root = t.TempDir()
	cert, err := LoadOrCreateIdentity(root, []string{"localhost"})
	if err != nil {
		t.Fatal(err)
	}
	s := openStore(t, filepath.Join(root, "data"), &clock{now: time.Now()})
	clients = NewClients(nil)
	srv := httptest.NewUnstartedServer((&Server{Store: s, Clients: clients, Version: "test"}).Handler())
	srv.TLS = TLSConfig(cert, clients)
	srv.StartTLS()
	t.Cleanup(srv.Close)
	return root, srv.URL, clients
}

func TestPairingAcceptsRestowsKeyAndLetsRestowIn(t *testing.T) {
	root, address, clients := startPairableNode(t)
	restow := newFakeRestow(t)
	api := httptest.NewServer(restow.handler(t))
	t.Cleanup(api.Close)

	parsed, err := DecodePairingCode(code(api.URL, "rsn_token", restow.fingerprint))
	if err != nil {
		t.Fatal(err)
	}
	result, err := Pair(context.Background(), PairOptions{Root: root, Code: parsed, Address: address, Accepted: clients.Replace})
	if err != nil {
		t.Fatalf("pairing: %v", err)
	}
	if restow.stateStatus != http.StatusOK {
		t.Fatalf("Restow could not use the node after pairing: status %d", restow.stateStatus)
	}
	if result.KeyFingerprint != restow.fingerprint || result.NodeFingerprint == "" || result.ClientFingerprint == "" {
		t.Fatalf("result: %+v", result)
	}
	paired, _ := LoadClients(filepath.Join(root, "clients.json"))
	if len(paired) != 1 || paired[0].Fingerprint != result.ClientFingerprint || paired[0].Role != RoleServer {
		t.Fatalf("clients.json: %+v", paired)
	}
}

// claim: NODE-005
func TestPairingRefusesAnotherKeyThanTheCodeNames(t *testing.T) {
	root, address, clients := startPairableNode(t)
	restow := newFakeRestow(t)
	api := httptest.NewServer(restow.handler(t))
	t.Cleanup(api.Close)

	other := strings.Repeat("0", 64)
	parsed, _ := DecodePairingCode(code(api.URL, "rsn_token", other))
	_, err := Pair(context.Background(), PairOptions{Root: root, Code: parsed, Address: address, Accepted: clients.Replace})
	if err == nil || !strings.Contains(err.Error(), "not the one named in the code") {
		t.Fatalf("expected a refusal of the key, got %v", err)
	}
	if paired, _ := LoadClients(filepath.Join(root, "clients.json")); len(paired) != 0 {
		t.Fatalf("nothing may be accepted: %+v", paired)
	}
}

// claim: NODE-005
func TestARefusedPairingAcceptsNothing(t *testing.T) {
	root, address, clients := startPairableNode(t)
	restow := newFakeRestow(t)
	restow.refuse = true
	api := httptest.NewServer(restow.handler(t))
	t.Cleanup(api.Close)

	parsed, _ := DecodePairingCode(code(api.URL, "rsn_token", restow.fingerprint))
	_, err := Pair(context.Background(), PairOptions{Root: root, Code: parsed, Address: address, Accepted: clients.Replace})
	var refused *RestowError
	if !errors.As(err, &refused) || refused.Status != http.StatusBadGateway || !strings.Contains(err.Error(), "Check the firewall") {
		t.Fatalf("expected Restow's refusal with its detail, got %v", err)
	}
	if paired, _ := LoadClients(filepath.Join(root, "clients.json")); len(paired) != 0 {
		t.Fatalf("a refused pairing must leave no accepted certificate: %+v", paired)
	}
}

func TestPairingCodesAndAddresses(t *testing.T) {
	for _, bad := range []string{"", "rsn1.", "rsn1.!!!", "xyz", code("ftp://x", "t", strings.Repeat("a", 64)), code("https://x", "t", "short")} {
		if _, err := DecodePairingCode(bad); err == nil {
			t.Errorf("accepted %q", bad)
		}
	}
	if c, err := DecodePairingCode("  " + code("https://restow.example/", "rsn_t", strings.Repeat("A", 64)) + "\n"); err != nil ||
		c.URL != "https://restow.example" || c.KeyFingerprint != strings.Repeat("a", 64) {
		t.Errorf("decode: %+v %v", c, err)
	}
	for _, bad := range []string{"http://node:8443", "node:8443", "https://node:8443/x", "https://u:p@node"} {
		if _, err := nodeAddress(bad); err == nil {
			t.Errorf("address %q accepted", bad)
		}
	}
	if got, err := nodeAddress("https://10.0.0.5:8443/"); err != nil || got != "https://10.0.0.5:8443" {
		t.Errorf("address: %q %v", got, err)
	}
}

// claim: NODE-006
func TestEmergencyAccessReadsButNeverWrites(t *testing.T) {
	root, address, clients := startPairableNode(t)
	raw, reader, err := CreateReaderAccess(root, address, time.Now())
	if err != nil {
		t.Fatal(err)
	}
	access, err := ParseAccess(raw)
	if err != nil || access.URL != address || reader.Role != RoleReader {
		t.Fatalf("access: %+v %v", access, err)
	}
	paired, _ := LoadClients(filepath.Join(root, "clients.json"))
	clients.Replace(paired)

	pair, err := tls.X509KeyPair([]byte(access.Certificate), []byte(access.PrivateKey))
	if err != nil {
		t.Fatal(err)
	}
	block, _ := pem.Decode([]byte(access.NodeCertificate))
	nodeCert, _ := x509.ParseCertificate(block.Bytes)
	pool := x509.NewCertPool()
	pool.AddCert(nodeCert)
	client := &http.Client{Transport: &http.Transport{TLSClientConfig: &tls.Config{
		RootCAs: pool, ServerName: "localhost", Certificates: []tls.Certificate{pair},
	}}}
	if res, body := do(t, client, http.MethodGet, address+"/v1/list?prefix=", nil, nil); res == nil || res.StatusCode != http.StatusOK {
		t.Fatalf("list: %v %s", res, body)
	}
	res, body := do(t, client, http.MethodPut, address+"/v1/objects/tenants/t/packs/p", strings.NewReader("x"), nil)
	if res == nil || res.StatusCode != http.StatusForbidden || !strings.Contains(body, "read_only") {
		t.Fatalf("a reader must not write: %v %s", res, body)
	}

	removed, err := RevokeReaders(root)
	if err != nil || removed != 1 {
		t.Fatalf("revoke: %d %v", removed, err)
	}
	if left, _ := LoadClients(filepath.Join(root, "clients.json")); len(left) != 0 {
		t.Fatalf("left: %+v", left)
	}
}
