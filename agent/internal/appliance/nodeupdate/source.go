package nodeupdate

import (
	"context"
	"fmt"
	"io"
	"net/http"
	"strings"

	"github.com/restow-backup/restow/agent/internal/release"
)

// DefaultBase is the project's release page; the node asks nothing else.
const DefaultBase = "https://github.com/restow-backup/restow"

// SumsAsset is the release's checksum list, signed with the release key.
const SumsAsset = "agent-SHA256SUMS"

const (
	maxSumsBytes = 1 << 20
	maxSigBytes  = 16 << 10
)

// Source is where releases come from.
type Source interface {
	// Latest returns the newest release, read from checksums whose signature verified.
	Latest(ctx context.Context) (*Release, error)
	// Open streams one part of a release; size is -1 when unknown.
	Open(ctx context.Context, rel *Release, f File) (body io.ReadCloser, size int64, err error)
}

// HTTPSource reads the release page (GitHub's layout: releases/latest/download/<asset>,
// releases/download/v<version>/<asset>).
type HTTPSource struct {
	Client *http.Client
	Base   string
	Key    *release.PublicKey
}

func (s *HTTPSource) get(ctx context.Context, url string) (*http.Response, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("User-Agent", "restow-node-update")
	resp, err := s.Client.Do(req)
	if err != nil {
		return nil, err
	}
	if resp.StatusCode != http.StatusOK {
		resp.Body.Close()
		return nil, fmt.Errorf("%s: HTTP %d", strings.TrimPrefix(url, s.base()), resp.StatusCode)
	}
	return resp, nil
}

func (s *HTTPSource) base() string {
	if s.Base == "" {
		return DefaultBase
	}
	return strings.TrimRight(s.Base, "/")
}

func (s *HTTPSource) small(ctx context.Context, url string, limit int64) ([]byte, error) {
	resp, err := s.get(ctx, url)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(io.LimitReader(resp.Body, limit+1))
	if err != nil {
		return nil, err
	}
	if int64(len(body)) > limit {
		return nil, fmt.Errorf("%s is larger than %d bytes", url, limit)
	}
	return body, nil
}

// Latest reads the newest release's checksums and their signature and checks them against the
// release key before it reads anything from them.
func (s *HTTPSource) Latest(ctx context.Context) (*Release, error) {
	if s.Key == nil {
		return nil, release.ErrNoKey
	}
	latest := s.base() + "/releases/latest/download/"
	sums, err := s.small(ctx, latest+SumsAsset, maxSumsBytes)
	if err != nil {
		return nil, err
	}
	sig, err := s.small(ctx, latest+SumsAsset+".sig", maxSigBytes)
	if err != nil {
		return nil, err
	}
	if err := s.Key.Verify(sums, sig); err != nil {
		return nil, fmt.Errorf("the release's checksums: %w", err)
	}
	return ParseSums(string(sums))
}

// Open streams a part of rel from the release with that version's tag.
func (s *HTTPSource) Open(ctx context.Context, rel *Release, f File) (io.ReadCloser, int64, error) {
	resp, err := s.get(ctx, s.base()+"/releases/download/v"+rel.Version+"/"+f.Name)
	if err != nil {
		return nil, 0, err
	}
	return resp.Body, resp.ContentLength, nil
}
