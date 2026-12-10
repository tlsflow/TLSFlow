package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
)

const compatibilityScriptMaximumBytes = 256 * 1024

func validateScriptExecuteInput(operation agentPlanAction) error {
	allowed := map[string]bool{"scriptRef": true, "scriptSha256": true, "scriptContentBase64": true, "interpreter": true, "timeoutSeconds": true, "inputs": true, "artifactDigest": true}
	for key := range operation.Input {
		if !allowed[key] {
			return fmt.Errorf("script.execute input contains forbidden field: %s", key)
		}
	}
	if value, ok := operation.Input["scriptRef"].(string); !ok || strings.TrimSpace(value) == "" {
		return errors.New("script.execute requires scriptRef")
	}
	digest, ok := operation.Input["scriptSha256"].(string)
	if !ok || !isSHA256Hex(digest) {
		return errors.New("script.execute scriptSha256 is invalid")
	}
	encoded, ok := operation.Input["scriptContentBase64"].(string)
	if !ok || strings.TrimSpace(encoded) == "" {
		return errors.New("script.execute requires scriptContentBase64")
	}
	content, err := base64.StdEncoding.DecodeString(encoded)
	if err != nil || len(content) == 0 || len(content) > compatibilityScriptMaximumBytes || base64.StdEncoding.EncodeToString(content) != encoded {
		return errors.New("script.execute script content is invalid or too large")
	}
	actual := sha256.Sum256(content)
	if hex.EncodeToString(actual[:]) != digest {
		return errors.New("script.execute script digest mismatch")
	}
	if !bytes.HasPrefix(content, []byte{0xEF, 0xBB, 0xBF}) {
		return errors.New("script.execute PowerShell script must use UTF-8 BOM")
	}
	if operation.Input["interpreter"] != "powershell" {
		return errors.New("script.execute interpreter is not PowerShell")
	}
	if timeout, ok := integerValue(operation.Input["timeoutSeconds"]); !ok || timeout < 1 || timeout > operation.TimeoutSeconds {
		return errors.New("script.execute timeout exceeds operation limit")
	}
	inputs, ok := operation.Input["inputs"].(map[string]any)
	if !ok {
		return errors.New("script.execute inputs must be an object")
	}
	encodedInputs, err := json.Marshal(inputs)
	if err != nil || len(encodedInputs) > 64*1024 {
		return errors.New("script.execute inputs exceed 64 KiB")
	}
	if artifact, exists := operation.Input["artifactDigest"]; exists {
		if value, ok := artifact.(string); !ok || !isSHA256Hex(value) {
			return errors.New("script.execute artifactDigest is invalid")
		}
	}
	return nil
}

func executeScriptOperation(ctx context.Context, operation agentPlanAction) (map[string]any, error) {
	if err := validateScriptExecuteInput(operation); err != nil {
		return nil, err
	}
	content, _ := base64.StdEncoding.DecodeString(operation.Input["scriptContentBase64"].(string))
	workspace, err := os.MkdirTemp("", "gcac-script-")
	if err != nil {
		return nil, err
	}
	defer os.RemoveAll(workspace)
	scriptPath := filepath.Join(workspace, "script.ps1")
	inputPath := filepath.Join(workspace, "input.json")
	if err := os.WriteFile(scriptPath, content, 0600); err != nil {
		return nil, err
	}
	inputBytes, _ := json.Marshal(map[string]any{"inputs": operation.Input["inputs"], "stage": operation.Stage, "idempotencyKey": operation.IdempotencyKey})
	if err := os.WriteFile(inputPath, inputBytes, 0600); err != nil {
		return nil, err
	}
	if err := restrictWindowsScriptWorkspace(workspace); err != nil {
		return nil, err
	}
	command := exec.Command(windowsPowerShellPath, "-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", scriptPath)
	command.Dir = workspace
	command.Env = append(fixedWindowsEnvironment(), "GCAC_WORKDIR="+workspace, "GCAC_STAGE="+operation.Stage, "GCAC_IDEMPOTENCY_KEY="+operation.IdempotencyKey, "GCAC_INPUT_JSON="+inputPath)
	var stdout, stderr limitedScriptBuffer
	command.Stdout, command.Stderr = &stdout, &stderr
	if err := command.Start(); err != nil {
		return nil, err
	}
	waitCh := make(chan error, 1)
	go func() { waitCh <- command.Wait() }()
	select {
	case err = <-waitCh:
	case <-ctx.Done():
		if command.Process != nil {
			_ = exec.Command(windowsSystem32Directory+`\taskkill.exe`, "/PID", strconv.Itoa(command.Process.Pid), "/T", "/F").Run()
		}
		err = <-waitCh
		if err == nil {
			err = ctx.Err()
		}
	}
	detail := map[string]any{"outputTruncated": stdout.truncated || stderr.truncated}
	if value := redactScriptOutput(stdout.String()); value != "" {
		detail["stdout"] = value
	}
	if value := redactScriptOutput(stderr.String()); value != "" {
		detail["stderr"] = value
	}
	if exitErr, ok := err.(*exec.ExitError); ok {
		detail["exitCode"] = exitErr.ExitCode()
	}
	if ctx.Err() != nil {
		return detail, ctx.Err()
	}
	return detail, err
}

func restrictWindowsScriptWorkspace(workspace string) error {
	return exec.Command(windowsSystem32Directory+`\icacls.exe`, workspace, "/inheritance:r", "/grant:r", "SYSTEM:(OI)(CI)F", "Administrators:(OI)(CI)F", "/T", "/C").Run()
}

type limitedScriptBuffer struct {
	data      []byte
	truncated bool
}

func (buffer *limitedScriptBuffer) Write(value []byte) (int, error) {
	const limit = 1024 * 1024
	remaining := limit - len(buffer.data)
	if remaining <= 0 {
		buffer.truncated = true
		return len(value), nil
	}
	if len(value) > remaining {
		buffer.data = append(buffer.data, value[:remaining]...)
		buffer.truncated = true
		return len(value), nil
	}
	buffer.data = append(buffer.data, value...)
	return len(value), nil
}
func (buffer *limitedScriptBuffer) String() string { return string(buffer.data) }
func redactScriptOutput(value string) string {
	value = strings.TrimSpace(value)
	for _, token := range []string{"password", "secret", "token", "private_key"} {
		value = strings.ReplaceAll(value, token, "[REDACTED]")
		value = strings.ReplaceAll(value, strings.ToUpper(token), "[REDACTED]")
	}
	return value
}
