package pool

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"

	"github.com/restow-backup/restow/agent/internal/cmdrun"
)

// SMART of each disk (docs/STORAGE-NODE.md 7 and 11): the overall verdict, age, temperature,
// reallocated and pending sectors, wear of SSD and NVMe, and the last short and long self-test.
// The node runs a short test weekly and a long one monthly; smartctl's own exit bits say "the
// disk reports a problem" as well, so its JSON is read even when the exit code is not zero.

// SelfTest is the newest self-test of one kind.
type SelfTest struct {
	Kind   string `json:"kind"` // "short" or "long"
	Passed bool   `json:"passed"`
	Status string `json:"status"`
	// LifetimeHours is the disk's power-on hours when it ran.
	LifetimeHours int64 `json:"lifetimeHours"`
}

// SMART is one disk's report.
type SMART struct {
	Device       string `json:"device"`
	Model        string `json:"model,omitempty"`
	Serial       string `json:"serial,omitempty"`
	Available    bool   `json:"available"`
	Passed       bool   `json:"passed"`
	PowerOnHours int64  `json:"powerOnHours"`
	Temperature  int64  `json:"temperature"`
	Reallocated  int64  `json:"reallocated"`
	Pending      int64  `json:"pending"`
	// PercentUsed is the wear of an SSD or NVMe (0–100+), -1 when the disk does not say.
	PercentUsed int64     `json:"percentUsed"`
	MediaErrors int64     `json:"mediaErrors"`
	Short       *SelfTest `json:"short,omitempty"`
	Long        *SelfTest `json:"long,omitempty"`
	// TestRunning is a self-test in progress (percent remaining).
	TestRunning int64 `json:"testRunning,omitempty"`
}

type smartDoc struct {
	Device struct {
		Name string `json:"name"`
	} `json:"device"`
	ModelName    string `json:"model_name"`
	SerialNumber string `json:"serial_number"`
	SmartSupport struct {
		Available bool `json:"available"`
		Enabled   bool `json:"enabled"`
	} `json:"smart_support"`
	SmartStatus *struct {
		Passed bool `json:"passed"`
	} `json:"smart_status"`
	PowerOnTime struct {
		Hours int64 `json:"hours"`
	} `json:"power_on_time"`
	Temperature struct {
		Current int64 `json:"current"`
	} `json:"temperature"`
	ATAAttributes struct {
		Table []struct {
			ID  int `json:"id"`
			Raw struct {
				Value int64 `json:"value"`
			} `json:"raw"`
		} `json:"table"`
	} `json:"ata_smart_attributes"`
	ATAData struct {
		SelfTest struct {
			Status struct {
				RemainingPercent int64 `json:"remaining_percent"`
			} `json:"status"`
		} `json:"self_test"`
	} `json:"ata_smart_data"`
	ATASelfTestLog struct {
		Standard struct {
			Table []struct {
				Type struct {
					String string `json:"string"`
				} `json:"type"`
				Status struct {
					String string `json:"string"`
					Passed bool   `json:"passed"`
				} `json:"status"`
				LifetimeHours int64 `json:"lifetime_hours"`
			} `json:"table"`
		} `json:"standard"`
	} `json:"ata_smart_self_test_log"`
	NVMeHealth *struct {
		PercentageUsed int64 `json:"percentage_used"`
		MediaErrors    int64 `json:"media_errors"`
	} `json:"nvme_smart_health_information_log"`
	NVMeSelfTestLog struct {
		CurrentOperation struct {
			Value int64 `json:"value"`
		} `json:"current_self_test_operation"`
		Table []struct {
			Code struct {
				Value int64 `json:"value"`
			} `json:"self_test_code"`
			Result struct {
				Value  int64  `json:"value"`
				String string `json:"string"`
			} `json:"self_test_result"`
			PowerOnHours int64 `json:"power_on_hours"`
		} `json:"table"`
	} `json:"nvme_self_test_log"`
}

// ParseSMART reads `smartctl --json -a <device>`.
func ParseSMART(out []byte) (SMART, error) {
	var doc smartDoc
	if err := json.Unmarshal(out, &doc); err != nil {
		return SMART{}, fmt.Errorf("smartctl: %w", err)
	}
	s := SMART{
		Device: doc.Device.Name, Model: strings.TrimSpace(doc.ModelName), Serial: strings.TrimSpace(doc.SerialNumber),
		Available:    doc.SmartStatus != nil,
		PowerOnHours: doc.PowerOnTime.Hours, Temperature: doc.Temperature.Current, PercentUsed: -1,
	}
	if doc.SmartStatus != nil {
		s.Passed = doc.SmartStatus.Passed
	}
	for _, attr := range doc.ATAAttributes.Table {
		switch attr.ID {
		case 5:
			s.Reallocated = attr.Raw.Value
		case 197:
			s.Pending = attr.Raw.Value
		case 177, 231, 233:
			// Wear levelling counts vary by vendor; only NVMe's percentage is trusted below.
		}
	}
	if doc.NVMeHealth != nil {
		s.PercentUsed = doc.NVMeHealth.PercentageUsed
		s.MediaErrors = doc.NVMeHealth.MediaErrors
	}
	for _, entry := range doc.ATASelfTestLog.Standard.Table {
		kind := ""
		switch {
		case strings.Contains(strings.ToLower(entry.Type.String), "short"):
			kind = "short"
		case strings.Contains(strings.ToLower(entry.Type.String), "extended"), strings.Contains(strings.ToLower(entry.Type.String), "long"):
			kind = "long"
		default:
			continue
		}
		test := &SelfTest{Kind: kind, Passed: entry.Status.Passed, Status: entry.Status.String, LifetimeHours: entry.LifetimeHours}
		// The log is newest first.
		if kind == "short" && s.Short == nil {
			s.Short = test
		}
		if kind == "long" && s.Long == nil {
			s.Long = test
		}
	}
	for _, entry := range doc.NVMeSelfTestLog.Table {
		kind := map[int64]string{1: "short", 2: "long"}[entry.Code.Value]
		if kind == "" {
			continue
		}
		test := &SelfTest{Kind: kind, Passed: entry.Result.Value == 0, Status: entry.Result.String, LifetimeHours: entry.PowerOnHours}
		if kind == "short" && s.Short == nil {
			s.Short = test
		}
		if kind == "long" && s.Long == nil {
			s.Long = test
		}
	}
	s.TestRunning = doc.ATAData.SelfTest.Status.RemainingPercent
	if doc.NVMeSelfTestLog.CurrentOperation.Value != 0 && s.TestRunning == 0 {
		s.TestRunning = 1
	}
	return s, nil
}

// ReadSMART asks smartctl about one disk. smartctl's exit code carries bits for "the disk reports
// a problem" (docs: bits 3 to 7); its JSON is read then too. Bits 0 and 1 (command line, device
// open) are failures.
func ReadSMART(ctx context.Context, r cmdrun.Runner, device string) (SMART, error) {
	out, err := r.Run(ctx, "smartctl", "--json", "-a", device)
	var exit *cmdrun.ExitError
	if err != nil && !(errors.As(err, &exit) && len(out) > 0 && exit.Code&0b11 == 0) {
		return SMART{}, err
	}
	return ParseSMART(out)
}

// PlanSelfTest starts a short or long self-test on one disk; the disk runs it in the background.
func PlanSelfTest(device, kind string) Plan {
	return Plan{{Name: "smartctl", Args: []string{"-t", kind, device}, Why: "start a " + kind + " self-test on " + device}}
}

// Problem is what a disk's report says is wrong; empty when nothing.
func (s SMART) Problem() string {
	switch {
	case !s.Available:
		return ""
	case !s.Passed:
		return "the disk's overall SMART verdict is failed"
	case s.Short != nil && !s.Short.Passed && !strings.Contains(strings.ToLower(s.Short.Status), "abort") && !strings.Contains(strings.ToLower(s.Short.Status), "interrupt"):
		return "its last short self-test failed: " + s.Short.Status
	case s.Long != nil && !s.Long.Passed && !strings.Contains(strings.ToLower(s.Long.Status), "abort") && !strings.Contains(strings.ToLower(s.Long.Status), "interrupt"):
		return "its last long self-test failed: " + s.Long.Status
	case s.Pending > 0:
		return fmt.Sprintf("%d sectors wait to be reallocated", s.Pending)
	case s.MediaErrors > 0:
		return fmt.Sprintf("%d media errors", s.MediaErrors)
	case s.PercentUsed >= 100:
		return "the disk is worn out (100 % used)"
	}
	return ""
}
