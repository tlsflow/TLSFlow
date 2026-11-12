import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { AppError } from '../../common/errors/app-error.js';
import type { GatewaysRepository } from '../gateways/repository/gateways.repository.js';
import type { GatewayDto, GatewayZoneDto } from '../gateways/dto/gateways.dto.js';
import { GatewayRelayRouteResolver } from './gateway-relay-route-resolver.js';

const tenantId = 'tenant-relay-resolver';
const gatewayId = 'gateway-1';
const targetId = 'target-1';

function gateway(overrides: Partial<GatewayDto> = {}): GatewayDto {
  return {
    id: gatewayId,
    tenantId,
    agentId: 'gateway-agent-1',
    ipAddress: '192.0.2.10',
    zoneIds: ['zone-1'],
    version: '0.1.0',
    status: 'online',
    adapters: ['relay.tcp'],
    capabilities: ['gateway.relay.tcp'],
    capabilitySetId: 'capset-1',
    currentLoad: 0,
    maxConcurrentTasks: 4,
    successRate: 1,
    createdAt: new Date(0).toISOString(),
    updatedAt: new Date(0).toISOString(),
    ...overrides,
  };
}

function zone(policy: GatewayZoneDto['policy'] = {}): GatewayZoneDto {
  return {
    id: 'zone-1',
    tenantId,
    name: '默认区域',
    type: 'custom',
    enabled: true,
    policy: {
      allowedTargets: [targetId],
      allowedPorts: [443],
      ...policy,
    },
    createdAt: new Date(0).toISOString(),
    updatedAt: new Date(0).toISOString(),
  };
}

function repository(overrides: Partial<{
  gateway: GatewayDto | undefined;
  endpoint: { targetId: string; tenantId: string; zoneId?: string; host: string; port: number } | undefined;
  bindings: Array<{ targetId: string }>;
  zones: GatewayZoneDto[];
}> = {}): GatewaysRepository {
  const selectedGateway = overrides.gateway === undefined ? gateway() : overrides.gateway;
  const endpoint = overrides.endpoint === undefined
    ? { targetId, tenantId, zoneId: 'zone-1', host: '10.0.0.8', port: 443 }
    : overrides.endpoint;
  return {
    getGateway: async () => selectedGateway,
    findTargetEndpoint: async () => endpoint,
    listTargetBindings: async () => overrides.bindings ?? [{ targetId }],
    listZones: async () => overrides.zones ?? [zone()],
    listProxyClients: async () => [],
  } as unknown as GatewaysRepository;
}

async function resolver(overrides: Parameters<typeof repository>[0] = {}) {
  const identityDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gcac-relay-resolver-'));
  return new GatewayRelayRouteResolver(repository(overrides), identityDir);
}

test('Gateway 不在线时拒绝解析 Relay 路由', async () => {
  const routeResolver = await resolver({ gateway: gateway({ status: 'offline' }) });
  await assert.rejects(
    () => routeResolver.resolve(tenantId, { mode: 'GATEWAY', gatewayId, targetId }),
    (error: unknown) => error instanceof AppError && error.errorCode === 'EXECUTION_TARGET_UNAVAILABLE',
  );
});

test('Gateway 缺少 relay.tcp 能力时拒绝解析 Relay 路由', async () => {
  const routeResolver = await resolver({ gateway: gateway({ adapters: [], capabilities: [] }) });
  await assert.rejects(
    () => routeResolver.resolve(tenantId, { mode: 'GATEWAY', gatewayId, targetId }),
    (error: unknown) => error instanceof AppError && error.errorCode === 'CAPABILITY_MISSING',
  );
});

test('目标不在 Zone 白名单时拒绝签发 Relay 授权', async () => {
  const routeResolver = await resolver({ zones: [zone({ allowedTargets: ['another-target'] })] });
  await assert.rejects(
    () => routeResolver.resolve(tenantId, { mode: 'GATEWAY', gatewayId, targetId }),
    (error: unknown) => error instanceof AppError
      && error.errorCode === 'AUTH_FORBIDDEN'
      && (error.details as { reason?: string } | undefined)?.reason === 'TARGET_NOT_ALLOWED',
  );
});

test('Resolver 使用 Gateway 登记 IP，并返回当前目标的窄授权', async () => {
  const routeResolver = await resolver();
  const resolved = await routeResolver.resolve(tenantId, { mode: 'GATEWAY', gatewayId, targetId });
  assert.equal(resolved.gatewayHost, '192.0.2.10');
  assert.equal(resolved.targetHost, '10.0.0.8');
  assert.equal(resolved.targetPort, 443);
  assert.deepEqual(resolved.allowedTargets, ['10.0.0.8']);
  assert.deepEqual(resolved.allowedPorts, [443]);
  assert.equal(resolved.gatewayPort, 18934);
  assert.ok(Date.parse(resolved.authorizationExpiresAt) > Date.now());
  assert.match(resolved.identity.publicKeyHex, /^[0-9a-f]{64}$/u);
});
