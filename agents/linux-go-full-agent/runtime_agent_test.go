package main

import (
	"net/http"
	"testing"
)

func TestNewControlPlaneHTTPClientUsesConfiguredGatewayProxy(t *testing.T) {
	client, err := newControlPlaneHTTPClient(&AgentConfig{GatewayProxyURL: "http://agent:secret@gateway.test:18935"})
	if err != nil {
		t.Fatal(err)
	}
	transport, ok := client.Transport.(*http.Transport)
	if !ok {
		t.Fatalf("expected cloned http.Transport, got %T", client.Transport)
	}
	request, err := http.NewRequest(http.MethodGet, "http://control-plane.test/health", nil)
	if err != nil {
		t.Fatal(err)
	}
	proxy, err := transport.Proxy(request)
	if err != nil {
		t.Fatal(err)
	}
	if proxy == nil || proxy.String() != "http://agent:secret@gateway.test:18935" {
		t.Fatalf("configured Gateway proxy was not selected: %v", proxy)
	}
}

func TestNewControlPlaneHTTPClientRejectsInvalidGatewayProxy(t *testing.T) {
	if _, err := newControlPlaneHTTPClient(&AgentConfig{GatewayProxyURL: "not-a-url"}); err == nil {
		t.Fatal("invalid Gateway proxy URL should be rejected")
	}
}

func TestNewControlPlaneHTTPClientDisablesEnvironmentProxyForDirectConnection(t *testing.T) {
	t.Setenv("HTTP_PROXY", "http://stale-proxy.invalid:3128")
	t.Setenv("HTTPS_PROXY", "http://stale-proxy.invalid:3128")
	client, err := newControlPlaneHTTPClient(&AgentConfig{})
	if err != nil {
		t.Fatal(err)
	}
	transport, ok := client.Transport.(*http.Transport)
	if !ok {
		t.Fatalf("expected cloned http.Transport, got %T", client.Transport)
	}
	request, err := http.NewRequest(http.MethodGet, "http://control-plane.test/health", nil)
	if err != nil {
		t.Fatal(err)
	}
	if transport.Proxy != nil {
		proxy, err := transport.Proxy(request)
		if err != nil {
			t.Fatal(err)
		}
		t.Fatalf("direct connection unexpectedly selected environment proxy: %v", proxy)
	}
}
