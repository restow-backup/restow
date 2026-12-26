package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
)

// stickMount is where the console mounts a USB stick to write an emergency access file onto it.
const stickMount = "/run/restow-node-stick"

// stickArgs lists block devices as a tree with what tells a removable stick apart.
var stickArgs = []string{"--json", "--paths", "--output", "PATH,TYPE,RM,HOTPLUG,TRAN,FSTYPE,MOUNTPOINT"}

// lsblkFlag reads lsblk's RM and HOTPLUG, which are booleans in newer versions and "0"/"1" in older.
type lsblkFlag bool

func (f *lsblkFlag) UnmarshalJSON(raw []byte) error {
	switch strings.Trim(string(raw), `"`) {
	case "true", "1":
		*f = true
	default:
		*f = false
	}
	return nil
}

type stickDevice struct {
	Path       string        `json:"path"`
	Type       string        `json:"type"`
	RM         lsblkFlag     `json:"rm"`
	Hotplug    lsblkFlag     `json:"hotplug"`
	Tran       string        `json:"tran"`
	FSType     string        `json:"fstype"`
	Mountpoint string        `json:"mountpoint"`
	Children   []stickDevice `json:"children"`
}

// pickStick finds the one FAT file system on a removable USB disk: the system disk and the data
// disks are never removable, and nothing mounted is taken.
func pickStick(lsblkJSON []byte) (string, error) {
	var tree struct {
		Devices []stickDevice `json:"blockdevices"`
	}
	if err := json.Unmarshal(lsblkJSON, &tree); err != nil {
		return "", fmt.Errorf("lsblk: %w", err)
	}
	var found []string
	for _, disk := range tree.Devices {
		if disk.Type != "disk" || !(disk.Tran == "usb" || bool(disk.RM) || bool(disk.Hotplug)) {
			continue
		}
		for _, d := range append([]stickDevice{disk}, disk.Children...) {
			if d.FSType == "vfat" && d.Mountpoint == "" {
				found = append(found, d.Path)
			}
		}
	}
	switch len(found) {
	case 0:
		return "", errors.New("no USB stick with a FAT file system (insert one, formatted FAT32, and try again)")
	case 1:
		return found[0], nil
	default:
		return "", fmt.Errorf("several USB sticks (%s); leave only one in", strings.Join(found, ", "))
	}
}

// WriteToStick writes a file onto the one USB stick, flushes it and unmounts the stick.
func (d *deps) WriteToStick(name string, data []byte) (string, error) {
	ctx := context.Background()
	out, err := d.runner.Run(ctx, "lsblk", stickArgs...)
	if err != nil {
		return "", fmt.Errorf("lsblk: %w", err)
	}
	dev, err := pickStick(out)
	if err != nil {
		return "", err
	}
	if err := os.MkdirAll(stickMount, 0o700); err != nil {
		return "", err
	}
	if _, err := d.runner.Run(ctx, "mount", "-t", "vfat",
		"-o", "nodev,nosuid,noexec,umask=0077,codepage=437,iocharset=ascii,flush", dev, stickMount); err != nil {
		return "", fmt.Errorf("mount %s: %w", dev, err)
	}
	written := func() error {
		file, err := os.OpenFile(filepath.Join(stickMount, name), os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
		if err != nil {
			return err
		}
		if _, err := file.Write(data); err != nil {
			_ = file.Close()
			return err
		}
		if err := file.Sync(); err != nil {
			_ = file.Close()
			return err
		}
		return file.Close()
	}()
	if _, err := d.runner.Run(ctx, "umount", stickMount); err != nil && written == nil {
		return "", fmt.Errorf("unmount %s: %w", dev, err)
	}
	if written != nil {
		return "", fmt.Errorf("write onto %s: %w", dev, written)
	}
	return dev + ": " + name, nil
}
