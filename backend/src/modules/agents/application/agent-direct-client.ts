import http from 'node:http';
import https from 'node:https';
import { AppError } from '../../../common/errors/app-error.js';
import type { AgentRegistration } from '../schema/agents.schema.js';

/**
 * Agent 管理端口的窄直连客户端。
 *
 * 只允许手动 Web 重新发现使用该路径。部署、写入操作和 Gateway 转发仍必须
 * 使用 Agent 任务队列，不能借此绕过租约、回执和恢复机制。
 */
export class AgentDirectClient {
  constructor(
    private readonly fetcher: typeof fetch = fetch,
    private readonly timeoutMs = 90_000,
  ) {}

  async refreshWebInventory(
    agent: AgentRegistration,
    request: { requestId: string; payload: Record<string, unknown> },
  ): Promise<AgentDirectDiscoveryResponse> {
    const endpoint = agent.descriptor.managementEndpoint;
    if (!endpoint) {
      throw new AppError('EXECUTION_TARGET_UNAVAILABLE', 'Agent 未提供管理端点，不能直接重新发现', {
        agentId: agent.id,
        reason: 'MANAGEMENT_ENDPOINT_MISSING',
      });
    }

    const url = new URL('/api/v1/control/discovery', `${endpoint}/`);
    const abort = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      abort.abort();
    }, this.timeoutMs);
    try {
      const bodyResponse = agent.descriptor.gatewayProxyUrl
        ? await requestViaHttpProxy(agent.descriptor.gatewayProxyUrl, url, request.payload, this.timeoutMs)
        : await requestWithFetcher(this.fetcher, url, request.payload, abort.signal);
      const body = parseBody(bodyResponse.bodyText, bodyResponse.statusCode);
      if (bodyResponse.statusCode >= 200 && bodyResponse.statusCode < 300 && body.success === true) return body;
      throw new AppError('EXECUTION_TARGET_UNAVAILABLE', body.errorMessage || 'Agent 直接重新发现失败', {
        agentId: agent.id,
        requestId: request.requestId,
        statusCode: bodyResponse.statusCode,
        errorCode: body.errorCode ?? 'AGENT_DIRECT_DISCOVERY_FAILED',
        detail: body.detail,
      });
    } catch (error) {
      if (error instanceof AppError) throw error;
      if (timedOut || (error instanceof Error && (error.name === 'AbortError' || error.message === 'timeout'))) {
        throw new AppError('EXECUTION_TARGET_UNAVAILABLE', `Agent 直接重新发现超过 ${Math.ceil(this.timeoutMs / 1000)} 秒，已取消本次请求`, {
          agentId: agent.id,
          requestId: request.requestId,
          reason: 'AGENT_DIRECT_DISCOVERY_TIMEOUT',
          timeoutMs: this.timeoutMs,
        });
      }
      throw new AppError('EXECUTION_TARGET_UNAVAILABLE', '调用 Agent 管理端点失败', {
        agentId: agent.id,
        requestId: request.requestId,
        reason: 'AGENT_DIRECT_DISCOVERY_CONNECT_FAILED',
        error: error instanceof Error ? error.message : String(error),
      });
    } finally {
      clearTimeout(timer);
    }
  }
}

export interface AgentDirectDiscoveryResponse {
  success: boolean;
  errorCode?: string;
  errorMessage?: string;
  detail?: Record<string, unknown>;
}

async function requestWithFetcher(fetcher: typeof fetch, url: URL, payload: Record<string, unknown>, signal: AbortSignal): Promise<{ statusCode: number; bodyText: string }> {
  const response = await fetcher(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
    signal,
  });
  return { statusCode: response.status, bodyText: await response.text() };
}

function requestViaHttpProxy(proxyUrl: string, target: URL, payload: Record<string, unknown>, timeoutMs: number): Promise<{ statusCode: number; bodyText: string }> {
  return new Promise((resolve, reject) => {
    let proxy: URL;
    try {
      proxy = new URL(proxyUrl);
    } catch {
      reject(new Error('Gateway 代理地址无效'));
      return;
    }
    if (proxy.protocol !== 'http:' && proxy.protocol !== 'https:') {
      reject(new Error('Gateway 代理仅支持 HTTP(S)'));
      return;
    }
    const transport = proxy.protocol === 'https:' ? https : http;
    const request = transport.request({
      hostname: proxy.hostname,
      port: proxy.port || (proxy.protocol === 'https:' ? 443 : 80),
      method: 'POST',
      path: target.toString(),
      headers: {
        host: target.host,
        'content-type': 'application/json',
        'proxy-authorization': `Basic ${Buffer.from(`${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`).toString('base64')}`,
      },
      timeout: timeoutMs,
    }, response => {
      const chunks: Buffer[] = [];
      response.on('data', chunk => chunks.push(Buffer.from(chunk)));
      response.on('end', () => resolve({ statusCode: response.statusCode ?? 0, bodyText: Buffer.concat(chunks).toString('utf8') }));
    });
    request.on('timeout', () => request.destroy(new Error('timeout')));
    request.on('error', reject);
    request.end(JSON.stringify(payload));
  });
}

function parseBody(text: string, statusCode: number): AgentDirectDiscoveryResponse {
  if (!text.trim()) return { success: false, errorMessage: `Agent 返回 HTTP ${statusCode}` };
  try {
    const value = JSON.parse(text) as AgentDirectDiscoveryResponse;
    return value && typeof value === 'object' ? value : { success: false, errorMessage: 'Agent 返回无效 JSON' };
  } catch {
    return { success: false, errorMessage: text.slice(0, 500) };
  }
}
