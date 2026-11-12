//go:build windows

package main

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"sync"
	"syscall"
	"unsafe"
)

// 独立网关只接入 Windows 服务生命周期，不引入 Full Agent 的执行或更新功能。
var gatewayAdvapi = syscall.NewLazyDLL("advapi32.dll")
var gatewayDispatcher = gatewayAdvapi.NewProc("StartServiceCtrlDispatcherW")
var gatewayRegisterHandler = gatewayAdvapi.NewProc("RegisterServiceCtrlHandlerExW")
var gatewaySetStatus = gatewayAdvapi.NewProc("SetServiceStatus")
var activeGatewayService *gatewayWindowsService

type gatewayServiceStatus struct {
	ServiceType, CurrentState, ControlsAccepted, Win32ExitCode, ServiceSpecificExitCode, CheckPoint, WaitHint uint32
}
type gatewayServiceEntry struct {
	Name     *uint16
	Callback uintptr
}
type gatewayWindowsService struct {
	name   *uint16
	args   []string
	ctx    context.Context
	cancel context.CancelFunc
	done   chan error
	handle uintptr
	mu     sync.Mutex
}

func handleGatewayService(args []string) error {
	config, err := loadConfig(parseConfigPath(args))
	if err != nil {
		return err
	}
	name, err := syscall.UTF16PtrFromString(config.Service.Name)
	if err != nil || config.Service.Name == "" {
		return fmt.Errorf("Windows 服务名无效")
	}
	// SCM 没有交互终端，将启动失败和心跳日志写入网关独立目录。
	if err := os.MkdirAll(config.Paths.Windows.LogDir, 0750); err != nil {
		return err
	}
	logFile, err := os.OpenFile(filepath.Join(config.Paths.Windows.LogDir, "agent.log"), os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0600)
	if err != nil {
		return err
	}
	defer logFile.Close()
	os.Stderr = logFile
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	service := &gatewayWindowsService{name: name, args: args, ctx: ctx, cancel: cancel, done: make(chan error, 1)}
	activeGatewayService = service
	table := []gatewayServiceEntry{{Name: name, Callback: syscall.NewCallback(gatewayServiceMain)}, {}}
	result, _, callErr := gatewayDispatcher.Call(uintptr(unsafe.Pointer(&table[0])))
	if result == 0 {
		return fmt.Errorf("StartServiceCtrlDispatcherW 失败: %v", callErr)
	}
	return <-service.done
}

func gatewayServiceMain(_ uint32, _ uintptr) uintptr {
	service := activeGatewayService
	handle, _, err := gatewayRegisterHandler.Call(uintptr(unsafe.Pointer(service.name)), syscall.NewCallback(gatewayServiceControl), 0)
	if handle == 0 {
		service.done <- fmt.Errorf("RegisterServiceCtrlHandlerExW 失败: %v", err)
		return 0
	}
	service.handle = handle
	service.status(2, 0, 0)
	// 服务已接管生命周期；网络初始化失败会立即报告停止和非零退出码。
	service.status(4, 5, 0)
	runErr := runGateway(service.ctx, service.args)
	var exitCode uint32
	if runErr != nil {
		exitCode = 1
		fmt.Fprintln(os.Stderr, runErr)
	}
	service.status(1, 0, exitCode)
	service.done <- runErr
	return 0
}

func gatewayServiceControl(control, eventType, eventData, contextValue uintptr) uintptr {
	if control == 1 || control == 5 {
		activeGatewayService.status(3, 0, 0)
		activeGatewayService.cancel()
	}
	return 0
}

func (service *gatewayWindowsService) status(state, accepted, exitCode uint32) {
	service.mu.Lock()
	defer service.mu.Unlock()
	value := gatewayServiceStatus{ServiceType: 0x10, CurrentState: state, ControlsAccepted: accepted, Win32ExitCode: exitCode}
	if state == 2 || state == 3 {
		value.WaitHint = 15000
	}
	gatewaySetStatus.Call(service.handle, uintptr(unsafe.Pointer(&value)))
}
