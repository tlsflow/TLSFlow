//go:build windows

package main

import (
	"syscall"
	"unsafe"
)

const (
	certStoreProvSystem         = 10
	certSystemStoreLocalMachine = 2 << 16
	certStoreReadOnlyFlag       = 0x00008000
)

// readWindowsRootStoreDERCertificates enumerates DER certificates in LocalMachine\Root
// directly via Win32 crypt32.dll without invoking PowerShell or .NET.
func readWindowsRootStoreDERCertificates() ([][]byte, error) {
	storeName, err := syscall.UTF16PtrFromString("Root")
	if err != nil {
		return nil, err
	}
	store, err := syscall.CertOpenStore(
		certStoreProvSystem,
		0,
		0,
		certSystemStoreLocalMachine|certStoreReadOnlyFlag,
		uintptr(unsafe.Pointer(storeName)),
	)
	if err != nil {
		return nil, err
	}
	defer syscall.CertCloseStore(store, 0)

	var certs [][]byte
	var prev *syscall.CertContext
	for {
		curr, enumErr := syscall.CertEnumCertificatesInStore(store, prev)
		if enumErr != nil || curr == nil {
			break
		}
		prev = curr
		if curr.EncodedCert != nil && curr.Length > 0 {
			raw := unsafe.Slice(curr.EncodedCert, curr.Length)
			copied := make([]byte, len(raw))
			copy(copied, raw)
			certs = append(certs, copied)
		}
		if len(certs) >= 256 {
			_ = syscall.CertFreeCertificateContext(curr)
			break
		}
	}
	return certs, nil
}
