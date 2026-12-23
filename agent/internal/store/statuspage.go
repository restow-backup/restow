package store

import (
	"crypto/pbkdf2"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"crypto/tls"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"html"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"
)

// The node's own status page (docs/STORAGE-NODE.md, section 12), for when Restow cannot be
// reached or is not trusted any more, and for the technician on site.
//
//   - Read-only without exception: GET and HEAD only, no form, no call that changes anything.
//     Pairing, the clock and resets stay at the console or in the configuration.
//   - It sees the status only (a func returning Status), never the store: it cannot read an
//     object, a key or a name.
//   - HTTPS with the node's certificate on a port of its own; HTTP Basic with a read password of
//     its own (PBKDF2 in <root>/status-password, set with `restow-store status-password`), locked
//     for 15 minutes after 5 failed tries from an address; optionally limited to networks. No
//     cookie at all, strict headers, HTML without any outside source.
//   - Machine-readable: /status.json and /metrics (the text format of monitoring systems).

const (
	statusPasswordFile = "status-password"
	pbkdf2Iterations   = 600_000
	statusMaxFailures  = 5
	statusLockout      = 15 * time.Minute
)

type passwordFile struct {
	Salt       string `json:"salt"`
	Hash       string `json:"hash"`
	Iterations int    `json:"iterations"`
}

// SetStatusPassword stores the read password of the status page (PBKDF2-SHA256).
func SetStatusPassword(root, password string) error {
	if len(password) < 12 {
		return errors.New("the read password needs at least 12 characters")
	}
	salt := make([]byte, 16)
	if _, err := rand.Read(salt); err != nil {
		return err
	}
	hash, err := pbkdf2.Key(sha256.New, password, salt, pbkdf2Iterations, 32)
	if err != nil {
		return err
	}
	raw, err := json.Marshal(passwordFile{
		Salt: base64.StdEncoding.EncodeToString(salt), Hash: base64.StdEncoding.EncodeToString(hash),
		Iterations: pbkdf2Iterations,
	})
	if err != nil {
		return err
	}
	path := filepath.Join(root, statusPasswordFile)
	if err := os.WriteFile(path+".tmp", raw, 0o600); err != nil {
		return err
	}
	return os.Rename(path+".tmp", path)
}

func loadPassword(root string) (*passwordFile, error) {
	raw, err := os.ReadFile(filepath.Join(root, statusPasswordFile))
	if err != nil {
		return nil, err
	}
	var p passwordFile
	if err := json.Unmarshal(raw, &p); err != nil {
		return nil, err
	}
	return &p, nil
}

func (p *passwordFile) check(password string) bool {
	salt, err1 := base64.StdEncoding.DecodeString(p.Salt)
	want, err2 := base64.StdEncoding.DecodeString(p.Hash)
	if err1 != nil || err2 != nil || p.Iterations <= 0 {
		return false
	}
	got, err := pbkdf2.Key(sha256.New, password, salt, p.Iterations, len(want))
	return err == nil && subtle.ConstantTimeCompare(got, want) == 1
}

// StatusPage serves the page; Handler is mounted on its own listener.
type StatusPage struct {
	Root   string
	Status func() Status
	// Allowed networks; empty allows every address.
	Allow []*net.IPNet
	Now   func() time.Time

	mu       sync.Mutex
	failures map[string][]time.Time
	password *passwordFile
	loadedAt time.Time
}

// ParseNetworks reads a comma-separated list of networks (CIDR) or addresses.
func ParseNetworks(value string) ([]*net.IPNet, error) {
	var networks []*net.IPNet
	for _, part := range strings.Split(value, ",") {
		part = strings.TrimSpace(part)
		if part == "" {
			continue
		}
		if !strings.Contains(part, "/") {
			if ip := net.ParseIP(part); ip != nil && ip.To4() != nil {
				part += "/32"
			} else {
				part += "/128"
			}
		}
		_, network, err := net.ParseCIDR(part)
		if err != nil {
			return nil, fmt.Errorf("network %q: %w", part, err)
		}
		networks = append(networks, network)
	}
	return networks, nil
}

// StatusTLSConfig is the page's TLS: the node's certificate, no client certificate.
func StatusTLSConfig(certificate tls.Certificate) *tls.Config {
	return &tls.Config{MinVersion: tls.VersionTLS12, Certificates: []tls.Certificate{certificate}}
}

var statusStyle = `body{font:15px/1.45 system-ui,sans-serif;margin:0;padding:24px;max-width:980px;color:#1b1f24;background:#fff}h1{font-size:20px;margin:0 0 4px}h2{font-size:15px;margin:24px 0 8px}table{border-collapse:collapse;width:100%}td,th{text-align:left;padding:4px 8px;border-bottom:1px solid #e3e6ea;vertical-align:top}th{width:38%;font-weight:600}.warn{color:#9a5b00}.bad{color:#b42318}.muted{color:#5c6670}code{font-size:13px;word-break:break-all}@media(prefers-color-scheme:dark){body{color:#e6e8eb;background:#14171a}td,th{border-color:#2a2f35}.muted{color:#9aa4ae}}`

func styleHash() string {
	sum := sha256.Sum256([]byte(statusStyle))
	return "sha256-" + base64.StdEncoding.EncodeToString(sum[:])
}

func (p *StatusPage) now() time.Time {
	if p.Now != nil {
		return p.Now()
	}
	return time.Now()
}

func clientAddress(r *http.Request) net.IP {
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		host = r.RemoteAddr
	}
	return net.ParseIP(host)
}

func (p *StatusPage) allowed(ip net.IP) bool {
	if len(p.Allow) == 0 {
		return true
	}
	for _, network := range p.Allow {
		if ip != nil && network.Contains(ip) {
			return true
		}
	}
	return false
}

// authorize checks the password; it reloads the file at most once a minute (a new password
// takes effect without a restart).
func (p *StatusPage) authorize(r *http.Request, ip string) (bool, bool) {
	p.mu.Lock()
	defer p.mu.Unlock()
	now := p.now()
	if p.failures == nil {
		p.failures = map[string][]time.Time{}
	}
	recent := p.failures[ip][:0]
	for _, at := range p.failures[ip] {
		if now.Sub(at) < statusLockout {
			recent = append(recent, at)
		}
	}
	p.failures[ip] = recent
	if len(recent) >= statusMaxFailures {
		return false, true
	}
	if p.password == nil || now.Sub(p.loadedAt) > time.Minute {
		if loaded, err := loadPassword(p.Root); err == nil {
			p.password = loaded
		}
		p.loadedAt = now
	}
	_, password, ok := r.BasicAuth()
	if ok && p.password != nil && p.password.check(password) {
		delete(p.failures, ip)
		return true, false
	}
	if ok {
		p.failures[ip] = append(p.failures[ip], now)
	}
	return false, false
}

// Handler is the page.
func (p *StatusPage) Handler() http.Handler {
	csp := fmt.Sprintf("default-src 'none'; style-src '%s'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'", styleHash())
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		h := w.Header()
		h.Set("Content-Security-Policy", csp)
		h.Set("X-Content-Type-Options", "nosniff")
		h.Set("X-Frame-Options", "DENY")
		h.Set("Referrer-Policy", "no-referrer")
		h.Set("Cache-Control", "no-store")
		h.Set("Cross-Origin-Resource-Policy", "same-origin")
		ip := clientAddress(r)
		if !p.allowed(ip) {
			http.Error(w, "not allowed from this address", http.StatusForbidden)
			return
		}
		if r.Method != http.MethodGet && r.Method != http.MethodHead {
			h.Set("Allow", "GET, HEAD")
			http.Error(w, "this page only reads", http.StatusMethodNotAllowed)
			return
		}
		ok, locked := p.authorize(r, ip.String())
		if locked {
			http.Error(w, "too many failed tries; wait 15 minutes", http.StatusTooManyRequests)
			return
		}
		if !ok {
			h.Set("WWW-Authenticate", `Basic realm="restow-store status", charset="UTF-8"`)
			http.Error(w, "the read password of the status page is needed", http.StatusUnauthorized)
			return
		}
		status := p.Status()
		switch r.URL.Path {
		case "/", "/index.html":
			h.Set("Content-Type", "text/html; charset=utf-8")
			_, _ = w.Write([]byte(renderStatusPage(status, p.now())))
		case "/status.json":
			h.Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(status)
		case "/metrics":
			h.Set("Content-Type", "text/plain; version=0.0.4; charset=utf-8")
			_, _ = w.Write([]byte(renderMetrics(status)))
		default:
			http.NotFound(w, r)
		}
	})
}

func bytesText(n int64) string {
	const unit = 1024
	if n < unit {
		return fmt.Sprintf("%d B", n)
	}
	value, exp := float64(n), 0
	for value >= unit && exp < 5 {
		value /= unit
		exp++
	}
	return fmt.Sprintf("%.1f %ciB", value, "KMGTPE"[exp-1])
}

func timeText(t time.Time) string {
	if t.IsZero() {
		return "never"
	}
	return t.UTC().Format("2006-01-02 15:04 UTC")
}

func renderStatusPage(s Status, now time.Time) string {
	var b strings.Builder
	row := func(name, value, class string) {
		if class != "" {
			fmt.Fprintf(&b, `<tr><th>%s</th><td class="%s">%s</td></tr>`, html.EscapeString(name), class, value)
		} else {
			fmt.Fprintf(&b, `<tr><th>%s</th><td>%s</td></tr>`, html.EscapeString(name), value)
		}
	}
	e := html.EscapeString
	fmt.Fprintf(&b, `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>restow-store status</title><style>%s</style></head><body>`, statusStyle)
	fmt.Fprintf(&b, `<h1>Storage node</h1><p class="muted">Read-only status of restow-store %s, as of %s. Nothing can be changed here.</p>`, e(s.Version), e(timeText(now)))

	b.WriteString(`<h2>Node</h2><table>`)
	delivery := map[string]string{"iso": "Immutable appliance", "image": "Separate storage (container)", "binary": "Separate storage (program)"}[s.Delivery]
	row("Delivery", e(delivery), "")
	row("Certificate fingerprint", "<code>"+e(s.Fingerprint)+"</code>", "")
	row("Running since", e(timeText(s.StartedAt)), "")
	row("Minimum lock", e(fmt.Sprintf("%d days", s.MinLockSeconds/86400)), "")
	row("Paired", e(fmt.Sprintf("%d server, %d emergency access", s.Paired["server"], s.Paired["reader"])), "")
	b.WriteString(`</table>`)

	b.WriteString(`<h2>Clock</h2><table>`)
	row("Node time", e(timeText(s.Clock.Trusted)), "")
	row("System clock", e(timeText(s.Clock.System)), "")
	if s.Clock.PendingSeconds > 0 {
		row("Pending", e(fmt.Sprintf("the system clock is %d hours ahead; locks hold until it is confirmed at the node (restow-store clock confirm)", s.Clock.PendingSeconds/3600)), "warn")
	}
	if s.Clock.SaveError != "" {
		row("Saving the time", e(s.Clock.SaveError), "bad")
	}
	b.WriteString(`</table>`)

	b.WriteString(`<h2>Space and locks</h2><table>`)
	if s.Space != nil && s.Space.TotalBytes > 0 {
		used := s.Space.TotalBytes - s.Space.FreeBytes
		percent := float64(used) / float64(s.Space.TotalBytes) * 100
		class := ""
		if percent >= 90 {
			class = "bad"
		} else if percent >= 80 {
			class = "warn"
		}
		row("In use", e(fmt.Sprintf("%s of %s (%.0f %%)", bytesText(int64(used)), bytesText(int64(s.Space.TotalBytes)), percent)), class)
	}
	if o := s.Occupancy; o != nil {
		row("Objects", e(fmt.Sprintf("%d, %s", o.Objects, bytesText(o.Bytes))), "")
		if o.LockedObjects > 0 {
			row("Locked", e(fmt.Sprintf("%d objects, %s, the latest until %s", o.LockedObjects, bytesText(o.LockedBytes), timeText(o.LockedUntil))), "")
		} else {
			row("Locked", "nothing locked", "")
		}
		row("Counted", e(timeText(o.ScannedAt)), "")
		for _, area := range sortedAreas(o) {
			row("Area "+area, e(bytesText(o.ByPrefix[area])), "")
		}
	}
	if s.OccupancyError != "" {
		row("Counting", e(s.OccupancyError), "bad")
	}
	b.WriteString(`</table>`)

	if a := s.Appliance; a != nil {
		b.WriteString(`<h2>Disks and pool</h2><table>`)
		poolClass := ""
		switch a.Pool.State {
		case "degraded", "missing":
			poolClass = "bad"
		case "unmirrored", "errors":
			poolClass = "warn"
		}
		row("Pool", e(string(a.Pool.State)+", "+strings.Join(a.Pool.Profiles["Data"], "/")), poolClass)
		for _, d := range a.Pool.Devices {
			value := fmt.Sprintf("%s, %s, errors %d", d.Path, bytesText(d.Size), d.Errors.Total())
			class := ""
			if d.Missing {
				value, class = "missing", "bad"
			} else if d.Errors.Total() > 0 {
				class = "warn"
			}
			row(fmt.Sprintf("Disk %d", d.DevID), e(value), class)
		}
		for _, d := range a.Disks {
			value := fmt.Sprintf("%s, %d hours, %d °C", d.Model, d.PowerOnHours, d.Temperature)
			if d.Short != nil {
				value += ", short test: " + d.Short.Status
			}
			if d.Long != nil {
				value += ", long test: " + d.Long.Status
			}
			class := ""
			if problem := d.Problem(); problem != "" {
				value += " — " + problem
				class = "bad"
			}
			row("SMART "+d.Device, e(value), class)
		}
		if a.Pool.Scrub != nil {
			class := ""
			if a.Pool.Scrub.Uncorrectable > 0 {
				class = "bad"
			}
			row("Last scrub", e(fmt.Sprintf("%s, %s, %d corrected, %d uncorrectable", timeText(a.Pool.Scrub.Started), a.Pool.Scrub.Status, a.Pool.Scrub.Corrected, a.Pool.Scrub.Uncorrectable)), class)
		}
		row("Snapshots", e(fmt.Sprintf("%d, the latest %s", a.Snapshots, timeText(a.LastSnapshot))), "")
		for _, failure := range a.Failures {
			row("Failed", e(failure), "warn")
		}
		b.WriteString(`</table>`)
	}

	if u := s.Update; u != nil {
		b.WriteString(`<h2>Updates</h2><table>`)
		row("Running", e(u.Running), "")
		if u.Staged != "" {
			row("Waiting for the restart", e(u.Staged), "")
		}
		window := "daily at " + u.Window
		if u.Window == "off" {
			window = "only from the console"
		}
		row("Restart into an update", e(window), "")
		source := "the project's release page"
		if u.Mirror {
			source = "a mirror set at the console"
		}
		row("Last look", e(timeText(u.LastCheck)+", newest "+orDash(u.Latest)+", from "+source), "")
		if u.LastError != "" {
			row("Last look failed", e(u.LastError), "warn")
		}
		if f := u.LastFallback; f != nil {
			row("Fell back", e(fmt.Sprintf("version %s did not start cleanly (%s); not tried again", f.Version, timeText(f.At))), "bad")
		}
		b.WriteString(`</table>`)
	}

	b.WriteString(`<h2>Interface</h2><table>`)
	row("Last contact of Restow", e(timeText(s.Interface.LastServerContact)), "")
	row("Last backup data written", e(timeText(s.Interface.LastWrite)), "")
	kinds := make([]string, 0, len(s.Interface.Calls))
	for kind := range s.Interface.Calls {
		kinds = append(kinds, kind)
	}
	sort.Strings(kinds)
	for _, kind := range kinds {
		c := s.Interface.Calls[kind]
		row("Calls: "+kind, e(fmt.Sprintf("%d, %d errors, %.1f ms on average", c.Requests, c.Errors, c.AvgMs)), "")
	}
	row("Deletions refused under lock", e(fmt.Sprint(s.Interface.RefusedLocked)), "")
	class := ""
	if s.Interface.RefusedCertificates > 0 {
		class = "warn"
	}
	row("Unknown certificates refused", e(fmt.Sprint(s.Interface.RefusedCertificates)), class)
	b.WriteString(`</table>`)

	b.WriteString(`<h2>Mail of the node</h2><table>`)
	if s.Mail == nil {
		row("Mail", "not set up", "warn")
	} else {
		row("Recipients", e(fmt.Sprint(s.Mail.Recipients)), "")
		row("Sent / failed", e(fmt.Sprintf("%d / %d", s.Mail.Sent, s.Mail.Failed)), "")
		row("Last sent", e(timeText(s.Mail.LastSentAt)), "")
		if s.Mail.LastError != "" {
			row("Last error", e(s.Mail.LastError), "bad")
		}
		if len(s.Mail.Open) > 0 {
			row("Open events", e(strings.Join(s.Mail.Open, ", ")), "warn")
		}
	}
	b.WriteString(`</table><p class="muted">Machine-readable: <code>/status.json</code> and <code>/metrics</code>.</p></body></html>`)
	return b.String()
}

func renderMetrics(s Status) string {
	var b strings.Builder
	gauge := func(name, help string, value float64, labels string) {
		fmt.Fprintf(&b, "# HELP %s %s\n# TYPE %s gauge\n%s%s %g\n", name, help, name, name, labels, value)
	}
	gauge("restow_store_info", "The node's version and delivery.", 1, fmt.Sprintf(`{version=%q,delivery=%q}`, s.Version, s.Delivery))
	gauge("restow_store_started_timestamp_seconds", "When the service started.", float64(s.StartedAt.Unix()), "")
	gauge("restow_store_clock_pending_seconds", "How far the system clock is ahead of the node's time, waiting for confirmation.", float64(s.Clock.PendingSeconds), "")
	gauge("restow_store_min_lock_seconds", "The minimum lock of backup data.", float64(s.MinLockSeconds), "")
	if s.Space != nil {
		gauge("restow_store_space_total_bytes", "Size of the data file system.", float64(s.Space.TotalBytes), "")
		gauge("restow_store_space_free_bytes", "Free space of the data file system.", float64(s.Space.FreeBytes), "")
	}
	if o := s.Occupancy; o != nil {
		gauge("restow_store_objects", "Objects stored.", float64(o.Objects), "")
		gauge("restow_store_bytes", "Bytes stored.", float64(o.Bytes), "")
		gauge("restow_store_locked_bytes", "Bytes under lock.", float64(o.LockedBytes), "")
		gauge("restow_store_locked_until_timestamp_seconds", "The latest lock date.", float64(o.LockedUntil.Unix()), "")
	}
	gauge("restow_store_refused_locked_total", "Overwrites and deletions refused under lock since the start.", float64(s.Interface.RefusedLocked), "")
	gauge("restow_store_refused_certificates_total", "Connections with unknown certificates refused since the start.", float64(s.Interface.RefusedCertificates), "")
	if !s.Interface.LastServerContact.IsZero() {
		gauge("restow_store_last_server_contact_timestamp_seconds", "The last call of Restow.", float64(s.Interface.LastServerContact.Unix()), "")
	}
	if !s.Interface.LastWrite.IsZero() {
		gauge("restow_store_last_write_timestamp_seconds", "The last backup data written.", float64(s.Interface.LastWrite.Unix()), "")
	}
	if s.Mail != nil {
		gauge("restow_store_mail_failed_total", "Mails of the node that could not be sent.", float64(s.Mail.Failed), "")
	}
	return b.String()
}

// StatusPasswordMissing: the page has no read password yet and refuses everyone.
func StatusPasswordMissing(root string) bool {
	_, err := os.Stat(filepath.Join(root, statusPasswordFile))
	return err != nil
}

func orDash(v string) string {
	if v == "" {
		return "-"
	}
	return v
}
