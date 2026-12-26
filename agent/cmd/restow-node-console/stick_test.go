package main

import (
	"strings"
	"testing"
)

// claim: NODE-019
func TestTheStickIsTheOneRemovableFATFileSystem(t *testing.T) {
	system := `{"path":"/dev/vda","type":"disk","rm":false,"hotplug":false,"tran":null,"fstype":null,"mountpoint":null,
	  "children":[{"path":"/dev/vda1","type":"part","rm":false,"hotplug":false,"tran":null,"fstype":"vfat","mountpoint":null}]}`
	data := `{"path":"/dev/vdb","type":"disk","rm":false,"hotplug":false,"tran":null,"fstype":"btrfs","mountpoint":"/srv/restow/data"}`
	stick := func(path, rm, fstype, mount string) string {
		return `{"path":"` + path + `","type":"disk","rm":` + rm + `,"hotplug":"1","tran":"usb","fstype":null,"mountpoint":null,
		  "children":[{"path":"` + path + `1","type":"part","rm":` + rm + `,"hotplug":"1","tran":null,"fstype":"` + fstype + `","mountpoint":` + mount + `}]}`
	}
	tree := func(devs ...string) []byte {
		return []byte(`{"blockdevices":[` + strings.Join(devs, ",") + `]}`)
	}
	// The ESP on the system disk is FAT too, but not removable.
	if _, err := pickStick(tree(system, data)); err == nil || !strings.Contains(err.Error(), "no USB stick") {
		t.Fatalf("without a stick: %v", err)
	}
	if dev, err := pickStick(tree(system, data, stick("/dev/sda", "true", "vfat", "null"))); err != nil || dev != "/dev/sda1" {
		t.Fatalf("stick: %q %v", dev, err)
	}
	if _, err := pickStick(tree(system, stick("/dev/sda", "true", "ext4", "null"))); err == nil {
		t.Fatal("a stick without FAT was taken")
	}
	if _, err := pickStick(tree(system, stick("/dev/sda", "true", "vfat", `"/media/x"`))); err == nil {
		t.Fatal("a mounted stick was taken")
	}
	if _, err := pickStick(tree(stick("/dev/sda", "true", "vfat", "null"), stick("/dev/sdb", "false", "vfat", "null"))); err == nil ||
		!strings.Contains(err.Error(), "several") {
		t.Fatalf("two sticks: %v", err)
	}
}
