package main

import (
	"crypto/ed25519"
	"crypto/rand"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"net"
	"strings"
	"testing"
	"time"
)

func TestManagedPolicyLifecycle(t *testing.T) {
	public, private, _ := ed25519.GenerateKey(rand.Reader)
	config := &AgentConfig{TenantID: "tenant", RelayPolicyMode: "managed"}
	config.RelayClientPublicKeys = []string{hex.EncodeToString(public)}
	state := &runtimeState{AgentID: "agent"}
	nonce := strings.Repeat("a", 64)
	if !relayTargetPolicyConfigured(config) {
		t.Fatal("空策略应允许启动")
	}
	if _, code, _ := resolveRelayTarget(config, "10.1.1.1", 443); code != "POLICY_NOT_READY" {
		t.Fatal(code)
	}
	policy := gatewayPolicy{Schema: "gcac.gateway-policy/v1", TenantID: "tenant", AgentID: "agent", Nonce: nonce,
		Version: strings.Repeat("b", 64), IssuedAt: time.Now(), ExpiresAt: time.Now().Add(time.Minute),
		Rules: []gatewayPolicyRule{{Host: "10.1.1.1", Port: 443}, {Host: "10.1.1.2", Port: 8443}}}
	apply := func(value gatewayPolicy, key ed25519.PrivateKey, requestNonce string) error {
		raw, _ := json.Marshal(value)
		return applyGatewayPolicy(config, state, requestNonce, signedGatewayPolicy{Payload: base64.StdEncoding.EncodeToString(raw), Signature: hex.EncodeToString(ed25519.Sign(key, raw))})
	}
	if err := apply(policy, private, nonce); err != nil {
		t.Fatal(err)
	}
	if _, code, err := resolveRelayTarget(config, "10.1.1.1", 443); err != nil {
		t.Fatal(code, err)
	}
	if _, code, _ := resolveRelayTarget(config, "10.1.1.1", 8443); code != "TARGET_NOT_ALLOWED" {
		t.Fatal("端口交叉扩权", code)
	}
	if err := apply(policy, private, strings.Repeat("c", 64)); err == nil {
		t.Fatal("必须拒绝旧请求重放")
	}
	_, other, _ := ed25519.GenerateKey(rand.Reader)
	if err := apply(policy, other, nonce); err == nil {
		t.Fatal("必须拒绝错误签名")
	}
	wrongTenant := policy
	wrongTenant.TenantID = "other"
	if err := apply(wrongTenant, private, nonce); err == nil {
		t.Fatal("必须拒绝跨租户策略")
	}
	expired := policy
	expired.ExpiresAt = time.Now().Add(-time.Second)
	if err := apply(expired, private, nonce); err == nil {
		t.Fatal("必须拒绝过期策略")
	}
	// 已应用策略自然过期后，即使配置文件留有静态白名单也不得回退扩权。
	config.policy.Store(&expired)
	if _, code, _ := resolveRelayTarget(config, "10.1.1.1", 443); code != "POLICY_NOT_READY" {
		t.Fatal(code)
	}
	policy.Rules = []gatewayPolicyRule{}
	if err := apply(policy, private, nonce); err != nil {
		t.Fatal(err)
	}
	if _, code, _ := resolveRelayTarget(config, "10.1.1.1", 443); code != "TARGET_NOT_ALLOWED" {
		t.Fatal("解绑后必须拒绝", code)
	}
}

func TestManagedPolicyRejectsUnsafeDNS(t *testing.T) {
	original := lookupRelayIPs
	defer func() { lookupRelayIPs = original }()
	config := &AgentConfig{RelayPolicyMode: "managed"}
	config.policy.Store(&gatewayPolicy{ExpiresAt: time.Now().Add(time.Minute), Rules: []gatewayPolicyRule{{Host: "internal.example", Port: 443}}})
	for _, address := range []string{"127.0.0.1", "169.254.169.254", "100.100.100.200", "::1", "fe80::1"} {
		lookupRelayIPs = func(string) ([]net.IP, error) { return []net.IP{net.ParseIP(address)}, nil }
		if _, code, _ := resolveRelayTarget(config, "internal.example", 443); code != "TARGET_SSRF_BLOCKED" {
			t.Fatal(address, code)
		}
	}
	lookupRelayIPs = func(string) ([]net.IP, error) { return []net.IP{net.ParseIP("10.10.0.3")}, nil }
	if _, _, err := resolveRelayTarget(config, "internal.example", 443); err != nil {
		t.Fatal(err)
	}
}
