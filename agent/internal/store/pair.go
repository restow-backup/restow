package store

import (
	"bytes"
	"context"
	"crypto"
	"crypto/rand"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"encoding/pem"
	"errors"
	"fmt"
	"io"
	"math/big"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"time"
)

// Pairing with a code (docs/STORAGE-NODE.md, section 5). Restow shows a code: `rsn1.` and
// base64url JSON {u, t, k} — its address, a one-time token and the SHA-256 of the public key the
// node is to accept as that instance. The node
//
//  1. fetches the public key (GET u/api/v1/storage-node-pairing) and checks it against k, so a
//     man in the middle of a plain HTTP connection cannot hand it another key;
//  2. signs a client certificate for that key with its own key and accepts it (clients.json);
//  3. sends its address, its certificate and the client certificate (POST, same route). Restow
//     connects to the node with them before it answers, so the service must be running.
//
// Restow's private key never leaves Restow. When Restow says no, the client certificate is
// removed again; the code stays usable until it expires.

const codePrefix = "rsn1."

// PairingCode is a decoded code.
type PairingCode struct {
	URL            string
	Token          string
	KeyFingerprint string
}

// DecodePairingCode reads a code as Restow shows it.
func DecodePairingCode(value string) (PairingCode, error) {
	value = strings.TrimSpace(value)
	if !strings.HasPrefix(value, codePrefix) {
		return PairingCode{}, errors.New("not a pairing code (it starts with rsn1.)")
	}
	raw, err := base64.RawURLEncoding.DecodeString(strings.TrimRight(value[len(codePrefix):], "="))
	if err != nil {
		return PairingCode{}, errors.New("the pairing code is damaged")
	}
	var body struct {
		U string `json:"u"`
		T string `json:"t"`
		K string `json:"k"`
	}
	if err := json.Unmarshal(raw, &body); err != nil || body.U == "" || body.T == "" || len(body.K) != 64 {
		return PairingCode{}, errors.New("the pairing code is damaged")
	}
	u, err := url.Parse(body.U)
	if err != nil || (u.Scheme != "https" && u.Scheme != "http") || u.Host == "" {
		return PairingCode{}, errors.New("the pairing code names no usable address")
	}
	return PairingCode{URL: strings.TrimRight(body.U, "/"), Token: body.T, KeyFingerprint: strings.ToLower(body.K)}, nil
}

// PairOptions are the inputs of a pairing.
type PairOptions struct {
	// Root is the node's data and state folder (node.crt, node.key, clients.json).
	Root string
	Code PairingCode
	// Address is where Restow reaches this node: https://host[:port].
	Address string
	// HTTP talks to Restow; nil = a client with the system's certificate authorities.
	HTTP *http.Client
	// Accepted is told the new client list as soon as it is written, so a running service
	// accepts Restow's certificate before Restow connects (nil when the service watches the file).
	Accepted func([]Client)
	// Settle is how long to wait after writing the list when Accepted is nil: the running service
	// rereads clients.json about once a second (restow-store serve).
	Settle time.Duration
	Now    func() time.Time
}

// PairResult is what the node shows after pairing.
type PairResult struct {
	NodeFingerprint   string
	ClientFingerprint string
	KeyFingerprint    string
}

// RestowError is Restow's refusal (a problem document), shown to the operator as it is.
type RestowError struct {
	Status int
	Title  string
	Detail string
	Code   string
}

func (e *RestowError) Error() string {
	if e.Detail != "" {
		return fmt.Sprintf("Restow refused (%d %s): %s", e.Status, e.Title, e.Detail)
	}
	return fmt.Sprintf("Restow refused (%d %s)", e.Status, e.Title)
}

// Pair runs a pairing; see the package comment above.
func Pair(ctx context.Context, opts PairOptions) (PairResult, error) {
	now := time.Now
	if opts.Now != nil {
		now = opts.Now
	}
	client := opts.HTTP
	if client == nil {
		client = &http.Client{Timeout: 90 * time.Second}
	}
	address, err := nodeAddress(opts.Address)
	if err != nil {
		return PairResult{}, err
	}
	cert, err := LoadOrCreateIdentity(opts.Root, nil)
	if err != nil {
		return PairResult{}, fmt.Errorf("node certificate: %w", err)
	}
	endpoint := opts.Code.URL + "/api/v1/storage-node-pairing"

	var key struct {
		PublicKey string `json:"publicKey"`
		Protocol  int    `json:"protocol"`
	}
	if err := call(ctx, client, http.MethodGet, endpoint, opts.Code.Token, nil, &key); err != nil {
		return PairResult{}, err
	}
	if key.Protocol != ProtocolVersion {
		return PairResult{}, fmt.Errorf("Restow speaks protocol %d, this node %d: update the older side", key.Protocol, ProtocolVersion)
	}
	block, _ := pem.Decode([]byte(key.PublicKey))
	if block == nil || block.Type != "PUBLIC KEY" {
		return PairResult{}, errors.New("Restow sent no readable public key")
	}
	sum := sha256.Sum256(block.Bytes)
	keyFingerprint := hex.EncodeToString(sum[:])
	if keyFingerprint != opts.Code.KeyFingerprint {
		return PairResult{}, errors.New("the key Restow sent is not the one named in the code: someone between this node and Restow may have changed it; nothing was paired")
	}
	public, err := x509.ParsePKIXPublicKey(block.Bytes)
	if err != nil {
		return PairResult{}, fmt.Errorf("Restow's public key: %w", err)
	}

	clientDER, err := signClientCertificate(cert, public, now())
	if err != nil {
		return PairResult{}, err
	}
	clientCert, err := x509.ParseCertificate(clientDER)
	if err != nil {
		return PairResult{}, err
	}
	clientFingerprint := Fingerprint(clientCert)
	clientsPath := filepath.Join(opts.Root, "clients.json")
	accepted := Client{Fingerprint: clientFingerprint, Role: RoleServer, Name: opts.Code.URL}
	if err := updateClients(clientsPath, func(list []Client) []Client { return append(list, accepted) }, opts.Accepted); err != nil {
		return PairResult{}, fmt.Errorf("accepting Restow's certificate: %w", err)
	}
	if opts.Accepted == nil && opts.Settle > 0 {
		select {
		case <-ctx.Done():
			return PairResult{}, ctx.Err()
		case <-time.After(opts.Settle):
		}
	}

	body := map[string]string{
		"address":           address,
		"certificate":       string(pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: cert.Leaf.Raw})),
		"clientCertificate": string(pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: clientDER})),
	}
	if err := call(ctx, client, http.MethodPost, endpoint, opts.Code.Token, body, nil); err != nil {
		// Not paired: the certificate is of no use, and a new try signs a new one.
		_ = updateClients(clientsPath, func(list []Client) []Client {
			kept := list[:0]
			for _, c := range list {
				if !strings.EqualFold(c.Fingerprint, clientFingerprint) {
					kept = append(kept, c)
				}
			}
			return kept
		}, opts.Accepted)
		return PairResult{}, err
	}
	return PairResult{
		NodeFingerprint:   Fingerprint(cert.Leaf),
		ClientFingerprint: clientFingerprint,
		KeyFingerprint:    keyFingerprint,
	}, nil
}

func nodeAddress(raw string) (string, error) {
	u, err := url.Parse(strings.TrimSpace(raw))
	if err != nil || u.Scheme != "https" || u.Host == "" || (u.Path != "" && u.Path != "/") || u.User != nil || u.RawQuery != "" {
		return "", errors.New("--address must be https://host[:port], where Restow reaches this node")
	}
	return "https://" + u.Host, nil
}

// signClientCertificate issues the certificate Restow presents to this node, for Restow's key,
// signed with the node's own key (twenty years; the pin is the trust, not the dates).
func signClientCertificate(node tls.Certificate, public any, now time.Time) ([]byte, error) {
	signer, ok := node.PrivateKey.(crypto.Signer)
	if !ok || node.Leaf == nil {
		return nil, errors.New("the node's key cannot sign")
	}
	serial, err := rand.Int(rand.Reader, new(big.Int).Lsh(big.NewInt(1), 127))
	if err != nil {
		return nil, err
	}
	template := &x509.Certificate{
		SerialNumber: serial,
		Subject:      pkix.Name{CommonName: "restow"},
		NotBefore:    now.Add(-time.Hour),
		NotAfter:     now.AddDate(20, 0, 0),
		KeyUsage:     x509.KeyUsageDigitalSignature,
		ExtKeyUsage:  []x509.ExtKeyUsage{x509.ExtKeyUsageClientAuth},
	}
	return x509.CreateCertificate(rand.Reader, template, node.Leaf, public, signer)
}

// updateClients rewrites clients.json atomically and tells a running service.
func updateClients(path string, change func([]Client) []Client, accepted func([]Client)) error {
	current, err := LoadClients(path)
	if err != nil {
		return err
	}
	next := change(current)
	raw, err := json.MarshalIndent(next, "", "  ")
	if err != nil {
		return err
	}
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, append(raw, '\n'), 0o600); err != nil {
		return err
	}
	if err := os.Rename(tmp, path); err != nil {
		return err
	}
	if accepted != nil {
		accepted(next)
	}
	return nil
}

func call(ctx context.Context, client *http.Client, method, endpoint, token string, body any, out any) error {
	var reader io.Reader
	if body != nil {
		raw, err := json.Marshal(body)
		if err != nil {
			return err
		}
		reader = bytes.NewReader(raw)
	}
	req, err := http.NewRequestWithContext(ctx, method, endpoint, reader)
	if err != nil {
		return err
	}
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("Accept", "application/json")
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	resp, err := client.Do(req)
	if err != nil {
		return fmt.Errorf("Restow at %s not reachable: %w", endpoint, err)
	}
	defer resp.Body.Close()
	raw, err := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if err != nil {
		return err
	}
	if resp.StatusCode >= 300 {
		var problem struct {
			Title  string `json:"title"`
			Detail string `json:"detail"`
			Code   string `json:"code"`
		}
		_ = json.Unmarshal(raw, &problem)
		if problem.Title == "" {
			problem.Title = http.StatusText(resp.StatusCode)
		}
		return &RestowError{Status: resp.StatusCode, Title: problem.Title, Detail: problem.Detail, Code: problem.Code}
	}
	if out != nil {
		if err := json.Unmarshal(raw, out); err != nil {
			return fmt.Errorf("Restow's answer is not readable: %w", err)
		}
	}
	return nil
}
