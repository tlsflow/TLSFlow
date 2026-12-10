//go:build windows

package main

import (
	"encoding/binary"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"strconv"
	"strings"
	"syscall"
	"time"
	"unicode/utf16"
	"unsafe"
)

const (
	scManagerAllAccess            = 0xF003F
	serviceAllAccess              = 0xF01FF
	installServiceWin32OwnProcess = 0x00000010
	serviceAutoStart              = 0x00000002
	serviceErrorNormal            = 0x00000001
	regMultiSZ                    = 7
)

var (
	modAdvapi32Install     = syscall.NewLazyDLL("advapi32.dll")
	procOpenSCManagerInst  = modAdvapi32Install.NewProc("OpenSCManagerW")
	procCreateServiceInst  = modAdvapi32Install.NewProc("CreateServiceW")
	procCloseSvcHandleInst = modAdvapi32Install.NewProc("CloseServiceHandle")
	procRegSetValueExW     = modAdvapi32Install.NewProc("RegSetValueExW")
)

func ensureWindowsAdminPrivileges() error {
	f, err := os.Open(`\\.\PHYSICALDRIVE0`)
	if err == nil {
		_ = f.Close()
		return nil
	}
	// Fallback check: try opening Service Control Manager with administrative rights.
	scm, _, _ := procOpenSCManagerInst.Call(0, 0, scManagerAllAccess)
	if scm != 0 {
		procCloseSvcHandleInst.Call(scm)
		return nil
	}
	return errors.New("administrator privileges are required to install or uninstall the service")
}

func stopAndDeleteWindowsServiceIfPresent(serviceName string) error {
	queryCmd := exec.Command(windowsSystemControlPath, "query", serviceName)
	if err := queryCmd.Run(); err != nil {
		return nil
	}
	_ = exec.Command(windowsSystemControlPath, "stop", serviceName).Run()
	deadline := time.Now().Add(15 * time.Second)
	for time.Now().Before(deadline) {
		out, err := exec.Command(windowsSystemControlPath, "query", serviceName).CombinedOutput()
		if err != nil || strings.Contains(strings.ToUpper(string(out)), "STOPPED") {
			break
		}
		time.Sleep(500 * time.Millisecond)
	}
	delOut, err := exec.Command(windowsSystemControlPath, "delete", serviceName).CombinedOutput()
	if err != nil {
		text := strings.TrimSpace(string(delOut))
		if !strings.Contains(text, "1060") {
			return fmt.Errorf("sc.exe delete %s failed: %w: %s", serviceName, err, text)
		}
	}
	// Wait briefly until SCM fully clears the deleted service entry.
	deleteDeadline := time.Now().Add(10 * time.Second)
	for time.Now().Before(deleteDeadline) {
		if err := exec.Command(windowsSystemControlPath, "query", serviceName).Run(); err != nil {
			break
		}
		time.Sleep(500 * time.Millisecond)
	}
	return nil
}

func applyCompatPolicyDirectoryACL(policyDir string) error {
	cmd := exec.Command(
		windowsSystem32Directory+`\icacls.exe`,
		policyDir,
		"/inheritance:r",
		"/grant:r",
		"*S-1-5-18:(OI)(CI)(F)",
		"*S-1-5-32-544:(OI)(CI)(F)",
	)
	if output, err := cmd.CombinedOutput(); err != nil {
		return fmt.Errorf("icacls policy directory ACL failed: %w: %s", err, strings.TrimSpace(string(output)))
	}
	return nil
}

func configureCompatFirewallRule(agentTarget string, port int) error {
	netsh := windowsSystem32Directory + `\netsh.exe`
	_ = exec.Command(netsh, "advfirewall", "firewall", "delete", "rule", "name="+compatFirewallRuleName).Run()
	cmd := exec.Command(
		netsh,
		"advfirewall", "firewall", "add", "rule",
		"name="+compatFirewallRuleName,
		"dir=in",
		"action=allow",
		"protocol=TCP",
		"localport="+strconv.Itoa(port),
		"program="+agentTarget,
		"profile=any",
	)
	if output, err := cmd.CombinedOutput(); err != nil {
		return fmt.Errorf("firewall rule creation failed (TCP %d): %w: %s", port, err, strings.TrimSpace(string(output)))
	}
	return nil
}

func removeCompatFirewallRule() {
	netsh := windowsSystem32Directory + `\netsh.exe`
	_ = exec.Command(netsh, "advfirewall", "firewall", "delete", "rule", "name="+compatFirewallRuleName).Run()
}

func registerCompatWindowsService(serviceName string, displayName string, binaryPathCommand string, gatewayProxyURL string) error {
	scm, _, callErr := procOpenSCManagerInst.Call(0, 0, scManagerAllAccess)
	if scm == 0 {
		return fmt.Errorf("OpenSCManagerW failed: %w", callErr)
	}
	defer procCloseSvcHandleInst.Call(scm)

	namePtr, err := syscall.UTF16PtrFromString(serviceName)
	if err != nil {
		return err
	}
	displayPtr, err := syscall.UTF16PtrFromString(displayName)
	if err != nil {
		return err
	}
	binPathPtr, err := syscall.UTF16PtrFromString(binaryPathCommand)
	if err != nil {
		return err
	}

	svc, _, createErr := procCreateServiceInst.Call(
		scm,
		uintptr(unsafe.Pointer(namePtr)),
		uintptr(unsafe.Pointer(displayPtr)),
		serviceAllAccess,
		installServiceWin32OwnProcess,
		serviceAutoStart,
		serviceErrorNormal,
		uintptr(unsafe.Pointer(binPathPtr)),
		0, 0, 0, 0, 0,
	)
	if svc == 0 {
		return fmt.Errorf("CreateServiceW %s failed: %w", serviceName, createErr)
	}
	procCloseSvcHandleInst.Call(svc)

	_ = exec.Command(windowsSystemControlPath, "description", serviceName, "GCAC Windows Compatibility Agent Go 1.20").Run()
	_ = exec.Command(windowsSystemControlPath, "failure", serviceName, "reset=", "86400", "actions=", "restart/5000/restart/15000/restart/30000").Run()
	_ = exec.Command(windowsSystemControlPath, "failureflag", serviceName, "1").Run()

	if strings.TrimSpace(gatewayProxyURL) != "" {
		if err := setCompatServiceEnvironment(serviceName, []string{
			"HTTP_PROXY=" + strings.TrimSpace(gatewayProxyURL),
			"HTTPS_PROXY=" + strings.TrimSpace(gatewayProxyURL),
			"NO_PROXY=",
		}); err != nil {
			return fmt.Errorf("set service proxy environment failed: %w", err)
		}
	}
	return nil
}

func setCompatServiceEnvironment(serviceName string, entries []string) error {
	subkeyPtr, err := syscall.UTF16PtrFromString(`SYSTEM\CurrentControlSet\Services\` + serviceName)
	if err != nil {
		return err
	}
	var handle syscall.Handle
	if err := syscall.RegOpenKeyEx(syscall.HKEY_LOCAL_MACHINE, subkeyPtr, 0, syscall.KEY_SET_VALUE, &handle); err != nil {
		return err
	}
	defer syscall.RegCloseKey(handle)

	var u16 []uint16
	for _, entry := range entries {
		u16 = append(u16, utf16.Encode([]rune(entry))...)
		u16 = append(u16, 0)
	}
	u16 = append(u16, 0)
	raw := make([]byte, len(u16)*2)
	for i, ch := range u16 {
		binary.LittleEndian.PutUint16(raw[i*2:i*2+2], ch)
	}

	valNamePtr, err := syscall.UTF16PtrFromString("Environment")
	if err != nil {
		return err
	}
	ret, _, _ := procRegSetValueExW.Call(
		uintptr(handle),
		uintptr(unsafe.Pointer(valNamePtr)),
		0,
		regMultiSZ,
		uintptr(unsafe.Pointer(&raw[0])),
		uintptr(len(raw)),
	)
	if ret != 0 {
		return syscall.Errno(ret)
	}
	return nil
}

func startCompatWindowsService(serviceName string) error {
	output, err := exec.Command(windowsSystemControlPath, "start", serviceName).CombinedOutput()
	if err != nil {
		return fmt.Errorf("sc.exe start %s failed: %w: %s", serviceName, err, strings.TrimSpace(string(output)))
	}
	return nil
}
