export interface CloudTencentWafRuntimeDescriptor { pluginId: string; pluginVersionId: string; }
export interface CloudTencentWafRuntimeHostApi { call(method: string, input: Record<string, unknown>, grantRefs?: string[]): Promise<{ ok: boolean; data?: Record<string, unknown> }>; }
export interface CloudTencentWafRuntimeExecutionContext extends Record<string, unknown> {
  pluginVersionId: string; pluginId: string; pluginVersion: string; capability: string; actionId: string; actionContractVersion: string;
  packageHash: string; manifestHash: string; resourceHash: string; planDigest: string; idempotencyKey: string; deadlineAt: string;
  signal: AbortSignal; grantRefs: string[]; writeEffect: boolean; input: Record<string, unknown>;
}
export interface CloudTencentWafRuntimeExecutor { descriptor: Record<string, unknown>; execute(context: CloudTencentWafRuntimeExecutionContext, hostApi: CloudTencentWafRuntimeHostApi): Promise<Record<string, unknown> & { success: boolean }>; }
export function createPluginRunnerExecutor(): CloudTencentWafRuntimeExecutor;
export function normalizeDiscoveryResponse(body: unknown, descriptor: CloudTencentWafRuntimeDescriptor): Array<Record<string, unknown>>;
