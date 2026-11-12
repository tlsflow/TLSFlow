package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"crypto/x509"
	"encoding/hex"
	"encoding/json"
	"encoding/pem"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/signal"
	"path/filepath"
	"regexp"
	"runtime"
	"sort"
	"strings"
	"sync"
	"syscall"
	"time"

	keystore "github.com/pavlo-v-chernykh/keystore-go/v4"
	pkcs12 "software.sslmate.com/src/go-pkcs12"

	coreControlPlane "gcac/linux-go-full-agent/internal/core/controlplane"
	coreRegistry "gcac/linux-go-full-agent/internal/core/registry"
	coreRuntime "gcac/linux-go-full-agent/internal/core/runtime"
	linuxFacts "gcac/linux-go-full-agent/internal/platform/linux/facts"
)

type registerRequest struct {
	AgentKey           string   `json:"agentKey"`
	MachineID          string   `json:"machineId,omitempty"`
	Hostname           string   `json:"hostname"`
	Version            string   `json:"version"`
	OSType             string   `json:"osType"`
	Arch               string   `json:"arch,omitempty"`
	IPAddress          string   `json:"ipAddress,omitempty"`
	ManagementEndpoint string   `json:"managementEndpoint,omitempty"`
	GatewayID          string   `json:"gatewayId,omitempty"`
	GatewayProxyURL    string   `json:"gatewayProxyUrl,omitempty"`
	LinuxDistribution  string   `json:"linuxDistribution,omitempty"`
	OSVersion          string   `json:"osVersion,omitempty"`
	Labels             []string `json:"labels,omitempty"`
	EnrollmentToken    string   `json:"enrollmentToken,omitempty"`
	// ConnectionSwitch 表示已存在 Agent 的连接候选预检，不能重新套用安装会话意图。
	ConnectionSwitch bool   `json:"connectionSwitch,omitempty"`
	Zone             string `json:"zone,omitempty"`
}

type registerResponse struct {
	ID            string                  `json:"id"`
	TrustMaterial *agentTrustMaterialWire `json:"trustMaterial,omitempty"`
}

// 控制面只下发公钥和绑定策略，私钥从不离开本机 Authority。
type agentTrustMaterialWire struct {
	MaterialVersion           string                              `json:"materialVersion"`
	IssuedAt                  string                              `json:"issuedAt"`
	ValidUntil                string                              `json:"validUntil"`
	CapabilityKeySet          map[string]string                   `json:"capabilityKeySet"`
	PolicyAuthorityKeySet     map[string]string                   `json:"policyAuthorityKeySet"`
	LocalPolicy               agentLocalPolicyWire                `json:"localPolicy"`
	LocalPolicyAuthorityKeyID string                              `json:"localPolicyAuthorityKeyId"`
	LocalPolicySignature      string                              `json:"localPolicySignature"`
	ProvisionedLocalPolicy    *signedAgentLocalPolicyMaterialWire `json:"provisionedLocalPolicy,omitempty"`
}

var agentTrustMaterialState = struct {
	mu       sync.RWMutex
	material *agentTrustMaterialWire
}{}

type agentLocalPolicyWire struct {
	PolicyVersion   string                   `json:"policyVersion"`
	AgentID         string                   `json:"agentId"`
	AuthorityKeyIDs []string                 `json:"authorityKeyIds"`
	AllowedActions  []string                 `json:"allowedActions"`
	PathRules       []agentLocalPathRuleWire `json:"pathRules"`
	ServiceRules    []string                 `json:"serviceRules"`
	CommandRules    []any                    `json:"commandRules"`
	Disabled        bool                     `json:"disabled"`
	UpdatedAt       string                   `json:"updatedAt"`
}

type agentLocalPathRuleWire struct {
	Prefix     string   `json:"prefix"`
	Operations []string `json:"operations"`
}

// provisioning 材料由 Policy Authority 签名，只包含当前 Agent 的稳定能力上限。
type signedAgentLocalPolicyMaterialWire struct {
	MaterialVersion string               `json:"materialVersion"`
	TenantID        string               `json:"tenantId"`
	AgentID         string               `json:"agentId"`
	LocalPolicy     agentLocalPolicyWire `json:"localPolicy"`
	AuthorityKeyID  string               `json:"authorityKeyId"`
	Signature       string               `json:"signature"`
}

type heartbeatRequest struct {
	AgentID            string                  `json:"agentId"`
	Version            string                  `json:"version"`
	ManagementEndpoint string                  `json:"managementEndpoint,omitempty"`
	RuntimeHealth      *heartbeatRuntimeHealth `json:"runtimeHealth,omitempty"`
	TaskSummary        struct {
		Running   int `json:"running"`
		Queued    int `json:"queued"`
		Succeeded int `json:"succeeded,omitempty"`
		Failed    int `json:"failed,omitempty"`
	} `json:"taskSummary"`
}

type heartbeatRuntimeHealth struct {
	ModelVersion         string               `json:"modelVersion"`
	Status               string               `json:"status"`
	PendingResultCount   int                  `json:"pendingResultCount"`
	RecoverableTaskCount int                  `json:"recoverableTaskCount,omitempty"`
	LastRecoveryAt       string               `json:"lastRecoveryAt,omitempty"`
	LastTaskPollAt       string               `json:"lastTaskPollAt,omitempty"`
	LastTaskResultAt     string               `json:"lastTaskResultAt,omitempty"`
	LastSelfCheckAt      string               `json:"lastSelfCheckAt,omitempty"`
	LastError            string               `json:"lastError,omitempty"`
	DegradedReasons      []string             `json:"degradedReasons,omitempty"`
	FailureCounts        runtimeFailureCounts `json:"failureCounts"`
}

type runtimeFailureCounts struct {
	Heartbeat int `json:"heartbeat,omitempty"`
	TaskPoll  int `json:"taskPoll,omitempty"`
	Recovery  int `json:"recovery,omitempty"`
}

type apiErrorResponse struct {
	Message   string `json:"message"`
	ErrorCode string `json:"errorCode"`
}

type runtimeState struct {
	AgentID  string
	Hostname string
	Version  string
}

type agentTaskEnvelope struct {
	ID              string         `json:"id"`
	AgentID         string         `json:"agentId"`
	ExecutionRunID  string         `json:"executionRunId"`
	ExecutionStepID string         `json:"executionStepId"`
	IdempotencyKey  string         `json:"idempotencyKey"`
	Payload         map[string]any `json:"payload"`
	Status          string         `json:"status"`
	LeaseID         string         `json:"leaseId,omitempty"`
	Result          map[string]any `json:"result,omitempty"`
}

// directDiscoveryResponse 是管理端口唯一允许执行的直接操作返回值。
// 重新发现没有写效果，但仍必须经过 Agent v2 的签名授权校验。
type directDiscoveryResponse struct {
	Success      bool           `json:"success"`
	ErrorCode    string         `json:"errorCode,omitempty"`
	ErrorMessage string         `json:"errorMessage,omitempty"`
	Detail       map[string]any `json:"detail,omitempty"`
}

type connectionSwitchResponse struct {
	Success           bool   `json:"success"`
	ErrorCode         string `json:"errorCode,omitempty"`
	ErrorMessage      string `json:"errorMessage,omitempty"`
	GatewayID         string `json:"gatewayId,omitempty"`
	PreviousGatewayID string `json:"previousGatewayId,omitempty"`
	Status            string `json:"status,omitempty"`
}

const fullWebDiscoveryScope = "FULL_WEB_DISCOVERY"

type ackTaskRequest struct {
	AgentID string `json:"agentId"`
	TaskID  string `json:"taskId"`
	LeaseID string `json:"leaseId"`
}

type submitResultRequest struct {
	AgentID      string         `json:"agentId"`
	TaskID       string         `json:"taskId"`
	LeaseID      string         `json:"leaseId"`
	Success      bool           `json:"success"`
	ErrorCode    string         `json:"errorCode,omitempty"`
	ErrorMessage string         `json:"errorMessage,omitempty"`
	Detail       map[string]any `json:"detail,omitempty"`
}

type submitRuntimeLogRequest struct {
	AgentID   string         `json:"agentId"`
	Category  string         `json:"category"`
	Level     string         `json:"level,omitempty"`
	Summary   string         `json:"summary"`
	Detail    map[string]any `json:"detail,omitempty"`
	EmittedAt string         `json:"emittedAt,omitempty"`
}

type runtimeCounters struct {
	Running   int `json:"running"`
	Queued    int `json:"queued"`
	Succeeded int `json:"succeeded"`
	Failed    int `json:"failed"`
}

type rescanState struct {
	mu      sync.Mutex
	Running bool
}

type runtimeStatusSnapshot struct {
	SchemaVersion                string          `json:"schemaVersion"`
	UpdatedAt                    string          `json:"updatedAt"`
	State                        string          `json:"state"`
	StartedAt                    string          `json:"startedAt,omitempty"`
	StoppedAt                    string          `json:"stoppedAt,omitempty"`
	AgentID                      string          `json:"agentId,omitempty"`
	ServiceName                  string          `json:"serviceName,omitempty"`
	LastHeartbeatAt              string          `json:"lastHeartbeatAt,omitempty"`
	LastTaskPollAt               string          `json:"lastTaskPollAt,omitempty"`
	LastTaskResultAt             string          `json:"lastTaskResultAt,omitempty"`
	LastRecoveryAt               string          `json:"lastRecoveryAt,omitempty"`
	LastSelfCheckAt              string          `json:"lastSelfCheckAt,omitempty"`
	LastError                    string          `json:"lastError,omitempty"`
	ConsecutiveHeartbeatFailures int             `json:"consecutiveHeartbeatFailures"`
	ConsecutiveTaskPollFailures  int             `json:"consecutiveTaskPollFailures"`
	ConsecutiveRecoveryFailures  int             `json:"consecutiveRecoveryFailures"`
	PendingResultCount           int             `json:"pendingResultCount"`
	RecoverableTaskCount         int             `json:"recoverableTaskCount"`
	TaskCounters                 runtimeCounters `json:"taskCounters"`
}

type pendingTaskResult struct {
	TaskID       string         `json:"taskId"`
	LeaseID      string         `json:"leaseId"`
	Success      bool           `json:"success"`
	ErrorCode    string         `json:"errorCode,omitempty"`
	ErrorMessage string         `json:"errorMessage,omitempty"`
	Detail       map[string]any `json:"detail,omitempty"`
	Reported     bool           `json:"reported"`
	StagedAt     string         `json:"stagedAt"`
	ReportedAt   string         `json:"reportedAt,omitempty"`
}

type resultLedger struct {
	path  string
	mu    sync.Mutex
	Items map[string]pendingTaskResult `json:"items"`
}

type capabilityReportRequest struct {
	AgentID            string               `json:"agentId"`
	CompatibilityLevel string               `json:"compatibilityLevel,omitempty"`
	Capabilities       []reportedCapability `json:"capabilities"`
}

type reportedCapability struct {
	CapabilityKey string         `json:"capabilityKey"`
	Value         any            `json:"value"`
	Confidence    float64        `json:"confidence"`
	Evidence      map[string]any `json:"evidence,omitempty"`
}

// 管理监听只提供健康检查、受控本地升级和经过 Agent v2 授权的 Web 重新发现。
// 计划执行和任意命令仍只能走异步任务队列。
func startManagementServer(
	config *AgentConfig,
	identity runtimeIdentity,
	executeDiscovery func(context.Context, map[string]any) directDiscoveryResponse,
	optionalHandlers ...any,
) (*http.Server, string, error) {
	var switchConnection func(context.Context, map[string]any) connectionSwitchResponse
	var upgradeHandlers []func(context.Context, map[string]any) directUpgradeResponse
	for _, candidate := range optionalHandlers {
		switch value := candidate.(type) {
		case func(context.Context, map[string]any) connectionSwitchResponse:
			switchConnection = value
		case func(context.Context, map[string]any) directUpgradeResponse:
			upgradeHandlers = append(upgradeHandlers, value)
		}
	}
	listenAddress := net.JoinHostPort(effectiveManagementListenAddress(config), fmt.Sprintf("%d", effectiveManagementPort(config)))
	listener, err := net.Listen("tcp", listenAddress)
	if err != nil {
		return nil, "", fmt.Errorf("管理 TCP 监听启动失败 %s: %w", listenAddress, err)
	}
	server := &http.Server{
		ReadHeaderTimeout: 5 * time.Second,
		WriteTimeout:      15 * time.Minute,
		Handler: http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
			if request.Method == http.MethodGet && (request.URL.Path == "/api/v1/control/health" || request.URL.Path == "/healthz") {
				writer.Header().Set("Content-Type", "application/json")
				hostname, _ := os.Hostname()
				_ = json.NewEncoder(writer).Encode(map[string]any{"success": true, "status": "healthy", "agentVersion": agentVersion, "hostname": hostname, "managementEndpoint": managementEndpointForIdentity(identity, config)})
				return
			}
			if request.Method == http.MethodGet && request.URL.Path == "/api/v1/control/upgrade/status" {
				status := reconcileCompletedUpgradeStatus(config, loadUpgradeStatus(config))
				requestedTransactionID := strings.TrimSpace(request.URL.Query().Get("transactionId"))
				if requestedTransactionID != "" && status.TransactionID != requestedTransactionID {
					writeUpgradeResponse(writer, http.StatusConflict, directUpgradeResponse{
						ErrorCode:     "AGENT_UPGRADE_STATUS_IDENTITY_MISMATCH",
						ErrorMessage:  "查询的升级事务与 Agent 当前事务不匹配",
						TransactionID: status.TransactionID,
						Status:        status.Status,
					})
					return
				}
				writeUpgradeStatusResponse(writer, status)
				return
			}
			if request.Method == http.MethodPost && request.URL.Path == "/api/v1/control/upgrade" {
				if len(upgradeHandlers) == 0 || upgradeHandlers[0] == nil {
					writeUpgradeResponse(writer, http.StatusServiceUnavailable, directUpgradeResponse{ErrorCode: "AGENT_UPGRADE_UNAVAILABLE", ErrorMessage: "Agent 升级运行时尚未装配"})
					return
				}
				defer request.Body.Close()
				var payload map[string]any
				decoder := json.NewDecoder(http.MaxBytesReader(writer, request.Body, 1<<20))
				if err := decoder.Decode(&payload); err != nil || payload == nil {
					writeUpgradeResponse(writer, http.StatusBadRequest, directUpgradeResponse{ErrorCode: "AGENT_UPGRADE_INVALID", ErrorMessage: "升级请求不是有效 JSON"})
					return
				}
				requestCtx, cancel := context.WithTimeout(request.Context(), 15*time.Minute)
				defer cancel()
				result := upgradeHandlers[0](requestCtx, payload)
				writeUpgradeResponse(writer, directUpgradeHTTPStatus(result), result)
				return
			}
			if request.Method == http.MethodPost && request.URL.Path == "/api/v1/control/connection" {
				if switchConnection == nil {
					writeConnectionSwitchResponse(writer, http.StatusServiceUnavailable, connectionSwitchResponse{ErrorCode: "AGENT_CONNECTION_SWITCH_UNAVAILABLE", ErrorMessage: "Agent 运行时尚未完成注册"})
					return
				}
				defer request.Body.Close()
				var payload map[string]any
				decoder := json.NewDecoder(http.MaxBytesReader(writer, request.Body, 1<<20))
				if err := decoder.Decode(&payload); err != nil || payload == nil {
					writeConnectionSwitchResponse(writer, http.StatusBadRequest, connectionSwitchResponse{ErrorCode: "AGENT_CONNECTION_SWITCH_INVALID", ErrorMessage: "连接切换请求不是有效 JSON"})
					return
				}
				result := switchConnection(request.Context(), payload)
				status := http.StatusOK
				if !result.Success {
					status = http.StatusBadRequest
				}
				writeConnectionSwitchResponse(writer, status, result)
				return
			}
			if request.Method != http.MethodPost || request.URL.Path != "/api/v1/control/discovery" {
				writer.Header().Set("Allow", "GET, POST")
				http.Error(writer, "management endpoint only supports health checks, local upgrades and direct web discovery", http.StatusNotFound)
				return
			}
			if executeDiscovery == nil {
				writeDirectDiscoveryResponse(writer, http.StatusServiceUnavailable, directDiscoveryResponse{
					ErrorCode: "AGENT_DIRECT_DISCOVERY_UNAVAILABLE", ErrorMessage: "Agent 运行时尚未完成注册",
				})
				return
			}
			defer request.Body.Close()
			var payload map[string]any
			decoder := json.NewDecoder(http.MaxBytesReader(writer, request.Body, 1<<20))
			if err := decoder.Decode(&payload); err != nil || payload == nil {
				writeDirectDiscoveryResponse(writer, http.StatusBadRequest, directDiscoveryResponse{
					ErrorCode: "AGENT_DIRECT_DISCOVERY_INVALID", ErrorMessage: "直接重新发现请求不是有效 JSON",
				})
				return
			}
			result := executeDiscovery(request.Context(), payload)
			status := http.StatusOK
			if !result.Success {
				status = http.StatusBadRequest
			}
			writeDirectDiscoveryResponse(writer, status, result)
		}),
	}
	go func() {
		if serveErr := server.Serve(listener); serveErr != nil && !errors.Is(serveErr, http.ErrServerClosed) {
			fmt.Fprintf(os.Stderr, "[management] listener stopped: %v\n", serveErr)
		}
	}()
	return server, managementEndpointForIdentity(identity, config), nil
}

func writeConnectionSwitchResponse(writer http.ResponseWriter, status int, response connectionSwitchResponse) {
	writer.Header().Set("Content-Type", "application/json")
	writer.WriteHeader(status)
	_ = json.NewEncoder(writer).Encode(response)
}

func writeDirectDiscoveryResponse(writer http.ResponseWriter, status int, response directDiscoveryResponse) {
	writer.Header().Set("Content-Type", "application/json")
	writer.WriteHeader(status)
	_ = json.NewEncoder(writer).Encode(response)
}

func managementEndpointForIdentity(identity runtimeIdentity, config *AgentConfig) string {
	host := strings.TrimSpace(identity.PrimaryIPAddress)
	if host == "" {
		host, _ = os.Hostname()
	}
	if host == "" {
		host = "127.0.0.1"
	}
	return fmt.Sprintf("http://%s", net.JoinHostPort(host, fmt.Sprintf("%d", effectiveManagementPort(config))))
}

func handleRuntimeStatusCommand(args []string, includeChecks bool) error {
	configPath := parseConfigPath(args)
	config, err := loadConfig(configPath)
	if err != nil {
		return err
	}

	status := loadRuntimeStatusSnapshot(resolveAgentRuntimeStatusPath(config))
	ledger := loadResultLedger(resolveResultLedgerPath(config))
	checks := buildLinuxHealthChecks(config, configPath)
	status.PendingResultCount = ledger.pendingCount()
	return writeJSON(buildRuntimeStatusReport(config, status, checks, includeChecks))
}

func handleRun(args []string) error {
	configPath := parseConfigPath(args)
	config, err := loadConfig(configPath)
	if err != nil {
		return err
	}
	identity := collectRuntimeIdentity(config.ControlPlane)
	if !isValidControlPlaneURL(config.ControlPlane) {
		return errors.New("controlPlaneUrl 无效或仍是模板占位值，Linux Agent 无法启动")
	}
	if strings.TrimSpace(config.AgentKey) == "" {
		return errors.New("agentKey 不能为空，Linux Agent 无法启动")
	}
	if dataDir := strings.TrimSpace(config.Paths.Linux.DataDir); dataDir == "" {
		return errors.New("linux.dataDir 不能为空，无法装配 Agent v2 Nonce 存储")
	} else if err := configurePersistentAgentNonceStore(filepath.Join(dataDir, "ledger", "agent-v2-nonces")); err != nil {
		return err
	}
	if err := loadPersistedAgentTrustMaterial(config); err != nil {
		// 重装会保留 dataDir；旧安装的授权材料可能已经过期，或与本次
		// bootstrap 固定的信任根不同。注册接口会在成功后下发新材料，
		// 因此不能让失效缓存阻断首次注册，否则 Agent 永远无法恢复上线。
		setAgentTrustMaterial(nil)
		fmt.Fprintf(os.Stderr, "[startup] 忽略旧 Agent 授权材料，将在注册后刷新: %v\n", err)
	}

	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()

	heartbeatSeconds := effectiveHeartbeatSeconds(config)
	taskPollSeconds := effectiveTaskPollSeconds(config)
	healthCheckSeconds := effectiveHealthCheckSeconds(config)
	rescanSeconds := effectiveCapabilityRescanSeconds(config)
	rescanEnabled := effectiveCapabilityRescanEnabled(config)

	client, err := newControlPlaneHTTPClient(config)
	if err != nil {
		return err
	}
	state, err := registerAgent(ctx, client, config, identity)
	if err != nil {
		return err
	}
	counters := &runtimeCounters{}
	rescan := &rescanState{}
	var directDiscoveryMu sync.Mutex
	var connectionSwitchMu sync.Mutex
	managementServer, _, err := startManagementServer(config, identity, func(requestCtx context.Context, payload map[string]any) directDiscoveryResponse {
		directDiscoveryMu.Lock()
		defer directDiscoveryMu.Unlock()
		return executeDirectWebDiscovery(requestCtx, client, config, state, counters, rescan, payload)
	}, func(requestCtx context.Context, payload map[string]any) connectionSwitchResponse {
		connectionSwitchMu.Lock()
		defer connectionSwitchMu.Unlock()
		return executeConnectionSwitch(requestCtx, client, config, state, identity, payload)
	}, func(requestCtx context.Context, payload map[string]any) directUpgradeResponse {
		return executeLocalUpgrade(requestCtx, config, state, payload)
	})
	if err != nil {
		return err
	}
	defer managementServer.Shutdown(context.Background())
	ledger := loadResultLedger(resolveResultLedgerPath(config))
	statusPath := resolveAgentRuntimeStatusPath(config)
	status := loadRuntimeStatusSnapshot(statusPath)
	status.SchemaVersion = "gcac.agent.runtime.status.v1"
	status.State = "starting"
	status.StartedAt = time.Now().Format(time.RFC3339)
	status.StoppedAt = ""
	status.ServiceName = config.Service.Name
	status.AgentID = state.AgentID
	refreshRuntimeStatus(&status, counters, ledger)
	saveRuntimeStatusSnapshot(statusPath, status)

	fmt.Fprintf(os.Stderr, "GCAC Linux Agent running service=%s config=%s agentId=%s\n", config.Service.Name, configPath, state.AgentID)
	status.LastRecoveryAt = time.Now().Format(time.RFC3339)
	status.ConsecutiveRecoveryFailures = 0
	if err := postHeartbeat(ctx, client, config, state, counters, &status); err != nil {
		status.LastError = err.Error()
		status.ConsecutiveHeartbeatFailures++
		fmt.Fprintf(os.Stderr, "[heartbeat] first report failed: %v\n", err)
		_ = submitRuntimeLog(ctx, client, config, submitRuntimeLogRequest{
			AgentID:   state.AgentID,
			Category:  "heartbeat",
			Level:     "error",
			Summary:   "first heartbeat failed",
			Detail:    map[string]any{"error": err.Error(), "phase": "startup"},
			EmittedAt: time.Now().Format(time.RFC3339),
		})
	} else {
		status.LastHeartbeatAt = time.Now().Format(time.RFC3339)
		status.ConsecutiveHeartbeatFailures = 0
		fmt.Fprintf(os.Stderr, "[heartbeat] first report ok agent=%s agentId=%s\n", config.AgentKey, state.AgentID)
	}

	if err := reportCapabilities(ctx, client, config, state); err != nil {
		fmt.Fprintf(os.Stderr, "[capabilities] first report failed: %v\n", err)
		_ = submitRuntimeLog(ctx, client, config, submitRuntimeLogRequest{
			AgentID:   state.AgentID,
			Category:  "capability_report",
			Level:     "error",
			Summary:   "initial capability report failed",
			Detail:    map[string]any{"error": err.Error(), "phase": "startup"},
			EmittedAt: time.Now().Format(time.RFC3339),
		})
	} else {
		fmt.Fprintf(os.Stderr, "[capabilities] first report ok agent=%s agentId=%s\n", config.AgentKey, state.AgentID)
	}

	if err := recoverPendingResults(ctx, client, config, state, counters, ledger); err != nil {
		status.LastError = err.Error()
		status.ConsecutiveRecoveryFailures++
		fmt.Fprintf(os.Stderr, "[result-replay] %v\n", err)
	} else {
		status.LastRecoveryAt = time.Now().Format(time.RFC3339)
		status.ConsecutiveRecoveryFailures = 0
	}

	if err := pullAndProcessTasks(ctx, client, config, state, counters, rescan, ledger); err != nil {
		status.LastError = err.Error()
		status.ConsecutiveTaskPollFailures++
		fmt.Fprintf(os.Stderr, "[task-pull] first pull failed: %v\n", err)
	} else {
		status.LastTaskPollAt = time.Now().Format(time.RFC3339)
		status.LastTaskResultAt = status.LastTaskPollAt
		status.ConsecutiveTaskPollFailures = 0
	}
	refreshRuntimeStatus(&status, counters, ledger)
	status.State = "running"
	saveRuntimeStatusSnapshot(statusPath, status)

	rescanInterval := time.Duration(0)
	if rescanEnabled {
		rescanInterval = time.Duration(rescanSeconds) * time.Second
	}
	return coreRuntime.Run(ctx, coreRuntime.Schedule{
		Heartbeat: time.Duration(heartbeatSeconds) * time.Second,
		TaskPoll:  time.Duration(taskPollSeconds) * time.Second,
		Health:    time.Duration(healthCheckSeconds) * time.Second,
		Rescan:    rescanInterval,
	}, coreRuntime.Hooks{
		Stop: func(context.Context) {
			status.State = "stopped"
			status.StoppedAt = time.Now().Format(time.RFC3339)
			saveRuntimeStatusSnapshot(statusPath, status)
			_ = submitRuntimeLog(context.Background(), client, config, submitRuntimeLogRequest{
				AgentID:   state.AgentID,
				Category:  "heartbeat",
				Level:     "warn",
				Summary:   "agent runtime stopped",
				Detail:    map[string]any{"state": "stopped"},
				EmittedAt: time.Now().Format(time.RFC3339),
			})
			fmt.Fprintln(os.Stderr, "received stop signal, Linux Agent exiting")
		},
		Heartbeat: func(ctx context.Context, now time.Time) {
			if err := postHeartbeat(ctx, client, config, state, counters, &status); err != nil {
				status.LastError = err.Error()
				status.ConsecutiveHeartbeatFailures++
				fmt.Fprintf(os.Stderr, "[heartbeat] %s failed agent=%s error=%v\n", now.Format(time.RFC3339), config.AgentKey, err)
				_ = submitRuntimeLog(ctx, client, config, submitRuntimeLogRequest{
					AgentID:   state.AgentID,
					Category:  "heartbeat",
					Level:     "error",
					Summary:   "heartbeat failed",
					Detail:    map[string]any{"error": err.Error()},
					EmittedAt: time.Now().Format(time.RFC3339),
				})
			} else {
				status.LastHeartbeatAt = time.Now().Format(time.RFC3339)
				status.ConsecutiveHeartbeatFailures = 0
				fmt.Fprintf(os.Stderr, "[heartbeat] %s ok agent=%s agentId=%s\n", now.Format(time.RFC3339), config.AgentKey, state.AgentID)
			}
			refreshRuntimeStatus(&status, counters, ledger)
			saveRuntimeStatusSnapshot(statusPath, status)
		},
		TaskPoll: func(ctx context.Context, _ time.Time) {
			if err := recoverPendingResults(ctx, client, config, state, counters, ledger); err != nil {
				status.LastError = err.Error()
				status.ConsecutiveRecoveryFailures++
				fmt.Fprintf(os.Stderr, "[result-replay] agent=%s error=%v\n", config.AgentKey, err)
			} else {
				status.LastRecoveryAt = time.Now().Format(time.RFC3339)
				status.ConsecutiveRecoveryFailures = 0
			}
			if err := pullAndProcessTasks(ctx, client, config, state, counters, rescan, ledger); err != nil {
				status.LastError = err.Error()
				status.ConsecutiveTaskPollFailures++
				fmt.Fprintf(os.Stderr, "[task-pull] agent=%s error=%v\n", config.AgentKey, err)
			} else {
				status.LastTaskPollAt = time.Now().Format(time.RFC3339)
				status.LastTaskResultAt = status.LastTaskPollAt
				status.ConsecutiveTaskPollFailures = 0
			}
			refreshRuntimeStatus(&status, counters, ledger)
			saveRuntimeStatusSnapshot(statusPath, status)
		},
		Health: func(context.Context, time.Time) {
			status.LastSelfCheckAt = time.Now().Format(time.RFC3339)
			refreshRuntimeStatus(&status, counters, ledger)
			saveRuntimeStatusSnapshot(statusPath, status)
		},
		Rescan: func(ctx context.Context, _ time.Time) {
			if _, err := runCapabilityRescan(ctx, client, config, state, counters, rescan, "scheduled", nil); err != nil {
				fmt.Fprintf(os.Stderr, "[rescan] scheduled failed agent=%s error=%v\n", config.AgentKey, err)
			}
		},
	})
}

// executeConnectionSwitch 先用候选代理重新注册控制面，成功后才持久化配置并替换运行时客户端。
// 注册失败时旧配置和旧客户端保持不变，避免切换把 Agent 留在不可达状态。
func executeConnectionSwitch(ctx context.Context, client *http.Client, config *AgentConfig, state *runtimeState, identity runtimeIdentity, payload map[string]any) connectionSwitchResponse {
	if client == nil || config == nil || state == nil {
		return connectionSwitchResponse{ErrorCode: "AGENT_CONNECTION_SWITCH_UNAVAILABLE", ErrorMessage: "Agent 运行时尚未完成注册"}
	}
	gatewayID := strings.TrimSpace(stringFromMap(payload, "gatewayId"))
	proxyURL := strings.TrimSpace(stringFromMap(payload, "gatewayProxyUrl"))
	if requestedAgentID := strings.TrimSpace(stringFromMap(payload, "agentId")); requestedAgentID == "" || requestedAgentID != state.AgentID {
		return connectionSwitchResponse{ErrorCode: "AGENT_CONNECTION_SWITCH_IDENTITY_MISMATCH", ErrorMessage: "连接切换请求与当前 Agent 身份不匹配", GatewayID: config.GatewayID}
	}
	if (gatewayID == "") != (proxyURL == "") {
		return connectionSwitchResponse{ErrorCode: "AGENT_CONNECTION_SWITCH_INVALID", ErrorMessage: "Gateway ID 与代理地址必须同时提供或同时为空"}
	}
	oldGatewayID := config.GatewayID
	candidate := *config
	candidate.GatewayID, candidate.GatewayProxyURL = gatewayID, proxyURL
	candidateClient, err := newControlPlaneHTTPClient(&candidate)
	if err != nil {
		return connectionSwitchResponse{ErrorCode: "AGENT_CONNECTION_SWITCH_INVALID", ErrorMessage: err.Error()}
	}
	candidateState, err := registerAgent(ctx, candidateClient, &candidate, identity, true)
	if err != nil {
		return connectionSwitchResponse{ErrorCode: "AGENT_CONNECTION_SWITCH_PREFLIGHT_FAILED", ErrorMessage: err.Error(), GatewayID: oldGatewayID}
	}
	if candidateState.AgentID != state.AgentID {
		return connectionSwitchResponse{ErrorCode: "AGENT_CONNECTION_SWITCH_IDENTITY_MISMATCH", ErrorMessage: "候选连接注册返回了不同的 Agent 身份", GatewayID: oldGatewayID}
	}
	if err := persistAgentConfig(&candidate); err != nil {
		return connectionSwitchResponse{ErrorCode: "AGENT_CONNECTION_SWITCH_PERSIST_FAILED", ErrorMessage: err.Error(), GatewayID: oldGatewayID}
	}
	config.GatewayID, config.GatewayProxyURL = gatewayID, proxyURL
	client.Transport = candidateClient.Transport
	return connectionSwitchResponse{Success: true, GatewayID: gatewayID, PreviousGatewayID: oldGatewayID, Status: "applied"}
}

func persistAgentConfig(config *AgentConfig) error {
	path := strings.TrimSpace(config.Paths.Linux.ConfigPath)
	if path == "" {
		return errors.New("Linux Agent 配置路径为空")
	}
	data, err := json.MarshalIndent(config, "", "  ")
	if err != nil {
		return err
	}
	tmp := path + ".switch.tmp"
	if err := os.WriteFile(tmp, append(data, '\n'), 0o600); err != nil {
		return err
	}
	if err := os.Rename(tmp, path); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	return nil
}

// newControlPlaneHTTPClient 显式绑定配置中的 Gateway 代理，不能只依赖进程环境变量。
// systemd drop-in 在不同发行版、重载时机下可能未进入已经启动的进程环境，
// 但 Gateway 配置本身是 Agent 注册和心跳的强制路由选择。
func newControlPlaneHTTPClient(config *AgentConfig) (*http.Client, error) {
	transport, ok := http.DefaultTransport.(*http.Transport)
	if !ok {
		return nil, errors.New("默认 HTTP Transport 类型不受支持")
	}
	transport = transport.Clone()
	proxy := strings.TrimSpace(config.GatewayProxyURL)
	if proxy != "" {
		proxyURL, err := url.Parse(proxy)
		if err != nil || proxyURL.Scheme == "" || proxyURL.Host == "" {
			return nil, fmt.Errorf("gatewayProxyUrl 无效: %s", config.GatewayProxyURL)
		}
		transport.Proxy = http.ProxyURL(proxyURL)
	} else {
		// 直连是显式配置，不得被目标机残留 HTTP_PROXY/HTTPS_PROXY 劫持。
		transport.Proxy = nil
	}
	return &http.Client{Transport: transport, Timeout: 15 * time.Second}, nil
}

func resolveAgentRuntimeStatusPath(config *AgentConfig) string {
	dataDir := strings.TrimSpace(config.Paths.Linux.DataDir)
	if dataDir == "" {
		return "/var/lib/gcac/linux-agent/runtime-status.json"
	}
	return filepath.Join(dataDir, "runtime-status.json")
}

func resolveResultLedgerPath(config *AgentConfig) string {
	dataDir := strings.TrimSpace(config.Paths.Linux.DataDir)
	if dataDir == "" {
		return "/var/lib/gcac/linux-agent/task-results.json"
	}
	return filepath.Join(dataDir, "task-results.json")
}

func resolveAgentTrustMaterialPath(config *AgentConfig) string {
	if configured := strings.TrimSpace(config.AuthorizationMaterialPath); configured != "" {
		return configured
	}
	dataDir := strings.TrimSpace(config.Paths.Linux.DataDir)
	if dataDir == "" {
		return "/var/lib/gcac/linux-agent/policy/agent-trust-material.json"
	}
	return filepath.Join(dataDir, "policy", "agent-trust-material.json")
}

func persistAgentTrustMaterial(config *AgentConfig, agentID string, material *agentTrustMaterialWire) error {
	if material == nil {
		return errors.New("控制面未返回 Agent 授权材料")
	}
	if err := validateAgentTrustMaterial(config, agentID, material); err != nil {
		return err
	}
	path := resolveAgentTrustMaterialPath(config)
	if !filepath.IsAbs(path) {
		return errors.New("Agent 授权材料路径必须是绝对路径")
	}
	encoded, err := json.Marshal(material)
	if err != nil {
		return fmt.Errorf("编码 Agent 授权材料失败: %w", err)
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return fmt.Errorf("创建 Agent 授权材料目录失败: %w", err)
	}
	temporary := fmt.Sprintf("%s.tmp-%d", path, os.Getpid())
	if err := os.WriteFile(temporary, append(encoded, '\n'), 0o600); err != nil {
		return fmt.Errorf("写入 Agent 授权材料临时文件失败: %w", err)
	}
	if err := os.Rename(temporary, path); err != nil {
		_ = os.Remove(temporary)
		return fmt.Errorf("替换 Agent 授权材料失败: %w", err)
	}
	return loadPersistedAgentTrustMaterial(config)
}

func loadPersistedAgentTrustMaterial(config *AgentConfig) error {
	path := resolveAgentTrustMaterialPath(config)
	content, err := os.ReadFile(path)
	if err != nil {
		if os.IsNotExist(err) {
			// 首次注册后控制面会下发材料；现有安装可先启动完成注册再持久化。
			return nil
		}
		return fmt.Errorf("读取 Agent 授权材料失败: %w", err)
	}
	var material agentTrustMaterialWire
	if err := json.Unmarshal(content, &material); err != nil {
		return fmt.Errorf("解析 Agent 授权材料失败: %w", err)
	}
	if err := validateAgentTrustMaterial(config, material.LocalPolicy.AgentID, &material); err != nil {
		return err
	}
	setAgentTrustMaterial(&material)
	return nil
}

func setAgentTrustMaterial(material *agentTrustMaterialWire) {
	agentTrustMaterialState.mu.Lock()
	defer agentTrustMaterialState.mu.Unlock()
	if material == nil {
		agentTrustMaterialState.material = nil
		return
	}
	cloned := *material
	cloned.CapabilityKeySet = cloneStringMap(material.CapabilityKeySet)
	cloned.PolicyAuthorityKeySet = cloneStringMap(material.PolicyAuthorityKeySet)
	agentTrustMaterialState.material = &cloned
}

func currentAgentTrustMaterial() *agentTrustMaterialWire {
	agentTrustMaterialState.mu.RLock()
	defer agentTrustMaterialState.mu.RUnlock()
	if agentTrustMaterialState.material == nil {
		return nil
	}
	cloned := *agentTrustMaterialState.material
	cloned.CapabilityKeySet = cloneStringMap(agentTrustMaterialState.material.CapabilityKeySet)
	cloned.PolicyAuthorityKeySet = cloneStringMap(agentTrustMaterialState.material.PolicyAuthorityKeySet)
	return &cloned
}

func validateAgentTrustMaterial(config *AgentConfig, agentID string, material *agentTrustMaterialWire) error {
	if material == nil || material.MaterialVersion != "gcac.agent-trust-material/v1" ||
		strings.TrimSpace(agentID) == "" ||
		material.LocalPolicy.AgentID != agentID ||
		material.LocalPolicy.PolicyVersion != agentSecurityContract ||
		material.LocalPolicy.Disabled ||
		len(material.CapabilityKeySet) == 0 ||
		len(material.PolicyAuthorityKeySet) == 0 {
		return errors.New("Agent 授权材料缺失必要字段")
	}
	issuedAt, issuedErr := time.Parse(time.RFC3339Nano, material.IssuedAt)
	validUntil, validErr := time.Parse(time.RFC3339Nano, material.ValidUntil)
	if issuedErr != nil || validErr != nil || !validUntil.After(issuedAt) || !time.Now().Before(validUntil) {
		return errors.New("Agent 授权材料已过期或时间窗无效")
	}
	if material.ProvisionedLocalPolicy != nil {
		if err := validateProvisionedLocalPolicy(config, material.ProvisionedLocalPolicy, material.LocalPolicy); err != nil {
			return err
		}
	} else {
		if material.LocalPolicyAuthorityKeyID == "" || material.LocalPolicySignature == "" || !containsString(material.LocalPolicy.AuthorityKeyIDs, material.LocalPolicyAuthorityKeyID) {
			return errors.New("Agent 本地策略未信任签发 Key")
		}
		trustedKey, ok := config.AuthorizationTrustKeySet[material.LocalPolicyAuthorityKeyID]
		if !ok || strings.TrimSpace(trustedKey) == "" {
			return errors.New("Agent 安装配置未固定本地策略签发 Key")
		}
		if err := verifySignatureWithKeySet(material.LocalPolicyAuthorityKeyID, material.LocalPolicySignature, localPolicyWithoutSignature(material.LocalPolicy), config.AuthorizationTrustKeySet); err != nil {
			return fmt.Errorf("Agent 本地策略签名无效: %w", err)
		}
	}
	if !sameStringMap(material.CapabilityKeySet, config.AuthorizationTrustKeySet) ||
		!sameStringMap(material.PolicyAuthorityKeySet, config.AuthorizationTrustKeySet) {
		return errors.New("Agent 授权材料 KeySet 与安装信任根不匹配")
	}
	return nil
}

func validateProvisionedLocalPolicy(config *AgentConfig, incoming *signedAgentLocalPolicyMaterialWire, policy agentLocalPolicyWire) error {
	if config == nil || incoming.MaterialVersion != "gcac.policy-authority-provisioning/v1" || incoming.TenantID != config.TenantID || incoming.AgentID != policy.AgentID || incoming.LocalPolicy.AgentID != policy.AgentID || incoming.LocalPolicy.PolicyVersion != agentSecurityContract || incoming.AuthorityKeyID == "" || incoming.Signature == "" || incoming.LocalPolicy.Disabled || !containsString(incoming.LocalPolicy.AuthorityKeyIDs, incoming.AuthorityKeyID) {
		return unavailableAgentAuthorizationMaterial("provisioned local policy binding is invalid")
	}
	if string(canonicalJSON(incoming.LocalPolicy)) != string(canonicalJSON(policy)) {
		return unavailableAgentAuthorizationMaterial("provisioned local policy projection was modified")
	}
	unsigned := map[string]any{"materialVersion": incoming.MaterialVersion, "tenantId": incoming.TenantID, "agentId": incoming.AgentID, "localPolicy": localPolicyWithoutSignature(incoming.LocalPolicy), "authorityKeyId": incoming.AuthorityKeyID}
	if err := verifySignatureWithKeySet(incoming.AuthorityKeyID, incoming.Signature, unsigned, config.AuthorizationTrustKeySet); err != nil {
		return unavailableAgentAuthorizationMaterial(fmt.Sprintf("provisioned local policy signature invalid: %v", err))
	}
	return nil
}

func persistProvisionedLocalPolicy(config *AgentConfig, agentID string, incoming *signedAgentLocalPolicyMaterialWire) error {
	if err := validateProvisionedLocalPolicy(config, incoming, incoming.LocalPolicy); err != nil {
		return err
	}
	current := currentAgentTrustMaterial()
	if current == nil {
		return unavailableAgentAuthorizationMaterial("existing Agent trust material is unavailable")
	}
	if current.ProvisionedLocalPolicy != nil && current.ProvisionedLocalPolicy.Signature == incoming.Signature {
		return nil
	}
	updated := *current
	updated.LocalPolicy = incoming.LocalPolicy
	updated.ProvisionedLocalPolicy = incoming
	updated.LocalPolicyAuthorityKeyID = incoming.AuthorityKeyID
	updated.LocalPolicySignature = ""
	if err := validateAgentTrustMaterial(config, agentID, &updated); err != nil {
		return err
	}
	return writeAgentTrustMaterialAtomically(config, &updated)
}

func writeAgentTrustMaterialAtomically(config *AgentConfig, material *agentTrustMaterialWire) error {
	path := resolveAgentTrustMaterialPath(config)
	encoded, err := json.Marshal(material)
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return err
	}
	temporary := fmt.Sprintf("%s.tmp-%d", path, os.Getpid())
	if err := os.WriteFile(temporary, append(encoded, '\n'), 0o600); err != nil {
		return err
	}
	if err := os.Rename(temporary, path); err != nil {
		_ = os.Remove(temporary)
		return err
	}
	setAgentTrustMaterial(material)
	return nil
}

func localPolicyWithoutSignature(policy agentLocalPolicyWire) map[string]any {
	// Node 控制面按对象键的字典序规范化 JSON；结构体字段顺序会导致跨语言签名不一致。
	pathRules := make([]map[string]any, 0, len(policy.PathRules))
	for _, rule := range policy.PathRules {
		pathRules = append(pathRules, map[string]any{
			"operations": rule.Operations,
			"prefix":     rule.Prefix,
		})
	}
	return map[string]any{
		"policyVersion":   policy.PolicyVersion,
		"agentId":         policy.AgentID,
		"authorityKeyIds": policy.AuthorityKeyIDs,
		"allowedActions":  policy.AllowedActions,
		"pathRules":       pathRules,
		"serviceRules":    policy.ServiceRules,
		"commandRules":    policy.CommandRules,
		"disabled":        policy.Disabled,
		"updatedAt":       policy.UpdatedAt,
	}
}

func sameStringMap(left, right map[string]string) bool {
	if len(left) != len(right) {
		return false
	}
	for key, value := range left {
		if right[key] != value {
			return false
		}
	}
	return true
}

func cloneStringMap(input map[string]string) map[string]string {
	cloned := make(map[string]string, len(input))
	for key, value := range input {
		cloned[key] = value
	}
	return cloned
}

func loadRuntimeStatusSnapshot(path string) runtimeStatusSnapshot {
	content, err := os.ReadFile(path)
	if err != nil {
		return runtimeStatusSnapshot{
			SchemaVersion: "gcac.agent.runtime.status.v1",
			State:         "unknown",
		}
	}
	var snapshot runtimeStatusSnapshot
	if err := json.Unmarshal(content, &snapshot); err != nil {
		return runtimeStatusSnapshot{
			SchemaVersion: "gcac.agent.runtime.status.v1",
			State:         "unknown",
			LastError:     err.Error(),
		}
	}
	if strings.TrimSpace(snapshot.SchemaVersion) == "" {
		snapshot.SchemaVersion = "gcac.agent.runtime.status.v1"
	}
	if strings.TrimSpace(snapshot.State) == "" {
		snapshot.State = "unknown"
	}
	return snapshot
}

func saveRuntimeStatusSnapshot(path string, snapshot runtimeStatusSnapshot) {
	snapshot.UpdatedAt = time.Now().Format(time.RFC3339)
	parent := filepath.Dir(path)
	if parent != "" {
		_ = os.MkdirAll(parent, 0o750)
	}
	encoded, err := json.MarshalIndent(snapshot, "", "  ")
	if err != nil {
		return
	}
	_ = os.WriteFile(path, append(encoded, '\n'), 0o640)
}

func refreshRuntimeStatus(snapshot *runtimeStatusSnapshot, counters *runtimeCounters, ledger *resultLedger) {
	if snapshot == nil {
		return
	}
	if counters != nil {
		snapshot.TaskCounters = *counters
	}
	if ledger != nil {
		snapshot.PendingResultCount = ledger.pendingCount()
	}
	snapshot.RecoverableTaskCount = 0
}

func loadResultLedger(path string) *resultLedger {
	ledger := &resultLedger{
		path:  path,
		Items: map[string]pendingTaskResult{},
	}
	content, err := os.ReadFile(path)
	if err != nil {
		return ledger
	}
	_ = json.Unmarshal(content, ledger)
	if ledger.Items == nil {
		ledger.Items = map[string]pendingTaskResult{}
	}
	return ledger
}

func (l *resultLedger) saveLocked() error {
	if l.Items == nil {
		l.Items = map[string]pendingTaskResult{}
	}
	parent := filepath.Dir(l.path)
	if parent != "" {
		if err := os.MkdirAll(parent, 0o750); err != nil {
			return err
		}
	}
	encoded, err := json.MarshalIndent(l, "", "  ")
	if err != nil {
		return err
	}
	return os.WriteFile(l.path, append(encoded, '\n'), 0o640)
}

func (l *resultLedger) stage(request submitResultRequest) error {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.Items == nil {
		l.Items = map[string]pendingTaskResult{}
	}
	l.Items[request.TaskID] = pendingTaskResult{
		TaskID:       request.TaskID,
		LeaseID:      request.LeaseID,
		Success:      request.Success,
		ErrorCode:    request.ErrorCode,
		ErrorMessage: request.ErrorMessage,
		Detail:       request.Detail,
		Reported:     false,
		StagedAt:     time.Now().Format(time.RFC3339),
	}
	return l.saveLocked()
}

func (l *resultLedger) markReported(taskID string) error {
	l.mu.Lock()
	defer l.mu.Unlock()
	item, ok := l.Items[taskID]
	if !ok {
		return nil
	}
	item.Reported = true
	item.ReportedAt = time.Now().Format(time.RFC3339)
	delete(l.Items, taskID)
	return l.saveLocked()
}

func (l *resultLedger) pending() []pendingTaskResult {
	l.mu.Lock()
	defer l.mu.Unlock()
	result := make([]pendingTaskResult, 0, len(l.Items))
	for _, item := range l.Items {
		if !item.Reported {
			result = append(result, item)
		}
	}
	sort.Slice(result, func(i, j int) bool {
		return result[i].StagedAt < result[j].StagedAt
	})
	return result
}

func (l *resultLedger) pendingCount() int {
	return len(l.pending())
}

func buildRuntimeStatusReport(config *AgentConfig, status runtimeStatusSnapshot, checks []map[string]any, includeChecks bool) map[string]any {
	reasons := buildDegradedReasons(config, status, checks)
	healthState := "healthy"
	if len(reasons) > 0 {
		healthState = "degraded"
	}
	result := map[string]any{
		"success":      len(reasons) == 0,
		"modelVersion": "gcac.agent.health.v1",
		"checkedAt":    time.Now().Format(time.RFC3339),
		"service": map[string]any{
			"name":             config.Service.Name,
			"displayName":      config.Service.DisplayName,
			"systemdAvailable": fileExists("/run/systemd/system") || lookPath("systemctl"),
		},
		"config": map[string]any{
			"configPath":                 config.Paths.Linux.ConfigPath,
			"dataDir":                    config.Paths.Linux.DataDir,
			"logDir":                     config.Paths.Linux.LogDir,
			"heartbeatIntervalSeconds":   effectiveHeartbeatSeconds(config),
			"taskPollIntervalSeconds":    effectiveTaskPollSeconds(config),
			"healthCheckIntervalSeconds": effectiveHealthCheckSeconds(config),
			"offlineTimeoutSeconds":      effectiveOfflineTimeoutSeconds(config),
		},
		"runtime": status,
		"health": map[string]any{
			"status":               healthState,
			"failureCounts":        map[string]any{"heartbeat": status.ConsecutiveHeartbeatFailures, "taskPoll": status.ConsecutiveTaskPollFailures, "recovery": status.ConsecutiveRecoveryFailures},
			"degradedReasons":      reasons,
			"pendingResultCount":   status.PendingResultCount,
			"recoverableTaskCount": status.RecoverableTaskCount,
		},
	}
	if includeChecks {
		result["checks"] = checks
	}
	return result
}

func buildHeartbeatRuntimeHealth(config *AgentConfig, status runtimeStatusSnapshot) *heartbeatRuntimeHealth {
	reasons := buildDegradedReasons(config, status, nil)
	filteredReasons := make([]string, 0, len(reasons))
	for _, reason := range reasons {
		if reason == "heartbeat_stale" {
			continue
		}
		filteredReasons = append(filteredReasons, reason)
	}
	healthStatus := "healthy"
	if len(filteredReasons) > 0 {
		healthStatus = "degraded"
	}
	return &heartbeatRuntimeHealth{
		ModelVersion:         "gcac.agent.health.v1",
		Status:               healthStatus,
		PendingResultCount:   status.PendingResultCount,
		RecoverableTaskCount: status.RecoverableTaskCount,
		LastRecoveryAt:       status.LastRecoveryAt,
		LastTaskPollAt:       status.LastTaskPollAt,
		LastTaskResultAt:     status.LastTaskResultAt,
		LastSelfCheckAt:      status.LastSelfCheckAt,
		LastError:            status.LastError,
		DegradedReasons:      filteredReasons,
		FailureCounts: runtimeFailureCounts{
			Heartbeat: status.ConsecutiveHeartbeatFailures,
			TaskPoll:  status.ConsecutiveTaskPollFailures,
			Recovery:  status.ConsecutiveRecoveryFailures,
		},
	}
}

func buildDegradedReasons(config *AgentConfig, status runtimeStatusSnapshot, checks []map[string]any) []string {
	reasons := make([]string, 0)
	for _, check := range checks {
		if success, ok := check["success"].(bool); ok && !success {
			if name, ok := check["name"].(string); ok {
				reasons = append(reasons, "check_failed:"+name)
			}
		}
	}
	if status.ConsecutiveHeartbeatFailures > 0 {
		reasons = append(reasons, fmt.Sprintf("heartbeat_failures:%d", status.ConsecutiveHeartbeatFailures))
	}
	if status.ConsecutiveTaskPollFailures > 0 {
		reasons = append(reasons, fmt.Sprintf("task_poll_failures:%d", status.ConsecutiveTaskPollFailures))
	}
	if status.ConsecutiveRecoveryFailures > 0 {
		reasons = append(reasons, fmt.Sprintf("recovery_failures:%d", status.ConsecutiveRecoveryFailures))
	}
	if status.PendingResultCount > 0 {
		reasons = append(reasons, fmt.Sprintf("pending_results:%d", status.PendingResultCount))
	}
	if status.RecoverableTaskCount > 0 {
		reasons = append(reasons, fmt.Sprintf("recoverable_tasks:%d", status.RecoverableTaskCount))
	}
	if isStatusStale(status.LastHeartbeatAt, effectiveOfflineTimeoutSeconds(config)) {
		reasons = append(reasons, "heartbeat_stale")
	}
	return reasons
}

func isStatusStale(value string, thresholdSeconds int) bool {
	if strings.TrimSpace(value) == "" || thresholdSeconds <= 0 {
		return false
	}
	parsed, err := time.Parse(time.RFC3339, value)
	if err != nil {
		return false
	}
	return time.Since(parsed) > time.Duration(thresholdSeconds)*time.Second
}

func effectiveHeartbeatSeconds(config *AgentConfig) int {
	if config.Heartbeat > 0 {
		return config.Heartbeat
	}
	return 10
}

func effectiveTaskPollSeconds(config *AgentConfig) int {
	if config.TaskPollIntervalSeconds > 0 {
		return config.TaskPollIntervalSeconds
	}
	return defaultTaskPoll
}

func effectiveHealthCheckSeconds(config *AgentConfig) int {
	if config.HealthCheckIntervalSeconds > 0 {
		return config.HealthCheckIntervalSeconds
	}
	return defaultHealthPoll
}

func effectiveOfflineTimeoutSeconds(config *AgentConfig) int {
	if config.OfflineTimeoutSeconds > 0 {
		return config.OfflineTimeoutSeconds
	}
	return defaultOfflineTTL
}

func effectiveCapabilityRescanSeconds(config *AgentConfig) int {
	if config.CapabilityRescanInterval > 0 {
		return config.CapabilityRescanInterval
	}
	return 300
}

func effectiveCapabilityRescanEnabled(config *AgentConfig) bool {
	if config.CapabilityRescanEnabled != nil {
		return *config.CapabilityRescanEnabled
	}
	return true
}

func effectiveManagementListenAddress(config *AgentConfig) string {
	if value := strings.TrimSpace(config.ManagementListenAddress); value != "" {
		return value
	}
	return "0.0.0.0"
}

func effectiveManagementPort(config *AgentConfig) int {
	if config.ManagementPort > 0 && config.ManagementPort <= 65535 {
		return config.ManagementPort
	}
	return defaultManagementPort
}

// 自检必须验证端口确实能够绑定，不能只验证配置中存在端口数字。
func managementListenAddressAvailable(config *AgentConfig) bool {
	address := net.JoinHostPort(effectiveManagementListenAddress(config), fmt.Sprintf("%d", effectiveManagementPort(config)))
	response, probeErr := (&http.Client{Timeout: 500 * time.Millisecond}).Get("http://" + address + "/healthz")
	if probeErr == nil {
		_ = response.Body.Close()
		return response.StatusCode >= 200 && response.StatusCode < 500
	}
	listener, err := net.Listen("tcp", address)
	if err != nil {
		return false
	}
	_ = listener.Close()
	return true
}

func registerAgent(ctx context.Context, client *http.Client, config *AgentConfig, identity runtimeIdentity, connectionSwitch ...bool) (*runtimeState, error) {
	hostname, err := os.Hostname()
	if err != nil {
		return nil, fmt.Errorf("读取主机名失败: %w", err)
	}

	labels := []string{"linux-go", "systemd"}
	if family := linuxPlatformFamilyLabel(config.PlatformFamily); family != "" {
		labels = append(labels, "platform-family:"+family)
	}
	request := registerRequest{
		AgentKey:           config.AgentKey,
		MachineID:          identity.MachineID,
		Hostname:           hostname,
		Version:            agentVersion,
		OSType:             "linux",
		Arch:               runtime.GOARCH,
		IPAddress:          identity.PrimaryIPAddress,
		ManagementEndpoint: managementEndpointForIdentity(identity, config),
		GatewayID:          strings.TrimSpace(config.GatewayID),
		GatewayProxyURL:    config.GatewayProxyURL,
		LinuxDistribution:  identity.LinuxDistribution,
		OSVersion:          identity.OSVersion,
		Labels:             labels,
		EnrollmentToken:    strings.TrimSpace(config.EnrollmentToken),
		ConnectionSwitch:   len(connectionSwitch) > 0 && connectionSwitch[0],
		Zone:               strings.TrimSpace(config.Zone),
	}

	var response registerResponse
	if err := doJSONRequest(ctx, client, config, http.MethodPost, "/api/v1/agents/register", request, &response); err != nil {
		return nil, fmt.Errorf("注册 Agent 失败: %w", err)
	}
	if strings.TrimSpace(response.ID) == "" {
		return nil, errors.New("注册 Agent 失败: 服务端未返回 agentId")
	}
	if response.TrustMaterial != nil {
		if err := persistAgentTrustMaterial(config, response.ID, response.TrustMaterial); err != nil {
			return nil, fmt.Errorf("保存 Agent 授权材料失败: %w", err)
		}
	}
	return &runtimeState{AgentID: response.ID, Hostname: hostname, Version: agentVersion}, nil
}

// 只把受支持的系列写入注册标签，未知值按无标签处理，避免配置元数据影响注册流程。
func linuxPlatformFamilyLabel(value string) string {
	switch strings.TrimSpace(strings.ToLower(value)) {
	case "red-hat", "debian-ubuntu", "kylin", "uos":
		return strings.TrimSpace(strings.ToLower(value))
	default:
		return ""
	}
}

func postHeartbeat(ctx context.Context, client *http.Client, config *AgentConfig, state *runtimeState, counters *runtimeCounters, status *runtimeStatusSnapshot) error {
	request := heartbeatRequest{AgentID: state.AgentID, Version: state.Version, ManagementEndpoint: managementEndpointForIdentity(collectRuntimeIdentity(config.ControlPlane), config)}
	if counters != nil {
		request.TaskSummary.Running = counters.Running
		request.TaskSummary.Queued = counters.Queued
		request.TaskSummary.Succeeded = counters.Succeeded
		request.TaskSummary.Failed = counters.Failed
	}
	if status != nil {
		request.RuntimeHealth = buildHeartbeatRuntimeHealth(config, *status)
	}
	return doJSONRequest(ctx, client, config, http.MethodPost, "/api/v1/agents/heartbeat", request, nil)
}

func reportCapabilities(ctx context.Context, client *http.Client, config *AgentConfig, state *runtimeState) error {
	capabilities := collectCapabilityReports()
	if len(capabilities) == 0 {
		return nil
	}
	request := capabilityReportRequest{
		AgentID:            state.AgentID,
		CompatibilityLevel: "L1",
		Capabilities:       capabilities,
	}
	return doJSONRequest(ctx, client, config, http.MethodPost, "/api/v1/agents/capabilities", request, nil)
}

func pullAndProcessTasks(ctx context.Context, client *http.Client, config *AgentConfig, state *runtimeState, counters *runtimeCounters, rescan *rescanState, ledger *resultLedger) error {
	tasks, err := pullTasks(ctx, client, config, state.AgentID)
	if err != nil {
		return err
	}
	if counters != nil {
		counters.Queued = len(tasks)
	}
	for _, task := range tasks {
		if err := processTask(ctx, client, config, state, counters, rescan, ledger, task); err != nil {
			fmt.Fprintf(os.Stderr, "[task] taskId=%s error=%v\n", task.ID, err)
		}
	}
	if counters != nil {
		counters.Queued = 0
	}
	return nil
}

func pullTasks(ctx context.Context, client *http.Client, config *AgentConfig, agentID string) ([]agentTaskEnvelope, error) {
	var tasks []agentTaskEnvelope
	if err := doJSONRequest(ctx, client, config, http.MethodGet, "/api/v1/agents/tasks/pull?agentId="+agentID, nil, &tasks); err != nil {
		return nil, fmt.Errorf("拉取任务失败: %w", err)
	}
	return tasks, nil
}

func processTask(ctx context.Context, client *http.Client, config *AgentConfig, state *runtimeState, counters *runtimeCounters, rescan *rescanState, ledger *resultLedger, task agentTaskEnvelope) error {
	leaseID := newLeaseID(task.ID)
	acknowledged, err := ackTask(ctx, client, config, state.AgentID, task.ID, leaseID)
	if err != nil {
		return fmt.Errorf("ack 任务失败: %w", err)
	}
	if acknowledged.LeaseID != "" && acknowledged.LeaseID != leaseID {
		fmt.Fprintf(os.Stderr, "[task] skip taskId=%s because it is already owned by another lease\n", task.ID)
		return nil
	}
	if counters != nil {
		counters.Running++
		defer func() { counters.Running-- }()
	}

	success, errorCode, errorMessage, detail := executeTask(ctx, client, config, state, counters, rescan, task)
	request := submitResultRequest{AgentID: state.AgentID, TaskID: task.ID, LeaseID: leaseID, Success: success, ErrorCode: errorCode, ErrorMessage: errorMessage, Detail: detail}
	if err := ledger.stage(request); err != nil {
		return fmt.Errorf("暂存任务结果失败: %w", err)
	}
	if _, err := submitTaskResult(ctx, client, config, request); err != nil {
		if isDiscardableTaskResultError(err) {
			fmt.Fprintf(os.Stderr, "[task] 控制面已清理或终止旧任务结果，移除本地待回执 taskId=%s error=%v\n", task.ID, err)
			if discardErr := ledger.markReported(task.ID); discardErr != nil {
				return fmt.Errorf("清理本地旧任务失败 taskId=%s: %w", task.ID, discardErr)
			}
			return nil
		}
		return fmt.Errorf("上报任务结果失败: %w", err)
	}
	if err := ledger.markReported(task.ID); err != nil {
		return fmt.Errorf("标记任务结果已上报失败: %w", err)
	}
	if counters != nil {
		if success {
			counters.Succeeded++
		} else {
			counters.Failed++
		}
	}
	return nil
}

func recoverPendingResults(ctx context.Context, client *http.Client, config *AgentConfig, state *runtimeState, counters *runtimeCounters, ledger *resultLedger) error {
	for _, item := range ledger.pending() {
		detail, err := repairPendingReceipt(item.Detail, config)
		if err != nil {
			return fmt.Errorf("修复暂存任务回执失败 taskId=%s: %w", item.TaskID, err)
		}
		request := submitResultRequest{AgentID: state.AgentID, TaskID: item.TaskID, LeaseID: item.LeaseID, Success: item.Success, ErrorCode: item.ErrorCode, ErrorMessage: item.ErrorMessage, Detail: detail}
		if _, err := submitTaskResult(ctx, client, config, request); err != nil {
			if isDiscardableTaskResultError(err) {
				fmt.Fprintf(os.Stderr, "[task] 控制面已清理或终止旧任务结果，移除本地待回执 taskId=%s error=%v\n", item.TaskID, err)
				if discardErr := ledger.markReported(item.TaskID); discardErr != nil {
					return fmt.Errorf("清理本地旧任务失败 taskId=%s: %w", item.TaskID, discardErr)
				}
				continue
			}
			return fmt.Errorf("恢复上报任务结果失败 taskId=%s: %w", item.TaskID, err)
		}
		if err := ledger.markReported(item.TaskID); err != nil {
			return err
		}
		if counters != nil {
			if item.Success {
				counters.Succeeded++
			} else {
				counters.Failed++
			}
		}
	}
	return nil
}

func isDiscardableTaskResultError(err error) bool {
	var requestErr *coreControlPlane.RequestError
	if !errors.As(err, &requestErr) {
		return false
	}
	if requestErr.StatusCode == http.StatusNotFound || requestErr.StatusCode == http.StatusGone {
		return true
	}
	if requestErr.ErrorCode != "RESOURCE_VERSION_CONFLICT" {
		return false
	}
	reason, _ := requestErr.Details["reason"].(string)
	return reason == "AGENT_V2_LATE_RECEIPT_REJECTED"
}

// repairPendingReceipt 兼容摘要规则修复前已经落盘的结果。
// 这里只重新签名和上报已有结果，不重新执行任何证书写操作。
func repairPendingReceipt(detail map[string]any, config *AgentConfig) (map[string]any, error) {
	if detail == nil {
		return detail, nil
	}
	rawReceipt, ok := detail["receipt"]
	if !ok || rawReceipt == nil {
		return detail, nil
	}
	encoded, err := json.Marshal(rawReceipt)
	if err != nil {
		return nil, fmt.Errorf("编码暂存 Receipt 失败: %w", err)
	}
	var receipt AgentExecutionReceiptV1
	if err := json.Unmarshal(encoded, &receipt); err != nil {
		return nil, fmt.Errorf("解析暂存 Receipt 失败: %w", err)
	}
	expected, err := computeAgentExecutionReceiptDigest(receipt)
	if err != nil {
		return nil, fmt.Errorf("计算暂存 Receipt 摘要失败: %w", err)
	}
	if receipt.Digest == expected && strings.TrimSpace(receipt.Signature) != "" {
		return detail, nil
	}
	signer, err := loadPersistentAgentReceiptSigner(config)
	if err != nil {
		return nil, err
	}
	if err := signAgentExecutionReceipt(&receipt, signer); err != nil {
		return nil, fmt.Errorf("重新签名暂存 Receipt 失败: %w", err)
	}
	updated := cloneMap(detail)
	updated["receipt"] = receipt
	return updated, nil
}

func executeTask(ctx context.Context, client *http.Client, config *AgentConfig, state *runtimeState, counters *runtimeCounters, rescan *rescanState, task agentTaskEnvelope) (bool, string, string, map[string]any) {
	payload := task.Payload
	if payload == nil {
		payload = map[string]any{}
	}
	wirePayload, action, schemaVersion, err := decodeQueuedAgentV2Payload(payload)
	if err != nil {
		return false, "ACTION_HANDLER_NOT_REGISTERED", err.Error(), map[string]any{
			"taskId":          task.ID,
			"executionRunId":  task.ExecutionRunID,
			"executionStepId": task.ExecutionStepID,
		}
	}
	registry := newLinuxActionRegistry(&linuxActionRuntime{client: client, config: config, state: state, counters: counters, rescan: rescan})
	result := registry.Execute(ctx, coreRegistry.Request{TaskID: task.ID, ActionType: action, SchemaVersion: schemaVersion, Payload: wirePayload})
	if action == agentFactCollect && boolFromMap(wirePayload, "refreshWebInventory") {
		if !result.Success {
			return result.Success, result.ErrorCode, result.ErrorMessage, result.Detail
		}
		if client == nil || config == nil || state == nil {
			return false, "CAPABILITY_RESCAN_UNAVAILABLE", "手动 Web 库存刷新缺少运行时控制面上下文", result.Detail
		}
		rescanDetail, err := runCapabilityRescan(ctx, client, config, state, counters, rescan, "manual", wirePayload)
		detail := cloneMap(result.Detail)
		detail["capabilityRescan"] = rescanDetail
		if err != nil {
			return false, "CAPABILITY_RESCAN_FAILED", fmt.Sprintf("Web 库存上报失败: %v", err), detail
		}
		return true, "", "", detail
	}
	return result.Success, result.ErrorCode, result.ErrorMessage, result.Detail
}

// executeDirectWebDiscovery 是手动重新发现的唯一直连出口。
// 该端点只能运行带签名授权的只读事实采集，绝不复用为通用任务执行入口。
func executeDirectWebDiscovery(
	ctx context.Context,
	client *http.Client,
	config *AgentConfig,
	state *runtimeState,
	counters *runtimeCounters,
	rescan *rescanState,
	payload map[string]any,
) directDiscoveryResponse {
	if client == nil || config == nil || state == nil || strings.TrimSpace(state.AgentID) == "" {
		return directDiscoveryResponse{ErrorCode: "AGENT_DIRECT_DISCOVERY_UNAVAILABLE", ErrorMessage: "Agent 运行时尚未完成注册"}
	}
	wirePayload, action, schemaVersion, err := decodeQueuedAgentV2Payload(payload)
	if err != nil {
		return directDiscoveryResponse{ErrorCode: "AGENT_DIRECT_DISCOVERY_INVALID", ErrorMessage: err.Error()}
	}
	if action != agentFactCollect || !boolFromMap(wirePayload, "refreshWebInventory") {
		return directDiscoveryResponse{ErrorCode: "AGENT_DIRECT_DISCOVERY_INVALID", ErrorMessage: "管理端点只接受 agent.fact.collect Web 库存刷新"}
	}
	registry := newLinuxActionRegistry(&linuxActionRuntime{client: client, config: config, state: state, counters: counters, rescan: rescan})
	result := registry.Execute(ctx, coreRegistry.Request{TaskID: "direct:" + stringFromMap(wirePayload, "requestId"), ActionType: action, SchemaVersion: schemaVersion, Payload: wirePayload})
	if !result.Success {
		return directDiscoveryResponse{ErrorCode: firstNonEmpty(result.ErrorCode, "AGENT_DIRECT_DISCOVERY_DENIED"), ErrorMessage: firstNonEmpty(result.ErrorMessage, "Agent v2 授权校验失败")}
	}
	rescanDetail, err := runCapabilityRescan(ctx, client, config, state, counters, rescan, "direct", wirePayload)
	if err != nil {
		return directDiscoveryResponse{ErrorCode: "CAPABILITY_RESCAN_FAILED", ErrorMessage: fmt.Sprintf("Web 库存上报失败: %v", err), Detail: map[string]any{"capabilityRescan": rescanDetail}}
	}
	return directDiscoveryResponse{Success: true, Detail: map[string]any{"capabilityRescan": rescanDetail}}
}

func runCapabilityRescan(ctx context.Context, client *http.Client, config *AgentConfig, state *runtimeState, _ *runtimeCounters, rescan *rescanState, trigger string, payload map[string]any) (map[string]any, error) {
	if rescan != nil {
		rescan.mu.Lock()
		if rescan.Running {
			rescan.mu.Unlock()
			return map[string]any{"trigger": trigger, "skipped": true}, errors.New("能力重扫正在执行中")
		}
		rescan.Running = true
		rescan.mu.Unlock()
		defer func() {
			rescan.mu.Lock()
			rescan.Running = false
			rescan.mu.Unlock()
		}()
	}
	startedAt := time.Now().Format(time.RFC3339)
	capabilities := collectCapabilityReports()
	request := capabilityReportRequest{AgentID: state.AgentID, CompatibilityLevel: "L1", Capabilities: capabilities}
	if err := doJSONRequest(ctx, client, config, http.MethodPost, "/api/v1/agents/capabilities", request, nil); err != nil {
		_ = submitRuntimeLog(ctx, client, config, submitRuntimeLogRequest{AgentID: state.AgentID, Category: runtimeLogCategoryForTrigger(trigger), Level: "error", Summary: runtimeLogSummaryForTrigger(trigger, false), Detail: map[string]any{"error": err.Error(), "requestedBy": readRequestedBy(payload)}, EmittedAt: time.Now().Format(time.RFC3339)})
		return map[string]any{"trigger": trigger, "startedAt": startedAt, "finishedAt": time.Now().Format(time.RFC3339), "capabilityCount": len(capabilities), "requestedBy": readRequestedBy(payload)}, err
	}
	_ = submitRuntimeLog(ctx, client, config, submitRuntimeLogRequest{AgentID: state.AgentID, Category: runtimeLogCategoryForTrigger(trigger), Level: "info", Summary: runtimeLogSummaryForTrigger(trigger, true), Detail: map[string]any{"requestedBy": readRequestedBy(payload), "capabilityCount": len(capabilities)}, EmittedAt: time.Now().Format(time.RFC3339)})
	return map[string]any{"trigger": trigger, "startedAt": startedAt, "finishedAt": time.Now().Format(time.RFC3339), "capabilityCount": len(capabilities), "requestedBy": readRequestedBy(payload)}, nil
}

func ackTask(ctx context.Context, client *http.Client, config *AgentConfig, agentID string, taskID string, leaseID string) (*agentTaskEnvelope, error) {
	var response agentTaskEnvelope
	if err := doJSONRequest(ctx, client, config, http.MethodPost, "/api/v1/agents/tasks/ack", ackTaskRequest{AgentID: agentID, TaskID: taskID, LeaseID: leaseID}, &response); err != nil {
		return nil, err
	}
	return &response, nil
}

func submitTaskResult(ctx context.Context, client *http.Client, config *AgentConfig, request submitResultRequest) (*agentTaskEnvelope, error) {
	var response agentTaskEnvelope
	if err := doJSONRequest(ctx, client, config, http.MethodPost, "/api/v1/agents/tasks/result", request, &response); err != nil {
		return nil, err
	}
	return &response, nil
}

func submitRuntimeLog(ctx context.Context, client *http.Client, config *AgentConfig, request submitRuntimeLogRequest) error {
	return doJSONRequest(ctx, client, config, http.MethodPost, "/api/v1/agents/runtime-logs", request, nil)
}

func newLeaseID(taskID string) string {
	return fmt.Sprintf("lease_%s_%d", strings.ReplaceAll(taskID, "-", "_"), time.Now().UnixNano())
}

func readRequestedBy(payload map[string]any) string {
	if payload == nil {
		return ""
	}
	value, _ := payload["requestedBy"].(string)
	return value
}

func boolFromMap(payload map[string]any, key string) bool {
	if payload == nil {
		return false
	}
	value, ok := payload[key].(bool)
	return ok && value
}

func runtimeLogCategoryForTrigger(trigger string) string {
	if trigger == "manual" {
		return "manual_rescan"
	}
	return "capability_report"
}

func runtimeLogSummaryForTrigger(trigger string, success bool) string {
	if trigger == "manual" {
		if success {
			return "manual capability rescan succeeded"
		}
		return "manual capability rescan failed"
	}
	if success {
		return "scheduled capability report succeeded"
	}
	return "scheduled capability report failed"
}

func collectCapabilityReports() []reportedCapability {
	snapshot := collectLinuxPlatformFacts()
	publicCapabilities := linuxFacts.Capabilities(snapshot)
	capabilities := make([]reportedCapability, 0, len(publicCapabilities)+1)
	for _, capability := range publicCapabilities {
		capabilities = append(capabilities, reportedCapability{
			CapabilityKey: capability.Key,
			Value:         capability.Value,
			Confidence:    capability.Confidence,
			Evidence:      capability.Evidence,
		})
	}
	capabilities = append(capabilities, reportedCapability{
		CapabilityKey: "web.inventory",
		Value:         collectLinuxWebInventory(),
		Confidence:    0.8,
		Evidence:      map[string]any{"source": "agent-v2-generic-inventory"},
	})
	return capabilities
}

func collectLinuxWebInventory() map[string]any {
	if inventory := collectLinuxAuthoritativeWebInventory(); inventory != nil {
		return inventory
	}
	processes := collectLinuxProcesses()
	processPaths := make([]string, 0, len(processes))
	for _, process := range processes {
		if value, ok := process["executablePath"].(string); ok && strings.TrimSpace(value) != "" {
			processPaths = append(processPaths, value)
		}
	}
	configFiles := collectLinuxWebConfigFiles()
	jvmRuntimeRoots := collectLinuxJvmRuntimeRoots(processes)
	certificateFiles := collectLinuxWebCertificateFiles(configFiles, jvmRuntimeRoots...)
	return map[string]any{
		"scope":              fullWebDiscoveryScope,
		"processExecutables": processPaths,
		"listeningPorts":     collectLinuxListeningPorts(),
		"configFiles":        sanitizeLinuxWebConfigFiles(configFiles),
		"certificateFiles":   certificateFiles,
	}
}

// Java Web 容器的配置文件可能位于系统配置目录，但密钥库使用
// CATALINA_BASE 下的相对路径（例如 conf/localhost-rsa.jks）。从正在运行的
// JVM 参数读取 Catalina 根目录，避免把配置目录误当成证书根目录。
func collectLinuxJvmRuntimeRoots(processes []map[string]any) []string {
	roots := make([]string, 0, 4)
	for _, process := range processes {
		commandLine, ok := process["commandLine"].(string)
		if !ok {
			continue
		}
		for _, match := range catalinaRuntimeRootPattern.FindAllStringSubmatch(commandLine, -1) {
			if len(match) < 2 {
				continue
			}
			root := strings.Trim(strings.TrimSpace(match[1]), "\"'")
			if !filepath.IsAbs(root) || !isAllowedWebDiscoveryPath(root) || containsString(roots, filepath.Clean(root)) {
				continue
			}
			roots = append(roots, filepath.Clean(root))
		}
	}
	return roots
}

// 只在本机读取受控系统目录中的配置文本；回传前会去掉 keystore 密码。
func collectLinuxWebConfigFiles() []map[string]any {
	files := make([]map[string]any, 0, 128)
	for _, root := range webDiscoveryRoots {
		_ = filepath.WalkDir(root, func(path string, entry os.DirEntry, walkErr error) error {
			if walkErr != nil || entry == nil {
				return nil
			}
			if entry.IsDir() {
				if path != root && strings.Count(strings.TrimPrefix(path, root), string(os.PathSeparator)) > 4 {
					return filepath.SkipDir
				}
				return nil
			}
			resolvedPath, err := filepath.EvalSymlinks(path)
			if err != nil || !isAllowedWebDiscoveryPath(resolvedPath) {
				return nil
			}
			ext := strings.ToLower(filepath.Ext(path))
			if ext != ".conf" && ext != ".xml" && ext != ".properties" {
				return nil
			}
			info, err := os.Stat(resolvedPath)
			if err != nil || info.Size() > 256*1024 {
				return nil
			}
			content, err := os.ReadFile(resolvedPath)
			if err == nil && containsWebConfigSyntax(content) {
				files = append(files, map[string]any{"path": path, "content": string(content)})
			}
			return nil
		})
		if len(files) >= 256 {
			break
		}
	}
	return files
}

func sanitizeLinuxWebConfigFiles(configFiles []map[string]any) []map[string]any {
	files := make([]map[string]any, 0, len(configFiles))
	for _, config := range configFiles {
		copy := make(map[string]any, len(config))
		for key, value := range config {
			copy[key] = value
		}
		if content, ok := copy["content"].(string); ok {
			copy["content"] = redactWebKeystorePasswords(content)
		}
		files = append(files, copy)
	}
	return files
}

// 仅保留包含固定 Web 配置语法的文件，避免无关配置先耗尽快照配额。
func containsWebConfigSyntax(content []byte) bool {
	lower := bytes.ToLower(content)
	for _, marker := range [][]byte{
		[]byte("server_name"), []byte("ssl_certificate"), []byte("server {"),
		[]byte("<virtualhost"), []byte("sslcertificatefile"),
		[]byte("<connector"), []byte("<host"), []byte("<context"),
	} {
		if bytes.Contains(lower, marker) {
			return true
		}
	}
	return false
}

// 只回传配置引用的公钥证书候选；禁止私钥和过大的文件进入能力快照。
func collectLinuxWebCertificateFiles(configFiles []map[string]any, runtimeRoots ...string) []map[string]any {
	files := make([]map[string]any, 0, 256)
	seen := make(map[string]map[string]any)
	for _, config := range configFiles {
		content, ok := config["content"].(string)
		if !ok {
			continue
		}
		configPath, _ := config["path"].(string)
		passwords := webKeystorePasswords(content)
		for _, match := range certificatePathPattern.FindAllStringSubmatch(content, -1) {
			configuredPath := strings.TrimSpace(strings.Trim(match[1], "\"'"))
			candidate := resolveWebCertificatePath(configuredPath, configPath, runtimeRoots...)
			if candidate == "" || !isAllowedWebDiscoveryPath(candidate) {
				continue
			}
			if certificate, ok := seen[candidate]; ok {
				configuredPaths, _ := certificate["configuredPaths"].([]string)
				if !containsString(configuredPaths, configuredPath) {
					certificate["configuredPaths"] = append(configuredPaths, configuredPath)
				}
				continue
			}
			if certificate := readLinuxPublicCertificateWithPasswords(candidate, passwords); certificate != nil {
				certificate["configuredPaths"] = []string{configuredPath}
				seen[candidate] = certificate
				files = append(files, certificate)
			}
			if len(files) >= 256 {
				return files
			}
		}
	}
	return files
}

var certificatePathPattern = regexp.MustCompile(`(?im)(?:ssl_certificate|SSLCertificateFile|certificateFile|certificate-file|certificateKeystoreFile|keystoreFile)\s*(?:=\s*|\s+)(["']?[^;\s"']+["']?)`)

var catalinaRuntimeRootPattern = regexp.MustCompile(`(?:^|\s)-Dcatalina\.(?:base|home)=(["']?[^\s"']+["']?)`)

var webDiscoveryRoots = []string{"/etc", "/opt", "/usr/local", "/srv", "/var/lib", "/var/www"}

func isAllowedWebDiscoveryPath(candidate string) bool {
	if !filepath.IsAbs(candidate) {
		return false
	}
	clean := filepath.Clean(candidate)
	for _, root := range webDiscoveryRoots {
		if pathWithinWebDiscoveryRoot(clean, root) {
			return true
		}
		if resolvedRoot, err := filepath.EvalSymlinks(root); err == nil && pathWithinWebDiscoveryRoot(clean, resolvedRoot) {
			return true
		}
	}
	return false
}

func pathWithinWebDiscoveryRoot(path, root string) bool {
	relative, err := filepath.Rel(root, path)
	return err == nil && relative != ".." && !strings.HasPrefix(relative, ".."+string(os.PathSeparator))
}

func readLinuxPublicCertificate(path string) map[string]any {
	return readLinuxPublicCertificateWithPasswords(path, nil)
}

func readLinuxPublicCertificateWithPasswords(path string, passwords []string) map[string]any {
	resolvedPath, err := filepath.EvalSymlinks(path)
	if err != nil || !isAllowedWebDiscoveryPath(resolvedPath) {
		return nil
	}
	info, err := os.Stat(resolvedPath)
	if err != nil || !info.Mode().IsRegular() || info.Size() > 256*1024 {
		return nil
	}
	content, err := os.ReadFile(resolvedPath)
	if err != nil {
		return nil
	}
	if bytes.Contains(bytes.ToUpper(content), []byte("PRIVATE KEY")) {
		return nil
	}
	block, _ := pem.Decode(content)
	if block != nil && block.Type == "CERTIFICATE" {
		return certificateMetadata(path, block.Bytes)
	}
	for _, password := range append([]string{""}, passwords...) {
		if certificate := readJKSOrPKCS12Certificate(path, content, password); certificate != nil {
			return certificate
		}
	}
	return nil
}

func certificateMetadata(path string, der []byte) map[string]any {
	certificate, err := x509.ParseCertificate(der)
	if err != nil {
		return nil
	}
	fingerprint := sha256.Sum256(certificate.Raw)
	return map[string]any{
		"path":              path,
		"name":              certificate.Subject.CommonName,
		"sha256Fingerprint": hex.EncodeToString(fingerprint[:]),
		"subject":           certificate.Subject.String(),
		"issuer":            certificate.Issuer.String(),
		"notBefore":         certificate.NotBefore.UTC().Format(time.RFC3339),
		"notAfter":          certificate.NotAfter.UTC().Format(time.RFC3339),
	}
}

func readJKSOrPKCS12Certificate(path string, content []byte, password string) map[string]any {
	store := keystore.New()
	if err := store.Load(bytes.NewReader(content), []byte(password)); err == nil {
		for _, alias := range store.Aliases() {
			if store.IsPrivateKeyEntry(alias) {
				chain, err := store.GetPrivateKeyEntryCertificateChain(alias)
				if err == nil && len(chain) > 0 {
					return certificateMetadata(path, chain[0].Content)
				}
			}
			if store.IsTrustedCertificateEntry(alias) {
				entry, err := store.GetTrustedCertificateEntry(alias)
				if err == nil {
					return certificateMetadata(path, entry.Certificate.Content)
				}
			}
		}
	}
	_, certificate, _, err := pkcs12.DecodeChain(content, password)
	if err != nil || certificate == nil {
		return nil
	}
	return certificateMetadata(path, certificate.Raw)
}

// discoverLinuxKeyStoreAlias 只返回可确定的私钥 Alias；密码仅在当前调用栈中使用。
func discoverLinuxKeyStoreAlias(path string, passwords []string) (string, bool, bool) {
	if strings.TrimSpace(path) == "" {
		return "", false, false
	}
	resolvedPath, err := filepath.EvalSymlinks(path)
	if err != nil || !isAllowedWebDiscoveryPath(resolvedPath) {
		return "", false, false
	}
	content, err := os.ReadFile(resolvedPath)
	if err != nil {
		return "", false, false
	}
	for _, password := range append([]string{""}, passwords...) {
		store := keystore.New()
		if err := store.Load(bytes.NewReader(content), []byte(password)); err != nil {
			continue
		}
		aliases := make([]string, 0, 1)
		for _, alias := range store.Aliases() {
			if store.IsPrivateKeyEntry(alias) {
				aliases = append(aliases, alias)
			}
		}
		if len(aliases) == 1 {
			return aliases[0], true, false
		}
		if len(aliases) > 1 {
			return "", false, true
		}
	}
	// PKCS12 的 friendlyName 是唯一可公开上报的 Alias 线索；没有它时保持未知。
	for _, password := range append([]string{""}, passwords...) {
		blocks, err := pkcs12.ToPEM(content, password)
		if err != nil {
			continue
		}
		names := make([]string, 0, 1)
		for _, block := range blocks {
			if block == nil {
				continue
			}
			name := strings.TrimSpace(block.Headers["friendlyName"])
			if name != "" && !containsString(names, name) {
				names = append(names, name)
			}
		}
		if len(names) == 1 {
			return names[0], true, false
		}
		if len(names) > 1 {
			return "", false, true
		}
	}
	return "", false, false
}

func webKeystorePasswords(content string) []string {
	passwords := make([]string, 0, 2)
	for _, key := range []string{"certificateKeystorePassword", "keystorePass", "keystorePassword"} {
		pattern := regexp.MustCompile(`(?i)` + key + `\s*=\s*["']([^"']*)["']`)
		for _, match := range pattern.FindAllStringSubmatch(content, -1) {
			if len(match) > 1 && match[1] != "" && !containsString(passwords, match[1]) {
				passwords = append(passwords, match[1])
			}
		}
	}
	return passwords
}

func redactWebKeystorePasswords(content string) string {
	return regexp.MustCompile(`(?i)(certificateKeystorePassword|keystorePass|keystorePassword)(\s*=\s*["'])[^"']*(["'])`).ReplaceAllString(content, `$1$2***$3`)
}

func resolveWebCertificatePath(candidate, configPath string, runtimeRoots ...string) string {
	candidate = strings.TrimSpace(strings.Trim(candidate, "\"'"))
	if candidate == "" {
		return ""
	}
	if filepath.IsAbs(candidate) {
		return filepath.Clean(candidate)
	}
	configDir := filepath.Dir(configPath)
	bases := append([]string{configDir, filepath.Dir(configDir)}, runtimeRoots...)
	for _, base := range bases {
		resolved := filepath.Clean(filepath.Join(base, candidate))
		if isAllowedWebDiscoveryPath(resolved) && fileExists(resolved) {
			return resolved
		}
	}
	return filepath.Clean(filepath.Join(configDir, candidate))
}
