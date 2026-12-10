package main

import (
	"context"
	"encoding/binary"
	"strings"
	"syscall"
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
)

var (
	modKernel32Process        = syscall.NewLazyDLL("kernel32.dll")
	procOpenProcess           = modKernel32Process.NewProc("OpenProcess")
	procQueryFullProcessImage = modKernel32Process.NewProc("QueryFullProcessImageNameW")
	procReadProcessMemory     = modKernel32Process.NewProc("ReadProcessMemory")
	procCloseProcessHandle    = modKernel32Process.NewProc("CloseHandle")

	modNtdllProcess               = syscall.NewLazyDLL("ntdll.dll")
	procNtQueryInformationProcess = modNtdllProcess.NewProc("NtQueryInformationProcess")
)

type windowsProcessBasicInformation struct {
	Reserved1       uintptr
	PebBaseAddress  uintptr
	Reserved2       [2]uintptr
	UniqueProcessID uintptr
	Reserved3       uintptr
}

type windowsUnicodeString struct {
	Length        uint16
	MaximumLength uint16
	_             uint32
	Buffer        uintptr
}

// windowsProcessExecutablePath reads only the executable image path via Win32 API.
func windowsProcessExecutablePath(pid uint32) string {
	handle, _, _ := procOpenProcess.Call(processQueryLimitedInformation, 0, uintptr(pid))
	if handle == 0 {
		return ""
	}
	defer procCloseProcessHandle.Call(handle)
	buffer := make([]uint16, 32768)
	size := uint32(len(buffer))
	result, _, _ := procQueryFullProcessImage.Call(handle, 0, uintptr(unsafe.Pointer(&buffer[0])), uintptr(unsafe.Pointer(&size)))
	if result == 0 || size == 0 {
		return ""
	}
	return syscall.UTF16ToString(buffer[:size])
}

// collectWindowsProcessCommandLines reads command lines for matched listening PIDs
// directly via native Win32/NT APIs (NtQueryInformationProcess + ReadProcessMemory),
// without invoking PowerShell, WMI, or .NET.
func collectWindowsProcessCommandLines(ctx context.Context, pids []uint32) (map[uint32]string, map[string]any) {
	result := make(map[uint32]string)
	diagnostic := map[string]any{
		"command":        "win32 NtQueryInformationProcess+ReadProcessMemory",
		"source":         "windows-process-command-line",
		"success":        true,
		"exitCode":       0,
		"outputLanguage": "native",
		"requestedCount": 0,
		"parsedCount":    0,
	}

	uniquePIDs := make([]uint32, 0, len(pids))
	seen := make(map[uint32]struct{}, len(pids))
	for _, pid := range pids {
		if pid == 0 {
			continue
		}
		if _, exists := seen[pid]; exists {
			continue
		}
		seen[pid] = struct{}{}
		uniquePIDs = append(uniquePIDs, pid)
	}
	diagnostic["requestedCount"] = len(uniquePIDs)
	if len(uniquePIDs) == 0 {
		diagnostic["skipped"] = true
		diagnostic["reason"] = "没有需要读取命令行的匹配监听进程"
		return result, diagnostic
	}

	for _, pid := range uniquePIDs {
		if ctx != nil && ctx.Err() != nil {
			diagnostic["success"] = false
			diagnostic["error"] = ctx.Err().Error()
			break
		}
		if commandLine := windowsProcessCommandLine(pid); commandLine != "" {
			result[pid] = commandLine
		}
	}
	diagnostic["parsedCount"] = len(result)
	return result, diagnostic
}

func windowsProcessCommandLine(pid uint32) string {
	handle, _, _ := procOpenProcess.Call(processQueryInformation|processVMRead, 0, uintptr(pid))
	if handle == 0 {
		return ""
	}
	defer procCloseProcessHandle.Call(handle)

	var pbi windowsProcessBasicInformation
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
	if !readRemoteProcessMemory(handle, pbi.PebBaseAddress+pebProcessParametersOffset64, paramsPtrBuf[:]) {
		return ""
	}
	paramsPtr := uintptr(binary.LittleEndian.Uint64(paramsPtrBuf[:]))
	if paramsPtr == 0 {
		return ""
	}

	var cmdStr windowsUnicodeString
	cmdBytes := unsafe.Slice((*byte)(unsafe.Pointer(&cmdStr)), unsafe.Sizeof(cmdStr))
	if !readRemoteProcessMemory(handle, paramsPtr+processParamsCommandLineOff64, cmdBytes) {
		return ""
	}
	if cmdStr.Length == 0 || cmdStr.Length > maxWindowsCommandLineBytes || cmdStr.Length%2 != 0 || cmdStr.Buffer == 0 {
		return ""
	}

	raw := make([]byte, cmdStr.Length)
	if !readRemoteProcessMemory(handle, cmdStr.Buffer, raw) {
		return ""
	}
	u16 := make([]uint16, len(raw)/2)
	for i := range u16 {
		u16[i] = binary.LittleEndian.Uint16(raw[i*2 : i*2+2])
	}
	return strings.TrimSpace(syscall.UTF16ToString(u16))
}

func readRemoteProcessMemory(handle uintptr, address uintptr, buffer []byte) bool {
	if len(buffer) == 0 {
		return false
	}
	var bytesRead uintptr
	ok, _, _ := procReadProcessMemory.Call(
		handle,
		address,
		uintptr(unsafe.Pointer(&buffer[0])),
		uintptr(len(buffer)),
		uintptr(unsafe.Pointer(&bytesRead)),
	)
	return ok != 0 && int(bytesRead) == len(buffer)
}
