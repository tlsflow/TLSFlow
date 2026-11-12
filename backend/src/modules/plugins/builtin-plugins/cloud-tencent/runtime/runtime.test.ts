import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { createPluginRunnerExecutor, normalizeDiscoveryResponse } from './index.js';

const manifest = JSON.parse(readFileSync(new URL('../manifest.json', import.meta.url), 'utf8')) as { version: string };
const pluginVersion = manifest.version;
const pluginVersionId = `cloud.tencent:${pluginVersion}`;
const hashes = {
  packageHash: `sha256:${'1'.repeat(64)}`,
  manifestHash: `sha256:${'2'.repeat(64)}`,
  resourceHash: `sha256:${'3'.repeat(64)}`,
};

test('腾讯云官方 TC3 向量的派生结果与最终签名一致', () => {
  const secretKey = '********************************';
  const date = '2019-02-25';
  const service = 'cvm';
  const stringToSign = [
    'TC3-HMAC-SHA256',
    '1551113065',
    '2019-02-25/cvm/tc3_request',
    '7019a55be8395899b900fb5564e4200d984910f34794a27cb3fb7d10ff6a1e84',
  ].join('\n');
  const secretDate = hmac('sha256', Buffer.from(`TC3${secretKey}`), date);
  const secretService = hmac('sha256', secretDate, service);
  const secretSigning = hmac('sha256', secretService, 'tc3_request');
  assert.equal(secretDate.toString('hex'), 'da98fb70dcf6b112dc21038d1eeeb3a95c74b4dcb12c1131f864f6066bd02be0');
  assert.equal(secretService.toString('hex'), '8d70cbefb03939f929db64d32dc2ba89b1095620119fe3e050e2b18c5bd2752f');
  assert.equal(secretSigning.toString('hex'), 'b596b923aad85185e2d1f6659d2a062e0a86731226e021e61bfe06f7ed05f5af');
  assert.equal(hmac('sha256', secretSigning, stringToSign).toString('hex'), '10b1a37a7301a02ca19a647ad722d5e43b4b3cff309d421d85b46093f6ab6c4f');
});

test('腾讯 CDN Runtime 通过 Host crypto.hmac 组织 TC3 DAG，不在插件内派生密钥', async () => {
  let outboundRequest: Record<string, unknown> | undefined;
  let hmacRequest: Record<string, unknown> | undefined;
  const executor = createExecutor();
  const result = await executor.execute({
    ...context('cloud.service.connection-test', false),
    input: {
      cloudServiceRef: 'service-tencent-cdn',
      credential: { secretRefs: { secretId: 'secret://cloud/tencent-secret-id#v1', secretKey: 'secret://cloud/tencent-secret-key#v1' } },
      request: { service: 'cdn', action: 'DescribeDomains', apiVersion: '2018-06-06', timestamp: '2026-08-11T00:00:00Z', body: { Limit: 1, Offset: 0 } },
    },
  }, hostApi({
    onHmac(input) { hmacRequest = input as Record<string, unknown>; return calculateHmac(input as { operations: Array<Record<string, unknown>> }); },
    onHttp(input) { outboundRequest = input; return { statusCode: 200, body: { Response: { RequestId: 'request-fixture' } } }; },
  }));

  assert.equal(result.success, true);
  assert.ok(hmacRequest);
  const operations = hmacRequest.operations as Array<Record<string, unknown>>;
  assert.deepEqual(operations.map((operation) => operation.op), ['literal', 'secret', 'concat', 'literal', 'hmac', 'literal', 'hmac', 'literal', 'hmac', 'literal', 'hmac']);
  assert.equal(operations.at(-1)?.id, 'signature');
  assert.ok(outboundRequest);
  assert.match(String((outboundRequest.headers as Record<string, string>).authorization), /^TC3-HMAC-SHA256 Credential=fixture-secret-id\//);
  assert.equal(String(outboundRequest.url), 'https://cdn.tencentcloudapi.com/');
  assert.equal(String(outboundRequest.body).includes('fixture-secret-key'), false);
});

test('腾讯 CDN 发现标准化域名、区域、证书和部署目标', () => {
  const result = normalizeDiscoveryResponse({ Response: { Domains: [{ Domain: 'Example.COM', Area: 'mainland', Status: 'online', Cname: 'example.com.cdn.dnsv1.com', Https: { CertInfo: { CertId: 'cert-001', CertName: 'example-cert', CertExpireTime: '2027-01-01 00:00:00' } } }] } }, { pluginId: 'cloud.tencent', pluginVersionId });
  assert.equal(result.length, 1);
  assert.equal(result[0]?.resourceId, 'example.com');
  assert.equal(result[0]?.resourceType, 'cdn.domain');
  assert.equal(result[0]?.region, 'mainland');
  assert.equal(result[0]?.targetType, 'cloud.tencent.cdn.certificate');
  assert.equal((result[0]?.metadata?.certificate as Record<string, string>)?.providerCertificateId, 'cert-001');
});

test('腾讯 CDN 发现合并基础域名与详细配置，保留当前证书事实', () => {
  const result = normalizeDiscoveryResponse([
    { Response: { Domains: [{ Domain: 'example.com', Area: 'mainland', Status: 'online' }] } },
    { Response: { Domains: [{ Domain: 'EXAMPLE.COM', Area: 'mainland', Https: { CertInfo: { CertId: 'cert-detail' } } }] } },
  ], { pluginId: 'cloud.tencent', pluginVersionId });
  assert.equal(result.length, 1);
  assert.equal((result[0]?.metadata?.certificate as Record<string, string>)?.providerCertificateId, 'cert-detail');
});

test('腾讯 CDN 写请求依次上传证书和部署到 CDN 域名，并脱敏未知结果', async () => {
  const requests: Array<Record<string, unknown>> = [];
  const executor = createExecutor();
  const result = await executor.execute({
    ...context('cloud.service.execute', true),
    input: {
      target: 'example.com',
      certificateName: 'fixture-certificate',
      credential: { secretRefs: { secretId: 'secret://cloud/tencent-secret-id#v1', secretKey: 'secret://cloud/tencent-secret-key#v1' } },
      leafPem: '-----BEGIN CERTIFICATE-----\nLEAF\n-----END CERTIFICATE-----',
      privateKeyPem: '-----BEGIN PRIVATE KEY-----\nPRIVATE\n-----END PRIVATE KEY-----',
    },
  }, hostApi({
    onHttp(input) {
      requests.push(input);
      if (requests.length === 1) return { statusCode: 200, body: { Response: { CertificateId: 'cert-uploaded', RequestId: 'upload-request' } } };
      return { statusCode: 200, body: { Response: { DeployRecordId: 1001, DeployStatus: 1, RequestId: 'deploy-request' } } };
    },
  }));
  assert.equal(result.success, true);
  assert.equal(requests.length, 2);
  assert.equal(new URL(String(requests[0]?.url)).hostname, 'ssl.tencentcloudapi.com');
  assert.equal(new URL(String(requests[1]?.url)).hostname, 'ssl.tencentcloudapi.com');
  assert.equal((result.output as Record<string, unknown>).certificateId, 'cert-uploaded');
  assert.equal((result.output as Record<string, unknown>).deployRecordId, 1001);
  assert.equal(String(requests[0]?.body).includes('PRIVATE'), true);
  assert.equal(String((result.error as Record<string, unknown> | undefined)?.message ?? '').includes('PRIVATE'), false);
});

test('腾讯 CDN 写请求断连时收敛为 UNKNOWN 且不泄露私钥', async () => {
  const executor = createExecutor();
  const result = await executor.execute({
    ...context('cloud.service.execute', true),
    input: {
      target: 'example.com',
      certificateName: 'fixture-certificate',
      credential: { secretRefs: { secretId: 'secret://cloud/tencent-secret-id#v1', secretKey: 'secret://cloud/tencent-secret-key#v1' } },
      leafPem: '-----BEGIN CERTIFICATE-----\nLEAF\n-----END CERTIFICATE-----',
      privateKeyPem: '-----BEGIN PRIVATE KEY-----\nPRIVATE-KEY-MATERIAL\n-----END PRIVATE KEY-----',
    },
  }, hostApi({ onHttp() { throw new Error('socket closed PRIVATE-KEY-MATERIAL'); } }));
  assert.equal(result.success, false);
  assert.equal(result.status, 'UNKNOWN');
  assert.equal((result.error as Record<string, unknown>).code, 'CLOUD_WRITE_UNKNOWN');
  assert.equal((result.error as Record<string, unknown>).mayBeUnknown, true);
  assert.equal(String((result.error as Record<string, unknown>).message).includes('PRIVATE-KEY-MATERIAL'), false);
});

function createExecutor() {
  const previous = { ...process.env };
  Object.assign(process.env, { GCAC_PLUGIN_VERSION_ID: pluginVersionId, GCAC_PLUGIN_PACKAGE_HASH: hashes.packageHash, GCAC_PLUGIN_MANIFEST_HASH: hashes.manifestHash, GCAC_PLUGIN_RESOURCE_HASH: hashes.resourceHash });
  const executor = createPluginRunnerExecutor();
  for (const key of ['GCAC_PLUGIN_VERSION_ID', 'GCAC_PLUGIN_PACKAGE_HASH', 'GCAC_PLUGIN_MANIFEST_HASH', 'GCAC_PLUGIN_RESOURCE_HASH']) {
    if (previous[key] === undefined) delete process.env[key];
    else process.env[key] = previous[key];
  }
  return executor;
}

function context(capability: string, writeEffect: boolean) {
  return { pluginVersionId, pluginId: 'cloud.tencent', pluginVersion, capability, actionId: `${capability}.v1`, actionContractVersion: 'v1', ...hashes, planDigest: 'd'.repeat(64), idempotencyKey: 'a'.repeat(64), deadlineAt: new Date(Date.now() + 10_000).toISOString(), signal: new AbortController().signal, grantRefs: ['grant-cloud'], writeEffect, input: {} };
}

function hostApi(options: { onHmac?: (input: unknown) => unknown; onHttp?: (input: Record<string, unknown>) => unknown }) {
  return { async call(method: string, input: Record<string, unknown>) {
    if (method === 'cloudService.get') return { ok: true, data: { status: 'ACTIVE', scope: { endpoint: 'https://cdn.tencentcloudapi.com' } } };
    if (method === 'crypto.public-identifier') return { ok: true, data: { publicValue: 'fixture-secret-id', fieldClass: 'PUBLIC_IDENTIFIER' } };
    if (method === 'crypto.hmac') return { ok: true, data: options.onHmac?.(input) ?? { signature: 'fixture-signature', resultEncoding: 'hex' } };
    if (method === 'http.request') return { ok: true, data: options.onHttp?.(input) ?? { statusCode: 200, body: { Response: {} } } };
    throw new Error(`unexpected host method ${method}`);
  } } as any;
}

function calculateHmac(input: { operations: Array<Record<string, unknown>> }) {
  const values = new Map<string, Buffer>();
  for (const operation of input.operations) {
    if (operation.op === 'literal') values.set(String(operation.id), Buffer.from(String(operation.value), 'utf8'));
    else if (operation.op === 'secret') values.set(String(operation.id), Buffer.from('fixture-secret-key', 'utf8'));
    else if (operation.op === 'concat') values.set(String(operation.id), Buffer.concat((operation.refs as string[]).map((ref) => values.get(ref)!)));
    else values.set(String(operation.id), createHmac('sha256', values.get(String(operation.keyRef))!).update(values.get(String(operation.dataRef))!).digest());
  }
  return { signature: values.get('signature')!.toString('hex'), resultEncoding: 'hex' };
}

function hmac(algorithm: string, key: Buffer, data: string) { return createHmac(algorithm, key).update(data, 'utf8').digest(); }
