package store

import (
	"context"
	"crypto/tls"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"net"
	"net/smtp"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

// The node's own mail (docs/STORAGE-NODE.md, section 11): the node writes to its admins itself,
// without Restow, so a lost or switched-off Restow server cannot keep it quiet. It mails when its
// space runs short, when Restow has been silent ("Funkstille": no contact for a day, no backup data
// written for three days, the case in which no mail comes from Restow any more), when a clock jump
// waits for confirmation, and when unknown certificates or many refused deletions under lock show
// up. Each event is mailed once when it starts and then reminded once a day while it lasts. Every
// mail names the node, the event, the time and the next step, never keys or contents.
//
// Settings: <root>/mail.json, or the environment (RESTOW_STORE_SMTP_HOST, _PORT, _USER, _PASSWORD,
// _FROM, _TO comma separated, _TLS: starttls, tls or none), the environment taking precedence.

// MailConfig is the node's SMTP setting.
type MailConfig struct {
	Host     string   `json:"host"`
	Port     int      `json:"port"`
	Username string   `json:"username,omitempty"`
	Password string   `json:"password,omitempty"`
	From     string   `json:"from"`
	To       []string `json:"to"`
	// TLS is "starttls" (default), "tls" (implicit, port 465) or "none" (a relay on the same
	// host or network; never with a password).
	TLS string `json:"tls,omitempty"`
	// Name is how the mails call the node (its address when empty).
	Name string `json:"name,omitempty"`
	// SilenceHours and NoWriteDays are the thresholds of "Funkstille" (24 and 3 by default).
	SilenceHours int `json:"silenceHours,omitempty"`
	NoWriteDays  int `json:"noWriteDays,omitempty"`
}

const mailFile = "mail.json"
const mailStateFile = "mail-state.json"

// LoadMailConfig reads the setting; ok is false when the node has none.
func LoadMailConfig(root string, env func(string) string) (MailConfig, bool, error) {
	var c MailConfig
	raw, err := os.ReadFile(filepath.Join(root, mailFile))
	switch {
	case errors.Is(err, os.ErrNotExist):
	case err != nil:
		return c, false, err
	default:
		if err := json.Unmarshal(raw, &c); err != nil {
			return c, false, fmt.Errorf("%s: %w", mailFile, err)
		}
	}
	if env == nil {
		env = os.Getenv
	}
	set := func(target *string, name string) {
		if v := strings.TrimSpace(env(name)); v != "" {
			*target = v
		}
	}
	set(&c.Host, "RESTOW_STORE_SMTP_HOST")
	set(&c.Username, "RESTOW_STORE_SMTP_USER")
	set(&c.From, "RESTOW_STORE_SMTP_FROM")
	set(&c.TLS, "RESTOW_STORE_SMTP_TLS")
	set(&c.Name, "RESTOW_STORE_NAME")
	if v := env("RESTOW_STORE_SMTP_PASSWORD"); v != "" {
		c.Password = v
	}
	if v := strings.TrimSpace(env("RESTOW_STORE_SMTP_PORT")); v != "" {
		if port, err := strconv.Atoi(v); err == nil {
			c.Port = port
		}
	}
	if v := strings.TrimSpace(env("RESTOW_STORE_SMTP_TO")); v != "" {
		c.To = nil
		for _, to := range strings.Split(v, ",") {
			if to = strings.TrimSpace(to); to != "" {
				c.To = append(c.To, to)
			}
		}
	}
	if c.Host == "" && len(c.To) == 0 {
		return c, false, nil
	}
	if c.TLS == "" {
		c.TLS = "starttls"
	}
	if c.Port == 0 {
		if c.TLS == "tls" {
			c.Port = 465
		} else {
			c.Port = 587
		}
	}
	if c.SilenceHours <= 0 {
		c.SilenceHours = 24
	}
	if c.NoWriteDays <= 0 {
		c.NoWriteDays = 3
	}
	return c, true, c.Validate()
}

// Validate checks a setting before anything is sent.
func (c MailConfig) Validate() error {
	switch {
	case c.Host == "":
		return errors.New("mail: no SMTP host")
	case c.From == "" || !strings.Contains(c.From, "@"):
		return errors.New("mail: no sender address")
	case len(c.To) == 0:
		return errors.New("mail: no recipient")
	case c.TLS != "starttls" && c.TLS != "tls" && c.TLS != "none":
		return fmt.Errorf("mail: TLS must be starttls, tls or none, not %q", c.TLS)
	case c.TLS == "none" && c.Password != "":
		return errors.New("mail: a password is never sent without TLS")
	}
	for _, to := range c.To {
		if !strings.Contains(to, "@") || strings.ContainsAny(to, "\r\n") {
			return fmt.Errorf("mail: %q is no address", to)
		}
	}
	if strings.ContainsAny(c.From, "\r\n") {
		return errors.New("mail: the sender address holds a line break")
	}
	return nil
}

// Mail is one message.
type Mail struct {
	Subject string
	Body    string
}

// Sender delivers mail; SMTPSender in production, a fake in tests.
type Sender interface {
	Send(ctx context.Context, config MailConfig, mail Mail) error
}

// SMTPSender sends over SMTP with STARTTLS or implicit TLS.
type SMTPSender struct {
	Now func() time.Time
}

// Send delivers one mail to every recipient.
func (s SMTPSender) Send(ctx context.Context, c MailConfig, m Mail) error {
	address := net.JoinHostPort(c.Host, strconv.Itoa(c.Port))
	dialer := &net.Dialer{Timeout: 30 * time.Second}
	var conn net.Conn
	var err error
	if c.TLS == "tls" {
		conn, err = tls.DialWithDialer(dialer, "tcp", address, &tls.Config{ServerName: c.Host, MinVersion: tls.VersionTLS12})
	} else {
		conn, err = dialer.DialContext(ctx, "tcp", address)
	}
	if err != nil {
		return err
	}
	defer conn.Close()
	_ = conn.SetDeadline(time.Now().Add(2 * time.Minute))
	client, err := smtp.NewClient(conn, c.Host)
	if err != nil {
		return err
	}
	defer client.Close()
	if c.TLS == "starttls" {
		if ok, _ := client.Extension("STARTTLS"); !ok {
			return errors.New("the SMTP server offers no STARTTLS")
		}
		if err := client.StartTLS(&tls.Config{ServerName: c.Host, MinVersion: tls.VersionTLS12}); err != nil {
			return err
		}
	}
	if c.Username != "" {
		if err := client.Auth(smtp.PlainAuth("", c.Username, c.Password, c.Host)); err != nil {
			return err
		}
	}
	if err := client.Mail(c.From); err != nil {
		return err
	}
	for _, to := range c.To {
		if err := client.Rcpt(to); err != nil {
			return err
		}
	}
	writer, err := client.Data()
	if err != nil {
		return err
	}
	now := time.Now
	if s.Now != nil {
		now = s.Now
	}
	header := fmt.Sprintf("From: %s\r\nTo: %s\r\nSubject: %s\r\nDate: %s\r\nMIME-Version: 1.0\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Transfer-Encoding: 8bit\r\nAuto-Submitted: auto-generated\r\n\r\n",
		c.From, strings.Join(c.To, ", "), sanitizeHeader(m.Subject), now().Format(time.RFC1123Z))
	body := strings.ReplaceAll(strings.ReplaceAll(m.Body, "\r\n", "\n"), "\n", "\r\n")
	if _, err := writer.Write([]byte(header + body + "\r\n")); err != nil {
		return err
	}
	if err := writer.Close(); err != nil {
		return err
	}
	return client.Quit()
}

func sanitizeHeader(value string) string {
	return strings.NewReplacer("\r", " ", "\n", " ").Replace(value)
}

// MailEvent is something the node mails about.
type MailEvent struct {
	Key   string // stable while it lasts, e.g. "space_critical"
	Title string
	Text  string // what happened and the next step
}

// MailEvents are the events open in a status (pure, tested).
func MailEvents(status Status, c MailConfig, now time.Time, previousRefusedCertificates int64) []MailEvent {
	var events []MailEvent
	if status.Space != nil && status.Space.TotalBytes > 0 {
		used := float64(status.Space.TotalBytes-status.Space.FreeBytes) / float64(status.Space.TotalBytes)
		percent := int(used*100 + 0.5)
		switch {
		case used >= 0.9:
			events = append(events, MailEvent{"space_critical", fmt.Sprintf("%d %% full", percent),
				fmt.Sprintf("The node is %d %% full. Backups stop when it is full. Add disks, or move a tenant's backups to another repository in Restow.", percent)})
		case used >= 0.8:
			events = append(events, MailEvent{"space_high", fmt.Sprintf("%d %% full", percent),
				fmt.Sprintf("The node is %d %% full. Plan more space before it runs out.", percent)})
		}
	}
	if status.Paired["server"] > 0 {
		contact := status.Interface.LastServerContact
		since := contact
		if since.IsZero() {
			since = status.StartedAt
		}
		if silence := now.Sub(since); silence >= time.Duration(c.SilenceHours)*time.Hour {
			events = append(events, MailEvent{"silence_contact", "Restow has gone silent",
				fmt.Sprintf("Restow has not contacted this node for %d hours (since %s). The Restow server may be down, unreachable, or backups were switched off, and then no mail comes from Restow either. Check the Restow server and its network path to this node.",
					int(silence.Hours()), since.UTC().Format(time.RFC3339))})
		}
		if write := status.Interface.LastWrite; !write.IsZero() {
			if quiet := now.Sub(write); quiet >= time.Duration(c.NoWriteDays)*24*time.Hour {
				events = append(events, MailEvent{"silence_write", "No backups written",
					fmt.Sprintf("Restow has written no backup data to this node for %d days (since %s). Check in Restow that the backups that use this repository run.",
						int(quiet.Hours()/24), write.UTC().Format(time.RFC3339))})
			}
		}
	}
	if status.Clock.PendingSeconds > 0 {
		events = append(events, MailEvent{"clock_pending", "Clock jump waits for confirmation",
			fmt.Sprintf("The system clock is about %d hours ahead of the node's own time. Locks hold until it is confirmed. If the system clock is right, confirm at the node: restow-store clock confirm. If not, correct it.",
				status.Clock.PendingSeconds/3600)})
	}
	// The appliance's disks: each finding is an event of its own.
	for _, finding := range status.ApplianceFindings {
		title := map[string]string{
			"pool_missing": "Data pool not mounted", "pool_degraded": "Disk missing, pool degraded",
			"pool_unmirrored": "Data not mirrored", "disk_errors": "Disk errors",
			"scrub_uncorrectable": "Scrub found errors it could not repair", "scrub_overdue": "Scrub overdue",
			"disk_smart": "Disk failing (SMART)", "confinement_broken": "Service not confined",
		}[finding.Code]
		if title == "" {
			title = finding.Code
		}
		events = append(events, MailEvent{"appliance_" + finding.Code, title, finding.Text})
	}
	if status.Interface.RefusedCertificates > previousRefusedCertificates {
		events = append(events, MailEvent{"certificates_refused", "Unknown certificates refused",
			fmt.Sprintf("The node refused %d connections with certificates that are not paired with it. If nobody is pairing a new instance, someone may be trying to reach the node.",
				status.Interface.RefusedCertificates-previousRefusedCertificates)})
	}
	return events
}

type mailStateEntry struct {
	Since    time.Time `json:"since"`
	LastSent time.Time `json:"lastSent"`
}

type mailState struct {
	Open                map[string]mailStateEntry `json:"open"`
	Sent                int64                     `json:"sent"`
	Failed              int64                     `json:"failed"`
	LastSentAt          time.Time                 `json:"lastSentAt"`
	LastError           string                    `json:"lastError,omitempty"`
	RefusedCertificates int64                     `json:"refusedCertificates"`
	StartedAt           time.Time                 `json:"startedAt"`
	// LastSentByEvent is when each kind of event was last mailed, kept after it ended.
	LastSentByEvent map[string]time.Time `json:"lastSentByEvent,omitempty"`
}

// Mailer mails the node's events; Check runs once a minute from serve.
type Mailer struct {
	Root     string
	Config   MailConfig
	Sender   Sender
	Status   func() Status
	Now      func() time.Time
	Address  string
	Reminder time.Duration // 24 hours by default

	mu    sync.Mutex
	state *mailState
}

func (m *Mailer) load() *mailState {
	if m.state != nil {
		return m.state
	}
	m.state = &mailState{Open: map[string]mailStateEntry{}}
	if raw, err := os.ReadFile(filepath.Join(m.Root, mailStateFile)); err == nil {
		_ = json.Unmarshal(raw, m.state)
		if m.state.Open == nil {
			m.state.Open = map[string]mailStateEntry{}
		}
	}
	return m.state
}

func (m *Mailer) save() {
	raw, err := json.Marshal(m.state)
	if err != nil {
		return
	}
	path := filepath.Join(m.Root, mailStateFile)
	if os.WriteFile(path+".tmp", raw, 0o600) == nil {
		_ = os.Rename(path+".tmp", path)
	}
}

func (m *Mailer) nodeName() string {
	if m.Config.Name != "" {
		return m.Config.Name
	}
	if m.Address != "" {
		return m.Address
	}
	host, _ := os.Hostname()
	return host
}

// Check mails what is new or due for a reminder.
func (m *Mailer) Check(ctx context.Context) {
	m.mu.Lock()
	defer m.mu.Unlock()
	state := m.load()
	status := m.Status()
	now := m.Now()
	reminder := m.Reminder
	if reminder <= 0 {
		reminder = 24 * time.Hour
	}
	// The counter of refused certificates starts again with the service.
	previous := state.RefusedCertificates
	if !state.StartedAt.Equal(status.StartedAt) {
		previous = 0
		state.StartedAt = status.StartedAt
	}
	events := MailEvents(status, m.Config, now, previous)
	state.RefusedCertificates = status.Interface.RefusedCertificates
	open := map[string]bool{}
	for _, event := range events {
		open[event.Key] = true
		entry, known := state.Open[event.Key]
		if known && now.Sub(entry.LastSent) < reminder {
			continue
		}
		if !known {
			entry.Since = now
		}
		subject := fmt.Sprintf("Storage node %s: %s", m.nodeName(), event.Title)
		if known && !entry.LastSent.IsZero() {
			subject += " (reminder)"
		}
		body := fmt.Sprintf("Storage node: %s\nEvent: %s\nSince: %s\nNow: %s\n\n%s\n\nThis mail comes from the storage node itself, not from Restow.\n",
			m.nodeName(), event.Title, entry.Since.UTC().Format(time.RFC3339), now.UTC().Format(time.RFC3339), event.Text)
		if err := m.Sender.Send(ctx, m.Config, Mail{Subject: subject, Body: body}); err != nil {
			state.Failed++
			state.LastError = err.Error()
			// Not marked as sent: the next check tries again.
			if !known {
				entry.LastSent = time.Time{}
				state.Open[event.Key] = entry
			}
			continue
		}
		entry.LastSent = now
		state.Open[event.Key] = entry
		state.Sent++
		state.LastSentAt = now
		if state.LastSentByEvent == nil {
			state.LastSentByEvent = map[string]time.Time{}
		}
		state.LastSentByEvent[event.Key] = now
		state.LastError = ""
	}
	for key := range state.Open {
		// A refused certificate is an event of its moment: it ends with the check that mailed it.
		if !open[key] || key == "certificates_refused" {
			delete(state.Open, key)
		}
	}
	m.save()
}

// Status reports the mail in the node's status.
func (m *Mailer) MailStatus() *MailStatus {
	m.mu.Lock()
	defer m.mu.Unlock()
	state := m.load()
	open := make([]string, 0, len(state.Open))
	for key := range state.Open {
		open = append(open, key)
	}
	sort.Strings(open)
	return &MailStatus{
		Configured: true,
		Recipients: len(m.Config.To),
		Sent:       state.Sent,
		Failed:     state.Failed,
		LastSentAt: state.LastSentAt,
		LastError:  state.LastError,
		Open:       open,
		// Copied: the state is the mailer's own.
		SilenceHours:    m.Config.SilenceHours,
		LastSentByEvent: maps.Clone(state.LastSentByEvent),
	}
}

// Run checks once a minute until ctx ends.
func (m *Mailer) Run(ctx context.Context) {
	ticker := time.NewTicker(time.Minute)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			m.Check(ctx)
		}
	}
}

// TestMail is the mail of `restow-store mail test`.
func TestMail(name string, now time.Time) Mail {
	return Mail{
		Subject: fmt.Sprintf("Storage node %s: test mail", name),
		Body: fmt.Sprintf("Storage node: %s\nTime: %s\n\nThis is a test of the storage node's own mail. It mails when its space runs short, when Restow has gone silent, when a clock jump waits for confirmation and when unknown certificates are refused.\n",
			name, now.UTC().Format(time.RFC3339)),
	}
}
