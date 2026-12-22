package main

import (
	"strings"
	"testing"

	"github.com/restow-backup/restow/agent/internal/appliance/console"
)

func TestTheNetworkFile(t *testing.T) {
	file, err := NetworkFile(console.Network{Address: "192.168.10.5/24", Gateway: "192.168.10.1", DNS: []string{"192.168.10.1", "9.9.9.9"}})
	if err != nil || !strings.Contains(file, "Address=192.168.10.5/24\nGateway=192.168.10.1\nDNS=192.168.10.1\nDNS=9.9.9.9\n") {
		t.Fatalf("%q %v", file, err)
	}
	if dhcp, _ := NetworkFile(console.Network{DHCP: true}); !strings.Contains(dhcp, "DHCP=yes") {
		t.Fatal(dhcp)
	}
	for _, bad := range []console.Network{{Address: "192.168.10.5"}, {Address: "10.0.0.1/8", Gateway: "x"}, {Address: "10.0.0.1/8", DNS: []string{"a\nb"}}} {
		if _, err := NetworkFile(bad); err == nil {
			t.Fatalf("accepted %+v", bad)
		}
	}
}
