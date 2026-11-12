import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { checkServerIdentity, connect as tlsConnect, type PeerCertificate, type TLSSocket } from 'node:tls';
import type { Socket } from 'node:net';
import { networkSettingsRegistry } from '../../../common/http/network-settings.js';
import type { OutboundHttpRelayRoute } from '../../../common/http/network-route.js';
import { openGatewayRelayTunnel } from '../../gateway-agents/gateway-relay.js';

export interface CurlHttpClientRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  body?: Buffer;
  timeoutMs: number;
  tls?: {
    verify: boolean;
    ca?: string;
    cert?: string;
    key?: string;
    servername?: string;
  };
  relay?: OutboundHttpRelayRoute;
}

export interface CurlHttpClientResponse {
  statusCode: number;
  headers?: Record<string, string>;
  /** 原始多值 Set-Cookie，禁止用逗号拼接。 */
  setCookie?: string[];
  body?: unknown;
  bodyText?: string;
  bodyJson?: unknown;
}

export interface CurlHttpClient {
  send(request: CurlHttpClientRequest): Promise<CurlHttpClientResponse>;
}

export class NodeCurlHttpClient implements CurlHttpClient {
  async send(request: CurlHttpClientRequest): Promise<CurlHttpClientResponse> {
    const url = new URL(request.url);
    const useHttps = url.protocol === 'https:';

    if (request.relay) return this.sendViaRelay(url, request, useHttps);

    return await new Promise<CurlHttpClientResponse>((resolve, reject) => {
      const requestOptions = {
        protocol: url.protocol,
        hostname: url.hostname,
        port: url.port ? Number(url.port) : undefined,
        path: `${url.pathname}${url.search}`,
        method: request.method,
        headers: request.headers,
        lookup: networkSettingsRegistry.lookup,
        ...(useHttps ? {
          rejectUnauthorized: request.tls?.verify !== false,
          ca: request.tls?.ca,
          cert: request.tls?.cert,
          key: request.tls?.key,
          servername: request.tls?.servername,
          // verify=false 必须同时跳过 CA 和主机名校验；保留 servername 只用于 SNI。
          ...(request.tls?.verify !== false && request.tls?.servername ? {
            checkServerIdentity: (_host: string, cert: PeerCertificate) => checkServerIdentity(request.tls?.servername ?? '', cert),
          } : {}),
        } : {}),
      };
      const client = (useHttps ? httpsRequest : httpRequest)(requestOptions, (response) => {
        const chunks: Buffer[] = [];
        response.on('data', (chunk: Buffer | string) => {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        });
        response.on('end', () => {
          const buffer = Buffer.concat(chunks);
          const bodyText = buffer.toString('utf8');
          const normalized = normalizeHeaders(response.headers);
          const headers = normalized.headers;
          const contentType = headers['content-type'] ?? '';
          const bodyJson = contentType.includes('json') ? tryParseJson(bodyText) : undefined;
          resolve({
            statusCode: response.statusCode ?? 0,
            headers,
            ...(normalized.setCookie.length > 0 ? { setCookie: normalized.setCookie } : {}),
            bodyText,
            bodyJson,
            body: bodyJson ?? bodyText,
          });
        });
      });

      client.once('error', reject);
      client.setTimeout(request.timeoutMs, () => {
        client.destroy(new Error(`HTTP request timed out after ${request.timeoutMs}ms`));
      });

      if (request.body && request.body.byteLength > 0) client.write(request.body);
      client.end();
    });
  }

  private async sendViaRelay(url: URL, request: CurlHttpClientRequest, useHttps: boolean): Promise<CurlHttpClientResponse> {
    const relay = request.relay;
    if (!relay) throw new Error('Relay 参数缺失');
    const tunnel = await openGatewayRelayTunnel(relay);
    return await new Promise<CurlHttpClientResponse>((resolve, reject) => {
      let settled = false;
      const fail = (error: unknown): void => {
        if (settled) return;
        settled = true;
        tunnel.socket.destroy();
        reject(error instanceof Error ? error : new Error(String(error)));
      };
      const requestSocket = useHttps
        ? (() => {
            const socket = requireTlsSocket(tunnel.socket, url, request, fail);
            return socket;
          })()
        : tunnel.socket;

      const send = (socket: Socket): void => {
        if (settled) return;
        const client = httpRequest({
          protocol: 'http:',
          hostname: url.hostname,
          port: url.port ? Number(url.port) : undefined,
          path: `${url.pathname}${url.search}`,
          method: request.method,
          headers: request.headers,
          // agent:false 会让 Node 忽略已完成 TLS 握手的自定义 socket，
          // 改为对目标域名重新直连；Relay 模式必须保留连接工厂。
          createConnection: () => socket,
        }, (response) => {
          const chunks: Buffer[] = [];
          response.on('data', (chunk: Buffer | string) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
          response.on('error', fail);
          response.on('end', () => {
            if (settled) return;
            settled = true;
            const buffer = Buffer.concat(chunks);
            const bodyText = buffer.toString('utf8');
            const normalized = normalizeHeaders(response.headers);
            const headers = normalized.headers;
            const contentType = headers['content-type'] ?? '';
            const bodyJson = contentType.includes('json') ? tryParseJson(bodyText) : undefined;
            resolve({
              statusCode: response.statusCode ?? 0,
              headers,
              ...(normalized.setCookie.length > 0 ? { setCookie: normalized.setCookie } : {}),
              bodyText,
              bodyJson,
              body: bodyJson ?? bodyText,
            });
            socket.destroy();
          });
        });
        client.once('error', fail);
        client.setTimeout(request.timeoutMs, () => client.destroy(new Error(`HTTP request timed out after ${request.timeoutMs}ms`)));
        if (request.body && request.body.byteLength > 0) client.write(request.body);
        client.end();
      };

      if (useHttps) {
        (requestSocket as TLSSocket).once('secureConnect', () => send(requestSocket));
      } else {
        send(requestSocket);
      }
    });
  }
}

function requireTlsSocket(
  socket: Socket,
  url: URL,
  request: CurlHttpClientRequest,
  fail: (error: unknown) => void,
): TLSSocket {
  const tlsSocket = tlsConnect({
    socket,
    servername: request.tls?.servername ?? url.hostname,
    rejectUnauthorized: request.tls?.verify !== false,
    ca: request.tls?.ca,
    cert: request.tls?.cert,
    key: request.tls?.key,
    ...(request.tls?.verify !== false && request.tls?.servername ? {
      checkServerIdentity: (_host: string, cert: PeerCertificate) => checkServerIdentity(request.tls?.servername ?? '', cert),
    } : {}),
  });
  tlsSocket.once('error', fail);
  tlsSocket.setTimeout(request.timeoutMs, () => tlsSocket.destroy(new Error(`HTTP request timed out after ${request.timeoutMs}ms`)));
  return tlsSocket;
}

function normalizeHeaders(headers: Record<string, string | string[] | undefined>): { headers: Record<string, string>; setCookie: string[] } {
  const rawSetCookie = Object.entries(headers).find(([key]) => key.toLowerCase() === 'set-cookie')?.[1];
  const setCookie = Array.isArray(rawSetCookie) ? [...rawSetCookie] : rawSetCookie ? [rawSetCookie] : [];
  return {
    headers: Object.fromEntries(
      Object.entries(headers)
        .filter(([key]) => key.toLowerCase() !== 'set-cookie')
        .filter((entry): entry is [string, string | string[]] => entry[1] !== undefined)
        .map(([key, value]) => [key, Array.isArray(value) ? value.join(', ') : value]),
    ),
    setCookie,
  };
}

function tryParseJson(text: string): unknown {
  if (!text.trim()) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}
