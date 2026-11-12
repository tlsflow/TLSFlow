import { isIP } from 'node:net';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createConnection } from 'node:net';
import { AppError } from '../../common/errors/app-error.js';
import { networkSettingsRegistry } from '../../common/http/network-settings.js';
import { NodeCurlHttpClient } from '../executors/curl/curl.http-client.js';
import type { AuditService } from '../audits/audit.service.js';
import type { SystemNetworkSettingsRepository } from './system-network.repository.js';
import type { SystemNetworkHost, SystemNetworkSettings } from './system-network.types.js';

const execFileAsync = promisify(execFile);
const curlClient = new NodeCurlHttpClient();
type NetworkDiagnosticResult = { type: 'nslookup' | 'ping' | 'telnet' | 'curl'; target: string; success: boolean; output: string; addresses?: string[]; durationMs: number };

export class SystemNetworkSettingsService {
  private loaded?: Promise<void>;
  constructor(private readonly repository: SystemNetworkSettingsRepository, private readonly audit: Pick<AuditService, 'write'>) {}

  async getSettings(): Promise<SystemNetworkSettings> {
    await this.ensureLoaded();
    return this.repository.get();
  }

  async updateSettings(input: { hosts: unknown; dnsServers: unknown; version: number; actorId: string; contextTenantId?: string }): Promise<SystemNetworkSettings> {
    await this.ensureLoaded();
    if (!Number.isInteger(input.version) || input.version < 1) throw new AppError('VALIDATION_FAILED', '网络设置版本必须是正整数');
    const hosts = normalizeHosts(input.hosts);
    const dnsServers = normalizeDnsServers(input.dnsServers);
    const updated = await this.repository.update(hosts, dnsServers, input.version, input.actorId);
    if (!updated) throw new AppError('RESOURCE_VERSION_CONFLICT', '网络设置已被其他请求修改，请刷新后重试');
    networkSettingsRegistry.apply(updated);
    await this.audit.write({ eventType: 'settings.updated', actorType: 'user', actorId: input.actorId, action: 'settings.network.update', resourceType: 'system_setting', resourceId: 'singleton', result: 'success', riskLevel: 'medium', detail: { hostCount: hosts.length, dnsServerCount: dnsServers.length }, context: input.contextTenantId ? { tenantId: input.contextTenantId } : undefined });
    return updated;
  }

  async diagnose(type: 'nslookup' | 'ping' | 'telnet' | 'curl', target: string, options: { port?: number; protocol?: 'http' | 'https' } = {}): Promise<NetworkDiagnosticResult> {
    if (type === 'telnet') return this.diagnoseTelnet(target, options.port);
    if (type === 'curl') return this.diagnoseCurl(target, options.protocol);
    const normalizedTarget = target.trim();
    if (!normalizedTarget || normalizedTarget.length > 253 || !/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/i.test(normalizedTarget)) throw new AppError('VALIDATION_FAILED', '诊断目标必须是有效的主机名或 IP 地址');
    const started = Date.now();
    if (type === 'nslookup') {
      try {
        const addresses = await resolveAddresses(normalizedTarget);
        return { type, target: normalizedTarget, success: true, addresses, output: addresses.join('\n'), durationMs: Date.now() - started };
      } catch (error) {
        return { type, target: normalizedTarget, success: false, output: error instanceof Error ? error.message : String(error), durationMs: Date.now() - started };
      }
    }
    try {
      // 中文说明：先走同一套 Hosts/DNS 解析，再把确定的 IP 交给 ping，避免系统 libc 解析绕过页面配置。
      const addresses = isIP(normalizedTarget) ? [normalizedTarget] : await resolveAddresses(normalizedTarget);
      const address = addresses[0];
      if (!address) throw new Error('目标主机没有可用地址');
      const result = await execFileAsync('ping', ['-c', '4', '-W', '2', address], { timeout: 12_000, maxBuffer: 256 * 1024 });
      return { type, target: normalizedTarget, success: true, output: `目标地址：${address}\n${`${result.stdout}${result.stderr}`.trim()}`, durationMs: Date.now() - started };
    } catch (error) {
      const cause = error as { stdout?: string; stderr?: string; message?: string };
      return { type, target: normalizedTarget, success: false, output: `${cause.stdout ?? ''}${cause.stderr ?? cause.message ?? ''}`.trim(), durationMs: Date.now() - started };
    }
  }

  private async diagnoseTelnet(target: string, portValue?: number): Promise<NetworkDiagnosticResult> {
    const started = Date.now();
    const hostname = target.trim().replace(/^\[|\]$/g, ''); const port = Number(portValue);
    if (!hostname || !Number.isInteger(port) || port < 1 || port > 65535) throw new AppError('VALIDATION_FAILED', 'telnet 目标主机和端口无效');
    const addresses = isIP(hostname) ? [hostname] : await resolveAddresses(hostname);
    const address = addresses[0]; if (!address) throw new AppError('VALIDATION_FAILED', '目标主机没有可用地址');
    return await new Promise<NetworkDiagnosticResult>((resolve) => {
      const socket = createConnection({ host: address, port });
      socket.setTimeout(8_000);
      socket.once('connect', () => { socket.destroy(); resolve({ type: 'telnet' as const, target, success: true, addresses, output: `Connected to ${hostname} (${address}) port ${port}`, durationMs: Date.now() - started }); });
      socket.once('timeout', () => { socket.destroy(); resolve({ type: 'telnet' as const, target, success: false, addresses, output: 'Connection timed out', durationMs: Date.now() - started }); });
      socket.once('error', (error) => resolve({ type: 'telnet' as const, target, success: false, addresses, output: error.message, durationMs: Date.now() - started }));
    });
  }

  private async diagnoseCurl(target: string, protocolValue?: 'http' | 'https'): Promise<NetworkDiagnosticResult> {
    const started = Date.now();
    let url: URL;
    try { url = new URL(`${protocolValue ?? 'https'}://${target.trim()}`); } catch { throw new AppError('VALIDATION_FAILED', 'CURL 目标主机无效'); }
    if (!['http:', 'https:'].includes(url.protocol)) throw new AppError('VALIDATION_FAILED', 'CURL 仅支持 HTTP(S)');
    try {
      const response = await curlClient.send({ url: url.toString(), method: 'GET', headers: {}, timeoutMs: 10_000 });
      return { type: 'curl' as const, target: url.toString(), success: response.statusCode >= 200 && response.statusCode < 400, output: `HTTP ${response.statusCode}\n${response.bodyText ?? ''}`.trim(), durationMs: Date.now() - started };
    } catch (error) { return { type: 'curl' as const, target: url.toString(), success: false, output: error instanceof Error ? error.message : String(error), durationMs: Date.now() - started }; }
  }

  private async ensureLoaded(): Promise<void> {
    this.loaded ??= this.repository.get().then((settings) => { networkSettingsRegistry.apply(settings); });
    await this.loaded;
  }
}

function resolveAddresses(hostname: string): Promise<string[]> {
  return new Promise((resolve, reject) => {
    networkSettingsRegistry.lookup(hostname, { all: true }, (error, addresses) => {
      if (error) return reject(error);
      resolve(Array.isArray(addresses) ? addresses.map((item) => item.address) : [addresses]);
    });
  });
}

function normalizeHosts(value: unknown): SystemNetworkHost[] {
  if (!Array.isArray(value) || value.length > 200) throw new AppError('VALIDATION_FAILED', 'Hosts 条目最多 200 条');
  const seen = new Set<string>();
  return value.map((item) => {
    if (!item || typeof item !== 'object') throw new AppError('VALIDATION_FAILED', 'Hosts 条目格式无效');
    const hostname = String((item as Record<string, unknown>).hostname ?? '').trim().toLowerCase();
    const address = String((item as Record<string, unknown>).address ?? '').trim();
    if (!hostname || hostname.length > 253 || !/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/i.test(hostname) || hostname.includes('..') || !isIP(address)) throw new AppError('VALIDATION_FAILED', 'Hosts 必须包含有效的主机名和 IP 地址');
    if (seen.has(hostname)) throw new AppError('VALIDATION_FAILED', `Hosts 主机名重复：${hostname}`);
    seen.add(hostname);
    return { hostname, address };
  });
}

function normalizeDnsServers(value: unknown): string[] {
  if (!Array.isArray(value) || value.length > 8) throw new AppError('VALIDATION_FAILED', 'DNS 服务器最多 8 个');
  const result = value.map((item) => String(item ?? '').trim()).filter(Boolean);
  if (result.some((item) => !isIP(item))) throw new AppError('VALIDATION_FAILED', 'DNS 服务器必须是有效的 IP 地址');
  return [...new Set(result)];
}
