package store

import (
	"crypto/ecdsa"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

// claim: NODE-007
func TestTheSignedStatusCountsAndVerifies(t *testing.T) {
	root := t.TempDir()
	f := &fakeTime{wall: time.Now().UTC()}
	clock := f.open(t, root)
	s, _, err := Open(root, Options{MinLock: 30 * 24 * time.Hour, Now: clock.Now})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { s.Close() })
	nodeCert, nodeLeaf := selfSigned(t, "node")
	serverCert, serverLeaf := selfSigned(t, "restow")
	clients := NewClients([]Client{{Fingerprint: Fingerprint(serverLeaf), Role: RoleServer}})
	monitor := &Monitor{Store: s}
	srv := &Server{
		Store: s, Clients: clients, Version: "test", Clock: clock,
		Signer: nodeCert.PrivateKey.(*ecdsa.PrivateKey), Fingerprint: Fingerprint(nodeLeaf),
		Delivery: "image", StartedAt: time.Now(), Counters: NewCounters(), Monitor: monitor,
	}
	ts := httptest.NewUnstartedServer(srv.Handler())
	ts.TLS = TLSConfig(nodeCert, clients)
	ts.StartTLS()
	t.Cleanup(ts.Close)
	pool := x509.NewCertPool()
	pool.AddCert(nodeLeaf)
	client := &http.Client{Transport: &http.Transport{TLSClientConfig: &tls.Config{
		RootCAs: pool, Certificates: []tls.Certificate{serverCert}, ServerName: "localhost",
	}}}

	if res, body := do(t, client, http.MethodPut, ts.URL+"/v1/objects/tenants/t1/packs/aa/p1", strings.NewReader("hello"), nil); res == nil || res.StatusCode >= 300 {
		t.Fatalf("put: %v %s", res, body)
	}
	if res, _ := do(t, client, http.MethodDelete, ts.URL+"/v1/objects/tenants/t1/packs/aa/p1", nil, nil); res == nil || res.StatusCode != http.StatusConflict {
		t.Fatalf("a locked delete must be refused: %v", res)
	}
	monitor.Scan()

	res, body := do(t, client, http.MethodGet, ts.URL+"/v1/status", nil, nil)
	if res == nil || res.StatusCode != http.StatusOK {
		t.Fatalf("status: %v %s", res, body)
	}
	var signed SignedStatus
	if err := json.Unmarshal([]byte(body), &signed); err != nil {
		t.Fatal(err)
	}
	payload, _ := base64.StdEncoding.DecodeString(signed.Payload)
	signature, _ := base64.StdEncoding.DecodeString(signed.Signature)
	digest := sha256.Sum256(payload)
	if !ecdsa.VerifyASN1(nodeLeaf.PublicKey.(*ecdsa.PublicKey), digest[:], signature) {
		t.Fatal("the signature does not verify against the node's certificate")
	}
	var status Status
	if err := json.Unmarshal(payload, &status); err != nil {
		t.Fatal(err)
	}
	if status.Delivery != "image" || status.Fingerprint != Fingerprint(nodeLeaf) || status.Paired["server"] != 1 {
		t.Fatalf("status: %+v", status)
	}
	if status.Occupancy == nil || status.Occupancy.Objects != 1 || status.Occupancy.LockedBytes != 5 ||
		status.Occupancy.ByPrefix["tenants/t1/"] != 5 {
		t.Fatalf("occupancy: %+v", status.Occupancy)
	}
	calls := status.Interface.Calls
	if calls["write"].Requests != 1 || calls["delete"].Requests != 1 || status.Interface.RefusedLocked != 1 ||
		status.Interface.LastWrite.IsZero() || status.Interface.LastServerContact.IsZero() || status.Interface.BytesIn != 5 {
		t.Fatalf("interface: %+v", status.Interface)
	}

	// A stranger's handshake is counted.
	stranger, _ := selfSigned(t, "stranger")
	bad := &http.Client{Transport: &http.Transport{TLSClientConfig: &tls.Config{
		RootCAs: pool, Certificates: []tls.Certificate{stranger}, ServerName: "localhost",
	}}}
	do(t, bad, http.MethodGet, ts.URL+"/v1/state", nil, nil)
	if srv.Snapshot().Interface.RefusedCertificates != 1 {
		t.Fatal("refused certificate not counted")
	}
}
