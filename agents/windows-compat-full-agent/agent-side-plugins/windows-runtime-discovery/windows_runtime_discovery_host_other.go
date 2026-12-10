//go:build !windows

package main

import "errors"

func (h windowsRuntimeDiscoveryHost) collectRuntimeFacts() (windowsRuntimeFactSnapshot, error) {
	return windowsRuntimeFactSnapshot{}, errors.New("native Windows runtime discovery is only available on Windows")
}

func (h windowsRuntimeDiscoveryHost) inspectWindowsServiceRegistryArgs(_ string) ([]string, error) {
	return nil, errors.New("Windows registry inspection is only available on Windows")
}

func (h windowsRuntimeDiscoveryHost) inspectIISRuntime() (windowsIISRuntimeDetail, error) {
	return windowsIISRuntimeDetail{}, errors.New("IIS runtime inspection is only available on Windows")
}
