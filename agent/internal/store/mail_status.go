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
	// SilenceHours is the node's threshold of "Funkstille": the guided drill pauses that long.
	SilenceHours int `json:"silenceHours,omitempty"`
	// LastSentByEvent is when each kind of event was last mailed, e.g. "silence_contact": the
	// evidence of the guided drill "silence", which Restow can only see after the pause.
	LastSentByEvent map[string]time.Time `json:"lastSentByEvent,omitempty"`
}
