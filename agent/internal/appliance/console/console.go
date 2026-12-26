// Package console is the local console of the storage node appliance (docs/STORAGE-NODE.md 8):
// a menu on the machine's own screen and keyboard, opened with the console password. It is the
// only place where the appliance is changed: no SSH, no shell, and no menu item opens one. The
// status page and Restow only read.
//
// The menu: status, network, pairing, disks (set up, replace, add), clock, emergency access,
// mail, status page, reset. Every step that erases or changes storage shows its plan first and
// asks for a typed confirmation. Failed passwords make the next try wait longer (1 s, 2 s, 4 s …
// up to 15 minutes) and are counted in the node's status.
package console

import (
	"bufio"
	"context"
	"crypto/pbkdf2"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/restow-backup/restow/agent/internal/appliance/pool"
)

// Deps are what the menu acts on; the appliance wires the real ones, the tests fakes.
type Deps interface {
	// Summary is the status screen: a few lines.
	Summary(ctx context.Context) []string
	Pool(ctx context.Context) pool.Health
	Disks(ctx context.Context) ([]pool.Disk, error)
	RunPlan(ctx context.Context, plan pool.Plan) error
	Network(ctx context.Context) []string
	SetNetwork(ctx context.Context, n Network) error
	Pair(ctx context.Context, code, address string) (string, error)
	ConfirmClock() error
	ClockPending() time.Duration
	EmergencyAccess(address string) ([]byte, error)
	// EmergencyCode makes an emergency access as a short code (store.CreateReaderCode).
	EmergencyCode() (string, error)
	// RevokeEmergency withdraws every emergency access (store.RevokeReaders).
	RevokeEmergency() (int, error)
	// WriteToStick writes a file onto the one USB stick with a FAT file system and returns where.
	WriteToStick(name string, data []byte) (string, error)
	SetMail(m MailSetting) error
	TestMail(ctx context.Context) error
	SetStatusPage(listen, password string) error
	Reset(ctx context.Context) error
	// UpdateStatus: the running and the staged version, the last check, a fallback.
	UpdateStatus() []string
	// UpdateWindow is the restart time (HH:MM) or "off".
	UpdateWindow() string
	SetUpdateWindow(window string) error
	// UpdateSource is a mirror of the release page ("" = the project's own).
	UpdateSource() string
	SetUpdateSource(source string) error
	// CheckUpdate looks for an update now (and stages it); StagedUpdate is the version waiting.
	CheckUpdate(ctx context.Context) error
	StagedUpdate() string
	// Restart restarts the node (into a staged update).
	Restart(ctx context.Context) error
}

// Network is a static address or DHCP.
type Network struct {
	DHCP    bool
	Address string // CIDR, e.g. 192.168.10.5/24
	Gateway string
	DNS     []string
}

// MailSetting is what the console asks for the node's mail.
type MailSetting struct {
	Host     string
	Port     int
	TLS      string
	User     string
	Password string
	From     string
	To       []string
}

// ResetWait is how long a requested reset waits; Restow alarms daily meanwhile.
const ResetWait = 7 * 24 * time.Hour

// Console runs the menu on a terminal.
type Console struct {
	In       io.Reader
	Out      io.Writer
	StateDir string
	Deps     Deps
	Now      func() time.Time
	// Sleep waits between failed passwords (time.Sleep; the tests record it).
	Sleep func(time.Duration)
	// HideInput turns the terminal's echo off for a password and returns what turns it on
	// again; nil where there is no terminal (the tests).
	HideInput func() (restore func())

	reader *bufio.Reader
}

func (c *Console) now() time.Time {
	if c.Now != nil {
		return c.Now()
	}
	return time.Now()
}

func (c *Console) say(format string, args ...any) {
	fmt.Fprintf(c.Out, format+"\n", args...)
}

func (c *Console) ask(prompt string) (string, error) {
	if c.reader == nil {
		c.reader = bufio.NewReader(c.In)
	}
	fmt.Fprint(c.Out, prompt)
	line, err := c.reader.ReadString('\n')
	if err != nil && line == "" {
		return "", err
	}
	return strings.TrimRight(line, "\r\n"), nil
}

// askSecret asks for a password without showing it.
func (c *Console) askSecret(prompt string) (string, error) {
	if c.HideInput == nil {
		return c.ask(prompt)
	}
	restore := c.HideInput()
	answer, err := c.ask(prompt)
	restore()
	return answer, err
}

// --- Password -----------------------------------------------------------------------------

const passwordFile = "console-password"
const failuresFile = "console-failures.json"
const pbkdf2Iterations = 600_000

type passwordHash struct {
	Salt       string `json:"salt"`
	Hash       string `json:"hash"`
	Iterations int    `json:"iterations"`
}

// SetPassword stores the console password (PBKDF2-SHA256; the standard library's, so the
// appliance's binary stays free of C code).
func SetPassword(stateDir, password string) error {
	if len(password) < 12 {
		return errors.New("the console password needs at least 12 characters")
	}
	salt := make([]byte, 16)
	if _, err := rand.Read(salt); err != nil {
		return err
	}
	hash, err := pbkdf2.Key(sha256.New, password, salt, pbkdf2Iterations, 32)
	if err != nil {
		return err
	}
	raw, _ := json.Marshal(passwordHash{base64.StdEncoding.EncodeToString(salt), base64.StdEncoding.EncodeToString(hash), pbkdf2Iterations})
	path := filepath.Join(stateDir, passwordFile)
	if err := os.WriteFile(path+".tmp", raw, 0o600); err != nil {
		return err
	}
	return os.Rename(path+".tmp", path)
}

func checkPassword(stateDir, password string) (bool, error) {
	raw, err := os.ReadFile(filepath.Join(stateDir, passwordFile))
	if err != nil {
		return false, err
	}
	var h passwordHash
	if err := json.Unmarshal(raw, &h); err != nil {
		return false, err
	}
	salt, _ := base64.StdEncoding.DecodeString(h.Salt)
	want, _ := base64.StdEncoding.DecodeString(h.Hash)
	got, err := pbkdf2.Key(sha256.New, password, salt, h.Iterations, len(want))
	return err == nil && len(want) > 0 && subtle.ConstantTimeCompare(got, want) == 1, nil
}

// Failures are the failed passwords since the last good one, as the node's status reports them.
type Failures struct {
	Count int       `json:"count"`
	Total int       `json:"total"`
	Last  time.Time `json:"last,omitzero"`
}

// ReadFailures reads the counter (for the node's status).
func ReadFailures(stateDir string) Failures {
	var f Failures
	if raw, err := os.ReadFile(filepath.Join(stateDir, failuresFile)); err == nil {
		_ = json.Unmarshal(raw, &f)
	}
	return f
}

func writeFailures(stateDir string, f Failures) {
	raw, _ := json.Marshal(f)
	_ = os.WriteFile(filepath.Join(stateDir, failuresFile), raw, 0o600)
}

// Backoff is the wait before the next try after n failed passwords: 1 s, 2 s, 4 s … 15 minutes.
func Backoff(n int) time.Duration {
	if n <= 0 {
		return 0
	}
	if n > 10 {
		return 15 * time.Minute
	}
	d := time.Second << (n - 1)
	if d > 15*time.Minute {
		return 15 * time.Minute
	}
	return d
}

// login asks for the password until it is right; it sets one first on a new appliance.
func (c *Console) login() error {
	if _, err := os.Stat(filepath.Join(c.StateDir, passwordFile)); errors.Is(err, os.ErrNotExist) {
		c.say("This appliance has no console password yet. Choose one (at least 12 characters).")
		c.say("It opens this menu only; there is no shell and no login over the network.")
		for {
			first, err := c.askSecret("New console password: ")
			if err != nil {
				return err
			}
			second, err := c.askSecret("Again: ")
			if err != nil {
				return err
			}
			if first != second {
				c.say("The two do not match.")
				continue
			}
			if err := SetPassword(c.StateDir, first); err != nil {
				c.say("%v", err)
				continue
			}
			return nil
		}
	}
	sleep := c.Sleep
	if sleep == nil {
		sleep = time.Sleep
	}
	for {
		failures := ReadFailures(c.StateDir)
		if wait := Backoff(failures.Count); wait > 0 {
			c.say("Wait %s after %d failed tries.", wait, failures.Count)
			sleep(wait)
		}
		password, err := c.askSecret("Console password: ")
		if err != nil {
			return err
		}
		ok, err := checkPassword(c.StateDir, password)
		if err != nil {
			return err
		}
		if ok {
			writeFailures(c.StateDir, Failures{Total: failures.Total, Last: failures.Last})
			return nil
		}
		failures.Count++
		failures.Total++
		failures.Last = c.now().UTC()
		writeFailures(c.StateDir, failures)
		c.say("Wrong password.")
	}
}

// --- Menu -----------------------------------------------------------------------------------

type item struct {
	key   string
	label string
	run   func(ctx context.Context) error
}

// Run opens the console: the password, then the menu until "q" (back to the password).
func (c *Console) Run(ctx context.Context) error {
	if err := c.login(); err != nil {
		return err
	}
	items := []item{
		{"1", "Status", c.status},
		{"2", "Network", c.network},
		{"3", "Pair with Restow", c.pair},
		{"4", "Disks and data pool", c.disks},
		{"5", "Confirm the clock", c.clock},
		{"6", "Emergency access for restow-restore", c.emergency},
		{"7", "Mail of the node", c.mail},
		{"8", "Status page", c.statusPage},
		{"9", "Reset the node (erase everything)", c.reset},
		{"u", "Updates", c.updates},
	}
	for {
		c.say("")
		c.say("restow-store appliance")
		for _, it := range items {
			c.say("  %s  %s", it.key, it.label)
		}
		c.say("  q  Lock the console")
		choice, err := c.ask("> ")
		if err != nil {
			return err
		}
		if choice == "q" {
			c.say("Locked.")
			return nil
		}
		found := false
		for _, it := range items {
			if it.key == choice {
				found = true
				if err := it.run(ctx); err != nil {
					c.say("Failed: %v", err)
				}
			}
		}
		if !found {
			c.say("Choose a number from the list.")
		}
	}
}

func (c *Console) status(ctx context.Context) error {
	for _, line := range c.Deps.Summary(ctx) {
		c.say("%s", line)
	}
	return nil
}

func (c *Console) network(ctx context.Context) error {
	for _, line := range c.Deps.Network(ctx) {
		c.say("%s", line)
	}
	choice, err := c.ask("d = DHCP, s = static address, Enter = leave as is: ")
	if err != nil || choice == "" {
		return err
	}
	switch choice {
	case "d":
		return c.Deps.SetNetwork(ctx, Network{DHCP: true})
	case "s":
		address, _ := c.ask("Address with prefix (e.g. 192.168.10.5/24): ")
		gateway, _ := c.ask("Gateway: ")
		dns, _ := c.ask("DNS servers (comma separated): ")
		n := Network{Address: strings.TrimSpace(address), Gateway: strings.TrimSpace(gateway)}
		for _, s := range strings.Split(dns, ",") {
			if s = strings.TrimSpace(s); s != "" {
				n.DNS = append(n.DNS, s)
			}
		}
		return c.Deps.SetNetwork(ctx, n)
	}
	return nil
}

func (c *Console) pair(ctx context.Context) error {
	c.say("In Restow: Repositories > Add > Storage node. Enter the code it shows.")
	code, err := c.ask("Code: ")
	if err != nil || code == "" {
		return err
	}
	address, err := c.ask("Address Restow reaches this node at (https://host:8443): ")
	if err != nil {
		return err
	}
	fingerprint, err := c.Deps.Pair(ctx, code, address)
	if err != nil {
		return err
	}
	c.say("Paired. This node's fingerprint, to compare in Restow:")
	c.say("  %s", fingerprint)
	return nil
}

func (c *Console) showPlan(plan pool.Plan) {
	for i, step := range plan {
		c.say("  %d. %s", i+1, step.Why)
		c.say("     %s", step)
	}
}

func (c *Console) confirmErase(what string) (bool, error) {
	c.say("This erases %s. Type ERASE to go on.", what)
	answer, err := c.ask("> ")
	return answer == "ERASE", err
}

func (c *Console) disks(ctx context.Context) error {
	health := c.Deps.Pool(ctx)
	c.say("Data pool: %s", health.State)
	for _, d := range health.Devices {
		if d.Missing {
			c.say("  disk %d: MISSING", d.DevID)
		} else {
			c.say("  disk %d: %s, %d bytes, %d errors", d.DevID, d.Path, d.Size, d.Errors.Total())
		}
	}
	disks, err := c.Deps.Disks(ctx)
	if err != nil {
		return err
	}
	var free []pool.Disk
	for _, d := range disks {
		if d.InUse == "" {
			free = append(free, d)
		}
	}
	if len(free) == 0 {
		c.say("No free disk: a disk for the pool needs at least 8 GB and must not be in use.")
		if health.State == pool.StateMissing {
			return nil
		}
	} else {
		c.say("Free disks:")
	}
	for i, d := range free {
		c.say("  %d) %s  %s  %d GB", i+1, d.Path, d.Identity(), d.Size/1e9)
	}
	pick := func(prompt string) ([]pool.Disk, error) {
		answer, err := c.ask(prompt)
		if err != nil {
			return nil, err
		}
		var chosen []pool.Disk
		for _, field := range strings.FieldsFunc(answer, func(r rune) bool { return r == ',' || r == ' ' }) {
			n, err := strconv.Atoi(field)
			if err != nil || n < 1 || n > len(free) {
				return nil, fmt.Errorf("%q is not a number from the list", field)
			}
			chosen = append(chosen, free[n-1])
		}
		return chosen, nil
	}
	var plan pool.Plan
	var what string
	switch {
	case health.State == pool.StateMissing:
		chosen, err := pick("Disks for the data pool (numbers, at least two): ")
		if err != nil || len(chosen) == 0 {
			return err
		}
		if plan, err = pool.Default.PlanCreate(chosen); err != nil {
			return err
		}
		names := []string{}
		for _, d := range chosen {
			names = append(names, d.Path+" ("+d.Identity()+")")
		}
		what = "every disk named: " + strings.Join(names, ", ")
	case health.MissingDevID() != 0:
		chosen, err := pick(fmt.Sprintf("Disk %d is missing. New disk for it (number): ", health.MissingDevID()))
		if err != nil || len(chosen) != 1 {
			return err
		}
		if plan, err = pool.Default.PlanReplace(health.MissingDevID(), chosen[0], len(health.Devices)); err != nil {
			return err
		}
		what = chosen[0].Path + " (" + chosen[0].Identity() + ")"
	default:
		chosen, err := pick("Add a disk to the pool (number, Enter = none): ")
		if err != nil || len(chosen) != 1 {
			return err
		}
		if plan, err = pool.Default.PlanAdd(len(health.Devices), chosen[0]); err != nil {
			return err
		}
		what = chosen[0].Path + " (" + chosen[0].Identity() + ")"
	}
	c.showPlan(plan)
	ok, err := c.confirmErase(what)
	if err != nil || !ok {
		c.say("Nothing changed.")
		return err
	}
	if err := c.Deps.RunPlan(ctx, plan); err != nil {
		return err
	}
	c.say("Done.")
	return nil
}

var windowRe = regexp.MustCompile(`^([01]\d|2[0-3]):[0-5]\d$`)

// updates: the node fetches its updates itself and restarts into one in its window (default
// 03:30); here the owner sees the state, changes the window, looks now or restarts now.
func (c *Console) updates(ctx context.Context) error {
	for _, line := range c.Deps.UpdateStatus() {
		c.say("%s", line)
	}
	window := c.Deps.UpdateWindow()
	if window == "off" {
		c.say("Restart into an update: only from here.")
	} else {
		c.say("Restart into an update: daily at %s.", window)
	}
	staged := c.Deps.StagedUpdate()
	if source := c.Deps.UpdateSource(); source != "" {
		c.say("Updates come from the mirror %s.", source)
	}
	prompt := "c = look for an update now, w = restart time, s = update source, Enter = back"
	if staged != "" {
		prompt = "r = restart into " + staged + " now, " + prompt
	}
	choice, err := c.ask(prompt + ": ")
	if err != nil || choice == "" {
		return err
	}
	switch choice {
	case "c":
		c.say("Looking for an update; a new version takes a few minutes to download.")
		if err := c.Deps.CheckUpdate(ctx); err != nil {
			return err
		}
		for _, line := range c.Deps.UpdateStatus() {
			c.say("%s", line)
		}
	case "w":
		answer, err := c.ask("Restart time HH:MM, or off (restart only from here): ")
		if err != nil {
			return err
		}
		answer = strings.TrimSpace(answer)
		if answer != "off" && !windowRe.MatchString(answer) {
			c.say("Give a time like 03:30, or off.")
			return nil
		}
		if err := c.Deps.SetUpdateWindow(answer); err != nil {
			return err
		}
		c.say("Saved.")
	case "s":
		c.say("Nodes without internet can take updates from a mirror of the release page. Every")
		c.say("update is checked against the release key all the same.")
		answer, err := c.ask("Mirror address (https://...), or - for the project's release page: ")
		if err != nil || answer == "" {
			return err
		}
		if answer == "-" {
			answer = ""
		}
		if err := c.Deps.SetUpdateSource(strings.TrimSpace(answer)); err != nil {
			return err
		}
		c.say("Saved.")
	case "r":
		if staged == "" {
			c.say("No update is waiting.")
			return nil
		}
		answer, err := c.ask("Backups to this node pause during the restart. Type RESTART: ")
		if err != nil || answer != "RESTART" {
			c.say("Nothing changed.")
			return err
		}
		return c.Deps.Restart(ctx)
	default:
		c.say("Nothing changed.")
	}
	return nil
}

func (c *Console) clock(context.Context) error {
	pending := c.Deps.ClockPending()
	if pending <= 0 {
		c.say("The node's time and the system clock agree. Nothing to confirm.")
		return nil
	}
	c.say("The system clock is %s ahead of the node's own time.", pending.Round(time.Minute))
	c.say("Locks end by the node's time: confirm only when the system clock is right.")
	answer, err := c.ask("Type CONFIRM to take the system clock: ")
	if err != nil || answer != "CONFIRM" {
		c.say("Nothing changed.")
		return err
	}
	return c.Deps.ConfirmClock()
}

func (c *Console) emergency(context.Context) error {
	c.say("An emergency access lets restow-restore read every backup on this node, with the master")
	c.say("key, when the Restow server is lost. It may read, nothing else.")
	choice, err := c.ask("Type NEW for a new emergency access, REVOKE to withdraw all of them, or press Enter: ")
	switch {
	case err != nil:
		return err
	case choice == "REVOKE":
		n, err := c.Deps.RevokeEmergency()
		if err != nil {
			return err
		}
		c.say("%d emergency access(es) withdrawn. Make a new one and keep it with the master key.", n)
		return nil
	case choice != "NEW":
		return nil
	}
	code, err := c.Deps.EmergencyCode()
	if err != nil {
		return err
	}
	c.say("")
	c.say("Emergency access code (write it down, keep it offline with the master key; shown only now):")
	c.say("")
	groups := strings.Split(code, "-")
	half := (len(groups) + 1) / 2
	c.say("    %s", strings.Join(groups[:half], "-"))
	c.say("    %s", strings.Join(groups[half:], "-"))
	c.say("")
	c.say("restow-restore asks for it with: --storage node:https://<this node>:8443")
	c.say("")
	answer, err := c.ask("Also write an access file onto a USB stick? Insert it and type USB, or press Enter: ")
	if err != nil || answer != "USB" {
		return err
	}
	address, err := c.ask("Address restow-restore reaches this node at (https://host:8443): ")
	if err != nil || address == "" {
		return err
	}
	access, err := c.Deps.EmergencyAccess(address)
	if err != nil {
		return err
	}
	name := "restow-node-access-" + c.now().UTC().Format("20060102-150405") + ".json"
	where, err := c.Deps.WriteToStick(name, access)
	if err != nil {
		c.say("Not written: %v", err)
		c.say("The code above is enough; the access file is only a second way.")
		return nil
	}
	c.say("Written to %s. Remove the stick and keep it offline, with the master key.", where)
	return nil
}

func (c *Console) mail(ctx context.Context) error {
	host, err := c.ask("SMTP server (Enter = keep): ")
	if err != nil {
		return err
	}
	if host != "" {
		m := MailSetting{Host: host}
		port, _ := c.ask("Port (587): ")
		m.Port, _ = strconv.Atoi(port)
		m.TLS, _ = c.ask("TLS: starttls, tls or none (starttls): ")
		m.User, _ = c.ask("User (Enter = none): ")
		if m.User != "" {
			m.Password, _ = c.askSecret("Password: ")
		}
		m.From, _ = c.ask("Sender address: ")
		to, _ := c.ask("Recipients (comma separated; one outside this site is best): ")
		for _, addr := range strings.Split(to, ",") {
			if addr = strings.TrimSpace(addr); addr != "" {
				m.To = append(m.To, addr)
			}
		}
		if err := c.Deps.SetMail(m); err != nil {
			return err
		}
	}
	answer, err := c.ask("Send a test mail now? (y/n): ")
	if err != nil || answer != "y" {
		return err
	}
	if err := c.Deps.TestMail(ctx); err != nil {
		return err
	}
	c.say("Test mail sent.")
	return nil
}

func (c *Console) statusPage(context.Context) error {
	listen, err := c.ask("Status page port (e.g. 8444; off = turn it off): ")
	if err != nil || listen == "" {
		return err
	}
	if listen == "off" {
		return c.Deps.SetStatusPage("", "")
	}
	password, err := c.askSecret("Its read password (at least 12 characters, not the console's): ")
	if err != nil {
		return err
	}
	return c.Deps.SetStatusPage(":"+strings.TrimPrefix(listen, ":"), password)
}

const resetFile = "reset-requested"

// ResetRequested is when a reset was requested; zero when none is.
func ResetRequested(stateDir string) time.Time {
	raw, err := os.ReadFile(filepath.Join(stateDir, resetFile))
	if err != nil {
		return time.Time{}
	}
	t, _ := time.Parse(time.RFC3339, strings.TrimSpace(string(raw)))
	return t
}

func (c *Console) reset(ctx context.Context) error {
	requested := ResetRequested(c.StateDir)
	now := c.now()
	if requested.IsZero() {
		c.say("A reset erases every backup on this node, once its locks allow nothing else: it")
		c.say("waits %d days, and Restow alarms daily meanwhile. It can be cancelled here.", int(ResetWait.Hours()/24))
		answer, err := c.ask("Type RESET to request it: ")
		if err != nil || answer != "RESET" {
			c.say("Nothing changed.")
			return err
		}
		return os.WriteFile(filepath.Join(c.StateDir, resetFile), []byte(now.UTC().Format(time.RFC3339)+"\n"), 0o600)
	}
	due := requested.Add(ResetWait)
	if now.Before(due) {
		c.say("A reset was requested on %s; it can be done from %s.", requested.Format(time.RFC3339), due.Format(time.RFC3339))
		answer, err := c.ask("c = cancel it, Enter = leave it: ")
		if err != nil || answer != "c" {
			return err
		}
		c.say("The reset is cancelled.")
		return os.Remove(filepath.Join(c.StateDir, resetFile))
	}
	ok, err := c.confirmErase("every backup on this node, and its pairing")
	if err != nil || !ok {
		c.say("Nothing changed.")
		return err
	}
	if err := c.Deps.Reset(ctx); err != nil {
		return err
	}
	_ = os.Remove(filepath.Join(c.StateDir, resetFile))
	c.say("The node is reset.")
	return nil
}
