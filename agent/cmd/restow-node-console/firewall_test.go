package main

import (
	"net"
	"os"
	"os/exec"
	"strings"
	"testing"
)

func TestTheFirewall(t *testing.T) {
	closed := FirewallRules(FirewallSettings{})
	for _, want := range []string{"policy drop;", "tcp dport 8443 accept", "tcp dport { 25, 443, 465, 587 } accept"} {
		if !strings.Contains(closed, want) {
			t.Fatalf("missing %q in\n%s", want, closed)
		}
	}
	if strings.Contains(closed, "icmp,") || strings.Contains(closed, "ipv6-icmp") {
		t.Fatal("a protocol by name: the node has no /etc/protocols")
	}
	if strings.Contains(closed, "8444") {
		t.Fatal("the status page is open while off")
	}
	_, v4, _ := net.ParseCIDR("192.168.10.0/24")
	_, v6, _ := net.ParseCIDR("fd00::/64")
	open := FirewallRules(FirewallSettings{StatusPort: 8444, StatusAllow: []*net.IPNet{v4, v6}, MailPort: 2525})
	for _, want := range []string{"ip saddr { 192.168.10.0/24 } tcp dport 8444 accept", "ip6 saddr { fd00::/64 } tcp dport 8444 accept", "tcp dport { 25, 443, 465, 587, 2525 } accept"} {
		if !strings.Contains(open, want) {
			t.Fatalf("missing %q in\n%s", want, open)
		}
	}
	if strings.Contains(open, "\t\ttcp dport 8444 accept") {
		t.Fatal("the status page is open to every network")
	}
	// nft checks the syntax where it is installed; the CI runs this as root with
	// RESTOW_REQUIRE_NFT=1, where a missing or refused nft fails instead of skipping.
	required := os.Getenv("RESTOW_REQUIRE_NFT") == "1"
	nft, err := exec.LookPath("nft")
	if err != nil && required {
		t.Fatal("nft is not installed")
	}
	if err == nil {
		for _, rules := range []string{closed, open} {
			cmd := exec.Command(nft, "-c", "-f", "-")
			cmd.Stdin = strings.NewReader(rules)
			if out, err := cmd.CombinedOutput(); err != nil {
				if !required && strings.Contains(string(out), "Operation not permitted") {
					t.Skip("nft -c needs CAP_NET_ADMIN here")
				}
				t.Fatalf("nft: %v: %s\n%s", err, out, rules)
			}
		}
	}
}

func TestTheStatusPort(t *testing.T) {
	if p, err := statusPort(":8444"); err != nil || p != 8444 {
		t.Fatal(p, err)
	}
	for _, bad := range []string{"8444", ":8443", ":0", ":x", "host:70000"} {
		if _, err := statusPort(bad); err == nil {
			t.Fatalf("accepted %q", bad)
		}
	}
}
