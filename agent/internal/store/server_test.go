package store

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/json"
	"io"
	"math/big"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func selfSigned(t *testing.T, name string) (tls.Certificate, *x509.Certificate) {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	template := &x509.Certificate{
		SerialNumber: big.NewInt(time.Now().UnixNano()),
		Subject:      pkix.Name{CommonName: name},
		NotBefore:    time.Now().Add(-time.Hour),
		NotAfter:     time.Now().Add(time.Hour),
		DNSNames:     []string{"127.0.0.1", "localhost"},
		ExtKeyUsage:  []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth, x509.ExtKeyUsageClientAuth},
		IPAddresses:  nil,
	}
	der, err := x509.CreateCertificate(rand.Reader, template, template, &key.PublicKey, key)
	if err != nil {
		t.Fatal(err)
	}
	cert, _ := x509.ParseCertificate(der)
	return tls.Certificate{Certificate: [][]byte{der}, PrivateKey: key, Leaf: cert}, cert
}

type node struct {
	url    string
	server *http.Client
	reader *http.Client
	other  *http.Client
}

func startNode(t *testing.T) node {
	t.Helper()
	c := &clock{now: time.Now()}
	s := openStore(t, t.TempDir(), c)
	nodeCert, nodeLeaf := selfSigned(t, "node")
	serverCert, serverLeaf := selfSigned(t, "restow")
	readerCert, readerLeaf := selfSigned(t, "emergency")
	otherCert, _ := selfSigned(t, "stranger")
	clients := NewClients([]Client{
		{Fingerprint: Fingerprint(serverLeaf), Role: RoleServer},
		{Fingerprint: strings.ToUpper(Fingerprint(readerLeaf)), Role: RoleReader},
	})
	srv := httptest.NewUnstartedServer((&Server{Store: s, Clients: clients, Version: "test"}).Handler())
	srv.TLS = TLSConfig(nodeCert, clients)
	srv.StartTLS()
	t.Cleanup(srv.Close)
	// The client pins the node's certificate, as Restow does after pairing.
	pool := x509.NewCertPool()
	pool.AddCert(nodeLeaf)
	client := func(cert tls.Certificate) *http.Client {
		return &http.Client{Transport: &http.Transport{TLSClientConfig: &tls.Config{
			RootCAs: pool, Certificates: []tls.Certificate{cert}, ServerName: "localhost",
		}}}
	}
	return node{url: srv.URL, server: client(serverCert), reader: client(readerCert), other: client(otherCert)}
}

func do(t *testing.T, client *http.Client, method, url string, body io.Reader, header map[string]string) (*http.Response, string) {
	t.Helper()
	req, _ := http.NewRequest(method, url, body)
	for k, v := range header {
		req.Header.Set(k, v)
	}
	res, err := client.Do(req)
	if err != nil {
		return nil, err.Error()
	}
	defer res.Body.Close()
	b, _ := io.ReadAll(res.Body)
	return res, string(b)
}

// claim: NODE-001
func TestTheInterfaceEnforcesTheRulesAndTheRoles(t *testing.T) {
	n := startNode(t)
	object := n.url + "/v1/objects/" + pack

	res, body := do(t, n.server, "PUT", object, strings.NewReader("0123456789"), nil)
	if res.StatusCode != 200 || !strings.Contains(body, "lockedUntil") {
		t.Fatalf("put: %d %s", res.StatusCode, body)
	}
	res, body = do(t, n.server, "PUT", object, strings.NewReader("changed"), nil)
	if res.StatusCode != 409 || !strings.Contains(body, `"locked"`) {
		t.Fatalf("overwrite: %d %s", res.StatusCode, body)
	}
	res, _ = do(t, n.server, "DELETE", object, nil, nil)
	if res.StatusCode != 409 {
		t.Fatalf("delete: %d", res.StatusCode)
	}
	res, body = do(t, n.server, "GET", object, nil, map[string]string{"Range": "bytes=2-4"})
	if res.StatusCode != 206 || body != "234" {
		t.Fatalf("range: %d %q", res.StatusCode, body)
	}
	res, _ = do(t, n.server, "HEAD", object, nil, nil)
	if res.StatusCode != 200 || res.ContentLength != 10 {
		t.Fatalf("head: %d %d", res.StatusCode, res.ContentLength)
	}
	res, _ = do(t, n.server, "GET", n.url+"/v1/objects/tenants/t1/packs/none", nil, nil)
	if res.StatusCode != 404 {
		t.Fatalf("missing: %d", res.StatusCode)
	}
	res, body = do(t, n.server, "GET", n.url+"/v1/retention/"+pack, nil, nil)
	var retention struct{ LockedUntil string }
	json.Unmarshal([]byte(body), &retention)
	if res.StatusCode != 200 || retention.LockedUntil == "" {
		t.Fatalf("retention: %d %s", res.StatusCode, body)
	}
	earlier := `{"until":"2000-01-01T00:00:00Z"}`
	if res, _ = do(t, n.server, "PUT", n.url+"/v1/retention/"+pack, strings.NewReader(earlier), nil); res.StatusCode != 409 {
		t.Fatalf("shorten: %d", res.StatusCode)
	}
	res, body = do(t, n.server, "GET", n.url+"/v1/list?prefix=tenants/t1/", nil, nil)
	if res.StatusCode != 200 || strings.TrimSpace(body) != `{"key":"`+pack+`","size":10}` {
		t.Fatalf("list: %d %s", res.StatusCode, body)
	}
	res, body = do(t, n.server, "GET", n.url+"/v1/state", nil, nil)
	if res.StatusCode != 200 || !strings.Contains(body, `"minLockSeconds":2592000`) {
		t.Fatalf("state: %d %s", res.StatusCode, body)
	}
	// A key with an encoded parent segment is refused, never resolved outside the data folder.
	res, body = do(t, n.server, "PUT", n.url+"/v1/objects/tenants/%2E%2E/%2E%2E/escape", strings.NewReader("x"), nil)
	if res == nil || res.StatusCode == 200 {
		t.Fatalf("traversal: %v %s", res, body)
	}

	// The emergency read access reads and lists, and changes nothing.
	if res, body = do(t, n.reader, "GET", object, nil, nil); res.StatusCode != 200 || body != "0123456789" {
		t.Fatalf("reader get: %d", res.StatusCode)
	}
	for _, method := range []string{"PUT", "DELETE"} {
		if res, _ = do(t, n.reader, method, n.url+"/v1/objects/tenants/t1/staging/x", strings.NewReader("x"), nil); res.StatusCode != 403 {
			t.Fatalf("reader %s: %d", method, res.StatusCode)
		}
	}
	if res, _ = do(t, n.reader, "PUT", n.url+"/v1/retention/"+pack, strings.NewReader(`{"until":"2099-01-01T00:00:00Z"}`), nil); res.StatusCode != 403 {
		t.Fatalf("reader retention: %d", res.StatusCode)
	}

	// A certificate that was never paired does not get through the handshake.
	if res, msg := do(t, n.other, "GET", n.url+"/v1/state", nil, nil); res != nil {
		t.Fatalf("stranger got %d", res.StatusCode)
	} else if msg == "" {
		t.Fatal("stranger: no error")
	}
}

// claim: NODE-002
func TestARequestedLockDateIsKept(t *testing.T) {
	n := startNode(t)
	until := time.Now().Add(400 * 24 * time.Hour).UTC().Truncate(time.Second).Format(time.RFC3339)
	res, body := do(t, n.server, "PUT", n.url+"/v1/objects/tenants/t1/archive/r1", strings.NewReader("r"),
		map[string]string{retainHeader: until})
	if res.StatusCode != 200 || !strings.Contains(body, until) {
		t.Fatalf("put: %d %s", res.StatusCode, body)
	}
	res, _ = do(t, n.server, "PUT", n.url+"/v1/objects/tenants/t1/staging/x", strings.NewReader("r"),
		map[string]string{retainHeader: "tomorrow"})
	if res.StatusCode != 400 {
		t.Fatalf("bad date: %d", res.StatusCode)
	}
}
