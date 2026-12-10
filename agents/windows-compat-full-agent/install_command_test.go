package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestParseCompatInstallArgsSupportsBaseURLAndToken(t *testing.T) {
	opts, err := parseCompatInstallArgs([]string{"http://10.0.0.5:5172/", "12345678"})
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	expected := "http://10.0.0.5:5172/agent-install/compat-manifest?token=12345678"
	if opts.ManifestURL != expected {
		t.Fatalf("expected %q, got %q", expected, opts.ManifestURL)
	}
}

func TestParseCompatInstallArgsSupportsSingleManifestURLAndNoStart(t *testing.T) {
	opts, err := parseCompatInstallArgs([]string{"https://gcac.example.test/agent-install/compat-manifest?token=87654321", "--no-start"})
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if !opts.NoStart || opts.ManifestURL != "https://gcac.example.test/agent-install/compat-manifest?token=87654321" {
		t.Fatalf("unexpected parsed options: %+v", opts)
	}
}

func TestValidateCompatInstallManifestRequiresAllFourGoArtifacts(t *testing.T) {
	digest := strings.Repeat("a", 64)
	valid := compatInstallManifest{
		TenantID:        "tenant-1",
		AgentKey:        "compat-agent-1",
		EnrollmentToken: "enroll.secret",
		ControlPlaneURL: "http://10.0.0.5:5172",
		Artifacts: []compatInstallArtifact{
			{Name: "GCAC.WindowsCompatibilityAgent.exe", TargetPath: "GCAC.WindowsCompatibilityAgent.exe", URL: "http://10.0.0.5:5172/agent-install/compat.exe", SHA256: digest},
			{Name: "gcac-agent-updater.exe", TargetPath: "gcac-agent-updater.exe", URL: "http://10.0.0.5:5172/agent-install/compat-artifact?name=gcac-agent-updater.exe", SHA256: digest},
			{Name: "windows-runtime-discovery.exe", TargetPath: "plugins/windows-runtime-discovery.exe", URL: "http://10.0.0.5:5172/agent-install/compat-artifact?name=windows-runtime-discovery.exe", SHA256: digest},
			{Name: "web-iis-agent-side-plugin.exe", TargetPath: "plugins/web-iis-agent-side-plugin.exe", URL: "http://10.0.0.5:5172/agent-install/compat-artifact?name=web-iis-agent-side-plugin.exe", SHA256: digest},
		},
	}
	normalizeCompatInstallManifest(&valid)
	if err := validateCompatInstallManifest(&valid); err != nil {
		t.Fatalf("valid manifest rejected: %v", err)
	}

	valid.Artifacts = valid.Artifacts[:3]
	if err := validateCompatInstallManifest(&valid); err == nil {
		t.Fatal("manifest missing IIS plugin artifact must be rejected")
	}
}

func TestCleanRelativeInstallTargetRejectsTraversal(t *testing.T) {
	if got := cleanRelativeInstallTarget(`plugins\windows-runtime-discovery.exe`); got != "plugins/windows-runtime-discovery.exe" {
		t.Fatalf("unexpected normalized target: %q", got)
	}
	for _, bad := range []string{"", "../evil.exe", "/etc/passwd", `C:\Windows\evil.exe`} {
		if got := cleanRelativeInstallTarget(bad); got != "" {
			t.Fatalf("expected invalid target %q to be rejected, got %q", bad, got)
		}
	}
}

func TestBuildCompatAgentConfigAndReadExistingAgentKey(t *testing.T) {
	dir := t.TempDir()
	configPath := filepath.Join(dir, "agent.config.json")
	if err := os.WriteFile(configPath, []byte("\ufeff{\"agentKey\":\"existing-key-01\"}\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if key := readExistingAgentKey(configPath); key != "existing-key-01" {
		t.Fatalf("expected existing agent key, got %q", key)
	}

	manifest := compatInstallManifest{
		TenantID:        "tenant-1",
		AgentKey:        "existing-key-01",
		EnrollmentToken: "enroll.token",
		Zone:            "default",
		ControlPlaneURL: "http://10.0.0.5:5172",
		GatewayID:       "gw-1",
		GatewayProxyURL: "http://proxy.local:18934",
	}
	normalizeCompatInstallManifest(&manifest)
	cfg := buildCompatAgentConfigFromManifest(&manifest, configPath, filepath.Join(dir, "policy"))
	if cfg.SchemaVersion != "compatibility-agent.go.windows.config.v1" || cfg.ManagementPort != 18932 || cfg.GatewayProxyURL != "http://proxy.local:18934" {
		t.Fatalf("unexpected agent config: %+v", cfg)
	}
	meta := buildCompatInstallMetadata(&manifest, `C:\Program Files\GCAC\WindowsCompatibilityAgent\GCAC.WindowsCompatibilityAgent.exe`, configPath)
	if meta.Runtime != "go" || meta.Toolchain != "go1.20" || meta.ProductLine != "windows-compat-full-agent" {
		t.Fatalf("unexpected install metadata: %+v", meta)
	}
}
