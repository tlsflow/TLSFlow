import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { createServer } from 'node:net';
import test from 'node:test';
import type { DatabasePort } from '../../../database/database-port.js';
import type { NetworkRouteResolver, OutboundHttpRelayRoute } from '../../../common/http/network-route.js';
import type { GatewayRelayIdentity } from '../../gateway-agents/gateway-relay.js';
import { LivenessApplicationService } from './liveness.application-service.js';

interface ProbeTargetFixture {
  tenantId: string;
  resourceType: 'AGENT';
  resourceId: string;
  host?: string;
  port?: number;
  gatewayId?: string;
}

const database = { query: async () => ({ rows: [] }) } as unknown as DatabasePort;

function probeTarget(service: LivenessApplicationService, target: ProbeTargetFixture, timeoutMs = 1_000) {
  return (service as unknown as {
    probeTarget(value: ProbeTargetFixture, timeout: number): Promise<{ success: boolean; reasonCode?: string; reasonDetail?: string }>;
  }).probeTarget(target, timeoutMs);
}

function relayIdentity(): GatewayRelayIdentity {
  const { privateKey } = generateKeyPairSync('ed25519');
  return {
    privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    publicKeyHex: '0'.repeat(64),
    createdAt: new Date(0).toISOString(),
  };
}

test('Agent 直连 liveness 使用控制面 TCP 探测', async () => {
  const server = createServer((socket) => socket.end());
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  let resolverCalls = 0;
  const resolver: NetworkRouteResolver = {
    resolve: async () => {
      resolverCalls += 1;
      throw new Error('直连模式不应调用 Relay Resolver');
    },
  };
  try {
    const result = await probeTarget(new LivenessApplicationService(database, resolver), {
      tenantId: 'tenant-liveness',
      resourceType: 'AGENT',
      resourceId: 'agent-direct',
      host: '127.0.0.1',
      port: address.port,
    });
    assert.equal(result.success, true);
    assert.equal(resolverCalls, 0);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});

test('Agent Gateway liveness 通过 Relay 握手，不要求控制面直连端点', async () => {
  const requests: string[] = [];
  const server = createServer((socket) => {
    socket.write('{"v":"gcac.gateway-relay/v1","challenge":"test-challenge","session":"relay-test"}\n');
    let buffer = '';
    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      const newline = buffer.indexOf('\n');
      if (newline < 0) return;
      requests.push(buffer.slice(0, newline));
      socket.write('{"ok":true}\n');
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const route: OutboundHttpRelayRoute = {
    gatewayHost: '127.0.0.1',
    gatewayPort: address.port,
    targetHost: '10.0.0.8',
    targetPort: 18931,
    allowedTargets: ['10.0.0.8'],
    allowedPorts: [18931],
    authorizationExpiresAt: new Date(Date.now() + 30_000).toISOString(),
    identity: relayIdentity(),
  };
  const calls: Array<{ tenantId: string | undefined; gatewayId: string; targetId: string }> = [];
  const resolver: NetworkRouteResolver = {
    resolve: async (tenantId, input) => {
      calls.push({ tenantId, gatewayId: input.gatewayId, targetId: input.targetId });
      return route;
    },
  };
  try {
    const result = await probeTarget(new LivenessApplicationService(database, resolver), {
      tenantId: 'tenant-liveness',
      resourceType: 'AGENT',
      resourceId: 'agent-gateway',
      gatewayId: 'gateway-1',
    });
    assert.equal(result.success, true);
    assert.deepEqual(calls, [{ tenantId: 'tenant-liveness', gatewayId: 'gateway-1', targetId: 'agent-gateway' }]);
    assert.equal(requests.length, 1);
    assert.equal(JSON.parse(requests[0] ?? '{}').port, 18931);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});

test('Agent Gateway Relay 失败返回稳定原因码', async () => {
  const resolver: NetworkRouteResolver = {
    resolve: async () => {
      throw new Error('relay unavailable');
    },
  };
  const result = await probeTarget(new LivenessApplicationService(database, resolver), {
    tenantId: 'tenant-liveness',
    resourceType: 'AGENT',
    resourceId: 'agent-gateway-failed',
    gatewayId: 'gateway-1',
  });
  assert.equal(result.success, false);
  assert.equal(result.reasonCode, 'GATEWAY_RELAY_FAILED');
  assert.match(result.reasonDetail ?? '', /relay unavailable/u);
});
