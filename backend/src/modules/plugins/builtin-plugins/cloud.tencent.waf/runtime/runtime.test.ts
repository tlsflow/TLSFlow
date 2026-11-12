import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { createPluginRunnerExecutor, normalizeDiscoveryResponse } from './index.js';

const manifest = JSON.parse(readFileSync(new URL('../manifest.json', import.meta.url), 'utf8')) as { version: string };
const pluginVersion = manifest.version;
const pluginVersionId = `cloud.tencent.waf:${pluginVersion}`;
const hashes = { packageHash: `sha256:${'1'.repeat(64)}`, manifestHash: `sha256:${'2'.repeat(64)}`, resourceHash: `sha256:${'3'.repeat(64)}` };

test('腾讯云官方 TC3 向量的 WAF 多级派生结果一致', () => {
  const secretKey = '********************************';
  const date = '2019-02-25';
  const stringToSign = ['TC3-HMAC-SHA256', '1551113065', '2019-02-25/cvm/tc3_request', '7019a55be8395899b900fb5564e4200d984910f34794a27cb3fb7d10ff6a1e84'].join('\n');
  const secretDate = hmac(Buffer.from(`TC3${secretKey}`), date);
  const secretService = hmac(secretDate, 'cvm');
  const secretSigning = hmac(secretService, 'tc3_request');
  assert.equal(secretDate.toString('hex'), 'da98fb70dcf6b112dc21038d1eeeb3a95c74b4dcb12c1131f864f6066bd02be0');
  assert.equal(secretService.toString('hex'), '8d70cbefb03939f929db64d32dc2ba89b1095620119fe3e050e2b18c5bd2752f');
  assert.equal(secretSigning.toString('hex'), 'b596b923aad85185e2d1f6659d2a062e0a86731226e021e61bfe06f7ed05f5af');
  assert.equal(hmac(secretSigning, stringToSign).toString('hex'), '10b1a37a7301a02ca19a647ad722d5e43b4b3cff309d421d85b46093f6ab6c4f');
});

test('WAF Runtime 通过 Host crypto.hmac 组织 TC3 DAG', async () => {
  let hmacRequest: Record<string, unknown> | undefined;
  let outbound: Record<string, unknown> | undefined;
  const result = await createExecutor().execute({ ...context('cloud.service.connection-test', false), input: {
    cloudServiceRef: 'service-tencent-waf', credential: { secretRefs: { secretId: 'secret://cloud/tencent-id#v1', secretKey: 'secret://cloud/tencent-key#v1' } },
    request: { service: 'waf', action: 'DescribeDomains', apiVersion: '2018-01-25', region: 'ap-guangzhou', timestamp: '2026-09-12T00:00:00Z', body: { Offset: 0, Limit: 1 } },
  } }, hostApi({ onHmac(input) { hmacRequest = input; return { signature: 'fixture-signature', resultEncoding: 'hex' }; }, onHttp(input) { outbound = input; return { statusCode: 200, body: { Response: { RequestId: 'waf-connect' } } }; } }));
  assert.equal(result.success, true);
  assert.deepEqual((hmacRequest?.operations as Array<Record<string, unknown>>).map((item) => item.op), ['literal', 'secret', 'concat', 'literal', 'hmac', 'literal', 'hmac', 'literal', 'hmac', 'literal', 'hmac']);
  assert.equal(new URL(String(outbound?.url)).hostname, 'waf.tencentcloudapi.com');
  assert.equal(String((outbound?.body ?? '')).includes('fixture-secret'), false);
});

test('WAF 发现标准化域名、域名ID、实例ID和证书事实', () => {
  const resources = normalizeDiscoveryResponse({ Response: { Domains: [{ Domain: 'Example.COM', DomainId: 'waf-domain-001', InstanceId: 'waf-instance-001', Edition: 'sparta-waf', Region: 'ap-guangzhou', Cname: 'example.waf.tencentcs.com', CertType: 2, SSLId: 'cert-managed-001', State: 0 }] } }, { pluginId: 'cloud.tencent.waf', pluginVersionId });
  assert.equal(resources.length, 1);
  assert.equal(resources[0]?.resourceId, 'waf-domain-001');
  assert.equal(resources[0]?.resourceType, 'waf.domain');
  assert.equal(resources[0]?.targetType, 'cloud.tencent.waf.certificate');
  assert.equal((resources[0]?.metadata as Record<string, unknown>).instanceId, 'waf-instance-001');
  assert.equal(((resources[0]?.metadata as Record<string, unknown>).certificate as Record<string, unknown>).providerCertificateId, 'cert-managed-001');
});

test('WAF 发现可合并 DescribeDomains 与域名详情响应', () => {
  const resources = normalizeDiscoveryResponse([
    { Response: { Domains: [{ Domain: 'example.com', DomainId: 'waf-domain-002', InstanceId: 'waf-instance-002', Edition: 'sparta-waf', Region: 'ap-guangzhou' }] } },
    { Response: { DomainsPartInfo: { Domain: 'example.com', DomainId: 'waf-domain-002', InstanceId: 'waf-instance-002', CertType: 1 } } },
  ], { pluginId: 'cloud.tencent.waf', pluginVersionId });
  assert.equal(resources.length, 1);
  assert.equal(((resources[0]?.metadata as Record<string, unknown>).certificate as Record<string, unknown>).certificateType, 'CUSTOM');
});

test('WAF 自有证书更新提交后查询确认 CertType=1', async () => {
  const requests: Array<Record<string, unknown>> = [];
  const result = await createExecutor().execute({ ...context('cloud.service.execute', true), input: {
    target: 'example.com', domainId: 'waf-domain-001', instanceId: 'waf-instance-001', edition: 'sparta-waf', region: 'ap-guangzhou',
    credential: { secretRefs: { secretId: 'secret://cloud/tencent-id#v1', secretKey: 'secret://cloud/tencent-key#v1' } },
    leafPem: '-----BEGIN CERTIFICATE-----\nLEAF\n-----END CERTIFICATE-----', privateKeyPem: '-----BEGIN PRIVATE KEY-----\nPRIVATE\n-----END PRIVATE KEY-----',
  } }, hostApi({ onHttp(input) { requests.push(input); return requests.length === 1 ? { statusCode: 200, body: { Response: { RequestId: 'modify-waf' } } } : { statusCode: 200, body: { DomainsPartInfo: { Domain: 'example.com', DomainId: 'waf-domain-001', InstanceId: 'waf-instance-001', CertType: 1 } } }; } }));
  assert.equal(result.success, true);
  assert.equal((result.output as Record<string, unknown>).verified, true);
  assert.equal(requests.length, 2);
  assert.equal(JSON.parse(String(requests[0]?.body)).CertType, 1);
  assert.equal(String(requests[0]?.body).includes('PRIVATE'), true);
});

test('WAF 写入断连收敛为 UNKNOWN 且不泄露私钥', async () => {
  const result = await createExecutor().execute({ ...context('cloud.service.execute', true), input: {
    target: 'example.com', domainId: 'waf-domain-001', instanceId: 'waf-instance-001', credential: { secretRefs: { secretId: 'secret://cloud/tencent-id#v1', secretKey: 'secret://cloud/tencent-key#v1' } },
    leafPem: '-----BEGIN CERTIFICATE-----\nLEAF\n-----END CERTIFICATE-----', privateKeyPem: '-----BEGIN PRIVATE KEY-----\nPRIVATE-KEY-MATERIAL\n-----END PRIVATE KEY-----',
  } }, hostApi({ onHttp() { throw new Error('socket closed PRIVATE-KEY-MATERIAL'); } }));
  assert.equal(result.success, false);
  assert.equal(result.status, 'UNKNOWN');
  assert.equal((result.error as Record<string, unknown>).code, 'CLOUD_WRITE_UNKNOWN');
  assert.equal(String((result.error as Record<string, unknown>).message).includes('PRIVATE-KEY-MATERIAL'), false);
});

function createExecutor() { const previous = { ...process.env }; Object.assign(process.env, { GCAC_PLUGIN_VERSION_ID: pluginVersionId, GCAC_PLUGIN_PACKAGE_HASH: hashes.packageHash, GCAC_PLUGIN_MANIFEST_HASH: hashes.manifestHash, GCAC_PLUGIN_RESOURCE_HASH: hashes.resourceHash }); const executor = createPluginRunnerExecutor(); for (const key of ['GCAC_PLUGIN_VERSION_ID', 'GCAC_PLUGIN_PACKAGE_HASH', 'GCAC_PLUGIN_MANIFEST_HASH', 'GCAC_PLUGIN_RESOURCE_HASH']) { if (previous[key] === undefined) delete process.env[key]; else process.env[key] = previous[key]; } return executor; }
function context(capability: string, writeEffect: boolean) { return { pluginVersionId, pluginId: 'cloud.tencent.waf', pluginVersion, capability, actionId: `${capability}.v1`, actionContractVersion: 'v1', ...hashes, planDigest: 'd'.repeat(64), idempotencyKey: 'a'.repeat(64), deadlineAt: new Date(Date.now() + 10_000).toISOString(), signal: new AbortController().signal, grantRefs: ['grant-cloud'], writeEffect, input: {} }; }
function hostApi(options: { onHmac?: (input: Record<string, unknown>) => unknown; onHttp?: (input: Record<string, unknown>) => unknown }) { return { async call(method: string, input: Record<string, unknown>) { if (method === 'cloudService.get') return { ok: true, data: { status: 'ACTIVE', scope: { endpoint: 'https://waf.tencentcloudapi.com' } } }; if (method === 'crypto.public-identifier') return { ok: true, data: { publicValue: 'fixture-secret-id', fieldClass: 'PUBLIC_IDENTIFIER' } }; if (method === 'crypto.hmac') return { ok: true, data: options.onHmac?.(input) ?? { signature: 'fixture-signature', resultEncoding: 'hex' } }; if (method === 'http.request') return { ok: true, data: options.onHttp?.(input) ?? { statusCode: 200, body: { Response: {} } } }; throw new Error(`unexpected host method ${method}`); } } as any; }
function hmac(key: Buffer, data: string) { return createHmac('sha256', key).update(data, 'utf8').digest(); }
