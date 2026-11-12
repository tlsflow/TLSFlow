const RUNTIME_MATERIAL_CONTAINER_KEYS = new Set([
  'resolvedInput',
  'resolvedDeploymentInput',
  'deploymentArtifact',
  'artifact',
  'effectiveInputBindings',
  'inputBindings',
  'workflowCertificateMaterials',
]);

const SENSITIVE_KEY_PATTERN = /(password|passphrase|token|secret|private.?key|pfx|pkcs.?12|jks|credential)/i;

// Action Binding 是经计划编译器生成并带摘要的类型合同，
// 不是 Action 的运行输入。Schema 中出现 credential/privateKey
// 等属性名是正常类型语义，不能被当成私密值删除。
const PLUGIN_ACTION_BINDING_KEYS = new Set([
  'apiVersion',
  'tenantId',
  'workflowVersionId',
  'workflowStepName',
  'pluginVersionId',
  'pluginId',
  'pluginVersion',
  'capability',
  'actionId',
  'actionContractVersion',
  'inputSchema',
  'outputSchema',
  'inputSchemaSha256',
  'outputSchemaSha256',
  'packageHash',
  'manifestHash',
  'resourceHash',
  'planDigest',
  'writeEffect',
  'hostPermissions',
]);

/**
 * 计划目标与执行步骤只能持久化调度元数据和密封快照引用。
 * 完整 Binding、凭据引用及证书材料只能进入密封运行快照。
 */
export function sanitizeDeploymentInputPersistencePayload(
  payload: Record<string, unknown>,
): Record<string, unknown> {
  return sanitizeValue(structuredClone(payload)) as Record<string, unknown>;
}

function sanitizeValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sanitizeValue);
  if (!isRecord(value)) return value;
  if (value.apiVersion === 'gcac.plugin-action-binding/v1') return sanitizePluginActionBinding(value);
  return Object.fromEntries(Object.entries(value)
    .filter(([key]) => !RUNTIME_MATERIAL_CONTAINER_KEYS.has(key) && !SENSITIVE_KEY_PATTERN.test(key))
    .map(([key, child]) => [key, key === 'plan' && isRecord(child) ? sanitizePlan(child) : sanitizeValue(child)]));
}

function sanitizePluginActionBinding(value: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(value)
    .filter(([key]) => PLUGIN_ACTION_BINDING_KEYS.has(key))
    .map(([key, child]) => [
      key,
      key === 'inputSchema' || key === 'outputSchema' ? structuredClone(child) : sanitizeValue(child),
    ]));
}

function sanitizePlan(value: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(value)
    .filter(([key]) => !RUNTIME_MATERIAL_CONTAINER_KEYS.has(key) && (!SENSITIVE_KEY_PATTERN.test(key) || key === 'tokenId'))
    .map(([key, child]) => [key, sanitizeValue(child)] as const)
    .filter(([, child]) => !isEmptyRecord(child)));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isEmptyRecord(value: unknown): value is Record<string, unknown> {
  return isRecord(value) && Object.keys(value).length === 0;
}
