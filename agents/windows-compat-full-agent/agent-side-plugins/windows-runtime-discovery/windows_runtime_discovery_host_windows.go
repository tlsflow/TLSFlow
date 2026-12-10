//go:build windows

package main

import (
	"crypto/sha1"
	"crypto/sha256"
	"crypto/x509"
	"encoding/binary"
	"encoding/hex"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"time"
	"unsafe"
)

const (
	processQueryLimitedInformation = 0x1000
	processQueryInformation        = 0x0400
	processVMRead                  = 0x0010
	processBasicInformationClass   = 0
	pebProcessParametersOffset64   = 0x20
	processParamsCommandLineOff64  = 0x70
	maxWindowsCommandLineBytes     = 65534

	scManagerEnumerateService = 0x0004
	serviceQueryConfig        = 0x0001
	scEnumProcessInfo         = 0
	serviceWin32              = 0x00000030
	serviceStateAll           = 0x00000003

	httpInitializeConfig            = 0x00000002
	httpServiceConfigSSLCertInfo    = 0
	httpServiceConfigSSLSNICertInfo = 7
	httpServiceConfigQueryNext      = 1

	certStoreProvSystem         = 10
	certSystemStoreLocalMachine = 2 << 16
	certStoreReadOnlyFlag       = 0x00008000

	errorInsufficientBuffer = 122
	errorMoreData           = 234
	errorNoMoreItems        = 259
)

var (
	modKernel32Discovery      = syscall.NewLazyDLL("kernel32.dll")
	procOpenProcessDisc       = modKernel32Discovery.NewProc("OpenProcess")
	procQueryFullImageDisc    = modKernel32Discovery.NewProc("QueryFullProcessImageNameW")
	procReadProcessMemoryDisc = modKernel32Discovery.NewProc("ReadProcessMemory")
	procCloseHandleDisc       = modKernel32Discovery.NewProc("CloseHandle")

	modNtdllDiscovery             = syscall.NewLazyDLL("ntdll.dll")
	procNtQueryInformationProcess = modNtdllDiscovery.NewProc("NtQueryInformationProcess")

	modVersionDiscovery       = syscall.NewLazyDLL("version.dll")
	procGetFileVersionSizeW   = modVersionDiscovery.NewProc("GetFileVersionInfoSizeW")
	procGetFileVersionInfoW   = modVersionDiscovery.NewProc("GetFileVersionInfoW")
	procVerQueryValueW        = modVersionDiscovery.NewProc("VerQueryValueW")

	modAdvapi32Discovery      = syscall.NewLazyDLL("advapi32.dll")
	procOpenSCManagerW        = modAdvapi32Discovery.NewProc("OpenSCManagerW")
	procEnumServicesStatusExW = modAdvapi32Discovery.NewProc("EnumServicesStatusExW")
	procOpenServiceW          = modAdvapi32Discovery.NewProc("OpenServiceW")
	procQueryServiceConfigW   = modAdvapi32Discovery.NewProc("QueryServiceConfigW")
	procCloseServiceHandle    = modAdvapi32Discovery.NewProc("CloseServiceHandle")

	modHTTPAPIDiscovery             = syscall.NewLazyDLL("httpapi.dll")
	procHTTPInitialize              = modHTTPAPIDiscovery.NewProc("HttpInitialize")
	procHTTPTerminate               = modHTTPAPIDiscovery.NewProc("HttpTerminate")
	procHTTPQueryServiceConfig      = modHTTPAPIDiscovery.NewProc("HttpQueryServiceConfiguration")
)

type ntProcessBasicInformation struct {
	Reserved1       uintptr
	PebBaseAddress  uintptr
	Reserved2       [2]uintptr
	UniqueProcessID uintptr
	Reserved3       uintptr
}

type ntUnicodeString struct {
	Length        uint16
	MaximumLength uint16
	_             uint32
	Buffer        uintptr
}

type vsFixedFileInfo struct {
	Signature        uint32
	StrucVersion     uint32
	FileVersionMS    uint32
	FileVersionLS    uint32
	ProductVersionMS uint32
	ProductVersionLS uint32
	FileFlagsMask    uint32
	FileFlags        uint32
	FileOS           uint32
	FileType         uint32
	FileSubtype      uint32
	FileDateMS       uint32
	FileDateLS       uint32
}

type scmServiceStatusProcess struct {
	ServiceType             uint32
	CurrentState            uint32
	ControlsAccepted        uint32
	Win32ExitCode           uint32
	ServiceSpecificExitCode uint32
	CheckPoint              uint32
	WaitHint                uint32
	ProcessID               uint32
	ServiceFlags            uint32
}

type scmEnumServiceStatusProcess struct {
	ServiceName   *uint16
	DisplayName   *uint16
	ServiceStatus scmServiceStatusProcess
}

type scmQueryServiceConfig struct {
	ServiceType      uint32
	StartType        uint32
	ErrorControl     uint32
	BinaryPathName   *uint16
	LoadOrderGroup   *uint16
	TagID            uint32
	Dependencies     *uint16
	ServiceStartName *uint16
	DisplayName      *uint16
}

type httpServiceConfigSSLParam struct {
	SslHashLength                        uint32
	_                                    uint32
	SslHash                              uintptr
	AppID                                [16]byte
	SslCertStoreName                     *uint16
	DefaultCertCheckMode                 uint32
	DefaultRevocationFreshnessTime       uint32
	DefaultRevocationUrlRetrievalTimeout uint32
	DefaultSslCtlIdentifier              *uint16
	DefaultSslCtlStoreName               *uint16
	DefaultFlags                         uint32
}

type httpServiceConfigSSLQuery struct {
	QueryDesc uint32
	_         uint32
	KeyDesc   uintptr
	Token     uint32
	_         uint32
}

type httpServiceConfigSSLSet struct {
	KeyDesc   uintptr
	ParamDesc httpServiceConfigSSLParam
}

type httpServiceConfigSSLSNIKey struct {
	Host   *uint16
	IpPort [128]byte
}

type httpServiceConfigSSLSNIQuery struct {
	QueryDesc uint32
	_         uint32
	KeyDesc   httpServiceConfigSSLSNIKey
	Token     uint32
	_         uint32
}

type httpServiceConfigSSLSNISet struct {
	KeyDesc   httpServiceConfigSSLSNIKey
	ParamDesc httpServiceConfigSSLParam
}

func (h windowsRuntimeDiscoveryHost) collectRuntimeFacts() (windowsRuntimeFactSnapshot, error) {
	processes, err := enumerateNativeWindowsProcesses()
	if err != nil {
		return windowsRuntimeFactSnapshot{}, err
	}
	services, err := enumerateNativeWindowsServices()
	if err != nil {
		return windowsRuntimeFactSnapshot{}, err
	}
	return windowsRuntimeFactSnapshot{
		Processes: processes,
		Services:  services,
	}, nil
}

func enumerateNativeWindowsProcesses() ([]windowsRuntimeProcessFact, error) {
	snapshot, err := syscall.CreateToolhelp32Snapshot(syscall.TH32CS_SNAPPROCESS, 0)
	if err != nil {
		return nil, fmt.Errorf("CreateToolhelp32Snapshot failed: %w", err)
	}
	defer syscall.CloseHandle(snapshot)

	var entry syscall.ProcessEntry32
	entry.Size = uint32(unsafe.Sizeof(entry))
	if err := syscall.Process32First(snapshot, &entry); err != nil {
		return nil, fmt.Errorf("Process32First failed: %w", err)
	}

	processes := []windowsRuntimeProcessFact{}
	for {
		name := syscall.UTF16ToString(entry.ExeFile[:])
		if runtimeProcessNamePattern.MatchString(name) {
			execPath := queryNativeProcessImagePath(entry.ProcessID)
			cmdLine := redactRuntimeCommandLine(queryNativeProcessCommandLine(entry.ProcessID))
			processes = append(processes, windowsRuntimeProcessFact{
				Name:           name,
				ExecutablePath: execPath,
				CommandLine:    cmdLine,
				Version:        queryNativeFileProductVersion(execPath),
			})
		}
		if err := syscall.Process32Next(snapshot, &entry); err != nil {
			break
		}
	}
	return processes, nil
}

func queryNativeProcessImagePath(pid uint32) string {
	handle, _, _ := procOpenProcessDisc.Call(processQueryLimitedInformation, 0, uintptr(pid))
	if handle == 0 {
		return ""
	}
	defer procCloseHandleDisc.Call(handle)

	buf := make([]uint16, 32768)
	size := uint32(len(buf))
	ok, _, _ := procQueryFullImageDisc.Call(handle, 0, uintptr(unsafe.Pointer(&buf[0])), uintptr(unsafe.Pointer(&size)))
	if ok == 0 || size == 0 {
		return ""
	}
	return syscall.UTF16ToString(buf[:size])
}

func queryNativeProcessCommandLine(pid uint32) string {
	handle, _, _ := procOpenProcessDisc.Call(processQueryInformation|processVMRead, 0, uintptr(pid))
	if handle == 0 {
		return ""
	}
	defer procCloseHandleDisc.Call(handle)

	var pbi ntProcessBasicInformation
	var returned uint32
	status, _, _ := procNtQueryInformationProcess.Call(
		handle,
		processBasicInformationClass,
		uintptr(unsafe.Pointer(&pbi)),
		unsafe.Sizeof(pbi),
		uintptr(unsafe.Pointer(&returned)),
	)
	if status != 0 || pbi.PebBaseAddress == 0 {
		return ""
	}

	var paramsPtrBuf [8]byte
	if !readNativeProcessMemory(handle, pbi.PebBaseAddress+pebProcessParametersOffset64, paramsPtrBuf[:]) {
		return ""
	}
	paramsPtr := uintptr(binary.LittleEndian.Uint64(paramsPtrBuf[:]))
	if paramsPtr == 0 {
		return ""
	}

	var cmdStr ntUnicodeString
	cmdBytes := unsafe.Slice((*byte)(unsafe.Pointer(&cmdStr)), unsafe.Sizeof(cmdStr))
	if !readNativeProcessMemory(handle, paramsPtr+processParamsCommandLineOff64, cmdBytes) {
		return ""
	}
	if cmdStr.Length == 0 || cmdStr.Length > maxWindowsCommandLineBytes || cmdStr.Length%2 != 0 || cmdStr.Buffer == 0 {
		return ""
	}

	raw := make([]byte, cmdStr.Length)
	if !readNativeProcessMemory(handle, cmdStr.Buffer, raw) {
		return ""
	}
	u16 := make([]uint16, len(raw)/2)
	for i := range u16 {
		u16[i] = binary.LittleEndian.Uint16(raw[i*2 : i*2+2])
	}
	return strings.TrimSpace(syscall.UTF16ToString(u16))
}

func readNativeProcessMemory(handle uintptr, address uintptr, buffer []byte) bool {
	if len(buffer) == 0 {
		return false
	}
	var bytesRead uintptr
	ok, _, _ := procReadProcessMemoryDisc.Call(
		handle,
		address,
		uintptr(unsafe.Pointer(&buffer[0])),
		uintptr(len(buffer)),
		uintptr(unsafe.Pointer(&bytesRead)),
	)
	return ok != 0 && int(bytesRead) == len(buffer)
}

func queryNativeFileProductVersion(path string) string {
	path = strings.TrimSpace(path)
	if path == "" {
		return ""
	}
	info, err := os.Stat(path)
	if err != nil || info.IsDir() {
		return ""
	}
	pathPtr, err := syscall.UTF16PtrFromString(path)
	if err != nil {
		return ""
	}
	var dummy uint32
	size, _, _ := procGetFileVersionSizeW.Call(uintptr(unsafe.Pointer(pathPtr)), uintptr(unsafe.Pointer(&dummy)))
	if size == 0 {
		return ""
	}
	buf := make([]byte, size)
	ok, _, _ := procGetFileVersionInfoW.Call(uintptr(unsafe.Pointer(pathPtr)), 0, size, uintptr(unsafe.Pointer(&buf[0])))
	if ok == 0 {
		return ""
	}
	subBlock, _ := syscall.UTF16PtrFromString(`\`)
	var valuePtr uintptr
	var valueLen uint32
	ok, _, _ = procVerQueryValueW.Call(
		uintptr(unsafe.Pointer(&buf[0])),
		uintptr(unsafe.Pointer(subBlock)),
		uintptr(unsafe.Pointer(&valuePtr)),
		uintptr(unsafe.Pointer(&valueLen)),
	)
	if ok == 0 || valuePtr == 0 || uintptr(valueLen) < unsafe.Sizeof(vsFixedFileInfo{}) {
		return ""
	}
	fixed := (*vsFixedFileInfo)(unsafe.Pointer(valuePtr))
	major := fixed.ProductVersionMS >> 16
	minor := fixed.ProductVersionMS & 0xFFFF
	patch := fixed.ProductVersionLS >> 16
	build := fixed.ProductVersionLS & 0xFFFF
	if major == 0 && minor == 0 && patch == 0 && build == 0 {
		major = fixed.FileVersionMS >> 16
		minor = fixed.FileVersionMS & 0xFFFF
		patch = fixed.FileVersionLS >> 16
		build = fixed.FileVersionLS & 0xFFFF
	}
	if major == 0 && minor == 0 && patch == 0 && build == 0 {
		return ""
	}
	return fmt.Sprintf("%d.%d.%d.%d", major, minor, patch, build)
}

func enumerateNativeWindowsServices() ([]windowsRuntimeServiceFact, error) {
	scm, _, callErr := procOpenSCManagerW.Call(0, 0, scManagerEnumerateService)
	if scm == 0 {
		return nil, fmt.Errorf("OpenSCManagerW failed: %w", callErr)
	}
	defer procCloseServiceHandle.Call(scm)

	var bytesNeeded, servicesReturned, resumeHandle uint32
	procEnumServicesStatusExW.Call(
		scm,
		scEnumProcessInfo,
		serviceWin32,
		serviceStateAll,
		0,
		0,
		uintptr(unsafe.Pointer(&bytesNeeded)),
		uintptr(unsafe.Pointer(&servicesReturned)),
		uintptr(unsafe.Pointer(&resumeHandle)),
		0,
	)
	if bytesNeeded == 0 {
		return []windowsRuntimeServiceFact{}, nil
	}

	buf := make([]byte, bytesNeeded+4096)
	resumeHandle = 0
	ok, _, enumErr := procEnumServicesStatusExW.Call(
		scm,
		scEnumProcessInfo,
		serviceWin32,
		serviceStateAll,
		uintptr(unsafe.Pointer(&buf[0])),
		uintptr(len(buf)),
		uintptr(unsafe.Pointer(&bytesNeeded)),
		uintptr(unsafe.Pointer(&servicesReturned)),
		uintptr(unsafe.Pointer(&resumeHandle)),
		0,
	)
	if ok == 0 && servicesReturned == 0 {
		return nil, fmt.Errorf("EnumServicesStatusExW failed: %w", enumErr)
	}

	entries := unsafe.Slice((*scmEnumServiceStatusProcess)(unsafe.Pointer(&buf[0])), servicesReturned)
	services := []windowsRuntimeServiceFact{}
	for _, item := range entries {
		name := utf16PtrToString(item.ServiceName)
		displayName := utf16PtrToString(item.DisplayName)
		pathName := redactRuntimeCommandLine(queryNativeServiceBinaryPath(scm, name))
		if !runtimeServiceMatchPattern.MatchString(name + " " + displayName + " " + pathName) {
			continue
		}
		execPath := extractWindowsExecutablePath(pathName)
		services = append(services, windowsRuntimeServiceFact{
			Name:           name,
			DisplayName:    displayName,
			State:          windowsServiceStateString(item.ServiceStatus.CurrentState),
			PathName:       pathName,
			ExecutablePath: execPath,
			Version:        queryNativeFileProductVersion(execPath),
		})
	}
	return services, nil
}

func queryNativeServiceBinaryPath(scm uintptr, serviceName string) string {
	namePtr, err := syscall.UTF16PtrFromString(serviceName)
	if err != nil {
		return ""
	}
	svc, _, _ := procOpenServiceW.Call(scm, uintptr(unsafe.Pointer(namePtr)), serviceQueryConfig)
	if svc == 0 {
		return ""
	}
	defer procCloseServiceHandle.Call(svc)

	var bytesNeeded uint32
	procQueryServiceConfigW.Call(svc, 0, 0, uintptr(unsafe.Pointer(&bytesNeeded)))
	if bytesNeeded == 0 {
		return ""
	}
	buf := make([]byte, bytesNeeded)
	ok, _, _ := procQueryServiceConfigW.Call(
		svc,
		uintptr(unsafe.Pointer(&buf[0])),
		uintptr(len(buf)),
		uintptr(unsafe.Pointer(&bytesNeeded)),
	)
	if ok == 0 {
		return ""
	}
	cfg := (*scmQueryServiceConfig)(unsafe.Pointer(&buf[0]))
	return utf16PtrToString(cfg.BinaryPathName)
}

func windowsServiceStateString(state uint32) string {
	switch state {
	case 1:
		return "Stopped"
	case 2:
		return "Start Pending"
	case 3:
		return "Stop Pending"
	case 4:
		return "Running"
	case 5:
		return "Continue Pending"
	case 6:
		return "Pause Pending"
	case 7:
		return "Paused"
	default:
		return "Unknown"
	}
}

func (h windowsRuntimeDiscoveryHost) inspectWindowsServiceRegistryArgs(serviceName string) ([]string, error) {
	serviceName = strings.TrimSpace(serviceName)
	if serviceName == "" {
		return nil, nil
	}
	subkey := `SYSTEM\CurrentControlSet\Services\` + serviceName + `\Parameters`
	values, err := readHKLMRegistryMultiString(subkey, "ConfigArgs")
	if err != nil {
		return nil, err
	}
	return values, nil
}

func (h windowsRuntimeDiscoveryHost) inspectIISRuntime() (windowsIISRuntimeDetail, error) {
	version, installed := readHKLMRegistryString(`SOFTWARE\Microsoft\InetStp`, "VersionString")
	configPath := resolveIISApplicationHostConfigPath()
	detail := windowsIISRuntimeDetail{
		Installed:  installed,
		Version:    strings.TrimSpace(version),
		ConfigPath: configPath,
		Sites:      []windowsRuntimeSite{},
		Warnings:   []windowsDiscoveryWarning{},
	}
	if !installed {
		return detail, nil
	}

	rawConfig, err := os.ReadFile(configPath)
	if err != nil {
		return windowsIISRuntimeDetail{}, fmt.Errorf("读取 IIS applicationHost.config 失败: %w", err)
	}

	sslBindings := queryNativeHTTPSysSSLBindings()
	certCache := map[string]*windowsIISRuntimeCertificate{}
	lookupCert := func(storeName string, thumbprint string) *windowsIISRuntimeCertificate {
		resolvedStore := strings.TrimSpace(storeName)
		if resolvedStore == "" {
			resolvedStore = "My"
		}
		normalized := normalizeWindowsIISCertificateThumbprint(thumbprint)
		if normalized == "" {
			return nil
		}
		cacheKey := strings.ToLower(resolvedStore) + "|" + normalized
		if cached, ok := certCache[cacheKey]; ok {
			return cached
		}
		cert := lookupNativeWindowsCertificate(resolvedStore, normalized)
		certCache[cacheKey] = cert
		return cert
	}

	sites, err := parseIISApplicationHostConfig(rawConfig, configPath, sslBindings, lookupCert)
	if err != nil {
		return windowsIISRuntimeDetail{}, err
	}
	detail.Sites = sites
	return detail, nil
}

func resolveIISApplicationHostConfigPath() string {
	winDir := strings.TrimSpace(os.Getenv("SystemRoot"))
	if winDir == "" {
		winDir = strings.TrimSpace(os.Getenv("WinDir"))
	}
	if winDir == "" {
		winDir = `C:\Windows`
	}
	return filepath.Join(winDir, "System32", "inetsrv", "config", "applicationHost.config")
}

func queryNativeHTTPSysSSLBindings() []windowsHTTPSSSLBinding {
	// HTTPAPI_VERSION_1 = {1, 0} -> uint32(1)
	ret, _, _ := procHTTPInitialize.Call(1, httpInitializeConfig, 0)
	if ret != 0 {
		return nil
	}
	defer procHTTPTerminate.Call(httpInitializeConfig, 0)

	bindings := queryNativeHTTPSysIPPortBindings()
	sniBindings := queryNativeHTTPSysSNIBindings()
	return append(bindings, sniBindings...)
}

func queryNativeHTTPSysIPPortBindings() []windowsHTTPSSSLBinding {
	var bindings []windowsHTTPSSSLBinding
	for token := uint32(0); token < 4096; token++ {
		query := httpServiceConfigSSLQuery{
			QueryDesc: httpServiceConfigQueryNext,
			Token:     token,
		}
		var returnLen uint32
		ret, _, _ := procHTTPQueryServiceConfig.Call(
			0,
			httpServiceConfigSSLCertInfo,
			uintptr(unsafe.Pointer(&query)),
			unsafe.Sizeof(query),
			0,
			0,
			uintptr(unsafe.Pointer(&returnLen)),
			0,
		)
		if ret == errorNoMoreItems || returnLen == 0 {
			break
		}
		if ret != errorInsufficientBuffer {
			break
		}
		buf := make([]byte, returnLen)
		ret, _, _ = procHTTPQueryServiceConfig.Call(
			0,
			httpServiceConfigSSLCertInfo,
			uintptr(unsafe.Pointer(&query)),
			unsafe.Sizeof(query),
			uintptr(unsafe.Pointer(&buf[0])),
			uintptr(returnLen),
			uintptr(unsafe.Pointer(&returnLen)),
			0,
		)
		if ret != 0 {
			continue
		}
		entry := (*httpServiceConfigSSLSet)(unsafe.Pointer(&buf[0]))
		ip, port := parseSockaddrIPPort(entry.KeyDesc)
		thumbprint := extractHexBytes(entry.ParamDesc.SslHash, entry.ParamDesc.SslHashLength)
		storeName := strings.TrimSpace(utf16PtrToString(entry.ParamDesc.SslCertStoreName))
		if storeName == "" {
			storeName = "My"
		}
		if port > 0 && thumbprint != "" {
			bindings = append(bindings, windowsHTTPSSSLBinding{
				IPAddress:  ip,
				Port:       port,
				Thumbprint: thumbprint,
				StoreName:  storeName,
			})
		}
	}
	return bindings
}

func queryNativeHTTPSysSNIBindings() []windowsHTTPSSSLBinding {
	var bindings []windowsHTTPSSSLBinding
	for token := uint32(0); token < 4096; token++ {
		query := httpServiceConfigSSLSNIQuery{
			QueryDesc: httpServiceConfigQueryNext,
			Token:     token,
		}
		var returnLen uint32
		ret, _, _ := procHTTPQueryServiceConfig.Call(
			0,
			httpServiceConfigSSLSNICertInfo,
			uintptr(unsafe.Pointer(&query)),
			unsafe.Sizeof(query),
			0,
			0,
			uintptr(unsafe.Pointer(&returnLen)),
			0,
		)
		if ret == errorNoMoreItems || returnLen == 0 {
			break
		}
		if ret != errorInsufficientBuffer {
			// Windows Server 2008 R2 does not support SNI bindings in HTTP.sys; stop silently.
			break
		}
		buf := make([]byte, returnLen)
		ret, _, _ = procHTTPQueryServiceConfig.Call(
			0,
			httpServiceConfigSSLSNICertInfo,
			uintptr(unsafe.Pointer(&query)),
			unsafe.Sizeof(query),
			uintptr(unsafe.Pointer(&buf[0])),
			uintptr(returnLen),
			uintptr(unsafe.Pointer(&returnLen)),
			0,
		)
		if ret != 0 {
			continue
		}
		entry := (*httpServiceConfigSSLSNISet)(unsafe.Pointer(&buf[0]))
		host := strings.TrimSpace(utf16PtrToString(entry.KeyDesc.Host))
		ip, port := parseSockaddrIPPort(uintptr(unsafe.Pointer(&entry.KeyDesc.IpPort[0])))
		thumbprint := extractHexBytes(entry.ParamDesc.SslHash, entry.ParamDesc.SslHashLength)
		storeName := strings.TrimSpace(utf16PtrToString(entry.ParamDesc.SslCertStoreName))
		if storeName == "" {
			storeName = "My"
		}
		if port > 0 && thumbprint != "" {
			bindings = append(bindings, windowsHTTPSSSLBinding{
				IPAddress:  ip,
				Port:       port,
				HostHeader: host,
				Thumbprint: thumbprint,
				StoreName:  storeName,
			})
		}
	}
	return bindings
}

func parseSockaddrIPPort(ptr uintptr) (string, int) {
	if ptr == 0 {
		return "", 0
	}
	raw := unsafe.Slice((*byte)(unsafe.Pointer(ptr)), 28)
	family := binary.LittleEndian.Uint16(raw[0:2])
	port := int(binary.BigEndian.Uint16(raw[2:4]))
	switch family {
	case syscall.AF_INET:
		ip := net.IPv4(raw[4], raw[5], raw[6], raw[7]).String()
		return ip, port
	case syscall.AF_INET6:
		ip := net.IP(raw[8:24]).String()
		return "[" + ip + "]", port
	default:
		return "", port
	}
}

func extractHexBytes(ptr uintptr, length uint32) string {
	if ptr == 0 || length == 0 || length > 64 {
		return ""
	}
	raw := unsafe.Slice((*byte)(unsafe.Pointer(ptr)), length)
	return strings.ToUpper(hex.EncodeToString(raw))
}

func lookupNativeWindowsCertificate(storeName string, thumbprint string) *windowsIISRuntimeCertificate {
	storeNamePtr, err := syscall.UTF16PtrFromString(storeName)
	if err != nil {
		return nil
	}
	store, err := syscall.CertOpenStore(
		certStoreProvSystem,
		0,
		0,
		certSystemStoreLocalMachine|certStoreReadOnlyFlag,
		uintptr(unsafe.Pointer(storeNamePtr)),
	)
	if err != nil {
		return nil
	}
	defer syscall.CertCloseStore(store, 0)

	var prev *syscall.CertContext
	for {
		curr, enumErr := syscall.CertEnumCertificatesInStore(store, prev)
		if enumErr != nil || curr == nil {
			break
		}
		prev = curr
		if curr.EncodedCert == nil || curr.Length == 0 {
			continue
		}
		raw := unsafe.Slice(curr.EncodedCert, curr.Length)
		sum1 := sha1.Sum(raw)
		if strings.ToUpper(hex.EncodeToString(sum1[:])) != thumbprint {
			continue
		}
		copied := make([]byte, len(raw))
		copy(copied, raw)
		_ = syscall.CertFreeCertificateContext(curr)
		cert, parseErr := x509.ParseCertificate(copied)
		if parseErr != nil {
			return &windowsIISRuntimeCertificate{
				Thumbprint: thumbprint,
				StoreName:  storeName,
			}
		}
		sum256 := sha256.Sum256(cert.Raw)
		return &windowsIISRuntimeCertificate{
			Thumbprint:        thumbprint,
			FingerprintSHA256: strings.ToUpper(hex.EncodeToString(sum256[:])),
			StoreName:         storeName,
			Subject:           cert.Subject.String(),
			Issuer:            cert.Issuer.String(),
			NotBefore:         cert.NotBefore.UTC().Format(time.RFC3339),
			NotAfter:          cert.NotAfter.UTC().Format(time.RFC3339),
		}
	}
	return &windowsIISRuntimeCertificate{
		Thumbprint: thumbprint,
		StoreName:  storeName,
	}
}

func readHKLMRegistryString(subkey string, valueName string) (string, bool) {
	subkeyPtr, err := syscall.UTF16PtrFromString(subkey)
	if err != nil {
		return "", false
	}
	var handle syscall.Handle
	if err := syscall.RegOpenKeyEx(syscall.HKEY_LOCAL_MACHINE, subkeyPtr, 0, syscall.KEY_READ, &handle); err != nil {
		return "", false
	}
	defer syscall.RegCloseKey(handle)

	valPtr, err := syscall.UTF16PtrFromString(valueName)
	if err != nil {
		return "", true
	}
	var typ uint32
	var size uint32
	if err := syscall.RegQueryValueEx(handle, valPtr, nil, &typ, nil, &size); err != nil || size == 0 {
		return "", true
	}
	buf := make([]byte, size)
	if err := syscall.RegQueryValueEx(handle, valPtr, nil, &typ, &buf[0], &size); err != nil {
		return "", true
	}
	u16 := bytesToUTF16(buf[:size])
	return strings.TrimSpace(syscall.UTF16ToString(u16)), true
}

func readHKLMRegistryMultiString(subkey string, valueName string) ([]string, error) {
	subkeyPtr, err := syscall.UTF16PtrFromString(subkey)
	if err != nil {
		return nil, err
	}
	var handle syscall.Handle
	if err := syscall.RegOpenKeyEx(syscall.HKEY_LOCAL_MACHINE, subkeyPtr, 0, syscall.KEY_READ, &handle); err != nil {
		return nil, err
	}
	defer syscall.RegCloseKey(handle)

	valPtr, err := syscall.UTF16PtrFromString(valueName)
	if err != nil {
		return nil, err
	}
	var typ uint32
	var size uint32
	if err := syscall.RegQueryValueEx(handle, valPtr, nil, &typ, nil, &size); err != nil {
		return nil, err
	}
	if size == 0 {
		return nil, nil
	}
	buf := make([]byte, size)
	if err := syscall.RegQueryValueEx(handle, valPtr, nil, &typ, &buf[0], &size); err != nil {
		return nil, err
	}
	u16 := bytesToUTF16(buf[:size])
	var result []string
	start := 0
	for i, ch := range u16 {
		if ch == 0 {
			if i > start {
				if value := strings.TrimSpace(syscall.UTF16ToString(u16[start:i])); value != "" {
					result = append(result, value)
				}
			}
			start = i + 1
		}
	}
	if start < len(u16) {
		if value := strings.TrimSpace(syscall.UTF16ToString(u16[start:])); value != "" {
			result = append(result, value)
		}
	}
	return result, nil
}

func bytesToUTF16(raw []byte) []uint16 {
	u16 := make([]uint16, len(raw)/2)
	for i := range u16 {
		u16[i] = binary.LittleEndian.Uint16(raw[i*2 : i*2+2])
	}
	return u16
}

func utf16PtrToString(ptr *uint16) string {
	if ptr == nil {
		return ""
	}
	var length int
	for length < 32768 {
		ch := *(*uint16)(unsafe.Pointer(uintptr(unsafe.Pointer(ptr)) + uintptr(length)*2))
		if ch == 0 {
			break
		}
		length++
	}
	if length == 0 {
		return ""
	}
	return syscall.UTF16ToString(unsafe.Slice(ptr, length))
}
