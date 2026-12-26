package store

import (
	"bytes"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/hkdf"
	"crypto/rand"
	"crypto/sha256"
	"crypto/x509"
	"encoding/hex"
	"errors"
	"fmt"
	"math/big"
	"path/filepath"
	"strings"
	"time"
)

// The emergency access code (docs/STORAGE-NODE.md, section 10): the same read-only access as the
// access file, short enough to write down at the appliance's console. It holds a 128-bit seed,
// from which restow-restore derives the reader's P-256 key, and the first 16 bytes of the node
// certificate's SHA-256, which restow-restore checks the node against. The node keeps only the
// SHA-256 of the derived public key (Client.Key) and accepts any certificate that carries that
// key, so restow-restore can make its own certificate. The address is not in the code.
//
// Format: version (1 byte), seed (16), node pin (16), the first 2 bytes of the SHA-256 of the
// former, in Crockford's base32 (56 characters), in groups of four. packages/core
// (storage/node-access-code.ts) reads the same format; the tests of both share their vectors.

const (
	accessCodeVersion = 1
	accessSeedSize    = 16
	accessPinSize     = 16
	accessCheckSize   = 2
	accessCodeBytes   = 1 + accessSeedSize + accessPinSize + accessCheckSize
	accessKeyInfo     = "restow-node-access-code v1"
	crockford         = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"
)

// ErrAccessCode says a code is mistyped or not an access code.
var ErrAccessCode = errors.New("not an emergency access code of a storage node (mistyped?)")

// FormatAccessCode writes seed and node pin as a code.
func FormatAccessCode(seed, pin []byte) (string, error) {
	if len(seed) != accessSeedSize || len(pin) != accessPinSize {
		return "", errors.New("access code: seed and pin must be 16 bytes each")
	}
	raw := make([]byte, 0, accessCodeBytes)
	raw = append(raw, accessCodeVersion)
	raw = append(raw, seed...)
	raw = append(raw, pin...)
	sum := sha256.Sum256(raw)
	raw = append(raw, sum[:accessCheckSize]...)
	text := base32Crockford(raw)
	groups := make([]string, 0, len(text)/4)
	for i := 0; i < len(text); i += 4 {
		groups = append(groups, text[i:i+4])
	}
	return strings.Join(groups, "-"), nil
}

// ParseAccessCode reads a code typed by a person: case, dashes and spaces do not matter, and O,
// I and L are read as 0, 1 and 1.
func ParseAccessCode(code string) (seed, pin []byte, err error) {
	clean := strings.Map(func(r rune) rune {
		switch r {
		case '-', ' ', '\t', '\n', '\r':
			return -1
		}
		return r
	}, strings.ToUpper(code))
	clean = strings.NewReplacer("O", "0", "I", "1", "L", "1").Replace(clean)
	raw, ok := unbase32Crockford(clean)
	if !ok || len(raw) != accessCodeBytes || raw[0] != accessCodeVersion {
		return nil, nil, ErrAccessCode
	}
	body := raw[:accessCodeBytes-accessCheckSize]
	sum := sha256.Sum256(body)
	if !bytes.Equal(sum[:accessCheckSize], raw[accessCodeBytes-accessCheckSize:]) {
		return nil, nil, ErrAccessCode
	}
	return body[1 : 1+accessSeedSize], body[1+accessSeedSize:], nil
}

// DeriveAccessKey derives the reader's P-256 key from a seed: HKDF-SHA256 with the info
// "restow-node-access-code v1" and a counter byte, the first output in [1, n-1].
func DeriveAccessKey(seed []byte) (*ecdsa.PrivateKey, error) {
	n := elliptic.P256().Params().N
	for counter := 0; counter < 256; counter++ {
		d, err := hkdf.Key(sha256.New, seed, nil, accessKeyInfo+string([]byte{byte(counter)}), 32)
		if err != nil {
			return nil, err
		}
		v := new(big.Int).SetBytes(d)
		if v.Sign() == 0 || v.Cmp(n) >= 0 {
			continue
		}
		return ecdsa.ParseRawPrivateKey(elliptic.P256(), d)
	}
	return nil, errors.New("access code: no key from this seed")
}

// KeyFingerprint is the lowercase hex SHA-256 of a certificate's public key (its
// SubjectPublicKeyInfo), how the node knows a reader made from a code.
func KeyFingerprint(cert *x509.Certificate) string {
	sum := sha256.Sum256(cert.RawSubjectPublicKeyInfo)
	return hex.EncodeToString(sum[:])
}

// PublicKeyFingerprint is KeyFingerprint for a key.
func PublicKeyFingerprint(key *ecdsa.PublicKey) (string, error) {
	der, err := x509.MarshalPKIXPublicKey(key)
	if err != nil {
		return "", err
	}
	sum := sha256.Sum256(der)
	return hex.EncodeToString(sum[:]), nil
}

// CreateReaderCode makes an emergency access as a code, accepts its key (clients.json; a running
// service picks it up within a second) and returns the code.
func CreateReaderCode(root string, now time.Time) (string, Client, error) {
	node, err := LoadOrCreateIdentity(root, nil)
	if err != nil {
		return "", Client{}, fmt.Errorf("node certificate: %w", err)
	}
	seed := make([]byte, accessSeedSize)
	if _, err := rand.Read(seed); err != nil {
		return "", Client{}, err
	}
	key, err := DeriveAccessKey(seed)
	if err != nil {
		return "", Client{}, err
	}
	print, err := PublicKeyFingerprint(&key.PublicKey)
	if err != nil {
		return "", Client{}, err
	}
	nodeSum := sha256.Sum256(node.Leaf.Raw)
	code, err := FormatAccessCode(seed, nodeSum[:accessPinSize])
	if err != nil {
		return "", Client{}, err
	}
	reader := Client{Key: print, Role: RoleReader, Name: "emergency code " + now.UTC().Format("2006-01-02")}
	if err := updateClients(filepath.Join(root, "clients.json"), func(list []Client) []Client {
		return append(list, reader)
	}, nil); err != nil {
		return "", Client{}, fmt.Errorf("accepting the code's key: %w", err)
	}
	return code, reader, nil
}

func base32Crockford(raw []byte) string {
	var out strings.Builder
	var buffer, bits uint
	for _, b := range raw {
		buffer = buffer<<8 | uint(b)
		bits += 8
		for bits >= 5 {
			bits -= 5
			out.WriteByte(crockford[(buffer>>bits)&31])
		}
	}
	if bits > 0 {
		out.WriteByte(crockford[(buffer<<(5-bits))&31])
	}
	return out.String()
}

func unbase32Crockford(text string) ([]byte, bool) {
	out := make([]byte, 0, len(text)*5/8)
	var buffer, bits uint
	for i := 0; i < len(text); i++ {
		v := strings.IndexByte(crockford, text[i])
		if v < 0 {
			return nil, false
		}
		buffer = buffer<<5 | uint(v)
		bits += 5
		if bits >= 8 {
			bits -= 8
			out = append(out, byte(buffer>>bits))
		}
	}
	if buffer&((1<<bits)-1) != 0 {
		return nil, false
	}
	return out, true
}
