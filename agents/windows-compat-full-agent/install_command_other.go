//go:build !windows

package main

import "errors"

func ensureWindowsAdminPrivileges() error {
	return errors.New("Windows service install is only supported on Windows")
}

func stopAndDeleteWindowsServiceIfPresent(_ string) error {
	return errors.New("Windows service management is only supported on Windows")
}

func applyCompatPolicyDirectoryACL(_ string) error {
	return nil
}

func configureCompatFirewallRule(_ string, _ int) error {
	return nil
}

func removeCompatFirewallRule() {}

func registerCompatWindowsService(_ string, _ string, _ string, _ string) error {
	return errors.New("Windows service registration is only supported on Windows")
}

func startCompatWindowsService(_ string) error {
	return errors.New("Windows service start is only supported on Windows")
}
