import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { createPluginRunnerExecutor, normalizeDiscoveryResponse } from './index.js';

const manifest = JSON.parse(readFileSync(new URL('../manifest.json', import.meta.url), 'utf8')) as { pluginId: string; version: string };
const pluginVersionId = `${manifest.pluginId}:${manifest.version}`;
const hashes = {
  packageHash: `sha256:${'1'.repeat(64)}`,
  manifestHash: `sha256:${'2'.repeat(64)}`,
  resourceHash: `sha256:${'3'.repeat(64)}`,
};

test('WAF Runner 描述符只暴露清单中的能力', () => {
  const previous = snapshotEnv();
  try {
    Object.assign(process.env, envValues());
    const executor = createPluginRunnerExecutor();
    assert.equal(executor.descriptor.pluginId, manifest.pluginId);
    assert.equal(executor.descriptor.pluginVersion, manifest.version);
    assert.deepEqual(executor.descriptor.capabilities, ['cloud.service.connection-test', 'cloud.service.discover', 'cloud.service.execute', 'certificate.deploy']);
    assert.deepEqual((executor.descriptor.actions as Array<{ capability: string }>).map((item) => item.capability), ['cloud.service.connection-test', 'cloud.service.discover', 'cloud.service.execute', 'cloud.service.execute']);
  } finally {
    restoreEnv(previous);
  }
});

test('WAF 工作流显式提取上传证书 ID 并传给绑定 Action', () => {
  const workflow = JSON.parse(readFileSync(new URL('../workflows/certificate-deploy.json', import.meta.url), 'utf8')) as {
    steps: Array<{ name: string; extract?: Record<string, unknown>; input?: Record<string, unknown> }>;
  };
  const upload = workflow.steps.find((step) => step.name === 'uploadCertificate');
  const bind = workflow.steps.find((step) => step.name === 'bindCertificate');
  assert.deepEqual(upload?.extract, { certificateId: { type: 'jsonPath', path: '$.certificateId' } });
  assert.equal(bind?.input?.certificateId, '{{steps.uploadCertificate.extracted.certificateId}}');
});

test('WAF 证书部署拆成两个原子 Action，且每个 Action 只有一个写请求', async () => {
  const previous = snapshotEnv();
  Object.assign(process.env, envValues());
  const requests: URLSearchParams[] = [];
  try {
    const executor = createPluginRunnerExecutor();
    const uploadResult = await executor.execute({
      pluginVersionId,
      pluginId: manifest.pluginId,
      pluginVersion: manifest.version,
      ...actionBinding(executor, 'cloud.service.execute.v1'),
      ...hashes,
      planDigest: 'd'.repeat(64),
      idempotencyKey: 'sha256:' + 'a'.repeat(64),
      deadlineAt: new Date(Date.now() + 60_000).toISOString(),
      signal: new AbortController().signal,
      grantRefs: ['grant-cloud'],
      writeEffect: true,
      input: {
        region: 'ap-southeast-1',
        certificateName: 'GCAC-example',
        credential: { secretRefs: { accessKeyId: 'secret://cloud/access-key-id#v1', accessKeySecret: 'secret://cloud/access-key-secret#v1' } },
        leafPem: '-----BEGIN CERTIFICATE-----\nLEAF\n-----END CERTIFICATE-----',
        orderedChainPem: '-----BEGIN CERTIFICATE-----\nCHAIN\n-----END CERTIFICATE-----',
        privateKeyPem: '-----BEGIN PRIVATE KEY-----\nPRIVATE\n-----END PRIVATE KEY-----',
      },
    }, {
      async call(method: string, input: Record<string, unknown>) {
        if (method === 'crypto.public-identifier') return { ok: true, data: { publicValue: 'fixture-access-key-id' } };
        if (method === 'crypto.hmac') return { ok: true, data: { signature: 'fixture-signature' } };
        if (method !== 'http.request') throw new Error(`unexpected host method ${method}`);
        const signedUrl = new URL(String(input.url));
        requests.push(signedUrl.search ? signedUrl.searchParams : new URLSearchParams(String(input.body)));
        const action = requests.at(-1)?.get('Action');
        if (action === 'DescribeInstance') return { ok: true, data: { statusCode: 200, body: { InstanceId: 'waf-instance-1', RequestId: 'instance' } } };
        if (action === 'DescribeCerts') return { ok: true, data: { statusCode: 200, body: { Certs: [], RequestId: 'describe-certs' } } };
        if (action === 'CreateCerts') return { ok: true, data: { statusCode: 200, body: { CertIdentifier: 'cert-123', RequestId: 'create' } } };
        throw new Error(`unexpected action ${action}`);
      },
    } as never);
    assert.equal(uploadResult.success, true);
    assert.deepEqual(requests.map((request) => request.get('Action')), ['DescribeInstance', 'DescribeCerts', 'CreateCerts']);
    assert.equal(requests[1]?.get('PageNumber'), '1');
    assert.equal(requests[1]?.get('PageSize'), '100');
    assert.equal(requests[2]?.get('CertName'), 'GCAC-example-aaaaaaaaaaaa');
    assert.equal(requests[2]?.get('CertIdentifier'), null);
    assert.equal((uploadResult.output as Record<string, unknown>).certificateId, 'cert-123');

    const bindResult = await executor.execute({
      pluginVersionId,
      pluginId: manifest.pluginId,
      pluginVersion: manifest.version,
      ...actionBinding(executor, 'cloud.service.execute.bind-certificate.v1'),
      ...hashes,
      planDigest: 'd'.repeat(64),
      idempotencyKey: 'sha256:' + 'a'.repeat(64),
      deadlineAt: new Date(Date.now() + 60_000).toISOString(),
      signal: new AbortController().signal,
      grantRefs: ['grant-cloud'],
      writeEffect: true,
      input: {
        target: 'example.com',
        region: 'ap-southeast-1',
        certificateId: String((uploadResult.output as Record<string, unknown>).certificateId),
        credential: { secretRefs: { accessKeyId: 'secret://cloud/access-key-id#v1', accessKeySecret: 'secret://cloud/access-key-secret#v1' } },
      },
    }, {
      async call(method: string, input: Record<string, unknown>) {
        if (method === 'crypto.public-identifier') return { ok: true, data: { publicValue: 'fixture-access-key-id' } };
        if (method === 'crypto.hmac') return { ok: true, data: { signature: 'fixture-signature' } };
        if (method !== 'http.request') throw new Error(`unexpected host method ${method}`);
        const signedUrl = new URL(String(input.url));
        requests.push(signedUrl.search ? signedUrl.searchParams : new URLSearchParams(String(input.body)));
        const action = requests.at(-1)?.get('Action');
        if (action === 'DescribeInstance') return { ok: true, data: { statusCode: 200, body: { InstanceId: 'waf-instance-1', RequestId: 'instance' } } };
        if (action === 'ModifyDomainCert') return { ok: true, data: { statusCode: 200, body: { RequestId: 'modify' } } };
        throw new Error(`unexpected action ${action}`);
      },
    } as never);
    assert.equal(bindResult.success, true);
    assert.deepEqual(requests.map((request) => request.get('Action')), ['DescribeInstance', 'DescribeCerts', 'CreateCerts', 'DescribeInstance', 'ModifyDomainCert']);
    assert.ok(requests.every((request) => request.get('RegionId') === 'ap-southeast-1'));
    assert.equal(requests[4]?.get('Domain'), 'example.com');
    assert.equal(requests[4]?.get('CertId'), 'cert-123');
    assert.equal(requests[4]?.get('Listen'), null);
    assert.equal(requests[4]?.get('Redirect'), null);
    assert.equal((bindResult.output as Record<string, unknown>).requestId, 'modify');
  } finally {
    restoreEnv(previous);
  }
});

test('WAF 上传命中同名证书时复用 ID 且不发写请求', async () => {
  const previous = snapshotEnv();
  Object.assign(process.env, envValues());
  const actions: string[] = [];
  try {
    const executor = createPluginRunnerExecutor();
    const result = await executor.execute({
      pluginVersionId, pluginId: manifest.pluginId, pluginVersion: manifest.version,
      ...actionBinding(executor, 'cloud.service.execute.v1'), ...hashes,
      planDigest: 'd'.repeat(64), idempotencyKey: 'sha256:' + 'b0d7bdb11face8c715da953e76b192d2031c5a46f06856cd73a687362338c525',
      deadlineAt: new Date(Date.now() + 60_000).toISOString(), signal: new AbortController().signal,
      grantRefs: ['grant-cloud'], writeEffect: true,
      input: {
        region: 'ap-southeast-1', certificateName: 'GCAC-example',
        credential: { secretRefs: { accessKeyId: 'secret://cloud/access-key-id#v1', accessKeySecret: 'secret://cloud/access-key-secret#v1' } },
        leafPem: '-----BEGIN CERTIFICATE-----\nLEAF\n-----END CERTIFICATE-----',
        privateKeyPem: '-----BEGIN PRIVATE KEY-----\nPRIVATE\n-----END PRIVATE KEY-----',
      },
    }, {
      async call(method: string, input: Record<string, unknown>) {
        if (method === 'crypto.public-identifier') return { ok: true, data: { publicValue: 'fixture-access-key-id' } };
        if (method === 'crypto.hmac') return { ok: true, data: { signature: 'fixture-signature' } };
        if (method !== 'http.request') throw new Error(`unexpected host method ${method}`);
        const requestUrl = new URL(String(input.url));
        const params = requestUrl.search ? requestUrl.searchParams : new URLSearchParams(String(input.body));
        const action = String(params.get('Action'));
        actions.push(action);
        if (action === 'DescribeInstance') return { ok: true, data: { statusCode: 200, body: { InstanceId: 'waf-instance-1', RequestId: 'instance' } } };
        if (action === 'DescribeCerts') return { ok: true, data: { statusCode: 200, body: { Certs: [{ CertName: 'GCAC-example-b0d7bdb11fac', CertIdentifier: 'existing-cert-id' }], RequestId: 'describe-certs' } } };
        throw new Error(`unexpected write action ${action}`);
      },
    } as never);
    assert.equal(result.success, true);
    assert.deepEqual(actions, ['DescribeInstance', 'DescribeCerts']);
    assert.equal((result.output as Record<string, unknown>).certificateId, 'existing-cert-id');
    assert.equal((result.externalReceipt as Record<string, unknown>).operation, 'DescribeCerts');
  } finally {
    restoreEnv(previous);
  }
});

test('WAF 证书部署缺少私钥时失败关闭', async () => {
  const previous = snapshotEnv();
  Object.assign(process.env, envValues());
  try {
    const executor = createPluginRunnerExecutor();
    const result = await executor.execute({
      pluginVersionId, pluginId: manifest.pluginId, pluginVersion: manifest.version,
      ...actionBinding(executor, 'cloud.service.execute.v1'), ...hashes,
      planDigest: 'd'.repeat(64), idempotencyKey: 'waf-missing-key', deadlineAt: new Date(Date.now() + 60_000).toISOString(),
      signal: new AbortController().signal, grantRefs: ['grant-cloud'], writeEffect: true,
      input: { region: 'cn-hangzhou', certificateName: 'GCAC-example', credential: { secretRefs: { accessKeyId: 'secret://cloud/access-key-id#v1', accessKeySecret: 'secret://cloud/access-key-secret#v1' } }, leafPem: '-----BEGIN CERTIFICATE-----\nLEAF\n-----END CERTIFICATE-----' },
    }, { async call() { throw new Error('must not call host'); } } as never);
    assert.equal(result.success, false);
    assert.equal((result.error as Record<string, unknown>).code, 'CLOUD_ARTIFACT_INVALID');
  } finally {
    restoreEnv(previous);
  }
});

test('WAF 证书部署允许不存在中间证书链', async () => {
  const previous = snapshotEnv();
  Object.assign(process.env, envValues());
  try {
    const executor = createPluginRunnerExecutor();
    let uploadedCertificate = '';
    const result = await executor.execute({
      pluginVersionId, pluginId: manifest.pluginId, pluginVersion: manifest.version,
      ...actionBinding(executor, 'cloud.service.execute.v1'), ...hashes,
      planDigest: 'd'.repeat(64), idempotencyKey: 'waf-no-chain', deadlineAt: new Date(Date.now() + 60_000).toISOString(),
      signal: new AbortController().signal, grantRefs: ['grant-cloud'], writeEffect: true,
      input: {
        region: 'ap-southeast-1', certificateName: 'GCAC-example',
        credential: { secretRefs: { accessKeyId: 'secret://cloud/access-key-id#v1', accessKeySecret: 'secret://cloud/access-key-secret#v1' } },
        leafPem: '-----BEGIN CERTIFICATE-----\nLEAF\n-----END CERTIFICATE-----',
        orderedChainPem: '',
        privateKeyPem: '-----BEGIN PRIVATE KEY-----\nPRIVATE\n-----END PRIVATE KEY-----',
      },
    }, {
      async call(method: string, input: Record<string, unknown>) {
        if (method === 'crypto.public-identifier') return { ok: true, data: { publicValue: 'fixture-access-key-id' } };
        if (method === 'crypto.hmac') return { ok: true, data: { signature: 'fixture-signature' } };
        const requestUrl = new URL(String(input.url));
        const params = requestUrl.search ? requestUrl.searchParams : new URLSearchParams(String(input.body));
        const action = params.get('Action');
        if (action === 'DescribeInstance') return { ok: true, data: { statusCode: 200, body: { InstanceId: 'waf-instance-1', RequestId: 'instance' } } };
        if (action === 'DescribeCerts') return { ok: true, data: { statusCode: 200, body: { Certs: [], RequestId: 'describe-certs' } } };
        if (action === 'CreateCerts') {
          uploadedCertificate = String(params.get('CertContent'));
          return { ok: true, data: { statusCode: 200, body: { CertIdentifier: 'cert-123', RequestId: 'create' } } };
        }
        throw new Error(`unexpected action ${action}`);
      },
    } as never);
    assert.equal(result.success, true);
    assert.equal(uploadedCertificate, '-----BEGIN CERTIFICATE-----\nLEAF\n-----END CERTIFICATE-----');
  } finally {
    restoreEnv(previous);
  }
});

test('WAF 发现结果保留标准云资源和框架元数据', () => {
  const resources = normalizeDiscoveryResponse({
    resources: [{ id: 'waf-domain-1', type: 'waf.domain', region: 'cn-hangzhou', displayName: 'example.com', frameworkKey: 'aliyun.waf', frameworkDisplayName: '阿里云 WAF', metadata: { status: 'active' } }],
  }, { pluginId: manifest.pluginId, pluginVersionId });
  assert.deepEqual(resources[0], {
    apiVersion: 'gcac.cloud-service/v1',
    kind: 'CloudServiceResource',
    stableKey: 'cloud.aliyun.waf:waf.domain:waf-domain-1',
    pluginId: manifest.pluginId,
    pluginVersionId,
    provider: 'cloud.aliyun.waf',
    resourceId: 'waf-domain-1',
    resourceType: 'waf.domain',
    region: 'cn-hangzhou',
    displayName: 'example.com',
    frameworkKey: 'aliyun.waf',
    frameworkDisplayName: '阿里云 WAF',
    metadata: { status: 'active' },
  });
});

test('WAF 厂商发现结果把实例 ID 绑定到证书目标', () => {
  const resources = normalizeDiscoveryResponse([
    { InstanceId: 'waf-instance-1' },
    { Domains: { PageData: [{ Domain: 'Example.COM', DomainStatus: 'Active', Region: 'cn-hangzhou' }] } },
    {
      Domain: 'Example.COM',
      CertDetail: {
        Id: '27404438-cn-hangzhou',
        Name: 'GCAC-example',
        CommonName: '*.example.com',
        StartTime: 1_756_080_000_000,
        EndTime: 1_787_616_000_000,
      },
      Listen: { CertId: '27404438-cn-hangzhou', HttpsPorts: [443] },
    },
  ], { pluginId: manifest.pluginId, pluginVersionId });
  assert.equal(resources[0]?.resourceId, 'example.com');
  const certificate = (resources[0]?.metadata as Record<string, unknown>)?.certificate as Record<string, unknown>;
  assert.deepEqual(certificate, {
    providerCertificateId: '27404438-cn-hangzhou',
    providerCertificateName: 'GCAC-example',
    subject: 'CN=*.example.com',
    notBefore: '2025-08-25T00:00:00.000Z',
    notAfter: '2026-08-25T00:00:00.000Z',
    domainName: 'Example.COM',
  });
  const endpoint = ((resources[0]?.metadata as Record<string, unknown>)?.certificateEndpoints as Array<Record<string, unknown>>)?.[0];
  assert.equal(endpoint?.targetType, 'cloud.aliyun.waf.certificate');
  assert.equal(endpoint?.targetKey, 'example.com');
  assert.equal(endpoint?.bindingKey, 'waf-instance-1');
  assert.deepEqual(endpoint?.supportedCapabilities, ['cloud.service.discover', 'certificate.deploy']);
  assert.deepEqual(endpoint?.metadata, { providerCertificateId: '27404438-cn-hangzhou' });
});

test('WAF 发现使用厂商允许的分页大小并支持非中国内地端点', async () => {
  const previous = snapshotEnv();
  Object.assign(process.env, envValues());
  const requests: URLSearchParams[] = [];
  try {
    const executor = createPluginRunnerExecutor();
    const result = await executor.execute({
      pluginVersionId,
      pluginId: manifest.pluginId,
      pluginVersion: manifest.version,
      ...actionBinding(executor, 'cloud.service.discover.v1'),
      ...hashes,
      planDigest: 'd'.repeat(64),
      idempotencyKey: 'waf-discover-intl',
      deadlineAt: new Date(Date.now() + 60_000).toISOString(),
      signal: new AbortController().signal,
      grantRefs: ['grant-cloud'],
      writeEffect: false,
      input: {
        cloudServiceRef: 'waf-service',
        credential: { secretRefs: { accessKeyId: 'secret://cloud/access-key-id#v1', accessKeySecret: 'secret://cloud/access-key-secret#v1' } },
        request: { method: 'POST', uri: '/', body: {} },
      },
    }, {
      async call(method: string, input: Record<string, unknown>) {
        if (method === 'cloudService.get') return { ok: true, data: { scope: { endpoint: 'https://wafopenapi.ap-southeast-1.aliyuncs.com' } } };
        if (method === 'crypto.public-identifier') return { ok: true, data: { publicValue: 'fixture-access-key-id' } };
        if (method === 'crypto.hmac') return { ok: true, data: { signature: 'fixture-signature' } };
        if (method !== 'http.request') throw new Error(`unexpected host method ${method}`);
        const params = new URL(String(input.url)).searchParams;
        requests.push(params);
        if (params.get('Action') === 'DescribeInstance') return { ok: true, data: { statusCode: 200, body: { InstanceId: 'waf-instance-intl' } } };
        if (params.get('Action') === 'DescribeDomains') return { ok: true, data: { statusCode: 200, body: { Domains: { PageData: [{ Domain: 'Example.COM', Region: 'ap-southeast-1' }] } } } };
        if (params.get('Action') === 'DescribeDomainDetail') return {
          ok: true,
          data: {
            statusCode: 200,
            body: {
              Domain: 'Example.COM',
              CertDetail: { Id: 'cert-intl', Name: 'GCAC-example', CommonName: '*.example.com', StartTime: 1_756_080_000_000, EndTime: 1_787_616_000_000 },
              Listen: { CertId: 'cert-intl', HttpsPorts: [443] },
            },
          },
        };
        throw new Error(`unexpected discover action ${params.get('Action')}`);
      },
    } as never);
    assert.equal(result.success, true);
    assert.deepEqual(requests.map((request) => request.get('Action')), ['DescribeInstance', 'DescribeDomains', 'DescribeDomainDetail']);
    assert.equal(requests[1]?.get('PageNumber'), '1');
    assert.equal(requests[1]?.get('PageSize'), '20');
    assert.equal(requests[1]?.get('RegionId'), 'ap-southeast-1');
    assert.equal(requests[2]?.get('InstanceId'), 'waf-instance-intl');
    assert.equal(requests[2]?.get('Domain'), 'Example.COM');
    assert.equal(requests[2]?.get('RegionId'), 'ap-southeast-1');
    const resources = (result.output as { resources: Array<Record<string, unknown>> }).resources;
    const certificate = (resources[0]?.metadata as Record<string, unknown>)?.certificate as Record<string, unknown>;
    assert.equal(certificate.providerCertificateId, 'cert-intl');
    assert.equal(certificate.providerCertificateName, 'GCAC-example');
  } finally {
    restoreEnv(previous);
  }
});

function snapshotEnv(): Record<string, string | undefined> {
  return Object.fromEntries(['GCAC_PLUGIN_VERSION_ID', 'GCAC_PLUGIN_PACKAGE_HASH', 'GCAC_PLUGIN_MANIFEST_HASH', 'GCAC_PLUGIN_RESOURCE_HASH'].map((key) => [key, process.env[key]]));
}

function envValues(): Record<string, string> {
  return {
    GCAC_PLUGIN_VERSION_ID: pluginVersionId,
    GCAC_PLUGIN_PACKAGE_HASH: hashes.packageHash,
    GCAC_PLUGIN_MANIFEST_HASH: hashes.manifestHash,
    GCAC_PLUGIN_RESOURCE_HASH: hashes.resourceHash,
  };
}

function actionBinding(executor: ReturnType<typeof createPluginRunnerExecutor>, actionId: string) {
  const actions = executor.descriptor.actions as Array<{
    actionId: string;
    capability: string;
    actionContractVersion: string;
    inputSchemaSha256: string;
    outputSchemaSha256: string;
  }>;
  const action = actions.find((item) => item.actionId === actionId);
  assert.ok(action, `缺少 Action 描述：${actionId}`);
  return {
    capability: action.capability,
    actionId: action.actionId,
    actionContractVersion: action.actionContractVersion,
    inputSchemaSha256: action.inputSchemaSha256,
    outputSchemaSha256: action.outputSchemaSha256,
  };
}

function restoreEnv(previous: Record<string, string | undefined>) {
  for (const [key, value] of Object.entries(previous)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}
