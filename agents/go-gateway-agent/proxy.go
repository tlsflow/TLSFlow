package main

import (
	"bufio"
	"crypto/sha256"
	"crypto/tls"
	"encoding/hex"
	"io"
	"net"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"
)

// 每个安装身份只能连接签名快照列出的控制面端点，不能成为开放代理。
type gatewayProxyClient struct {
	TokenHash string              `json:"tokenHash"`
	Targets   []gatewayPolicyRule `json:"targets"`
}

func serveAgentProxy(config *AgentConfig, w http.ResponseWriter, r *http.Request) {
	policy := config.policy.Load()
	if policy == nil || !policy.ExpiresAt.After(time.Now()) {
		http.Error(w, "proxy policy unavailable", http.StatusServiceUnavailable)
		return
	}
	originalAuth := r.Header.Get("Authorization")
	auth := r.Header.Get("Proxy-Authorization")
	r.Header.Set("Authorization", auth)
	user, token, ok := r.BasicAuth()
	r.Header.Set("Authorization", originalAuth)
	hash := sha256.Sum256([]byte(token))
	var client *gatewayProxyClient
	if ok && user == "agent" {
		for i := range policy.ProxyClients {
			if policy.ProxyClients[i].TokenHash == hex.EncodeToString(hash[:]) {
				client = &policy.ProxyClients[i]
				break
			}
		}
	}
	if client == nil {
		w.Header().Set("Proxy-Authenticate", `Basic realm="gateway"`)
		http.Error(w, "proxy authentication required", http.StatusProxyAuthRequired)
		return
	}
	target := r.URL
	if r.Method == http.MethodConnect {
		target = &url.URL{Scheme: "https", Host: r.Host}
	}
	if target.Scheme != "http" && target.Scheme != "https" {
		http.Error(w, "unsupported proxy scheme", http.StatusBadRequest)
		return
	}
	host, port := target.Hostname(), target.Port()
	if port == "" {
		port = "80"
		if target.Scheme == "https" {
			port = "443"
		}
	}
	allowed := false
	for _, rule := range client.Targets {
		if strings.EqualFold(rule.Host, host) && net.JoinHostPort(rule.Host, strconv.Itoa(rule.Port)) == net.JoinHostPort(host, port) {
			allowed = true
			break
		}
	}
	if !allowed {
		http.Error(w, "proxy target not allowed", http.StatusForbidden)
		return
	}
	// 先解析并固定拨号地址，拒绝回环及元数据，避免第二次 DNS 解析切换目标。
	ips, err := lookupRelayIPs(host)
	if err != nil || len(ips) == 0 {
		http.Error(w, "proxy resolution failed", http.StatusBadGateway)
		return
	}
	for _, ip := range ips {
		if ip.IsLoopback() || ip.IsUnspecified() || ip.IsLinkLocalUnicast() || ip.IsMulticast() || ip.Equal(net.ParseIP("100.100.100.200")) {
			http.Error(w, "proxy target blocked", http.StatusForbidden)
			return
		}
	}
	var upstream net.Conn
	upstream, err = net.DialTimeout("tcp", net.JoinHostPort(ips[0].String(), port), 8*time.Second)
	if err != nil {
		http.Error(w, "proxy connect failed", http.StatusBadGateway)
		return
	}
	defer upstream.Close()
	upstream.SetDeadline(time.Now().Add(5 * time.Minute))
	if r.Method == http.MethodConnect {
		hj, ok := w.(http.Hijacker)
		if !ok {
			http.Error(w, "proxy tunnel unsupported", 500)
			return
		}
		downstream, buffered, err := hj.Hijack()
		if err != nil {
			return
		}
		defer downstream.Close()
		downstream.SetDeadline(time.Now().Add(5 * time.Minute))
		buffered.WriteString("HTTP/1.1 200 Connection Established\r\n\r\n")
		if buffered.Flush() != nil {
			return
		}
		finished := make(chan struct{}, 1)
		go func() {
			io.Copy(upstream, buffered)
			if tcp, ok := upstream.(*net.TCPConn); ok {
				tcp.CloseWrite()
			}
			finished <- struct{}{}
		}()
		io.Copy(downstream, upstream)
		downstream.Close()
		upstream.Close()
		<-finished
		return
	}
	if target.Scheme == "https" {
		secure := tls.Client(upstream, &tls.Config{ServerName: host, MinVersion: tls.VersionTLS12})
		if err := secure.Handshake(); err != nil {
			http.Error(w, "proxy tls handshake failed", http.StatusBadGateway)
			return
		}
		defer secure.Close()
		upstream = secure
	}
	r.RequestURI = ""
	r.Header.Del("Proxy-Authorization")
	r.Header.Del("Proxy-Connection")
	r.Close = true
	if err := r.Write(upstream); err != nil {
		http.Error(w, "proxy write failed", 502)
		return
	}
	response, err := http.ReadResponse(bufio.NewReader(upstream), r)
	if err != nil {
		http.Error(w, "proxy response failed", 502)
		return
	}
	defer response.Body.Close()
	for key, values := range response.Header {
		for _, value := range values {
			w.Header().Add(key, value)
		}
	}
	w.WriteHeader(response.StatusCode)
	io.Copy(w, response.Body)
}
