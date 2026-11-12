//go:build !windows

package main

import "errors"

func handleGatewayService(_ []string) error {
	return errors.New("Windows Service 仅支持 Windows 主机；Linux 请使用 systemd")
}
