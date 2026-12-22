package main

import (
	"bufio"
	"bytes"
	"fmt"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"sort"
	"strconv"
	"strings"

	"github.com/restow-backup/restow/agent/internal/store"
)

// StorePort is the port of the node's interface on the appliance (its unit starts the service
// with --listen :8443).
const StorePort = 8443

// FirewallSettings are what the rules depend on.
type FirewallSettings struct {
	StatusPort  int          // 0: the status page is off
	StatusAllow []*net.IPNet // empty: every network
	MailPort    int          // 0: no mail
}

// FirewallRules are the appliance's nftables rules (docs/STORAGE-NODE.md 8): in, only the
// interface and the status page; out, only DNS, NTP, DHCP, updates over HTTPS and mail. The
// first two lines replace an earlier version of the table in one step. Protocols are numbers
// (1 ICMP, 58 ICMPv6): the node has no /etc/protocols to look names up in.
func FirewallRules(s FirewallSettings) string {
	var b strings.Builder
	b.WriteString("table inet restow_node\ndelete table inet restow_node\n\n")
	b.WriteString("table inet restow_node {\n")
	b.WriteString("\tchain input {\n\t\ttype filter hook input priority filter; policy drop;\n")
	b.WriteString("\t\tiif \"lo\" accept\n\t\tct state established,related accept\n\t\tct state invalid drop\n")
	b.WriteString("\t\tmeta l4proto 1 icmp type { echo-request, destination-unreachable, time-exceeded } limit rate 10/second accept\n")
	b.WriteString("\t\tmeta l4proto 58 icmpv6 type { echo-request, destination-unreachable, packet-too-big, time-exceeded, nd-router-advert, nd-neighbor-solicit, nd-neighbor-advert } accept\n")
	b.WriteString("\t\tudp sport 67 udp dport 68 accept\n\t\tudp sport 547 udp dport 546 accept\n")
	fmt.Fprintf(&b, "\t\ttcp dport %d accept\n", StorePort)
	if s.StatusPort > 0 {
		var v4, v6 []string
		for _, p := range s.StatusAllow {
			if p.IP.To4() != nil {
				v4 = append(v4, p.String())
			} else {
				v6 = append(v6, p.String())
			}
		}
		if len(v4)+len(v6) == 0 {
			fmt.Fprintf(&b, "\t\ttcp dport %d accept\n", s.StatusPort)
		}
		if len(v4) > 0 {
			fmt.Fprintf(&b, "\t\tip saddr { %s } tcp dport %d accept\n", strings.Join(v4, ", "), s.StatusPort)
		}
		if len(v6) > 0 {
			fmt.Fprintf(&b, "\t\tip6 saddr { %s } tcp dport %d accept\n", strings.Join(v6, ", "), s.StatusPort)
		}
	}
	b.WriteString("\t}\n\n")
	b.WriteString("\tchain forward {\n\t\ttype filter hook forward priority filter; policy drop;\n\t}\n\n")
	b.WriteString("\tchain output {\n\t\ttype filter hook output priority filter; policy drop;\n")
	b.WriteString("\t\toif \"lo\" accept\n\t\tct state established,related accept\n")
	b.WriteString("\t\tmeta l4proto { 1, 58 } accept\n")
	b.WriteString("\t\tudp dport { 53, 67, 123, 547 } accept\n\t\ttcp dport 53 accept\n")
	// Mail goes out on the usual ports even before the pool (and its mail setting) is mounted;
	// another port is added from the setting.
	ports := []int{25, 443, 465, 587}
	if s.MailPort > 0 && !slices.Contains(ports, s.MailPort) {
		ports = append(ports, s.MailPort)
	}
	sort.Ints(ports)
	parts := make([]string, len(ports))
	for i, p := range ports {
		parts[i] = strconv.Itoa(p)
	}
	fmt.Fprintf(&b, "\t\ttcp dport { %s } accept\n", strings.Join(parts, ", "))
	b.WriteString("\t}\n}\n")
	return b.String()
}

// statusPort is the port of a listen address such as ":8444" or "192.0.2.5:8444".
func statusPort(listen string) (int, error) {
	_, port, err := net.SplitHostPort(listen)
	if err != nil {
		return 0, fmt.Errorf("status page address %q: %w", listen, err)
	}
	n, err := strconv.Atoi(port)
	if err != nil || n < 1 || n > 65535 || n == StorePort {
		return 0, fmt.Errorf("status page address %q: the port must be 1 to 65535 and not %d", listen, StorePort)
	}
	return n, nil
}

// readEnvFile reads KEY=value lines (status.env).
func readEnvFile(path string) map[string]string {
	out := map[string]string{}
	raw, err := os.ReadFile(path)
	if err != nil {
		return out
	}
	scanner := bufio.NewScanner(bytes.NewReader(raw))
	for scanner.Scan() {
		if key, value, ok := strings.Cut(strings.TrimSpace(scanner.Text()), "="); ok && !strings.HasPrefix(key, "#") {
			out[key] = value
		}
	}
	return out
}

func (d *deps) firewallRules() (string, error) {
	var s FirewallSettings
	env := readEnvFile(filepath.Join(d.state, "status.env"))
	if listen := env["RESTOW_STORE_STATUS_LISTEN"]; listen != "" {
		port, err := statusPort(listen)
		if err != nil {
			return "", err
		}
		s.StatusPort = port
		if allow := env["RESTOW_STORE_STATUS_ALLOW"]; allow != "" {
			networks, err := store.ParseNetworks(allow)
			if err != nil {
				return "", err
			}
			s.StatusAllow = networks
		}
	}
	if config, ok, err := store.LoadMailConfig(d.root, func(string) string { return "" }); err == nil && ok {
		s.MailPort = config.Port
	}
	return FirewallRules(s), nil
}

// loadFirewall loads the rules with nft, which checks them as a whole before it changes
// anything.
func loadFirewall(rules string) error {
	cmd := exec.Command("nft", "-f", "-")
	cmd.Stdin = strings.NewReader(rules)
	if out, err := cmd.CombinedOutput(); err != nil {
		return fmt.Errorf("nft: %v: %s", err, strings.TrimSpace(string(out)))
	}
	return nil
}

func (d *deps) applyFirewall() error {
	rules, err := d.firewallRules()
	if err != nil {
		return err
	}
	return loadFirewall(rules)
}
