package store

import (
	"bufio"
	"context"
	"errors"
	"net"
	"strings"
	"testing"
	"time"
)

type fakeSender struct {
	sent []Mail
	fail error
}

func (f *fakeSender) Send(_ context.Context, _ MailConfig, m Mail) error {
	if f.fail != nil {
		return f.fail
	}
	f.sent = append(f.sent, m)
	return nil
}

var mailConfig = MailConfig{Host: "smtp.example", Port: 587, From: "node@example.com", To: []string{"ops@example.com"}, TLS: "starttls", SilenceHours: 24, NoWriteDays: 3}

// claim: NODE-008
// claim: NODE-021
func TestTheNodeMailsOnceAndRemindsDaily(t *testing.T) {
	root := t.TempDir()
	started := time.Date(2026, 12, 20, 0, 0, 0, 0, time.UTC)
	now := started.Add(time.Hour)
	status := Status{
		StartedAt: started,
		Paired:    map[string]int{"server": 1},
		Space:     &Space{FreeBytes: 50, TotalBytes: 1000},
		Interface: InterfaceCounts{LastServerContact: now, LastWrite: now},
	}
	sender := &fakeSender{}
	m := &Mailer{Root: root, Config: mailConfig, Sender: sender, Status: func() Status { return status }, Now: func() time.Time { return now }, Address: "https://10.0.0.5:8443"}

	m.Check(context.Background())
	if len(sender.sent) != 1 || !strings.Contains(sender.sent[0].Subject, "95 % full") {
		t.Fatalf("first: %+v", sender.sent)
	}
	now = now.Add(time.Hour)
	status.Interface.LastServerContact = now
	m.Check(context.Background())
	if len(sender.sent) != 1 {
		t.Fatalf("no second mail within a day: %d", len(sender.sent))
	}
	now = now.Add(25 * time.Hour)
	status.Interface.LastServerContact = now
	m.Check(context.Background())
	if len(sender.sent) != 2 || !strings.Contains(sender.sent[1].Subject, "reminder") {
		t.Fatalf("reminder: %+v", sender.sent)
	}

	// Funkstille: Restow silent for a day, no backup data for three days.
	status.Space = &Space{FreeBytes: 900, TotalBytes: 1000}
	now = now.Add(4 * 24 * time.Hour)
	m.Check(context.Background())
	subjects := []string{}
	for _, mail := range sender.sent[2:] {
		subjects = append(subjects, mail.Subject)
	}
	joined := strings.Join(subjects, " | ")
	if !strings.Contains(joined, "Restow has gone silent") || !strings.Contains(joined, "No backups written") {
		t.Fatalf("silence: %s", joined)
	}
	for _, mail := range sender.sent {
		if !strings.Contains(mail.Body, "https://10.0.0.5:8443") || !strings.Contains(mail.Body, "not from Restow") {
			t.Fatalf("a mail names the node and its sender: %s", mail.Body)
		}
	}
	if st := m.MailStatus(); st.Sent != int64(len(sender.sent)) || len(st.Open) != 2 {
		t.Fatalf("status: %+v", st)
	}
	silenced := now
	if st := m.MailStatus(); !st.LastSentByEvent["silence_contact"].Equal(silenced) {
		t.Fatalf("when the silence was mailed: %+v", st.LastSentByEvent)
	}
	// Restow speaks again: the silence ends, and when it was mailed stays (the guided drill).
	now = now.Add(time.Minute)
	status.Interface.LastServerContact = now
	status.Interface.LastWrite = now
	m.Check(context.Background())
	if st := m.MailStatus(); len(st.Open) != 0 || !st.LastSentByEvent["silence_contact"].Equal(silenced) {
		t.Fatalf("after the silence: %+v", st)
	}

	// A mail that cannot be sent is counted and tried again.
	sender.fail = errors.New("connection refused")
	status.Clock.PendingSeconds = 3 * 24 * 3600
	m.Check(context.Background())
	if st := m.MailStatus(); st.Failed != 1 || st.LastError == "" {
		t.Fatalf("failure: %+v", st)
	}
	sender.fail = nil
	m.Check(context.Background())
	if last := sender.sent[len(sender.sent)-1]; !strings.Contains(last.Subject, "Clock jump") {
		t.Fatalf("retry: %+v", last)
	}
}

// claim: NODE-008
func TestANodeNeverPairedIsNotSilent(t *testing.T) {
	now := time.Date(2026, 12, 22, 0, 0, 0, 0, time.UTC)
	status := Status{StartedAt: now.Add(-72 * time.Hour), Paired: map[string]int{"server": 0}}
	if events := MailEvents(status, mailConfig, now, 0); len(events) != 0 {
		t.Fatalf("events: %+v", events)
	}
}

func TestMailSettings(t *testing.T) {
	env := map[string]string{
		"RESTOW_STORE_SMTP_HOST": "smtp.example", "RESTOW_STORE_SMTP_FROM": "node@example.com",
		"RESTOW_STORE_SMTP_TO": "a@example.com, b@example.com",
	}
	c, ok, err := LoadMailConfig(t.TempDir(), func(k string) string { return env[k] })
	if err != nil || !ok || c.Port != 587 || c.TLS != "starttls" || len(c.To) != 2 {
		t.Fatalf("config: %+v %v %v", c, ok, err)
	}
	if _, ok, _ := LoadMailConfig(t.TempDir(), func(string) string { return "" }); ok {
		t.Fatal("no setting must mean no mail")
	}
	bad := mailConfig
	bad.TLS, bad.Password = "none", "secret"
	if bad.Validate() == nil {
		t.Fatal("a password must never travel without TLS")
	}
	bad = mailConfig
	bad.To = []string{"ops@example.com\r\nBcc: x@example.com"}
	if bad.Validate() == nil {
		t.Fatal("a line break in an address must be refused")
	}
}

// A minimal SMTP server (no TLS, "none" mode) to see what SMTPSender writes.
func TestTheSMTPSenderWritesAPlainMail(t *testing.T) {
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	received := make(chan string, 1)
	go func() {
		conn, err := listener.Accept()
		if err != nil {
			return
		}
		defer conn.Close()
		r := bufio.NewReader(conn)
		w := func(s string) { _, _ = conn.Write([]byte(s + "\r\n")) }
		w("220 test")
		var data strings.Builder
		inData := false
		for {
			line, err := r.ReadString('\n')
			if err != nil {
				return
			}
			if inData {
				if line == ".\r\n" {
					inData = false
					w("250 ok")
					received <- data.String()
					continue
				}
				data.WriteString(line)
				continue
			}
			switch cmd := strings.ToUpper(strings.TrimSpace(line)); {
			case strings.HasPrefix(cmd, "EHLO"), strings.HasPrefix(cmd, "HELO"):
				w("250 test")
			case strings.HasPrefix(cmd, "DATA"):
				inData = true
				w("354 go")
			case strings.HasPrefix(cmd, "QUIT"):
				w("221 bye")
				return
			default:
				w("250 ok")
			}
		}
	}()
	host, port, _ := net.SplitHostPort(listener.Addr().String())
	c := MailConfig{Host: host, From: "node@example.com", To: []string{"ops@example.com"}, TLS: "none"}
	c.Port = atoi(port)
	if err := (SMTPSender{}).Send(context.Background(), c, TestMail("node-1", time.Now())); err != nil {
		t.Fatal(err)
	}
	select {
	case mail := <-received:
		if !strings.Contains(mail, "Subject: Storage node node-1: test mail") || !strings.Contains(mail, "Auto-Submitted: auto-generated") {
			t.Fatalf("mail: %s", mail)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("no mail arrived")
	}
}

func atoi(s string) int {
	n := 0
	for _, r := range s {
		n = n*10 + int(r-'0')
	}
	return n
}
