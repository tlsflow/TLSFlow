import type { HttpRequest } from '../../common/http/http-types.js';
import type { Router } from '../../common/http/router.js';
import type { RouteContract } from '../../common/openapi/route-contract.js';
import { validateObject } from '../../common/validation/schema-validation.js';
import type { SecurityServices } from '../security/security.controller.js';
import { assertRouteAction, requireRouteSecurity } from '../security/security-route-helpers.js';
import { SystemNetworkSettingsService } from './system-network.service.js';

export class SystemNetworkSettingsController {
  constructor(private readonly service: SystemNetworkSettingsService, private readonly security: SecurityServices) {}
  register(router: Router): void {
    router.get('/api/v1/system/network-settings', '查询系统网络设置', ['System'], (request) => this.get(request));
    router.put('/api/v1/system/network-settings', '更新系统网络设置', ['System'], (request) => this.update(request));
    router.post('/api/v1/system/network-diagnostics', '执行网络诊断', ['System'], (request) => this.diagnose(request));
  }
  private async diagnose(request: HttpRequest) {
    const security = requireRouteSecurity(request, this.security); await assertRouteAction(security, 'settings.read', 'system_setting');
    const body = validateObject(request.body, { type: { type: 'string', required: true, enum: ['nslookup', 'ping', 'telnet', 'curl'] }, target: { type: 'string', required: true }, port: { type: 'number' }, protocol: { type: 'string', enum: ['http', 'https'] } });
    return this.service.diagnose(body.type as 'nslookup' | 'ping' | 'telnet' | 'curl', body.target as string, { port: body.port as number | undefined, protocol: body.protocol as 'http' | 'https' | undefined });
  }
  private async get(request: HttpRequest) {
    const security = requireRouteSecurity(request, this.security); await assertRouteAction(security, 'settings.read', 'system_setting'); return this.service.getSettings();
  }
  private async update(request: HttpRequest) {
    const security = requireRouteSecurity(request, this.security); await assertRouteAction(security, 'settings.system.write', 'system_setting');
    const body = validateObject(request.body, { hosts: { type: 'array', required: true }, dnsServers: { type: 'array', required: true }, version: { type: 'number', required: true } });
    return this.service.updateSettings({ hosts: body.hosts, dnsServers: body.dnsServers, version: body.version as number, actorId: security.subject.id, contextTenantId: security.tenantId });
  }
}

export function getSystemNetworkRouteContracts(): RouteContract[] {
  const schema = { type: 'object', required: ['id', 'hosts', 'dnsServers', 'version', 'createdAt', 'updatedAt'], properties: { id: { type: 'string' }, hosts: { type: 'array' }, dnsServers: { type: 'array' }, version: { type: 'number' }, updatedBy: { type: 'string' }, createdAt: { type: 'string', format: 'date-time' }, updatedAt: { type: 'string', format: 'date-time' } } };
  return [
    { method: 'GET' as const, path: '/api/v1/system/network-settings', operationId: 'getSystemNetworkSettings', summary: '查询系统网络设置', tags: ['System'], responseSchema: schema },
    { method: 'PUT' as const, path: '/api/v1/system/network-settings', operationId: 'updateSystemNetworkSettings', summary: '更新系统网络设置', tags: ['System'], requestSchema: { type: 'object', required: ['hosts', 'dnsServers', 'version'], properties: { hosts: { type: 'array' }, dnsServers: { type: 'array' }, version: { type: 'number' } } }, responseSchema: schema },
    { method: 'POST' as const, path: '/api/v1/system/network-diagnostics', operationId: 'runSystemNetworkDiagnostics', summary: '执行网络诊断', tags: ['System'], requestSchema: { type: 'object', required: ['type', 'target'], properties: { type: { type: 'string', enum: ['nslookup', 'ping', 'telnet', 'curl'] }, target: { type: 'string' }, port: { type: 'number' }, protocol: { type: 'string', enum: ['http', 'https'] } } }, responseSchema: { type: 'object', additionalProperties: true } },
  ];
}
