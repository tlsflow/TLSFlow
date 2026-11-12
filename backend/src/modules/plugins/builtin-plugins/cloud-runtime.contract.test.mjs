import assert from 'node:assert/strict';
import test from 'node:test';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { readFileSync } from 'node:fs';

const root = fileURLToPath(new URL('.', import.meta.url));
const providers = [
  ['cloud-aliyun', 'cloud.aliyun'],
  ['cloud-baidu', 'cloud.baidu'],
  ['cloud-duojiyun', 'cloud.duojiyun'],
  ['cloud-huawei', 'cloud.huawei'],
  ['cloud-tencent', 'cloud.tencent'],
  ['cloud-volcengine', 'cloud.volcengine'],
];

// 每个 Cloud 插件独立成子测试：任一插件失败只标记自身，不会中断循环而掩盖后续插件的问题。
for (const [directory, pluginId] of providers) {
  test(`${pluginId} Runtime 工厂加载固定 Action Contract 并绑定能力边界`, async () => {
    const manifest = JSON.parse(readFileSync(join(root, directory, 'manifest.json'), 'utf8'));
    const module = await import(pathToFileURL(join(root, directory, 'runtime', 'index.js')).href);
    const versionId = `${pluginId}:${manifest.version}`;
    const hashes = {
      packageHash: `sha256:${'1'.repeat(64)}`,
      manifestHash: `sha256:${'2'.repeat(64)}`,
      resourceHash: `sha256:${'3'.repeat(64)}`,
    };
    const previous = snapshotEnv({
      GCAC_PLUGIN_VERSION_ID: versionId,
      GCAC_PLUGIN_PACKAGE_HASH: hashes.packageHash,
      GCAC_PLUGIN_MANIFEST_HASH: hashes.manifestHash,
      GCAC_PLUGIN_RESOURCE_HASH: hashes.resourceHash,
    });
    try {
      const executor = module.createPluginRunnerExecutor();
      assert.equal(executor.descriptor.pluginId, pluginId);
      assert.equal(executor.descriptor.pluginVersion, manifest.version);
      assert.deepEqual(executor.descriptor.capabilities, manifest.capabilities.map((item) => item.key));
      const hostApi = mockHostApi(pluginId);
      const supportsCertificateDeploy = manifest.capabilities.some((item) => item.key === 'certificate.deploy');
      const expectedActions = supportsCertificateDeploy
        ? ['cloud.service.connection-test', 'cloud.service.discover', 'cloud.service.execute']
        : ['cloud.service.connection-test', 'cloud.service.discover'];
      assert.deepEqual(executor.descriptor.actions.map((action) => action.capability), expectedActions);
      assert.equal(manifest.capabilities.some((item) => item.key === 'certificate.deploy'), supportsCertificateDeploy);
      for (const capability of ['cloud.service.connection-test', 'cloud.service.discover']) {
        const result = await executor.execute(context({ pluginId, versionId, manifest, hashes, capability }), hostApi);
        assert.equal(result.success, true, `${pluginId} ${capability} 未成功`);
      }
      if (!supportsCertificateDeploy) {
        const forbidden = await executor.execute(context({ pluginId, versionId, manifest, hashes, capability: 'certificate.deploy' }), hostApi);
        assert.equal(forbidden.success, false, `${pluginId} certificate.deploy 不得由 Runner 执行`);
        assert.equal(forbidden.status, 'FAILED');
        assert.equal(forbidden.error.code, 'PLUGIN_RUNNER_SCOPE_FORBIDDEN');
        assert.equal(forbidden.error.mayBeUnknown, false);
      }
      const discovery = await executor.execute(context({ pluginId, versionId, manifest, hashes, capability: 'cloud.service.discover' }), hostApi);
      assert.equal(discovery.output.resources[0].apiVersion, 'gcac.cloud-service/v1');
      assert.equal(discovery.output.resources[0].pluginVersionId, versionId);
      const denied = await executor.execute(context({ pluginId, versionId, manifest, hashes, capability: 'cloud.service.connection-test', grantRefs: [] }), hostApi);
      assert.equal(denied.success, false);
      assert.equal(denied.status, 'FAILED');
      assert.equal(denied.error.secretRedacted, true);
      assert.equal(denied.error.mayBeUnknown, false);
    } finally {
      restoreEnv(previous);
    }
  });
}

test('所有 Cloud 插件 WorkflowVersion.metadata.version 必须镜像 Manifest 版本', () => {
  for (const [directory, pluginId] of providers) {
    const manifest = JSON.parse(readFileSync(join(root, directory, 'manifest.json'), 'utf8'));
    for (const [workflowKey, resourcePath] of Object.entries(manifest.resources?.workflows ?? {})) {
      const workflow = JSON.parse(readFileSync(join(root, directory, resourcePath), 'utf8'));
      assert.equal(
        workflow.metadata?.version,
        manifest.version,
        `${pluginId} ${workflowKey} 的 WorkflowVersion.metadata.version 必须与 Manifest.version 一致`,
      );
    }
  }
});

test('Cloud Runtime 缺少固定摘要时创建工厂失败关闭', async () => {
  for (const [directory] of providers) {
    const module = await import(pathToFileURL(join(root, directory, 'runtime', 'index.js')).href);
    const previous = snapshotEnv({
      GCAC_PLUGIN_VERSION_ID: undefined,
      GCAC_PLUGIN_PACKAGE_HASH: undefined,
      GCAC_PLUGIN_MANIFEST_HASH: undefined,
      GCAC_PLUGIN_RESOURCE_HASH: undefined,
    });
    try {
      assert.throws(() => module.createPluginRunnerExecutor(), /CLOUD_DESCRIPTOR_MISSING|缺失或格式无效/);
    } finally {
      restoreEnv(previous);
    }
  }
});

function context({ pluginId, versionId, manifest, hashes, capability, grantRefs = ['grant-cloud'] }) {
  return {
    pluginVersionId: versionId,
    pluginId,
    pluginVersion: manifest.version,
    capability,
    actionId: `${capability}.v1`,
    actionContractVersion: 'v1',
    packageHash: hashes.packageHash,
    manifestHash: hashes.manifestHash,
    resourceHash: hashes.resourceHash,
    planDigest: 'd'.repeat(64),
    idempotencyKey: 'idem-cloud-fixture',
    deadlineAt: new Date(Date.now() + 10_000).toISOString(),
    signal: new AbortController().signal,
    grantRefs,
    writeEffect: false,
    input: {
      cloudServiceRef: 'caa_fixture',
      credential: pluginId === 'cloud.baidu' || pluginId === 'cloud.duojiyun'
        ? { secretRefs: { accessKey: 'secret://api_token/cloud-fixture#access', secretKey: 'secret://api_token/cloud-fixture#secret' } }
        : pluginId === 'cloud.volcengine' || pluginId === 'cloud.huawei'
          ? { secretRefs: pluginId === 'cloud.huawei' ? { accessKey: 'secret://api_token/cloud-fixture#access', secretKey: 'secret://api_token/cloud-fixture#secret' } : { secretId: 'secret://api_token/cloud-fixture#access', secretKey: 'secret://api_token/cloud-fixture#secret' } }
          : pluginId === 'cloud.tencent'
            ? { secretRefs: { secretId: 'secret://api_token/cloud-fixture#access', secretKey: 'secret://api_token/cloud-fixture#secret' } }
            : { secretRefs: { accessKeyId: 'secret://api_token/cloud-fixture#access', accessKeySecret: 'secret://api_token/cloud-fixture#secret' } },
      request: pluginId === 'cloud.baidu'
        ? { method: 'GET', uri: '/v2/domain', timestamp: '2026-08-11T00:00:00Z', body: {} }
        : pluginId === 'cloud.duojiyun'
          ? { method: 'GET', uri: '/cdn/domain/list.json', timestamp: '2026-08-11T00:00:00Z', body: {} }
          : pluginId === 'cloud.volcengine'
            ? { method: 'POST', uri: '/', service: 'cdn', action: 'ListCdnDomains', apiVersion: '2021-03-01', timestamp: '2026-08-11T00:00:00Z', region: 'cn-north-1', body: { PageNum: 1, PageSize: 1 } }
            : pluginId === 'cloud.huawei'
              ? { method: 'GET', uri: '/v1.0/cdn/domains', timestamp: '2026-08-11T00:00:00Z', body: {} }
              : pluginId === 'cloud.tencent'
                ? { method: 'POST', uri: '/', service: 'cdn', action: 'DescribeDomains', apiVersion: '2018-06-06', timestamp: '2026-08-11T00:00:00Z', body: {} }
                : { method: 'POST', uri: '/', action: 'DescribeUserDomains', apiVersion: '2018-05-10', timestamp: '2026-08-11T00:00:00Z', body: {} },
      security: {
        tokenRef: 'token://fixture', decisionRef: 'decision://fixture', nonce: 'nonce-fixture', receiptRef: 'receipt://fixture',
        localPolicyRef: 'policy://fixture', grantRef: 'grant-cloud', ...hashes,
      },
    },
  };
}

function mockHostApi(pluginId) {
  return {
    async call(method) {
      if (method === 'cloudService.get') return {
        ok: true,
        data: {
          cloudServiceRef: 'caa_fixture',
          providerKey: pluginId,
          scope: {
            // 阿里云与腾讯云 Runtime 都强制校验厂商官方端点白名单，夹具必须给出真实端点。
            endpoint: pluginId === 'cloud.volcengine'
              ? 'https://cdn.volcengineapi.com'
              : pluginId === 'cloud.huawei'
                ? 'https://cdn.myhuaweicloud.com'
                : pluginId === 'cloud.baidu'
                  ? 'https://cdn.baidubce.com'
                  : pluginId === 'cloud.duojiyun'
                    ? 'https://api.dogecloud.com'
                    : pluginId === 'cloud.aliyun'
                      ? 'https://cdn.aliyuncs.com'
                      : 'https://cloud.example.invalid',
            metadata: {
              ...(pluginId === 'cloud.tencent' ? { serviceName: 'cvm' } : {}),
              ...(pluginId === 'cloud.volcengine' ? { region: 'cn-north-1' } : {}),
            },
          },
          status: 'ACTIVE',
        },
      };
      if (method === 'secret.grant.resolve') return {
        ok: true,
        data: {
          secretRef: 'secret://api_token/cloud-fixture#current',
          value: '[REDACTED]',
          ...(pluginId === 'cloud.huawei' ? { accessKey: 'fixture-access', secretKey: 'fixture-secret' } : {}),
          ...(pluginId === 'cloud.volcengine' ? { accessKey: 'fixture-access', secretKey: 'fixture-secret' } : {}),
          ...(pluginId === 'cloud.tencent' ? { secretId: 'fixture-access', secretKey: 'fixture-secret' } : {}),
          // 百度智能云与多吉云用 AK/SK 解析 Host Secret，签名材料由 crypto.hmac 提供。
          ...(pluginId === 'cloud.baidu' || pluginId === 'cloud.duojiyun' ? { accessKey: 'fixture-access', secretKey: 'fixture-secret' } : {}),
        },
      };
       if (method === 'crypto.public-identifier' && (pluginId === 'cloud.tencent' || pluginId === 'cloud.aliyun' || pluginId === 'cloud.volcengine' || pluginId === 'cloud.huawei' || pluginId === 'cloud.baidu' || pluginId === 'cloud.duojiyun')) return { ok: true, data: { publicValue: 'fixture-access', fieldClass: 'PUBLIC_IDENTIFIER' } };
       if (method === 'crypto.hmac') return { ok: true, data: pluginId === 'cloud.baidu' || pluginId === 'cloud.duojiyun' ? { signature: 'fixture-signature', resultEncoding: 'hex', publicValue: 'fixture-access' } : pluginId === 'cloud.tencent' || pluginId === 'cloud.aliyun' || pluginId === 'cloud.volcengine' || pluginId === 'cloud.huawei' ? { signature: 'fixture-signature', resultEncoding: 'hex', publicValue: 'fixture-access' } : { signatureBase64: 'fixture-signature', publicValue: 'fixture-access' } };
      if (method === 'http.request') return {
        ok: true,
        data: pluginId === 'cloud.volcengine'
          ? { statusCode: 200, signatureVerified: true, body: { Result: { Data: [{ Domain: 'resource-1.example.com', ServiceRegion: 'cn-north-1', Status: 'online' }] } } }
          : pluginId === 'cloud.baidu'
            ? { statusCode: 200, signatureVerified: true, body: { domains: [{ domain: 'resource-1.example.com', status: 'RUNNING' }] } }
            : pluginId === 'cloud.duojiyun'
              ? { statusCode: 200, signatureVerified: true, body: { code: 200, data: { domains: [{ id: 'resource-1', domain: 'resource-1.example.com' }] } } }
              : pluginId === 'cloud.huawei'
                ? { statusCode: 200, signatureVerified: true, body: { domains: [{ domain_name: 'resource-1.example.com', service_area: 'mainland' }] } }
                : pluginId === 'cloud.tencent'
                  ? { statusCode: 200, signatureVerified: true, body: { Domains: [{ Domain: 'resource-1.example.com', Area: 'ap-guangzhou', Status: 'online' }] } }
                  : { statusCode: 200, signatureVerified: true, body: { status: 'SUCCEEDED', resources: [{ id: 'resource-1', type: 'cdn.domain', region: 'cn-hangzhou' }] } },
      };
      throw new Error(`unexpected host method ${method}`);
    },
  };
}

function snapshotEnv(values) {
  const previous = {};
  for (const [key, value] of Object.entries(values)) {
    previous[key] = process.env[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  return previous;
}

function restoreEnv(previous) {
  for (const [key, value] of Object.entries(previous)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}
