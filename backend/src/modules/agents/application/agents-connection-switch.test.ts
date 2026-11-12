import assert from 'node:assert/strict';
import test from 'node:test';
import type { AgentManagementClient } from './agent-management-client.js';
import { AgentsApplicationService } from './agents.application-service.js';
import type { AgentRegistration } from '../schema/agents.schema.js';

function createAgent(gatewayId?: string): AgentRegistration {
  const now = new Date().toISOString();
  return {
    id: 'agent-connection-1',
    tenantId: 'tenant-connection-1',
    agentKey: 'agent-connection-key',
    role: 'full_agent',
    descriptor: {
      agentKey: 'agent-connection-key',
      hostname: 'connection-host',
      version: '0.1.39',
      osType: 'LINUX',
      arch: 'amd64',
      labels: [],
      managementEndpoint: 'http://10.0.0.20:18931',
      ...(gatewayId ? {
        gatewayId,
        gatewayProxyUrl: `http://agent:old-secret@10.0.0.10:18935`,
      } : {}),
    },
    status: 'ONLINE',
    registeredAt: now,
    updatedAt: now,
    version: 1,
  };
}

function createService(options: {
  agent: AgentRegistration;
  switchConnection?: AgentManagementClient['switchConnection'];
}) {
  const calls: Array<{ method: string; args: unknown[] }> = [];
  let current = options.agent;
  const repository = {
    getRegistration: async () => current,
    updateRegistration: async (_agentId: string, patch: Partial<AgentRegistration>) => {
      current = { ...current, ...patch, descriptor: patch.descriptor ?? current.descriptor };
      return current;
    },
    clearInstallSessionGateway: async (...args: unknown[]) => { calls.push({ method: 'clearInstallSessionGateway', args }); },
  };
  const gateways = {
    createAgentProxy: async (...args: unknown[]) => {
      calls.push({ method: 'createAgentProxy', args });
      return `http://agent:candidate-secret@10.0.0.11:18935`;
    },
    updateAgentProxyTarget: async (...args: unknown[]) => { calls.push({ method: 'updateAgentProxyTarget', args }); },
    promoteAgentProxy: async (...args: unknown[]) => { calls.push({ method: 'promoteAgentProxy', args }); },
    deleteAgentProxy: async (...args: unknown[]) => { calls.push({ method: 'deleteAgentProxy', args }); },
  };
  const managementClient = {
    switchConnection: options.switchConnection ?? (async (...args: unknown[]) => {
      calls.push({ method: 'switchConnection', args });
      return { success: true, status: 'applied' };
    }),
  } as unknown as AgentManagementClient;
  const service = new AgentsApplicationService(
    repository as never,
    undefined,
    gateways as never,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    managementClient,
  );
  return { service, calls, getAgent: () => current };
}

test('Agent 切换到 Gateway 使用临时路由预检，成功后才提升正式键', async () => {
  const { service, calls, getAgent } = createService({ agent: createAgent() });
  const result = await service.switchAgentConnection('tenant-connection-1', 'agent-connection-1', 'gw-new', 'http://control-plane.test');

  const created = calls.find((call) => call.method === 'createAgentProxy');
  const updated = calls.find((call) => call.method === 'updateAgentProxyTarget');
  const promoted = calls.find((call) => call.method === 'promoteAgentProxy');
  const switched = calls.find((call) => call.method === 'switchConnection');
  assert.ok(created);
  assert.ok(updated);
  assert.ok(promoted);
  assert.ok(switched);
  assert.match(String(created.args[2]), /^agent-connection-key:switch:/u);
  assert.equal(updated.args[1], created.args[2]);
  assert.equal(promoted.args[1], created.args[2]);
  assert.equal(promoted.args[2], 'agent-connection-key');
  assert.equal(switched.args[2], 'http://agent:candidate-secret@10.0.0.11:18935');
  assert.equal((result as { gatewayId?: string }).gatewayId, 'gw-new');
  assert.equal(getAgent().descriptor.gatewayId, 'gw-new');
  assert.equal(calls.some((call) => call.method === 'deleteAgentProxy'), false);
});

test('Agent 候选连接预检失败时保留旧路由并删除候选路由', async () => {
  const { service, calls, getAgent } = createService({
    agent: createAgent(),
    switchConnection: async () => { throw new Error('candidate unreachable'); },
  });

  await assert.rejects(
    () => service.switchAgentConnection('tenant-connection-1', 'agent-connection-1', 'gw-new', 'http://control-plane.test'),
    /candidate unreachable/u,
  );
  const created = calls.find((call) => call.method === 'createAgentProxy');
  const deleted = calls.find((call) => call.method === 'deleteAgentProxy');
  assert.ok(created);
  assert.ok(deleted);
  assert.equal(deleted.args[1], created.args[2]);
  assert.equal(getAgent().descriptor.gatewayId, undefined);
});

test('Agent 切回直连后删除正式代理并清除安装会话中的旧 Gateway', async () => {
  const { service, calls, getAgent } = createService({ agent: createAgent('gw-old') });
  await service.switchAgentConnection('tenant-connection-1', 'agent-connection-1', undefined, 'http://control-plane.test');

  const switched = calls.find((call) => call.method === 'switchConnection');
  const deleted = calls.find((call) => call.method === 'deleteAgentProxy');
  const cleared = calls.find((call) => call.method === 'clearInstallSessionGateway');
  assert.ok(switched);
  assert.ok(deleted);
  assert.ok(cleared);
  assert.equal(switched.args[2], 'http://agent:old-secret@10.0.0.10:18935');
  assert.equal(deleted.args[1], 'agent-connection-key');
  assert.equal(cleared.args[1], 'agent-connection-key');
  assert.equal(getAgent().descriptor.gatewayId, undefined);
});
