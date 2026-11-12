package main

import (
	"os"
	"path/filepath"
	"testing"
)

func TestGatewayConfigDefaultsAndSchema(t *testing.T) {
	dir := t.TempDir()
	configPath := filepath.Join(dir, "agent.config.json")
	template, err := os.ReadFile("config/agent.config.template.json")
	if err != nil {
		t.Fatalf("读取模板失败: %v", err)
	}
	if err := os.WriteFile(configPath, template, 0o600); err != nil {
		t.Fatalf("写配置失败: %v", err)
	}
	config, err := loadConfig(configPath)
	if err != nil {
		t.Fatalf("加载配置失败: %v", err)
	}
	if config.SchemaVersion != gatewayConfigSchema {
		t.Fatalf("schema 不匹配: %s", config.SchemaVersion)
	}
	if effectiveManagementPort(config) != 18935 {
		t.Fatalf("网关管理端口应为 18935，实际 %d", effectiveManagementPort(config))
	}
	if effectiveRelayPort(config) != 18934 {
		t.Fatalf("网关中继端口应为 18934，实际 %d", effectiveRelayPort(config))
	}
	if effectiveRelayEnabled(config) {
		t.Fatalf("模板默认不应启用中继")
	}
	if got := gatewayRouteChannels(); len(got) != 1 || got[0] != gatewayRelayAdapter {
		t.Fatalf("Gateway 只能上报 relay.tcp 能力，实际 %v", got)
	}
	if got := gatewayCapabilityKeys(); len(got) != 1 || got[0] != gatewayRelayCapability {
		t.Fatalf("Gateway 只能上报 gateway.relay.tcp 能力，实际 %v", got)
	}
}

func TestGatewaySelfCheckFailsOnTemplateConfig(t *testing.T) {
	dir := t.TempDir()
	configPath := filepath.Join(dir, "agent.config.json")
	template, _ := os.ReadFile("config/agent.config.template.json")
	_ = os.WriteFile(configPath, template, 0o600)
	checks := buildGatewaySelfChecks(configPath)
	for _, check := range checks {
		if check["key"] == "controlPlane.url" {
			if passed, _ := check["passed"].(bool); passed {
				t.Fatalf("模板占位 controlPlaneUrl 不应通过自检")
			}
		}
	}
}

// Windows PowerShell 安装器写入带 BOM 的 UTF-8 配置，服务入口必须能读取。
func TestGatewayConfigAcceptsWindowsBOM(t *testing.T) {
	path := filepath.Join(t.TempDir(), "agent.config.json")
	content := append([]byte{0xef, 0xbb, 0xbf}, []byte(`{"schemaVersion":"gcac.gateway-agent.v1","service":{"name":"gcac-gateway-agent"}}`)...)
	if err := os.WriteFile(path, content, 0600); err != nil {
		t.Fatal(err)
	}
	config, err := loadConfig(path)
	if err != nil || config.Service.Name != "gcac-gateway-agent" {
		t.Fatal(config, err)
	}
}

func TestManagementEndpointNeverFallsBackToHostname(t *testing.T) {
	config := &AgentConfig{ManagementPort: 18935}
	if got := managementEndpointForIdentity(gatewayIdentity{PrimaryIPAddress: "10.255.0.74"}, config); got != "http://10.255.0.74:18935" {
		t.Fatalf("应使用上报的 IP，实际 %s", got)
	}
	if got := managementEndpointForIdentity(gatewayIdentity{}, config); got != "http://127.0.0.1:18935" {
		t.Fatalf("缺少 IP 时只能回退到数值 IP，实际 %s", got)
	}
}

func TestGatewayPreferredSourceIPDoesNotRequireTCPListener(t *testing.T) {
	got := gatewayPreferredSourceIP(&AgentConfig{ControlPlane: "http://127.0.0.1:1"})
	if got != "127.0.0.1" {
		t.Fatalf("控制面端口未监听时仍应通过 UDP 路由取得源 IP，实际 %s", got)
	}
}
