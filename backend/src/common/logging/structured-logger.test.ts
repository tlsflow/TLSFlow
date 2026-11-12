import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { StructuredLogger, type LogEvent } from './structured-logger.js';

describe('结构化日志级别过滤', () => {
  it('设置为 error 后仅输出错误日志', () => {
    const events: LogEvent[] = [];
    const logger = new StructuredLogger((event) => events.push(event));
    logger.setLevel('error');

    logger.debug('调试日志');
    logger.info('信息日志');
    logger.warn('警告日志');
    logger.error('错误日志');

    assert.deepEqual(events.map((event) => event.level), ['error']);
  });

  it('允许在排障时恢复更详细的日志', () => {
    const events: LogEvent[] = [];
    const logger = new StructuredLogger((event) => events.push(event));
    logger.setLevel('warn');

    logger.info('信息日志');
    logger.warn('警告日志');
    logger.error('错误日志');

    assert.deepEqual(events.map((event) => event.level), ['warn', 'error']);
  });
});
