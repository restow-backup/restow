package store

import "time"

// MailStatus is what the node's own mail reports in its status (mail.go).
type MailStatus struct {
	Configured bool      `json:"configured"`
	Recipients int       `json:"recipients"`
	Sent       int64     `json:"sent"`
	Failed     int64     `json:"failed"`
	LastSentAt time.Time `json:"lastSentAt,omitzero"`
	LastError  string    `json:"lastError,omitempty"`
	// Open are the events the node currently reports (reminded daily).
	Open []string `json:"open,omitempty"`
}
