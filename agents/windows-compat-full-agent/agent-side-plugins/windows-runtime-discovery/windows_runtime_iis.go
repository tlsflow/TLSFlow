package main

import (
	"encoding/json"
	"encoding/xml"
	"fmt"
	"os"
	"strconv"
	"strings"
)

// windowsIISRuntimeDetail holds authoritative IIS sites and HTTP.sys SSL bindings
// parsed directly from applicationHost.config + httpapi.dll + crypt32.dll
// using pure Go and native Win32 APIs.
type windowsIISRuntimeDetail struct {
	Installed  bool
	Version    string
	ConfigPath string
	Sites      []windowsRuntimeSite
	Warnings   []windowsDiscoveryWarning
}

type windowsIISRuntimeSiteWire struct {
	ID           int64           `json:"id"`
	Name         string          `json:"name"`
	PhysicalPath string          `json:"physicalPath,omitempty"`
	Bindings     json.RawMessage `json:"bindings,omitempty"`
}

type windowsIISRuntimeBindingWire struct {
	Protocol              string                        `json:"protocol"`
	BindingInformation    string                        `json:"bindingInformation"`
	IPAddress             string                        `json:"ipAddress,omitempty"`
	Port                  int                           `json:"port,omitempty"`
	HostHeader            string                        `json:"hostHeader,omitempty"`
	CertificateStoreName  string                        `json:"certificateStoreName,omitempty"`
	CertificateThumbprint string                        `json:"certificateThumbprint,omitempty"`
	Certificate           *windowsIISRuntimeCertificate `json:"certificate,omitempty"`
}

type windowsIISRuntimeCertificate struct {
	Thumbprint        string `json:"thumbprint,omitempty"`
	FingerprintSHA256 string `json:"fingerprintSha256,omitempty"`
	StoreName         string `json:"storeName,omitempty"`
	Subject           string `json:"subject,omitempty"`
	Issuer            string `json:"issuer,omitempty"`
	NotBefore         string `json:"notBefore,omitempty"`
	NotAfter          string `json:"notAfter,omitempty"`
}

type iisApplicationHostXML struct {
	SystemApplicationHost struct {
		Sites struct {
			Site []iisSiteXML `xml:"site"`
		} `xml:"sites"`
	} `xml:"system.applicationHost"`
}

type iisSiteXML struct {
	Name         string              `xml:"name,attr"`
	ID           int64               `xml:"id,attr"`
	Applications []iisApplicationXML `xml:"application"`
	Bindings     struct {
		Binding []iisBindingXML `xml:"binding"`
	} `xml:"bindings"`
}

type iisApplicationXML struct {
	Path               string                   `xml:"path,attr"`
	VirtualDirectories []iisVirtualDirectoryXML `xml:"virtualDirectory"`
}

type iisVirtualDirectoryXML struct {
	Path         string `xml:"path,attr"`
	PhysicalPath string `xml:"physicalPath,attr"`
}

type iisBindingXML struct {
	Protocol             string `xml:"protocol,attr"`
	BindingInformation   string `xml:"bindingInformation,attr"`
	CertificateHash      string `xml:"certificateHash,attr"`
	CertificateStoreName string `xml:"certificateStoreName,attr"`
}

func inspectWindowsIISRuntime(host windowsRuntimeDiscoveryHost) (windowsIISRuntimeDetail, error) {
	return host.inspectIISRuntime()
}

// parseIISApplicationHostConfig parses IIS sites and bindings from
// applicationHost.config and resolves HTTPS bindings strictly against
// authoritative HTTP.sys SSL bindings (or explicit binding certificateHash)
// plus LocalMachine certificate store lookup.
func parseIISApplicationHostConfig(
	xmlData []byte,
	configPath string,
	sslBindings []windowsHTTPSSSLBinding,
	lookupCert func(storeName string, thumbprint string) *windowsIISRuntimeCertificate,
) ([]windowsRuntimeSite, error) {
	var doc iisApplicationHostXML
	if err := xml.Unmarshal(xmlData, &doc); err != nil {
		return nil, fmt.Errorf("解析 IIS applicationHost.config XML 失败: %w", err)
	}

	sites := make([]windowsRuntimeSite, 0, len(doc.SystemApplicationHost.Sites.Site))
	for _, rawSite := range doc.SystemApplicationHost.Sites.Site {
		name := strings.TrimSpace(rawSite.Name)
		if name == "" {
			continue
		}
		site := windowsRuntimeSite{
			ID:          fmt.Sprintf("iis:%d", rawSite.ID),
			Name:        name,
			SitePath:    resolveIISRootPhysicalPath(rawSite.Applications),
			ConfigFiles: []string{configPath},
			Listen:      []windowsRuntimeListener{},
		}
		for _, rawBinding := range rawSite.Bindings.Binding {
			protocol := strings.ToUpper(strings.TrimSpace(rawBinding.Protocol))
			if protocol != "HTTP" && protocol != "HTTPS" {
				continue
			}
			ipAddress, port, hostHeader := parseIISBindingInformation(rawBinding.BindingInformation)
			if port <= 0 || port > 65535 {
				continue
			}
			listener := windowsRuntimeListener{
				Address:            ipAddress,
				Port:               port,
				Protocol:           protocol,
				HostHeader:         hostHeader,
				BindingInformation: strings.TrimSpace(rawBinding.BindingInformation),
			}
			if protocol == "HTTPS" {
				thumbprint := normalizeWindowsIISCertificateThumbprint(rawBinding.CertificateHash)
				storeName := strings.TrimSpace(rawBinding.CertificateStoreName)
				if matched, ok := matchHTTPSysSSLBinding(sslBindings, ipAddress, port, hostHeader); ok {
					if thumbprint == "" {
						thumbprint = normalizeWindowsIISCertificateThumbprint(matched.Thumbprint)
					}
					if storeName == "" {
						storeName = strings.TrimSpace(matched.StoreName)
					}
				}
				if storeName == "" {
					storeName = "My"
				}
				listener.CertificateThumbprint = thumbprint
				listener.CertificateStoreName = storeName
				listener.CertificateStoreLocation = "LocalMachine"
				if thumbprint != "" && lookupCert != nil {
					if cert := lookupCert(storeName, thumbprint); cert != nil {
						listener.Certificate = certificateSummaryFromIIS(cert)
					}
				}
			}
			site.Listen = append(site.Listen, listener)
			if hostHeader != "" {
				site.ServerNames = append(site.ServerNames, hostHeader)
			}
		}
		site.ServerNames = uniqueWindowsStrings(site.ServerNames)
		sites = append(sites, site)
	}
	return sites, nil
}

func resolveIISRootPhysicalPath(apps []iisApplicationXML) string {
	for _, app := range apps {
		if strings.TrimSpace(app.Path) != "/" {
			continue
		}
		for _, vdir := range app.VirtualDirectories {
			if strings.TrimSpace(vdir.Path) == "/" {
				return expandIISPathEnvVars(strings.TrimSpace(vdir.PhysicalPath))
			}
		}
	}
	return ""
}

func expandIISPathEnvVars(value string) string {
	if value == "" || !strings.Contains(value, "%") {
		return value
	}
	for _, key := range []string{"SystemDrive", "SystemRoot", "WinDir"} {
		token := "%" + key + "%"
		if strings.Contains(strings.ToLower(value), strings.ToLower(token)) {
			envVal := strings.TrimSpace(os.Getenv(key))
			if envVal == "" && key == "SystemDrive" {
				envVal = "C:"
			}
			if envVal != "" {
				value = replaceCaseInsensitive(value, token, envVal)
			}
		}
	}
	return value
}

func replaceCaseInsensitive(input string, target string, replacement string) string {
	lowerInput := strings.ToLower(input)
	lowerTarget := strings.ToLower(target)
	idx := strings.Index(lowerInput, lowerTarget)
	if idx < 0 {
		return input
	}
	return input[:idx] + replacement + input[idx+len(target):]
}

// parseIISBindingInformation splits IIS bindingInformation ("ip:port:host",
// supporting IPv6 bracket notation like "[::]:443:example.com").
func parseIISBindingInformation(value string) (string, int, string) {
	trimmed := strings.TrimSpace(value)
	if trimmed == "" {
		return "", 0, ""
	}
	var ipPart, rest string
	if strings.HasPrefix(trimmed, "[") {
		closeIdx := strings.Index(trimmed, "]")
		if closeIdx < 0 || closeIdx+1 >= len(trimmed) || trimmed[closeIdx+1] != ':' {
			return "", 0, ""
		}
		ipPart = trimmed[:closeIdx+1]
		rest = trimmed[closeIdx+2:]
	} else {
		firstColon := strings.Index(trimmed, ":")
		if firstColon < 0 {
			return "", 0, ""
		}
		ipPart = trimmed[:firstColon]
		rest = trimmed[firstColon+1:]
	}
	secondColon := strings.Index(rest, ":")
	var portPart, hostPart string
	if secondColon < 0 {
		portPart = rest
	} else {
		portPart = rest[:secondColon]
		hostPart = rest[secondColon+1:]
	}
	port, err := strconv.Atoi(strings.TrimSpace(portPart))
	if err != nil {
		return strings.TrimSpace(ipPart), 0, strings.TrimSpace(hostPart)
	}
	return strings.TrimSpace(ipPart), port, strings.TrimSpace(hostPart)
}

func matchHTTPSysSSLBinding(bindings []windowsHTTPSSSLBinding, ipAddress string, port int, hostHeader string) (windowsHTTPSSSLBinding, bool) {
	if len(bindings) == 0 || port <= 0 {
		return windowsHTTPSSSLBinding{}, false
	}
	hostLower := strings.ToLower(strings.TrimSpace(hostHeader))
	if hostLower != "" {
		for _, candidate := range bindings {
			if candidate.Port == port && candidate.HostHeader != "" && strings.ToLower(strings.TrimSpace(candidate.HostHeader)) == hostLower {
				return candidate, true
			}
		}
	}
	normalizedIP := normalizeHTTPSysIPAddress(ipAddress)
	for _, candidate := range bindings {
		if candidate.Port == port && candidate.HostHeader == "" && normalizeHTTPSysIPAddress(candidate.IPAddress) == normalizedIP {
			return candidate, true
		}
	}
	if normalizedIP != "0.0.0.0" {
		for _, candidate := range bindings {
			if candidate.Port == port && candidate.HostHeader == "" && normalizeHTTPSysIPAddress(candidate.IPAddress) == "0.0.0.0" {
				return candidate, true
			}
		}
	}
	return windowsHTTPSSSLBinding{}, false
}

func normalizeHTTPSysIPAddress(ip string) string {
	trimmed := strings.TrimSpace(ip)
	if trimmed == "" || trimmed == "*" || trimmed == "0.0.0.0" {
		return "0.0.0.0"
	}
	return strings.ToLower(trimmed)
}

func parseWindowsIISRuntimeSites(raw json.RawMessage, configPath string) ([]windowsRuntimeSite, error) {
	if len(raw) == 0 || string(raw) == "null" {
		return []windowsRuntimeSite{}, nil
	}
	var many []windowsIISRuntimeSiteWire
	if err := json.Unmarshal(raw, &many); err != nil {
		var single windowsIISRuntimeSiteWire
		if singleErr := json.Unmarshal(raw, &single); singleErr != nil || strings.TrimSpace(single.Name) == "" {
			return nil, fmt.Errorf("IIS sites JSON 解析失败: %w", err)
		}
		many = []windowsIISRuntimeSiteWire{single}
	}

	sites := make([]windowsRuntimeSite, 0, len(many))
	for _, item := range many {
		site, err := windowsRuntimeSiteFromIIS(item, configPath)
		if err != nil {
			return nil, err
		}
		if strings.TrimSpace(site.Name) != "" {
			sites = append(sites, site)
		}
	}
	return sites, nil
}

func windowsRuntimeSiteFromIIS(item windowsIISRuntimeSiteWire, configPath string) (windowsRuntimeSite, error) {
	bindings, err := parseWindowsIISRuntimeBindings(item.Bindings)
	if err != nil {
		return windowsRuntimeSite{}, fmt.Errorf("IIS site=%s bindings JSON 解析失败: %w", item.Name, err)
	}
	site := windowsRuntimeSite{
		ID:          fmt.Sprintf("iis:%d", item.ID),
		Name:        strings.TrimSpace(item.Name),
		SitePath:    strings.TrimSpace(item.PhysicalPath),
		ConfigFiles: []string{configPath},
		Listen:      []windowsRuntimeListener{},
	}
	for _, binding := range bindings {
		protocol := strings.ToUpper(strings.TrimSpace(binding.Protocol))
		if protocol != "HTTP" && protocol != "HTTPS" || binding.Port <= 0 || binding.Port > 65535 {
			continue
		}
		listener := windowsRuntimeListener{
			Address:            strings.TrimSpace(binding.IPAddress),
			Port:               binding.Port,
			Protocol:           protocol,
			HostHeader:         strings.TrimSpace(binding.HostHeader),
			BindingInformation: strings.TrimSpace(binding.BindingInformation),
		}
		if protocol == "HTTPS" {
			listener.CertificateThumbprint = normalizeWindowsIISCertificateThumbprint(firstNonEmpty(binding.CertificateThumbprint, certificateThumbprintFromIIS(binding.Certificate)))
			listener.CertificateStoreName = firstNonEmpty(strings.TrimSpace(binding.CertificateStoreName), certificateStoreNameFromIIS(binding.Certificate), "My")
			listener.CertificateStoreLocation = "LocalMachine"
			listener.Certificate = certificateSummaryFromIIS(binding.Certificate)
		}
		site.Listen = append(site.Listen, listener)
		if listener.HostHeader != "" {
			site.ServerNames = append(site.ServerNames, listener.HostHeader)
		}
	}
	site.ServerNames = uniqueWindowsStrings(site.ServerNames)
	return site, nil
}

func parseWindowsIISRuntimeBindings(raw json.RawMessage) ([]windowsIISRuntimeBindingWire, error) {
	if len(raw) == 0 || string(raw) == "null" {
		return []windowsIISRuntimeBindingWire{}, nil
	}
	var many []windowsIISRuntimeBindingWire
	if err := json.Unmarshal(raw, &many); err == nil {
		return many, nil
	}
	var single windowsIISRuntimeBindingWire
	if err := json.Unmarshal(raw, &single); err != nil || strings.TrimSpace(single.Protocol) == "" {
		return nil, fmt.Errorf("IIS bindings JSON 不是数组或对象")
	}
	return []windowsIISRuntimeBindingWire{single}, nil
}

func certificateSummaryFromIIS(certificate *windowsIISRuntimeCertificate) *windowsCertificateSummary {
	if certificate == nil {
		return nil
	}
	fingerprint := normalizeWindowsIISFingerprint(certificate.FingerprintSHA256)
	if fingerprint == "" {
		return nil
	}
	return &windowsCertificateSummary{
		FingerprintSHA256: fingerprint,
		Subject:           strings.TrimSpace(certificate.Subject),
		Issuer:            strings.TrimSpace(certificate.Issuer),
		NotBefore:         strings.TrimSpace(certificate.NotBefore),
		NotAfter:          strings.TrimSpace(certificate.NotAfter),
	}
}

func certificateThumbprintFromIIS(certificate *windowsIISRuntimeCertificate) string {
	if certificate == nil {
		return ""
	}
	return certificate.Thumbprint
}

func certificateStoreNameFromIIS(certificate *windowsIISRuntimeCertificate) string {
	if certificate == nil {
		return ""
	}
	return strings.TrimSpace(certificate.StoreName)
}

func normalizeWindowsIISCertificateThumbprint(value string) string {
	compact := strings.Map(func(character rune) rune {
		if character >= '0' && character <= '9' || character >= 'a' && character <= 'f' || character >= 'A' && character <= 'F' {
			return character
		}
		return -1
	}, value)
	if len(compact) < 8 || len(compact)%2 != 0 {
		return ""
	}
	return strings.ToUpper(compact)
}

func normalizeWindowsIISFingerprint(value string) string {
	compact := normalizeWindowsIISCertificateThumbprint(value)
	if len(compact) != 64 {
		return ""
	}
	return compact
}
