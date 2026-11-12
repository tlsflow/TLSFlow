import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { connect as tlsConnect } from 'node:tls';
import { networkSettingsRegistry } from './network-settings.js';
import type { OutboundHttpRelayRoute } from './network-route.js';
import { openGatewayRelayTunnel } from '../../modules/gateway-agents/gateway-relay.js';

export interface OutboundHttpRequest {
  url: string;
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'HEAD';
  headers: Record<string, string>;
  body?: string;
  timeoutMs: number;
  maxResponseBytes: number;
  /** 可选的受控 CA/SNI；verify 默认始终开启，调用方不能通过此接口关闭校验。 */
  tls?: {
    ca?: string;
    servername?: string;
  };
  /** 已由控制面解析的窄 Relay 授权；不允许由插件直接构造。 */
  relay?: OutboundHttpRelayRoute;
}

export interface OutboundHttpResponse {
  statusCode: number;
  headers: Record<string, string>;
  setCookie?: string[];
  bodyText: string;
  body: unknown;
}

export interface OutboundHttpClient {
  request(input: OutboundHttpRequest): Promise<OutboundHttpResponse>;
}

/**
 * Plugin Runner 使用的宿主通用 HTTPS 出口。
 * 该客户端不跟随重定向、不接受明文 HTTP，并在读取响应时执行字节上限。
 */
export class NodeOutboundHttpClient implements OutboundHttpClient {
  async request(input: OutboundHttpRequest): Promise<OutboundHttpResponse> {
    const url = new URL(input.url);
    if (url.protocol !== 'https:') throw new Error('Outbound HTTP 只允许 HTTPS');

    if (input.relay) return this.requestViaRelay(url, input);

    return await new Promise<OutboundHttpResponse>((resolve, reject) => {
      let settled = false;
      let responseBytes = 0;
      const chunks: Buffer[] = [];
      const finishReject = (error: unknown): void => {
        if (settled) return;
        settled = true;
        reject(error instanceof Error ? error : new Error(String(error)));
      };

      const client = httpsRequest({
        protocol: 'https:',
        hostname: url.hostname,
        port: url.port ? Number(url.port) : undefined,
        path: `${url.pathname}${url.search}`,
        method: input.method,
        headers: input.headers,
        lookup: networkSettingsRegistry.lookup,
        rejectUnauthorized: true,
        ca: input.tls?.ca,
        servername: input.tls?.servername ?? url.hostname,
      }, (response) => {
        response.on('data', (chunk: Buffer | string) => {
          const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          responseBytes += buffer.byteLength;
          if (responseBytes > input.maxResponseBytes) {
            finishReject(new Error('Outbound HTTP 响应超过大小上限'));
            response.destroy();
            return;
          }
          chunks.push(buffer);
        });
        response.on('error', finishReject);
        response.on('end', () => {
          if (settled) return;
          settled = true;
          const buffer = Buffer.concat(chunks);
          const bodyText = buffer.toString('utf8');
          const normalized = normalizeHeaders(response.headers);
          const headers = normalized.headers;
          resolve({
            statusCode: response.statusCode ?? 0,
            headers,
            ...(normalized.setCookie.length > 0 ? { setCookie: normalized.setCookie } : {}),
            bodyText,
            body: parseJsonBody(bodyText, headers['content-type']),
          });
        });
      });

      client.once('error', finishReject);
      client.setTimeout(input.timeoutMs, () => client.destroy(new Error('Outbound HTTP 请求超时')));
      if (input.body !== undefined) client.write(input.body, 'utf8');
      client.end();
    });
  }

  /** 通过已认证的裸 TCP Relay 建立 TLS，再让 Node HTTP 解析器复用该 socket。 */
  private async requestViaRelay(url: URL, input: OutboundHttpRequest): Promise<OutboundHttpResponse> {
    const relay = input.relay;
    if (!relay) throw new Error('Relay 参数缺失');
    const tunnel = await openGatewayRelayTunnel(relay);

    return await new Promise<OutboundHttpResponse>((resolve, reject) => {
      let settled = false;
      let responseBytes = 0;
      const chunks: Buffer[] = [];
      const fail = (error: unknown): void => {
        if (settled) return;
        settled = true;
        tunnel.socket.destroy();
        reject(error instanceof Error ? error : new Error(String(error)));
      };
      const tlsSocket = tlsConnect({
        socket: tunnel.socket,
        servername: input.tls?.servername ?? url.hostname,
        rejectUnauthorized: true,
        ca: input.tls?.ca,
      });
      tlsSocket.once('error', fail);
      tlsSocket.setTimeout(input.timeoutMs, () => tlsSocket.destroy(new Error('Outbound HTTP Relay TLS 请求超时')));
      tlsSocket.once('secureConnect', () => {
        if (settled) return;
        const client = httpRequest({
          // HTTP parser 直接运行在已完成 TLS 握手的 socket 上，避免再次建立 TCP。
          protocol: 'http:',
          hostname: url.hostname,
          port: url.port ? Number(url.port) : undefined,
          path: `${url.pathname}${url.search}`,
          method: input.method,
          headers: input.headers,
          // 不能设置 agent:false：Node 会在该模式下绕过自定义连接工厂，
          // 重新对目标域名建直连 socket，导致 Relay HTTPS 请求泄漏并超时。
          createConnection: () => tlsSocket,
        }, (response) => {
          response.on('data', (chunk: Buffer | string) => {
            const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            responseBytes += buffer.byteLength;
            if (responseBytes > input.maxResponseBytes) {
              fail(new Error('Outbound HTTP 响应超过大小上限'));
              response.destroy();
              return;
            }
            chunks.push(buffer);
          });
          response.on('error', fail);
          response.on('end', () => {
            if (settled) return;
            settled = true;
            const buffer = Buffer.concat(chunks);
            const bodyText = buffer.toString('utf8');
            const normalized = normalizeHeaders(response.headers);
            const headers = normalized.headers;
            resolve({
              statusCode: response.statusCode ?? 0,
              headers,
              ...(normalized.setCookie.length > 0 ? { setCookie: normalized.setCookie } : {}),
              bodyText,
              body: parseJsonBody(bodyText, headers['content-type']),
            });
            // Relay socket 是一次性请求连接，响应消费完后立即释放。
            tlsSocket.destroy();
          });
        });
        client.once('error', fail);
        client.setTimeout(input.timeoutMs, () => client.destroy(new Error('Outbound HTTP 请求超时')));
        if (input.body !== undefined) client.write(input.body, 'utf8');
        client.end();
      });
    });
  }
}

function normalizeHeaders(headers: Record<string, string | string[] | undefined>): { headers: Record<string, string>; setCookie: string[] } {
  const rawSetCookie = Object.entries(headers).find(([key]) => key.toLowerCase() === 'set-cookie')?.[1];
  const setCookie = Array.isArray(rawSetCookie) ? [...rawSetCookie] : rawSetCookie ? [rawSetCookie] : [];
  return {
    headers: Object.fromEntries(
      Object.entries(headers)
        .filter(([key]) => key.toLowerCase() !== 'set-cookie')
        .filter((entry): entry is [string, string | string[]] => entry[1] !== undefined)
        .map(([key, value]) => [key.toLowerCase(), Array.isArray(value) ? value.join(', ') : value]),
    ),
    setCookie,
  };
}

function parseJsonBody(bodyText: string, contentType: string | undefined): unknown {
  if (!bodyText || !contentType?.toLowerCase().includes('json')) return bodyText;
  try {
    return JSON.parse(bodyText) as unknown;
  } catch {
    return bodyText;
  }
}
