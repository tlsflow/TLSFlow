import { getRequestContext } from '../tracing/request-context.js';
import { redactSensitive } from './redact.js';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

const LOG_LEVEL_PRIORITY: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

export interface LogEvent {
  timestamp: string;
  level: LogLevel;
  requestId?: string;
  traceId?: string;
  tenantId?: string;
  actorId?: string;
  module?: string;
  resourceType?: string;
  resourceId?: string;
  message: string;
  details?: unknown;
}

export class StructuredLogger {
  constructor(
    private readonly sink: (event: LogEvent) => void = (event) => console.log(JSON.stringify(event)),
    private minimumLevel: LogLevel = 'debug',
  ) {}

  setLevel(level: LogLevel): void {
    this.minimumLevel = level;
  }

  debug(message: string, details?: unknown, fields?: Partial<LogEvent>): void {
    this.write('debug', message, details, fields);
  }

  info(message: string, details?: unknown, fields?: Partial<LogEvent>): void {
    this.write('info', message, details, fields);
  }

  warn(message: string, details?: unknown, fields?: Partial<LogEvent>): void {
    this.write('warn', message, details, fields);
  }

  error(message: string, details?: unknown, fields?: Partial<LogEvent>): void {
    this.write('error', message, details, fields);
  }

  private write(level: LogLevel, message: string, details?: unknown, fields?: Partial<LogEvent>): void {
    // 统一在日志出口过滤，避免各业务模块自行判断并产生不一致行为。
    if (LOG_LEVEL_PRIORITY[level] < LOG_LEVEL_PRIORITY[this.minimumLevel]) return;

    const context = getRequestContext();
    this.sink({
      timestamp: new Date().toISOString(),
      level,
      requestId: context?.requestId,
      traceId: context?.traceId,
      tenantId: context?.tenantId,
      actorId: context?.actorId,
      ...fields,
      message,
      details: redactSensitive(details),
    });
  }
}

export const structuredLogger = new StructuredLogger();
