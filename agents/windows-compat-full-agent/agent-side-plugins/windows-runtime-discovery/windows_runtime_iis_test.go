package main

import (
	"encoding/json"
	"testing"
)

func TestParseWindowsIISRuntimeSitesKeepsBindingCertificate(t *testing.T) {
	raw := json.RawMessage(`[
  {
    "id": 7,
    "name": "Portal",
    "physicalPath": "D:\\sites\\portal",
    "bindings": [
      {"protocol":"http","bindingInformation":"*:80:portal.example.test","ipAddress":"*","port":80,"hostHeader":"portal.example.test"},
      {"protocol":"https","bindingInformation":"*:443:portal.example.test","ipAddress":"*","port":443,"hostHeader":"portal.example.test","certificateStoreName":"My","certificateThumbprint":"00 11 22 33 44 55 66 77","certificate":{"thumbprint":"0011223344556677","fingerprintSha256":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","storeName":"My","subject":"CN=portal.example.test","issuer":"CN=GCAC Test CA","notBefore":"2026-08-01T00:00:00Z","notAfter":"2027-08-01T00:00:00Z"}}
    ]
  }
]`)
	sites, err := parseWindowsIISRuntimeSites(raw, `C:\Windows\System32\inetsrv\config\applicationHost.config`)
	if err != nil {
		t.Fatalf("IIS sites 解析失败: %v", err)
	}
	if len(sites) != 1 || sites[0].Name != "Portal" || len(sites[0].Listen) != 2 {
		t.Fatalf("IIS 站点或监听器解析错误: %#v", sites)
	}
	https := sites[0].Listen[1]
	if https.Protocol != "HTTPS" || https.CertificateThumbprint != "0011223344556677" || https.CertificateStoreName != "My" {
		t.Fatalf("IIS HTTPS Binding 未保留精确证书引用: %#v", https)
	}
	if https.Certificate == nil || https.Certificate.FingerprintSHA256 != "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" {
		t.Fatalf("IIS Binding 没有关联到实际证书库中的证书: %#v", https.Certificate)
	}
}

func TestMatureIISInventoryProducesOneConfiguredCertificate(t *testing.T) {
	inventory := map[string]any{
		"frameworks":       []map[string]any{},
		"sites":            []map[string]any{},
		"certificateFiles": []map[string]any{},
		"configFiles":      []map[string]any{},
		"warnings":         []map[string]any{},
	}
	site := windowsRuntimeSite{
		ID:          "iis:7",
		Name:        "Portal",
		ServerNames: []string{"portal.example.test"},
		ConfigFiles: []string{`C:\Windows\System32\inetsrv\config\applicationHost.config`},
		Listen: []windowsRuntimeListener{
			{Address: "*", Port: 80, Protocol: "HTTP", HostHeader: "portal.example.test"},
			{
				Address:                  "*",
				Port:                     443,
				Protocol:                 "HTTPS",
				HostHeader:               "portal.example.test",
				CertificateStoreName:     "My",
				CertificateStoreLocation: "LocalMachine",
				CertificateThumbprint:    "0011223344556677",
				Certificate: &windowsCertificateSummary{
					FingerprintSHA256: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
					Subject:           "CN=portal.example.test",
					Issuer:            "CN=GCAC Test CA",
					NotBefore:         "2026-08-01T00:00:00Z",
					NotAfter:          "2027-08-01T00:00:00Z",
				},
			},
		},
	}
	appendWindowsMatureRuntimeDetail(inventory, "web.iis", "IIS", true, "10.0", `C:\Windows\System32\inetsrv`, `C:\Windows\System32\inetsrv\config\applicationHost.config`, "", `C:\Windows\System32\inetsrv`, []windowsRuntimeSite{site}, nil)

	sites := inventory["sites"].([]map[string]any)
	certificates := inventory["certificateFiles"].([]map[string]any)
	if len(sites) != 1 || len(sites[0]["metadata"].(map[string]any)["listeners"].([]map[string]any)) != 2 {
		t.Fatalf("HTTP 和 HTTPS 监听器必须属于同一 IIS 站点: %#v", sites)
	}
	if len(certificates) != 1 {
		t.Fatalf("IIS 只能上报 Binding 实际关联的一张证书: %#v", certificates)
	}
	if certificates[0]["path"] != "windows-certstore://LocalMachine/My/0011223344556677" || certificates[0]["sha256Fingerprint"] != "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" {
		t.Fatalf("IIS 证书库存不应由端口或默认站点推断: %#v", certificates[0])
	}
}

func TestParseIISApplicationHostConfigMatchesHTTPSysAndSNIBindings(t *testing.T) {
	xmlConfig := []byte(`<?xml version="1.0" encoding="UTF-8"?>
<configuration>
  <system.applicationHost>
    <sites>
      <site name="Default Web Site" id="1">
        <application path="/">
          <virtualDirectory path="/" physicalPath="C:\inetpub\wwwroot" />
        </application>
        <bindings>
          <binding protocol="http" bindingInformation="*:80:" />
          <binding protocol="https" bindingInformation="*:443:legacy.example.test" />
          <binding protocol="https" bindingInformation="10.0.0.8:8443:sni.example.test" />
        </bindings>
      </site>
    </sites>
  </system.applicationHost>
</configuration>`)

	sslBindings := []windowsHTTPSSSLBinding{
		{IPAddress: "0.0.0.0", Port: 443, Thumbprint: "00112233445566778899AABBCCDDEEFF00112233", StoreName: "My"},
		{IPAddress: "0.0.0.0", Port: 8443, HostHeader: "sni.example.test", Thumbprint: "FFEEDDCCBBAA99887766554433221100FFEEDDCC", StoreName: "WebHosting"},
	}
	lookupCert := func(storeName, thumbprint string) *windowsIISRuntimeCertificate {
		if storeName == "My" && thumbprint == "00112233445566778899AABBCCDDEEFF00112233" {
			return &windowsIISRuntimeCertificate{
				Thumbprint:        thumbprint,
				FingerprintSHA256: "1111111111111111111111111111111111111111111111111111111111111111",
				StoreName:         storeName,
				Subject:           "CN=legacy.example.test",
				Issuer:            "CN=GCAC Test CA",
			}
		}
		if storeName == "WebHosting" && thumbprint == "FFEEDDCCBBAA99887766554433221100FFEEDDCC" {
			return &windowsIISRuntimeCertificate{
				Thumbprint:        thumbprint,
				FingerprintSHA256: "2222222222222222222222222222222222222222222222222222222222222222",
				StoreName:         storeName,
				Subject:           "CN=sni.example.test",
				Issuer:            "CN=GCAC Test CA",
			}
		}
		return nil
	}

	sites, err := parseIISApplicationHostConfig(xmlConfig, `C:\Windows\System32\inetsrv\config\applicationHost.config`, sslBindings, lookupCert)
	if err != nil {
		t.Fatalf("parseIISApplicationHostConfig failed: %v", err)
	}
	if len(sites) != 1 || len(sites[0].Listen) != 3 {
		t.Fatalf("unexpected parsed IIS sites: %#v", sites)
	}
	if sites[0].SitePath != `C:\inetpub\wwwroot` {
		t.Fatalf("unexpected physical path: %q", sites[0].SitePath)
	}
	legacy := sites[0].Listen[1]
	if legacy.CertificateThumbprint != "00112233445566778899AABBCCDDEEFF00112233" || legacy.CertificateStoreName != "My" || legacy.Certificate == nil || legacy.Certificate.FingerprintSHA256 != "1111111111111111111111111111111111111111111111111111111111111111" {
		t.Fatalf("legacy IP:Port binding mismatch: %#v", legacy)
	}
	sni := sites[0].Listen[2]
	if sni.CertificateThumbprint != "FFEEDDCCBBAA99887766554433221100FFEEDDCC" || sni.CertificateStoreName != "WebHosting" || sni.Certificate == nil || sni.Certificate.FingerprintSHA256 != "2222222222222222222222222222222222222222222222222222222222222222" {
		t.Fatalf("SNI binding mismatch: %#v", sni)
	}
}
