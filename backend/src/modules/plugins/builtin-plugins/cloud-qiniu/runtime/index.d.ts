export interface CloudQiniuRuntimeDescriptor {
  pluginId: string;
  pluginVersionId: string;
}

export interface CloudQiniuDiscoveryResource {
  apiVersion: 'gcac.cloud-service/v1';
  kind: 'CloudServiceResource';
  stableKey: string;
  pluginId: string;
  pluginVersionId: string;
  provider: 'cloud.qiniu';
  resourceId: string;
  resourceType: string;
  region: string;
  displayName?: string;
  frameworkKey?: string;
  frameworkDisplayName?: string;
  targetType?: string;
  targetKey?: string;
  bindingKey?: string;
  supportedCapabilities?: string[];
  executionLocations?: Array<'CONTROL_PLANE' | 'GATEWAY'>;
  metadata?: Record<string, unknown>;
}

export interface CloudQiniuRuntimeHostApi {
  call(method: string, input: Record<string, unknown>, grantRefs?: string[]): Promise<{
    ok: boolean;
    data?: Record<string, unknown>;
  }>;
}

export interface CloudQiniuRuntimeExecutionContext extends Record<string, unknown> {
  pluginVersionId: string;
  pluginId: string;
  pluginVersion: string;
  capability: string;
  actionId: string;
  actionContractVersion: string;
  packageHash: string;
  manifestHash: string;
  resourceHash: string;
  planDigest: string;
  idempotencyKey: string;
  deadlineAt: string;
  signal: AbortSignal;
  grantRefs: string[];
  writeEffect: boolean;
  input: Record<string, unknown>;
}

export interface CloudQiniuRuntimeExecutor {
  descriptor: Record<string, unknown>;
  execute(
    context: CloudQiniuRuntimeExecutionContext,
    hostApi: CloudQiniuRuntimeHostApi,
  ): Promise<Record<string, unknown> & { success: boolean }>;
}

export function createPluginRunnerExecutor(): CloudQiniuRuntimeExecutor;

export function normalizeDiscoveryResponse(
  body: unknown,
  descriptor: CloudQiniuRuntimeDescriptor,
): CloudQiniuDiscoveryResource[];
