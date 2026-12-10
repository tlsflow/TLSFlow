package main

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"time"
)

const (
	defaultCompatServiceName  = "GCACWindowsCompatibilityAgent"
	defaultCompatDisplayName  = "GCAC Windows Compatibility Agent"
	defaultCompatInstallRoot  = `C:\Program Files\GCAC\WindowsCompatibilityAgent`
	defaultCompatConfigDir    = `C:\ProgramData\GCAC\WindowsCompatibilityAgent\config`
	defaultCompatDataDir      = `C:\ProgramData\GCAC\WindowsCompatibilityAgent\data`
	defaultCompatLogDir       = `C:\ProgramData\GCAC\WindowsCompatibilityAgent\logs`
	compatFirewallRuleName    = "GCAC Windows Compatibility Agent Management TCP 18932"
	compatInstallHTTPTimeout  = 60 * time.Second
	compatInstallMaxAttempts  = 3
	compatMaxArtifactSize     = 128 * 1024 * 1024
)

type compatInstallManifest struct {
	SessionID                string                  `json:"sessionId"`
	Platform                 string                  `json:"platform"`
	TenantID                 string                  `json:"tenantId"`
	AgentKey                 string                  `json:"agentKey"`
	EnrollmentToken          string                  `json:"enrollmentToken"`
	Zone                     string                  `json:"zone"`
	ControlPlaneURL          string                  `json:"controlPlaneUrl"`
	GatewayID                string                  `json:"gatewayId,omitempty"`
	GatewayProxyURL          string                  `json:"gatewayProxyUrl,omitempty"`
	ServiceName              string                  `json:"serviceName"`
	DisplayName              string                  `json:"displayName"`
	InstallRoot              string                  `json:"installRoot"`
	ConfigDir                string                  `json:"configDir"`
	DataDir                  string                  `json:"dataDir"`
	LogDir                   string                  `json:"logDir"`
	ManagementPort           int                     `json:"managementPort"`
	StartAfterInstall        bool                    `json:"startAfterInstall"`
	AuthorizationTrustKeySet map[string]string       `json:"authorizationTrustKeySet,omitempty"`
	UpgradeTrustKeySet       map[string]string       `json:"upgradeTrustKeySet,omitempty"`
	ReleaseTrustKeySet       map[string]string       `json:"releaseTrustKeySet,omitempty"`
	Artifacts                []compatInstallArtifact `json:"artifacts"`
}

type compatInstallArtifact struct {
	Name       string `json:"name"`
	TargetPath string `json:"targetPath"`
	URL        string `json:"url"`
	SHA256     string `json:"sha256"`
}

type compatServiceInstallMetadata struct {
	ServiceName          string `json:"serviceName"`
	DisplayName          string `json:"displayName"`
	InstallRoot          string `json:"installRoot"`
	ConfigPath           string `json:"configPath"`
	DataDir              string `json:"dataDir"`
	LogDir               string `json:"logDir"`
	BinaryPath           string `json:"binaryPath"`
	Runtime              string `json:"runtime"`
	Toolchain            string `json:"toolchain"`
	ProductLine          string `json:"productLine"`
	CompatibilityProfile string `json:"compatibilityProfile"`
	InstalledAt          string `json:"installedAt"`
	Mode                 string `json:"mode"`
}

type compatInstallOptions struct {
	ManifestURL string
	NoStart     bool
}

func handleInstall(args []string) error {
	opts, err := parseCompatInstallArgs(args)
	if err != nil {
		return err
	}
	if err := ensureWindowsAdminPrivileges(); err != nil {
		return err
	}

	client := newCompatDirectHTTPClient()
	fmt.Printf("[GCAC] Fetching install manifest...\n")
	manifestBytes, err := fetchURLWithRetry(client, opts.ManifestURL, 4*1024*1024)
	if err != nil {
		return fmt.Errorf("download install manifest failed: %w", err)
	}
	var manifest compatInstallManifest
	if err := json.Unmarshal(manifestBytes, &manifest); err != nil {
		return fmt.Errorf("invalid install manifest JSON: %w", err)
	}
	normalizeCompatInstallManifest(&manifest)
	if err := validateCompatInstallManifest(&manifest); err != nil {
		return err
	}

	if opts.NoStart {
		manifest.StartAfterInstall = false
	}

	selfPath, _ := os.Executable()
	selfSHA256, _ := fileSHA256Hex(selfPath)

	// Stage binaries in a temporary directory before stopping the existing service,
	// so any download or checksum error leaves the existing installation untouched.
	stageDir, err := os.MkdirTemp("", "gcac-compat-stage-")
	if err != nil {
		return fmt.Errorf("create staging directory failed: %w", err)
	}
	defer os.RemoveAll(stageDir)

	stagedFiles := make(map[string]string, len(manifest.Artifacts))
	for _, artifact := range manifest.Artifacts {
		targetRel := cleanRelativeInstallTarget(artifact.TargetPath)
		if targetRel == "" {
			return fmt.Errorf("invalid artifact target path: %s", artifact.TargetPath)
		}
		stagePath := filepath.Join(stageDir, filepath.FromSlash(targetRel))
		if err := os.MkdirAll(filepath.Dir(stagePath), 0o755); err != nil {
			return err
		}
		if selfPath != "" && selfSHA256 != "" && strings.EqualFold(selfSHA256, artifact.SHA256) {
			fmt.Printf("[GCAC] Reusing verified local binary: %s\n", artifact.Name)
			if err := copyFileContents(selfPath, stagePath); err != nil {
				return fmt.Errorf("stage local binary %s failed: %w", artifact.Name, err)
			}
		} else {
			fmt.Printf("[GCAC] Downloading %s...\n", artifact.Name)
			data, downloadErr := fetchURLWithRetry(client, artifact.URL, compatMaxArtifactSize)
			if downloadErr != nil {
				return fmt.Errorf("download artifact %s failed: %w", artifact.Name, downloadErr)
			}
			actualSum := sha256.Sum256(data)
			actualHex := hex.EncodeToString(actualSum[:])
			if !strings.EqualFold(actualHex, strings.TrimSpace(artifact.SHA256)) {
				return fmt.Errorf("artifact %s SHA-256 mismatch: expected=%s actual=%s", artifact.Name, artifact.SHA256, actualHex)
			}
			if err := os.WriteFile(stagePath, data, 0o755); err != nil {
				return fmt.Errorf("write staged artifact %s failed: %w", artifact.Name, err)
			}
		}
		stagedFiles[targetRel] = stagePath
	}

	fmt.Printf("[GCAC] Preparing directories and stopping existing service (if any)...\n")
	if err := stopAndDeleteWindowsServiceIfPresent(manifest.ServiceName); err != nil {
		return err
	}

	policyDir := filepath.Join(manifest.DataDir, "policy")
	for _, dir := range []string{
		manifest.InstallRoot,
		filepath.Join(manifest.InstallRoot, "plugins"),
		manifest.ConfigDir,
		manifest.DataDir,
		manifest.LogDir,
		policyDir,
	} {
		if err := os.MkdirAll(dir, 0o755); err != nil {
			return fmt.Errorf("create directory %s failed: %w", dir, err)
		}
	}

	if err := applyCompatPolicyDirectoryACL(policyDir); err != nil {
		return err
	}

	for targetRel, stagePath := range stagedFiles {
		destination := filepath.Join(manifest.InstallRoot, filepath.FromSlash(targetRel))
		if err := os.MkdirAll(filepath.Dir(destination), 0o755); err != nil {
			return err
		}
		if err := copyFileContents(stagePath, destination); err != nil {
			return fmt.Errorf("install binary %s failed: %w", destination, err)
		}
	}

	agentTarget := filepath.Join(manifest.InstallRoot, "GCAC.WindowsCompatibilityAgent.exe")
	configPath := filepath.Join(manifest.ConfigDir, "agent.config.json")
	if existingKey := readExistingAgentKey(configPath); existingKey != "" {
		manifest.AgentKey = existingKey
	}

	// Remove stale trust material so the freshly configured agent enrolls cleanly.
	_ = os.Remove(filepath.Join(policyDir, "agent-trust-material.json"))

	agentCfg := buildCompatAgentConfigFromManifest(&manifest, configPath, policyDir)
	configBytes, err := json.MarshalIndent(agentCfg, "", "  ")
	if err != nil {
		return err
	}
	if err := os.WriteFile(configPath, append(configBytes, '\n'), 0o600); err != nil {
		return fmt.Errorf("write agent.config.json failed: %w", err)
	}

	metadataPath := filepath.Join(filepath.Dir(manifest.ConfigDir), "service.install.json")
	metadata := buildCompatInstallMetadata(&manifest, agentTarget, configPath)
	metadataBytes, err := json.MarshalIndent(metadata, "", "  ")
	if err != nil {
		return err
	}
	if err := os.WriteFile(metadataPath, append(metadataBytes, '\n'), 0o644); err != nil {
		return fmt.Errorf("write service.install.json failed: %w", err)
	}

	fmt.Printf("[GCAC] Configuring firewall rule (TCP %d)...\n", manifest.ManagementPort)
	if err := configureCompatFirewallRule(agentTarget, manifest.ManagementPort); err != nil {
		return err
	}

	fmt.Printf("[GCAC] Registering Windows service %s...\n", manifest.ServiceName)
	serviceCommand := fmt.Sprintf(`"%s" service run --config="%s"`, agentTarget, configPath)
	if err := registerCompatWindowsService(manifest.ServiceName, manifest.DisplayName, serviceCommand, manifest.GatewayProxyURL); err != nil {
		return err
	}

	if manifest.StartAfterInstall {
		fmt.Printf("[GCAC] Starting Windows service %s...\n", manifest.ServiceName)
		if err := startCompatWindowsService(manifest.ServiceName); err != nil {
			return err
		}
	}

	fmt.Printf("GCAC Windows Compatibility Go Agent installed: %s\n", manifest.ServiceName)
	return nil
}

func handleUninstall(args []string) error {
	serviceName := defaultCompatServiceName
	installRoot := defaultCompatInstallRoot
	for i := 0; i < len(args); i++ {
		arg := strings.TrimSpace(args[i])
		switch {
		case strings.HasPrefix(arg, "--service-name="):
			serviceName = strings.TrimSpace(strings.TrimPrefix(arg, "--service-name="))
		case arg == "--service-name" && i+1 < len(args):
			i++
			serviceName = strings.TrimSpace(args[i])
		case strings.HasPrefix(arg, "--install-root="):
			installRoot = strings.TrimSpace(strings.TrimPrefix(arg, "--install-root="))
		case arg == "--install-root" && i+1 < len(args):
			i++
			installRoot = strings.TrimSpace(args[i])
		}
	}
	if err := ensureWindowsAdminPrivileges(); err != nil {
		return err
	}
	if err := stopAndDeleteWindowsServiceIfPresent(serviceName); err != nil {
		return err
	}
	removeCompatFirewallRule()
	if selfPath, err := os.Executable(); err == nil {
		cleanedSelf := strings.ToLower(filepath.Clean(selfPath))
		cleanedRoot := strings.ToLower(filepath.Clean(installRoot))
		if !strings.HasPrefix(cleanedSelf, cleanedRoot+string(filepath.Separator)) && cleanedSelf != cleanedRoot {
			_ = os.RemoveAll(installRoot)
		}
	}
	fmt.Printf("GCAC Windows Compatibility Go Agent uninstalled: %s\n", serviceName)
	return nil
}

func parseCompatInstallArgs(args []string) (compatInstallOptions, error) {
	var opts compatInstallOptions
	var baseURL string
	var token string
	var positional []string

	for i := 0; i < len(args); i++ {
		arg := strings.TrimSpace(args[i])
		switch {
		case arg == "":
			continue
		case arg == "--no-start":
			opts.NoStart = true
		case strings.HasPrefix(arg, "--manifest-url="):
			opts.ManifestURL = strings.TrimSpace(strings.TrimPrefix(arg, "--manifest-url="))
		case arg == "--manifest-url" && i+1 < len(args):
			i++
			opts.ManifestURL = strings.TrimSpace(args[i])
		case strings.HasPrefix(arg, "--url=") || strings.HasPrefix(arg, "--base-url="):
			baseURL = strings.TrimSpace(arg[strings.Index(arg, "=")+1:])
		case (arg == "--url" || arg == "--base-url") && i+1 < len(args):
			i++
			baseURL = strings.TrimSpace(args[i])
		case strings.HasPrefix(arg, "--token="):
			token = strings.TrimSpace(strings.TrimPrefix(arg, "--token="))
		case arg == "--token" && i+1 < len(args):
			i++
			token = strings.TrimSpace(args[i])
		case strings.HasPrefix(arg, "-"):
			return opts, fmt.Errorf("unknown install flag: %s", arg)
		default:
			positional = append(positional, arg)
		}
	}

	if opts.ManifestURL == "" {
		switch {
		case baseURL != "" && token != "":
			opts.ManifestURL = buildCompatManifestURL(baseURL, token)
		case len(positional) >= 2:
			opts.ManifestURL = buildCompatManifestURL(positional[0], positional[1])
		case len(positional) == 1:
			opts.ManifestURL = positional[0]
		default:
			return opts, errors.New("usage: GCAC.WindowsCompatibilityAgent.exe install <baseUrl> <token>")
		}
	}

	parsed, err := url.Parse(opts.ManifestURL)
	if err != nil || (parsed.Scheme != "http" && parsed.Scheme != "https") || strings.TrimSpace(parsed.Host) == "" {
		return opts, fmt.Errorf("invalid install URL: %s", opts.ManifestURL)
	}
	return opts, nil
}

func buildCompatManifestURL(baseURL string, token string) string {
	trimmed := strings.TrimRight(strings.TrimSpace(baseURL), "/")
	return trimmed + "/agent-install/compat-manifest?token=" + url.QueryEscape(strings.TrimSpace(token))
}

func normalizeCompatInstallManifest(manifest *compatInstallManifest) {
	if strings.TrimSpace(manifest.ServiceName) == "" {
		manifest.ServiceName = defaultCompatServiceName
	}
	if strings.TrimSpace(manifest.DisplayName) == "" {
		manifest.DisplayName = defaultCompatDisplayName
	}
	if strings.TrimSpace(manifest.InstallRoot) == "" {
		manifest.InstallRoot = defaultCompatInstallRoot
	}
	if strings.TrimSpace(manifest.ConfigDir) == "" {
		manifest.ConfigDir = defaultCompatConfigDir
	}
	if strings.TrimSpace(manifest.DataDir) == "" {
		manifest.DataDir = defaultCompatDataDir
	}
	if strings.TrimSpace(manifest.LogDir) == "" {
		manifest.LogDir = defaultCompatLogDir
	}
	if manifest.ManagementPort <= 0 {
		manifest.ManagementPort = defaultManagementPort
	}
}

func validateCompatInstallManifest(manifest *compatInstallManifest) error {
	if strings.TrimSpace(manifest.TenantID) == "" {
		return errors.New("install manifest missing tenantId")
	}
	if strings.TrimSpace(manifest.AgentKey) == "" {
		return errors.New("install manifest missing agentKey")
	}
	if strings.TrimSpace(manifest.EnrollmentToken) == "" {
		return errors.New("install manifest missing enrollmentToken")
	}
	if strings.TrimSpace(manifest.ControlPlaneURL) == "" {
		return errors.New("install manifest missing controlPlaneUrl")
	}
	requiredTargets := map[string]bool{
		"GCAC.WindowsCompatibilityAgent.exe":     false,
		"gcac-agent-updater.exe":                 false,
		"plugins/windows-runtime-discovery.exe":  false,
		"plugins/web-iis-agent-side-plugin.exe":  false,
	}
	for _, artifact := range manifest.Artifacts {
		target := cleanRelativeInstallTarget(artifact.TargetPath)
		if target == "" {
			return fmt.Errorf("install manifest contains invalid targetPath: %s", artifact.TargetPath)
		}
		if !isSHA256Hex(strings.ToLower(strings.TrimSpace(artifact.SHA256))) {
			return fmt.Errorf("install manifest artifact %s has invalid sha256", artifact.Name)
		}
		if strings.TrimSpace(artifact.URL) == "" {
			return fmt.Errorf("install manifest artifact %s missing url", artifact.Name)
		}
		if _, tracked := requiredTargets[target]; tracked {
			requiredTargets[target] = true
		}
	}
	for target, present := range requiredTargets {
		if !present {
			return fmt.Errorf("install manifest missing required Go artifact: %s", target)
		}
	}
	return nil
}

func cleanRelativeInstallTarget(target string) string {
	normalized := strings.ReplaceAll(strings.TrimSpace(target), `\`, "/")
	normalized = strings.TrimPrefix(normalized, "./")
	if normalized == "" || strings.HasPrefix(normalized, "/") || strings.Contains(normalized, "..") || strings.Contains(normalized, ":") {
		return ""
	}
	return normalized
}

func buildCompatAgentConfigFromManifest(manifest *compatInstallManifest, configPath string, policyDir string) AgentConfig {
	var cfg AgentConfig
	cfg.SchemaVersion = "compatibility-agent.go.windows.config.v1"
	cfg.TenantID = manifest.TenantID
	cfg.AgentKey = manifest.AgentKey
	cfg.EnrollmentToken = manifest.EnrollmentToken
	cfg.Zone = manifest.Zone
	cfg.ControlPlane = manifest.ControlPlaneURL
	cfg.GatewayID = manifest.GatewayID
	cfg.GatewayProxyURL = manifest.GatewayProxyURL
	cfg.Heartbeat = 10
	cfg.TaskPollIntervalSeconds = defaultTaskPoll
	cfg.HealthCheckIntervalSeconds = defaultHealthPoll
	cfg.OfflineTimeoutSeconds = defaultOfflineTTL
	cfg.ManagementListenAddress = "0.0.0.0"
	cfg.ManagementPort = manifest.ManagementPort
	cfg.AuthorizationMaterialPath = filepath.Join(policyDir, "agent-trust-material.json")
	cfg.AuthorizationTrustKeySet = manifest.AuthorizationTrustKeySet
	cfg.UpgradeTrustKeySet = manifest.UpgradeTrustKeySet
	cfg.ReleaseTrustKeySet = manifest.ReleaseTrustKeySet
	cfg.ReceiptKeyID = "agent-receipt-key-id"
	cfg.ReceiptSigningKeyPath = filepath.Join(policyDir, "agent-receipt-signing-key.bin")
	cfg.ReceiptKeySetPath = filepath.Join(policyDir, "agent-receipt-keyset.json")
	cfg.Paths.Windows.ConfigPath = configPath
	cfg.Paths.Windows.DataDir = manifest.DataDir
	cfg.Paths.Windows.LogDir = manifest.LogDir
	cfg.Service.Name = manifest.ServiceName
	cfg.Service.DisplayName = manifest.DisplayName
	return cfg
}

func buildCompatInstallMetadata(manifest *compatInstallManifest, binaryPath string, configPath string) compatServiceInstallMetadata {
	return compatServiceInstallMetadata{
		ServiceName:          manifest.ServiceName,
		DisplayName:          manifest.DisplayName,
		InstallRoot:          manifest.InstallRoot,
		ConfigPath:           configPath,
		DataDir:              manifest.DataDir,
		LogDir:               manifest.LogDir,
		BinaryPath:           binaryPath,
		Runtime:              "go",
		Toolchain:            "go1.20",
		ProductLine:          "windows-compat-full-agent",
		CompatibilityProfile: "windows-server-2008-r2-to-2012-r2",
		InstalledAt:          time.Now().UTC().Format(time.RFC3339),
		Mode:                 "windows-service-go-native-install",
	}
}

func readExistingAgentKey(configPath string) string {
	raw, err := os.ReadFile(configPath)
	if err != nil {
		return ""
	}
	raw = []byte(strings.TrimPrefix(string(raw), "\ufeff"))
	var existing struct {
		AgentKey string `json:"agentKey"`
	}
	if err := json.Unmarshal(raw, &existing); err != nil {
		return ""
	}
	return strings.TrimSpace(existing.AgentKey)
}

func newCompatDirectHTTPClient() *http.Client {
	transport := http.DefaultTransport.(*http.Transport).Clone()
	// Bootstrap downloads must connect directly to the control plane and ignore stale proxy env vars.
	transport.Proxy = nil
	return &http.Client{
		Transport: transport,
		Timeout:   compatInstallHTTPTimeout,
	}
}

func fetchURLWithRetry(client *http.Client, targetURL string, maxBytes int64) ([]byte, error) {
	var lastErr error
	for attempt := 1; attempt <= compatInstallMaxAttempts; attempt++ {
		req, err := http.NewRequest(http.MethodGet, targetURL, nil)
		if err != nil {
			return nil, err
		}
		resp, err := client.Do(req)
		if err == nil {
			body, readErr := io.ReadAll(io.LimitReader(resp.Body, maxBytes+1))
			_ = resp.Body.Close()
			if readErr == nil && resp.StatusCode >= 200 && resp.StatusCode < 300 {
				if int64(len(body)) > maxBytes {
					return nil, fmt.Errorf("response from %s exceeds size limit (%d bytes)", targetURL, maxBytes)
				}
				return body, nil
			}
			if readErr != nil {
				lastErr = readErr
			} else {
				lastErr = fmt.Errorf("HTTP %d: %s", resp.StatusCode, strings.TrimSpace(string(body)))
				// Do not retry 4xx errors such as expired/consumed install tokens.
				if resp.StatusCode >= 400 && resp.StatusCode < 500 {
					return nil, lastErr
				}
			}
		} else {
			lastErr = err
		}
		if attempt < compatInstallMaxAttempts {
			time.Sleep(time.Duration(attempt) * time.Second)
		}
	}
	return nil, lastErr
}

func fileSHA256Hex(path string) (string, error) {
	if strings.TrimSpace(path) == "" {
		return "", errors.New("empty path")
	}
	f, err := os.Open(path)
	if err != nil {
		return "", err
	}
	defer f.Close()
	h := sha256.New()
	if _, err := io.Copy(h, f); err != nil {
		return "", err
	}
	return hex.EncodeToString(h.Sum(nil)), nil
}

func copyFileContents(src string, dst string) error {
	in, err := os.Open(src)
	if err != nil {
		return err
	}
	defer in.Close()

	tmp := dst + ".tmp"
	out, err := os.OpenFile(tmp, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0o755)
	if err != nil {
		return err
	}
	if _, err := io.Copy(out, in); err != nil {
		_ = out.Close()
		_ = os.Remove(tmp)
		return err
	}
	if err := out.Close(); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	if err := os.Rename(tmp, dst); err != nil {
		_ = os.Remove(dst)
		if renameErr := os.Rename(tmp, dst); renameErr != nil {
			_ = os.Remove(tmp)
			return renameErr
		}
	}
	return nil
}
