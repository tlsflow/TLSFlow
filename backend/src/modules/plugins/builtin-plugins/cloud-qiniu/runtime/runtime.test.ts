import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { createPluginRunnerExecutor, normalizeDiscoveryResponse } from './index.js';

const manifest = JSON.parse(readFileSync(new URL('../manifest.json', import.meta.url), 'utf8')) as { version: string };
const pluginVersionId = `cloud.qiniu:${manifest.version}`;
const hashes = { packageHash: `sha256:${'1'.repeat(64)}`, manifestHash: `sha256:${'2'.repeat(64)}`, resourceHash: `sha256:${'3'.repeat(64)}` };

test('七牛 Fusion CDN 官方域名列表产出可部署证书端点', () => {
  const result = normalizeDiscoveryResponse({
    domains: [{ name: 'cdn.example.com', cname: 'cdn-example-com.qiniudns.com', protocol: 'https', geoCover: 'global', operatingState: 'success' }],
    marker: '',
  }, { pluginId: 'cloud.qiniu', pluginVersionId });
  assert.equal(result.length, 1);
  assert.equal(result[0]?.resourceType, 'cdn.domain');
  assert.equal(result[0]?.resourceId, 'cdn.example.com');
  assert.equal(result[0]?.targetType, 'cloud.qiniu.cdn.certificate');
  assert.equal(result[0]?.targetKey, 'cdn.example.com');
  assert.deepEqual(result[0]?.metadata?.certificateEndpoints, [{
    endpointKey: 'cdn.example.com',
    targetType: 'cloud.qiniu.cdn.certificate',
    targetKey: 'cdn.example.com',
    bindingKey: 'cdn.example.com',
    supportedCapabilities: ['cloud.service.discover', 'certificate.deploy'],
    executionLocations: ['CONTROL_PLANE'],
  }]);
});

test('七牛 Fusion 证书发现规范化域名和证书资源', () => {
  const result = normalizeDiscoveryResponse({ code: 200, certs: [{ certid: 'cert-001', name: 'example.com', common_name: 'example.com', dnsnames: ['example.com'], not_after: '2027-01-01 00:00:00' }] }, { pluginId: 'cloud.qiniu', pluginVersionId });
  assert.equal(result[0]?.provider, 'cloud.qiniu');
  assert.equal(result[0]?.resourceType, 'ssl.certificate');
  assert.equal((result[0]?.metadata?.certificate as Record<string, string>)?.providerCertificateId, 'cert-001');
});

test('七牛发现合并重复证书并保持稳定键', () => {
  const result = normalizeDiscoveryResponse([{ certs: [{ certid: 'cert-001', name: 'example.com' }] }, { certs: [{ certid: 'cert-001', common_name: 'example.com' }] }], { pluginId: 'cloud.qiniu', pluginVersionId });
  assert.equal(result.length, 1);
  assert.equal(result[0]?.stableKey, 'cloud.qiniu:ssl.certificate:cert-001');
});

test('七牛写请求失败时返回 UNKNOWN 且脱敏证书材料', async () => {
  const previous = { ...process.env };
  Object.assign(process.env, { GCAC_PLUGIN_VERSION_ID: pluginVersionId, GCAC_PLUGIN_PACKAGE_HASH: hashes.packageHash, GCAC_PLUGIN_MANIFEST_HASH: hashes.manifestHash, GCAC_PLUGIN_RESOURCE_HASH: hashes.resourceHash });
  const executor = createPluginRunnerExecutor();
  for (const key of Object.keys(previous)) if (key.startsWith('GCAC_PLUGIN_')) process.env[key] = previous[key];
  const result = await executor.execute({ ...context(), capability: 'cloud.service.execute', actionId: 'cloud.service.execute.v1', writeEffect: true, input: { target: 'example.com', certificateName: 'fixture', credential: { secretRefs: { accessKey: 'secret://cloud/qiniu-ak#v1', secretKey: 'secret://cloud/qiniu-sk#v1' } }, leafPem: '-----BEGIN CERTIFICATE-----\nLEAF\n-----END CERTIFICATE-----', privateKeyPem: '-----BEGIN PRIVATE KEY-----\nPRIVATE-KEY-MATERIAL\n-----END PRIVATE KEY-----' } }, { async call(method) { if (method === 'crypto.public-identifier') return { ok: true, data: { publicValue: 'fixture-ak' } }; if (method === 'crypto.hmac') return { ok: true, data: { signature: 'fixture-signature' } }; if (method === 'http.request') throw new Error('socket closed PRIVATE-KEY-MATERIAL'); return { ok: true, data: {} }; } });
  assert.equal(result.status, 'UNKNOWN');
  assert.equal(String((result.error as Record<string, unknown>)?.message).includes('PRIVATE-KEY-MATERIAL'), false);
});

function context() { return { pluginVersionId, pluginId: 'cloud.qiniu', pluginVersion: manifest.version, capability: 'cloud.service.connection-test', actionId: 'cloud.service.connection-test.v1', actionContractVersion: 'v1', ...hashes, planDigest: 'd'.repeat(64), idempotencyKey: 'a'.repeat(64), deadlineAt: new Date(Date.now() + 10_000).toISOString(), signal: new AbortController().signal, grantRefs: ['grant-qiniu'], writeEffect: false, input: {} }; }
