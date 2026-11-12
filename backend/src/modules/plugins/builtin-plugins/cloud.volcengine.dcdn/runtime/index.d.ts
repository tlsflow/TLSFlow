export interface PluginRunnerExecutor {
  descriptor: Record<string, unknown>;
  execute(context: Record<string, unknown>, hostApi: { call(method: string, input: unknown, grantRefs: string[]): Promise<unknown> }): Promise<Record<string, unknown>>;
}

export function createPluginRunnerExecutor(): PluginRunnerExecutor;
