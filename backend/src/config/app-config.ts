export interface AppConfig {
  env: string;
  host: string;
  port: number;
  apiPrefix: string;
  openApiEnabled: boolean;
  logLevel: 'debug' | 'info' | 'warn' | 'error';
  webRoot?: string;
  tlsInspectorUrl?: string;
  tlsInspectorDataDir?: string;
}

function parsePort(value: string | undefined, fallback: number): number {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

function parseLogLevel(value: string | undefined): AppConfig['logLevel'] {
  return value === 'debug' || value === 'info' || value === 'warn' || value === 'error'
    ? value
    : 'error';
}

export function loadAppConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  return {
    env: env.NODE_ENV ?? 'development',
    host: env.HOST ?? '0.0.0.0',
    port: parsePort(env.PORT, 3003),
    apiPrefix: env.API_PREFIX ?? '/api/v1',
    openApiEnabled: env.OPENAPI_ENABLED !== 'false',
    // 后端默认只输出错误；需要排障时可通过 LOG_LEVEL 临时提高日志详细度。
    logLevel: parseLogLevel(env.LOG_LEVEL),
    webRoot: env.GCAC_WEB_ROOT?.trim() || undefined,
    // 中文说明：开发脚本不额外注入该变量时，仍默认连接同机 Inspector；连接失败由代理回放历史快照。
    tlsInspectorUrl: env.GCAC_TLS_INSPECTOR_URL?.trim() || 'http://127.0.0.1:8788',
    tlsInspectorDataDir: env.TLS_INSPECTOR_DATA_DIR?.trim() || undefined,
  };
}
