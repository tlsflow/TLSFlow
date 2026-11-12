import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { PluginCapabilityRegistry } from './capabilities/plugin-capability.registry.js';
import { PluginConnectionProbeService } from './connections/plugin-connection-probe.service.js';
import { DeviceDiscoverySchemaService } from './discovery/device-discovery-schema.service.js';
import { BuiltinUnifiedPluginLoader } from './builtin-plugins/builtin-unified-plugin-loader.js';
import { workflowTemplatesSchemaRegistry } from '../workflow-templates/schema/workflow-templates.schema.js';

test('Capability Registry 拒绝未知能力和伪造风险等级', () => {
  const registry = new PluginCapabilityRegistry();
  assert.equal(registry.require('certificate.deploy').resourceLock, 'TARGET');
  assert.deepEqual(registry.require('credential.health-check'), {
    key: 'credential.health-check',
    contractVersion: 'v1',
    actionContractId: 'credential.health-check.v1',
    riskLevel: 'LOW',
    idempotency: 'READ_ONLY',
    permission: 'credential.read',
    inputSchemaId: 'gcac.credential-health-check-input/v1',
    outputSchemaId: 'gcac.credential-health-result/v1',
    resourceLock: 'DEVICE',
    executionLocations: ['AGENT', 'CONTROL_PLANE', 'GATEWAY'],
  });
  assert.throws(() => registry.require('vendor.special.action'));
  assert.throws(() => registry.validate({
    key: 'certificate.deploy', contractVersion: 'v1', actionContractId: 'certificate.deploy.v1',
    riskLevel: 'LOW', executionLocations: ['CONTROL_PLANE'],
  }));
});

test('Capability Registry 注册 ADCS 查询和撤销证据能力', () => {
  const registry = new PluginCapabilityRegistry();
  for (const key of ['ca.certificate.query', 'ca.revocation.evidence']) {
    const contract = registry.require(key);
    assert.equal(contract.contractVersion, 'v1');
    assert.equal(contract.riskLevel, 'MEDIUM');
    assert.equal(contract.idempotency, 'READ_ONLY');
    assert.equal(contract.permission, 'ca.operations.read');
    assert.equal(contract.resourceLock, 'NONE');
    assert.deepEqual(contract.executionLocations, ['AGENT', 'CONTROL_PLANE', 'GATEWAY']);
  }
});

test('Capability Registry 为云服务工作流提供厂商无关的原子写入能力', () => {
  const registry = new PluginCapabilityRegistry();
  const capability = registry.require('cloud.service.execute');
  assert.equal(capability.riskLevel, 'HIGH');
  assert.equal(capability.idempotency, 'IDEMPOTENT_WRITE');
  assert.equal(capability.resourceLock, 'TARGET');
  assert.equal(capability.actionContractId, 'cloud.service.execute.v1');
});

test('ADCS 内置 Manifest 的全部能力均有宿主合同', async () => {
  const pluginPackage = (await new BuiltinUnifiedPluginLoader().loadPackages())
    .find((item) => item.manifest && typeof item.manifest === 'object' && !Array.isArray(item.manifest)
      && (item.manifest as { pluginId?: unknown }).pluginId === 'ca.microsoft-adcs');
  assert.ok(pluginPackage);
  const registry = new PluginCapabilityRegistry();
  const manifest = pluginPackage.manifest as {
    capabilities: Array<Parameters<PluginCapabilityRegistry['validate']>[0]>;
  };
  for (const capability of manifest.capabilities) {
    assert.doesNotThrow(() => registry.validate(capability));
  }
});

test('ADCS 内置 Workflow 的 plugin.action 输入保持对象合同', async () => {
  const pluginPackage = (await new BuiltinUnifiedPluginLoader().loadPackages())
    .find((item) => item.manifest && typeof item.manifest === 'object' && !Array.isArray(item.manifest)
      && (item.manifest as { pluginId?: unknown }).pluginId === 'ca.microsoft-adcs');
  assert.ok(pluginPackage);
  const manifest = pluginPackage.manifest as { resources?: { workflows?: Record<string, string> } };
  for (const [workflowKey, resourcePath] of Object.entries(manifest.resources?.workflows ?? {})) {
    const workflow = workflowTemplatesSchemaRegistry.validate(JSON.parse(pluginPackage.resources[resourcePath]!));
    const action = workflow.steps.find((step) => step.type === 'plugin.action');
    assert.ok(action, `${workflowKey} 缺少 plugin.action 步骤`);
    assert.equal(typeof action.input, 'object', `${workflowKey} 的 plugin.action.input 必须是对象`);
    assert.ok(action.input && !Array.isArray(action.input), `${workflowKey} 的 plugin.action.input 不能是数组`);
  }
});

test('统一连接探测稳定区分 TLS、认证和产品识别阶段', () => {
  const service = new PluginConnectionProbeService();
  const result = service.evaluate({
    host: 'device.example', port: 443, tls: { enabled: true, verifyCertificate: true, minimumVersion: 'TLSv1.2' },
  }, {
    routeAvailable: true, tcpConnected: true, tlsNegotiated: true, tlsVersion: 'TLSv1.2', peerCertificateValid: true,
    authenticated: false, productMatched: false, errorCode: 'CONNECTION_AUTH_FAILED',
  });
  assert.equal(result.failedStage, 'AUTHENTICATION');
  assert.deepEqual(result.riskFlags, []);
});

test('标准设备发现校验父子关系、数量、稳定键和敏感字段', () => {
  const service = new DeviceDiscoverySchemaService();
  const fixture = {
    apiVersion: 'gcac.device-discovery/v2',
    device: { stableKey: 'device:mock-a', displayName: 'Mock A', productFamily: 'Mock ADC', metadata: { partition: 'default' } },
    capabilities: [{ key: 'device.discover', available: true }],
    frameworks: [{ stableKey: 'framework:lb', frameworkType: 'adc.load-balancer', displayName: 'Load Balancer' }],
    sites: [{ stableKey: 'site:vs-443', frameworkStableKey: 'framework:lb', siteType: 'network.virtual-server', displayName: 'VS 443', addresses: ['192.0.2.10'], port: 443, protocol: 'HTTPS' }],
    managedTargets: [{ stableKey: 'target:vs-443', frameworkStableKey: 'framework:lb', siteStableKey: 'site:vs-443', targetType: 'tls.binding', targetKey: 'site:vs-443', supportedCapabilities: ['certificate.deploy'], executionLocations: ['CONTROL_PLANE'] }],
    certificates: [{ stableKey: 'certificate:abc', sha256Fingerprint: 'AA'.repeat(32) }],
    certificateBindings: [{ stableKey: 'binding:vs-443', managedTargetStableKey: 'target:vs-443', certificateStableKey: 'certificate:abc' }],
    warnings: [],
  };
  assert.equal(service.validate(fixture).sites.length, 1);
  assert.equal(service.validate({
    ...fixture,
    managedTargets: [{
      ...fixture.managedTargets[0],
      metadata: {
        certificateLocation: {
          apiVersion: 'gcac.certificate-location/v1',
          storageKind: 'PEM_FILES',
          certificatePath: 'C:\\GCAC-Lab\\certs\\server.crt.pem',
          privateKeyPath: 'C:\\GCAC-Lab\\certs\\server.key.pem',
          confidence: 'EXACT',
          observedAt: '2026-08-04T00:00:00.000Z',
        },
      },
    }],
  }).managedTargets.length, 1);
  assert.throws(() => service.validate({ ...fixture, certificateBindings: [{ ...fixture.certificateBindings[0], managedTargetStableKey: 'target:missing' }] }));
  assert.throws(() => service.validate({ ...fixture, rawFacts: { apiToken: 'secret' } }));
  assert.throws(() => service.validate({
    ...fixture,
    managedTargets: [{
      ...fixture.managedTargets[0],
      metadata: { certificateLocation: { privateKeyPath: '-----BEGIN PRIVATE KEY-----secret' } },
    }],
  }));
});

test('标准设备发现校验区分集合类型错误和真实数量超限', () => {
  const service = new DeviceDiscoverySchemaService();
  const fixture = {
    apiVersion: 'gcac.device-discovery/v2',
    device: { stableKey: 'device:mock-a', displayName: 'Mock A', productFamily: 'Mock ADC' },
    capabilities: [], frameworks: [], sites: [], managedTargets: [], certificates: [], certificateBindings: [], warnings: [],
  };
  assert.throws(() => service.validate({ ...fixture, sites: { stableKey: 'site:single' } }), (error: unknown) => {
    assert.equal(error instanceof Error && error.message, '设备发现集合类型不合法');
    assert.deepEqual((error as { details?: unknown }).details, {
      collection: 'sites', expectedType: 'array', actualType: 'object', maximum: 5000,
    });
    return true;
  });
  assert.throws(() => service.validate({ ...fixture, capabilities: Array.from({ length: 101 }, (_, index) => ({ key: 'capability.' + index, available: true })) }), (error: unknown) => {
    assert.equal(error instanceof Error && error.message, '设备发现对象数量越界');
    assert.deepEqual((error as { details?: unknown }).details, {
      collection: 'capabilities', expectedType: 'array', actualType: 'array', actualCount: 101, maximum: 100,
    });
    return true;
  });
});

test('两个不同产品 Fixture 使用同一发现 Schema', async () => {
  const service = new DeviceDiscoverySchemaService();
  for (const name of ['mock-adc', 'mock-nas']) {
    const content = await readFile(new URL(`../../../../compatibility/fixtures/device-plugins/${name}.discovery.json`, import.meta.url), 'utf8');
    assert.equal(service.validate(JSON.parse(content)).apiVersion, 'gcac.device-discovery/v2');
  }
});
