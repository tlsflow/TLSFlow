package main

import (
	"context"
	"regexp"
	"strings"
	"time"
)

// windowsRuntimeDiscoveryHost executes fixed, read-only native Win32 queries
// to inspect running processes, Windows services, registry parameters, IIS
// configuration, HTTP.sys SSL bindings, and certificate stores without
// PowerShell or .NET.
type windowsRuntimeDiscoveryHost struct {
	ctx     context.Context
	timeout time.Duration
}

type windowsHTTPSSSLBinding struct {
	IPAddress  string
	Port       int
	HostHeader string
	Thumbprint string
	StoreName  string
}

var (
	runtimeSecretArgPattern    = regexp.MustCompile(`(?i)(keystorePass|certificateKeystorePassword|password|passwd|secret)(\s*=\s*|\s+)(?:"[^"]*"|\S+)`)
	runtimeProcessNamePattern  = regexp.MustCompile(`(?i)^(nginx|httpd|apache2|apache|java|tomcat|tomcat9|tomcat10|prunsrv)(\.exe)?$`)
	runtimeServiceMatchPattern = regexp.MustCompile(`(?i)(nginx|apache|httpd|tomcat|prunsrv)`)
)

func redactRuntimeCommandLine(value string) string {
	trimmed := strings.TrimSpace(value)
	if trimmed == "" {
		return ""
	}
	return runtimeSecretArgPattern.ReplaceAllString(trimmed, "$1=<redacted>")
}
