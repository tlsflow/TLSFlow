//go:build !windows

package main

import "errors"

func readWindowsRootStoreDERCertificates() ([][]byte, error) {
	return nil, errors.New("windows certificate store is only available on Windows")
}
