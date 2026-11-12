import { createHash, sign } from 'node:crypto';
import { AppError } from '../../common/errors/app-error.js';
import type { GatewaysRepository } from '../gateways/repository/gateways.repository.js';
import { loadOrCreateGatewayRelayIdentity } from './gateway-relay.js';

export interface GatewayPolicyRule { host: string; port: number; sources: string[] }
export interface GatewayPolicyState {
  issuedVersion: string; issuedExpiresAt: string; appliedVersion?: string; appliedExpiresAt?: string;
}

/** 规则永远从登记目标重新生成，绑定表不复制地址，避免端点修改后继续放行旧地址。 */
export async function gatewayPolicySnapshot(repository: GatewaysRepository, tenantId: string, gatewayId: string) {
  const gateway = await repository.getGateway(tenantId, gatewayId);
  if (!gateway) throw new AppError('RESOURCE_NOT_FOUND', 'Gateway 不存在');
  if (!repository.listTargetBindings) throw new AppError('SYSTEM_INTERNAL_ERROR', 'Gateway 策略仓储未配置');
  const bindings = await repository.listTargetBindings(tenantId, gatewayId);
  const rules = new Map<string, GatewayPolicyRule>();
  const zones = await repository.listZones(tenantId);
  const allowedZones = zones.filter(zone => zone.enabled && gateway.zoneIds.includes(zone.id));
  if (!['disabled', 'revoked'].includes(gateway.status)) {
    for (const { targetId } of bindings) {
      const endpoint = await repository.findTargetEndpoint(tenantId, targetId);
      if (!endpoint) continue;
      if (!allowedZones.some(zone => (!endpoint.zoneId || endpoint.zoneId === zone.id)
        && (!zone.policy.allowedTargets || zone.policy.allowedTargets.includes(targetId))
        && (!zone.policy.allowedPorts || zone.policy.allowedPorts.includes(endpoint.port)))) continue;
      const host = endpoint.host.trim().toLowerCase().replace(/\.$/u, '');
      if (!host || /[\s/\\\u0000%]/u.test(host)) continue;
      const key = JSON.stringify([host, endpoint.port]);
      const rule = rules.get(key) ?? { host, port: endpoint.port, sources: [] };
      rule.sources.push(targetId);
      rules.set(key, rule);
    }
  }
  const entries = [...rules.values()].map(rule => ({ ...rule, sources: rule.sources.sort() }))
    .sort((a, b) => a.host.localeCompare(b.host, 'en') || a.port - b.port);
  const proxyClients = ['disabled', 'revoked'].includes(gateway.status) ? [] : await repository.listProxyClients?.(tenantId, gatewayId) ?? [];
  const version = createHash('sha256').update(JSON.stringify({ rules: entries, proxyClients })).digest('hex');
  return { gateway, bindings, rules: entries, proxyClients, version };
}

/** 心跳签名绑定本次随机数，防止旧快照在重启或网络重放后重新获得有效期。 */
export async function issueGatewayPolicy(repository: GatewaysRepository, tenantId: string, agentId: string, nonce: string, appliedVersion?: string) {
  if (!/^[a-f0-9]{64}$/u.test(nonce)) throw new AppError('VALIDATION_FAILED', 'Gateway 策略请求随机数不合法');
  const gateway = await repository.findGatewayByAgentId(tenantId, agentId);
  if (!gateway || !repository.savePolicyState || !repository.getPolicyState) throw new AppError('RESOURCE_NOT_FOUND', 'Gateway 策略仓储或注册不存在');
  const snapshot = await gatewayPolicySnapshot(repository, tenantId, gateway.id);
  const previous = await repository.getPolicyState(tenantId, gateway.id);
  const issuedAt = new Date().toISOString();
  const expiresAt = new Date(Date.now() + 60_000).toISOString();
  const payload = JSON.stringify({ schema: 'gcac.gateway-policy/v1', tenantId, agentId, nonce,
    version: snapshot.version, issuedAt, expiresAt, rules: snapshot.rules, proxyClients: snapshot.proxyClients });
  const identity = await loadOrCreateGatewayRelayIdentity();
  const signature = sign(null, Buffer.from(payload), identity.privateKeyPem).toString('hex');
  await repository.savePolicyState(tenantId, gateway.id, {
    issuedVersion: snapshot.version, issuedExpiresAt: expiresAt,
    appliedVersion: previous && appliedVersion === previous.issuedVersion ? previous.issuedVersion : previous?.appliedVersion,
    appliedExpiresAt: previous && appliedVersion === previous.issuedVersion ? previous.issuedExpiresAt : previous?.appliedExpiresAt,
  });
  return { payload: Buffer.from(payload).toString('base64'), signature };
}
