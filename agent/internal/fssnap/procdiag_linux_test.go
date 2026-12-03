//go:build linux

package fssnap

import (
	"bytes"
	"fmt"
	"os"
	"strconv"
	"strings"
	"testing"
)

// pfExiting is PF_EXITING of the kernel's task flags (/proc/<pid>/stat, field 9):
// the process got its signal and is being torn down.
const pfExiting = 0x4

// procDiagnosis says why a process has not gone yet: its state (D is an
// uninterruptible sleep, often in a file system), its parent, whether the
// kernel is already tearing it down, where it sleeps, its kernel stack (root
// only), its children and its command line. A test that waits for a process
// prints this when the wait runs out.
func procDiagnosis(pid int) string {
	dir := fmt.Sprintf("/proc/%d", pid)
	read := func(name string) string {
		b, err := os.ReadFile(dir + "/" + name)
		if err != nil {
			return "(" + err.Error() + ")"
		}
		return strings.TrimSpace(string(bytes.ReplaceAll(b, []byte{0}, []byte{' '})))
	}
	var b strings.Builder
	fmt.Fprintf(&b, "pid %d: ", pid)
	stat, err := os.ReadFile(dir + "/stat")
	if err != nil {
		fmt.Fprintf(&b, "no stat (%v)", err)
		return b.String()
	}
	// The command name may hold spaces and parentheses; the fields follow its last ')'.
	if i := bytes.LastIndexByte(stat, ')'); i >= 0 {
		f := strings.Fields(string(stat[i+1:]))
		if len(f) > 6 {
			flags, _ := strconv.ParseUint(f[6], 10, 64)
			fmt.Fprintf(&b, "state %s, ppid %s, exiting %v", f[0], f[1], flags&pfExiting != 0)
		}
	}
	fmt.Fprintf(&b, "; wchan %s; children %s; cmdline %s\nkernel stack:\n%s",
		read("wchan"), read(fmt.Sprintf("task/%d/children", pid)), read("cmdline"), read("stack"))
	return b.String()
}

func TestProcDiagnosis(t *testing.T) {
	got := procDiagnosis(os.Getpid())
	for _, want := range []string{
		fmt.Sprintf("pid %d: state ", os.Getpid()),
		fmt.Sprintf(", ppid %d, exiting false; wchan ", os.Getppid()),
		"; cmdline " + os.Args[0],
		"\nkernel stack:\n",
	} {
		if !strings.Contains(got, want) {
			t.Fatalf("diagnosis lacks %q:\n%s", want, got)
		}
	}
	if got := procDiagnosis(1 << 30); !strings.Contains(got, "no stat") {
		t.Fatalf("a process that does not exist: %s", got)
	}
}
