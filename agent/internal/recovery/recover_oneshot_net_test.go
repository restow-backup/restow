package recovery

import (
	"context"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"github.com/restow-backup/restow/agent/internal/api"
)

// unreachableFirst fails the first n dials as a kernel without a route
// would, then dials for real.
type unreachableFirst struct {
	n     int32
	dials atomic.Int32
	errno syscall.Errno
}

func (u *unreachableFirst) client() *http.Client {
	tr := http.DefaultTransport.(*http.Transport).Clone()
	tr.DialContext = func(ctx context.Context, network, addr string) (net.Conn, error) {
		if u.dials.Add(1) <= u.n {
			return nil, &net.OpError{Op: "dial", Net: network, Err: os.NewSyscallError("connect", u.errno)}
		}
		var d net.Dialer
		return d.DialContext(ctx, network, addr)
	}
	return &http.Client{Transport: tr}
}

func bootedSession(t *testing.T, u *unreachableFirst, status int, booted *atomic.Int32) (*Session, *[]time.Duration) {
	t.Helper()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		booted.Add(1)
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(status)
		_, _ = w.Write([]byte(`{}`))
	}))
	t.Cleanup(srv.Close)
	s, err := NewSession(srv.URL, true, u.client())
	if err != nil {
		t.Fatal(err)
	}
	s.ID, s.Secret = "s1", "secret"
	s.MaxAttempts = 1
	var slept []time.Duration
	s.Sleep = func(_ context.Context, d time.Duration) error {
		slept = append(slept, d)
		return nil
	}
	return s, &slept
}

func TestOneshotBootedWaitsForTheRoute(t *testing.T) {
	for _, errno := range []syscall.Errno{syscall.ENETUNREACH, syscall.EHOSTUNREACH} {
		u := &unreachableFirst{n: 3, errno: errno}
		var booted atomic.Int32
		s, slept := bootedSession(t, u, http.StatusNoContent, &booted)
		if err := oneshotBootedOnceUp(context.Background(), s, api.RecoveryHardware{}); err != nil {
			t.Fatalf("%v: %v", errno, err)
		}
		if booted.Load() != 1 || u.dials.Load() != 4 {
			t.Fatalf("%v: booted %d, dials %d", errno, booted.Load(), u.dials.Load())
		}
		if len(*slept) != 3 || (*slept)[0] != time.Second {
			t.Fatalf("%v: slept %v", errno, *slept)
		}
	}
}

func TestOneshotBootedGivesUpAfterAMinute(t *testing.T) {
	u := &unreachableFirst{n: 1000, errno: syscall.ENETUNREACH}
	var booted atomic.Int32
	s, slept := bootedSession(t, u, http.StatusNoContent, &booted)
	err := oneshotBootedOnceUp(context.Background(), s, api.RecoveryHardware{})
	if !networkNotUpYet(err) {
		t.Fatalf("err = %v", err)
	}
	if u.dials.Load() != networkUpWait || len(*slept) != networkUpWait-1 || booted.Load() != 0 {
		t.Fatalf("dials %d, slept %d, booted %d", u.dials.Load(), len(*slept), booted.Load())
	}
}

func TestOneshotBootedDoesNotRetryAnAnswer(t *testing.T) {
	u := &unreachableFirst{}
	var booted atomic.Int32
	s, slept := bootedSession(t, u, http.StatusConflict, &booted)
	if err := oneshotBootedOnceUp(context.Background(), s, api.RecoveryHardware{}); err == nil {
		t.Fatal("a 409 passed")
	}
	if booted.Load() != 1 || len(*slept) != 0 {
		t.Fatalf("booted %d, slept %v", booted.Load(), *slept)
	}
}

func TestOneshotBootedDoesNotRetryARefusedConnection(t *testing.T) {
	u := &unreachableFirst{n: 1, errno: syscall.ECONNREFUSED}
	var booted atomic.Int32
	s, slept := bootedSession(t, u, http.StatusNoContent, &booted)
	if err := oneshotBootedOnceUp(context.Background(), s, api.RecoveryHardware{}); err == nil {
		t.Fatal("a refused connection passed")
	}
	if u.dials.Load() != 1 || len(*slept) != 0 {
		t.Fatalf("dials %d, slept %v", u.dials.Load(), *slept)
	}
}
