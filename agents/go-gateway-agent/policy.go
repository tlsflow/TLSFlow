package main

import (
	"crypto/rand"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net"
	"strings"
	"time"
)

// 网络策略快照不可变；读连接只读取一次原子指针，不与心跳更新共享可写切片。
type gatewayPolicyRule struct {
	Host    string   `json:"host"`
	Port    int      `json:"port"`
	Sources []string `json:"sources"`
}
type gatewayPolicy struct {
	ProxyClients []gatewayProxyClient `json:"proxyClients,omitempty"`
	Schema       string               `json:"schema"`
	TenantID     string               `json:"tenantId"`
	AgentID      string               `json:"agentId"`
	Nonce        string               `json:"nonce"`
	Version      string               `json:"version"`
	IssuedAt     time.Time            `json:"issuedAt"`
	ExpiresAt    time.Time            `json:"expiresAt"`
	Rules        []gatewayPolicyRule  `json:"rules"`
}
type signedGatewayPolicy struct {
	Payload   string `json:"payload"`
	Signature string `json:"signature"`
}

func managedRelayPolicy(config *AgentConfig) bool { return config.RelayPolicyMode == "managed" }

func newPolicyNonce() (string, error) {
	value := make([]byte, 32)
	if _, err := rand.Read(value); err != nil {
		return "", err
	}
	return hex.EncodeToString(value), nil
}

func applyGatewayPolicy(config *AgentConfig, state *runtimeState, nonce string, envelope signedGatewayPolicy) error {
	payload, err := base64.StdEncoding.DecodeString(envelope.Payload)
	if err != nil || len(payload) > 4*1024*1024 {
		return errors.New("invalid gateway policy payload")
	}
	signature, err := hex.DecodeString(envelope.Signature)
	if err != nil || !verifyRelaySignature(config, payload, signature) {
		return errors.New("invalid gateway policy signature")
	}
	var policy gatewayPolicy
	if err := json.Unmarshal(payload, &policy); err != nil {
		return err
	}
	now := time.Now()
	if policy.Schema != "gcac.gateway-policy/v1" || policy.TenantID != config.TenantID || policy.AgentID != state.AgentID || policy.Nonce != nonce || len(policy.Version) != 64 {
		return errors.New("gateway policy identity mismatch")
	}
	if !policy.ExpiresAt.After(now) || policy.IssuedAt.After(now.Add(5*time.Second)) || !policy.ExpiresAt.After(policy.IssuedAt) || policy.ExpiresAt.Sub(policy.IssuedAt) > 65*time.Second {
		return errors.New("gateway policy expired or invalid validity period")
	}
	for _, rule := range policy.Rules {
		if rule.Host != canonicalRelayHost(rule.Host) || strings.Contains(rule.Host, "/") || !validRelayTargetEntry(rule.Host) || rule.Port < 1 || rule.Port > 65535 {
			return errors.New("invalid gateway policy endpoint")
		}
	}
	config.policy.Store(&policy)
	return nil
}

func resolveManagedRelayTarget(config *AgentConfig, host string, port int) ([]net.IP, string, error) {
	policy := config.policy.Load()
	if policy == nil || !policy.ExpiresAt.After(time.Now()) {
		return nil, "POLICY_NOT_READY", errors.New("Gateway 策略未同步或已过期")
	}
	allowed := false
	for _, rule := range policy.Rules {
		if rule.Host == canonicalRelayHost(host) && rule.Port == port {
			allowed = true
			break
		}
	}
	if !allowed {
		return nil, "TARGET_NOT_ALLOWED", errors.New("端点未被 Gateway 动态策略授权")
	}
	ips, err := lookupRelayIPs(host)
	if err != nil || len(ips) == 0 {
		return nil, "TARGET_RESOLUTION_FAILED", errors.New("Gateway 目标解析失败")
	}
	for _, ip := range ips {
		// 精确登记端点允许私网；回环、链路本地、元数据等地址无例外。
		if ip == nil || ip.IsLoopback() || ip.IsUnspecified() || ip.IsLinkLocalUnicast() || ip.IsLinkLocalMulticast() || ip.IsMulticast() || ip.Equal(net.ParseIP("100.100.100.200")) || (restrictedRelayIP(ip) && !ip.IsPrivate()) {
			return nil, "TARGET_SSRF_BLOCKED", errors.New("Gateway 目标解析到禁止访问的地址")
		}
	}
	return ips, "", nil
}
