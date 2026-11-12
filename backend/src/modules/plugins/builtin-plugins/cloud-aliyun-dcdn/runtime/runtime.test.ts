import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { createPluginRunnerExecutor, normalizeDiscoveryResponse } from './index.js';

// 测试上下文必须与包内 Manifest 的不可变版本一致，不能在升级插件后继续伪造旧版本。
const pluginVersion = (JSON.parse(readFileSync(new URL('../manifest.json', import.meta.url), 'utf8')) as { version: string }).version;
const pluginVersionId = `cloud.aliyun.dcdn:${pluginVersion}`;
const descriptor = { pluginId: 'cloud.aliyun.dcdn', pluginVersionId };

test('阿里云签名请求使用 RPC 要求的 Timestamp 公共参数', async () => {
  const envKeys = ['GCAC_PLUGIN_VERSION_ID', 'GCAC_PLUGIN_PACKAGE_HASH', 'GCAC_PLUGIN_MANIFEST_HASH', 'GCAC_PLUGIN_RESOURCE_HASH'];
  const previous = Object.fromEntries(envKeys.map((key) => [key, process.env[key]]));
  Object.assign(process.env, {
    GCAC_PLUGIN_VERSION_ID: pluginVersionId,
    GCAC_PLUGIN_PACKAGE_HASH: `sha256:${'1'.repeat(64)}`,
    GCAC_PLUGIN_MANIFEST_HASH: `sha256:${'2'.repeat(64)}`,
    GCAC_PLUGIN_RESOURCE_HASH: `sha256:${'3'.repeat(64)}`,
  });
  let outboundRequest: Record<string, unknown> | undefined;
  try {
    const executor = createPluginRunnerExecutor();
    const result = await executor.execute({
      pluginVersionId,
      pluginId: 'cloud.aliyun.dcdn',
      pluginVersion,
      capability: 'cloud.service.connection-test',
      actionId: 'cloud.service.connection-test.v1',
      actionContractVersion: 'v1',
      packageHash: `sha256:${'1'.repeat(64)}`,
      manifestHash: `sha256:${'2'.repeat(64)}`,
      resourceHash: `sha256:${'3'.repeat(64)}`,
      planDigest: 'd'.repeat(64),
      idempotencyKey: 'aliyun-timestamp-fixture',
      deadlineAt: new Date(Date.now() + 10_000).toISOString(),
      signal: new AbortController().signal,
      grantRefs: ['grant-cloud'],
      writeEffect: false,
      input: {
        cloudServiceRef: 'caa-fixture',
        credential: { secretRefs: { accessKeyId: 'secret://cloud/access-key-id#v1', accessKeySecret: 'secret://cloud/access-key-secret#v1' } },
        request: { method: 'POST', uri: '/', action: 'DescribeUserDomains', apiVersion: '2018-05-10', timestamp: '2026-08-11T00:00:00.123Z', body: {} },
      },
    }, {
      async call(method, input) {
        if (method === 'cloudService.get') return { ok: true, data: { providerKey: 'cloud.aliyun.dcdn', scope: { endpoint: 'https://dcdn.aliyuncs.com' }, status: 'ACTIVE' } };
        if (method === 'crypto.public-identifier') return { ok: true, data: { publicValue: 'fixture-access-key-id', fieldClass: 'PUBLIC_IDENTIFIER' } };
        if (method === 'crypto.hmac') return { ok: true, data: { signature: 'fixture-signature', resultEncoding: 'base64' } };
        if (method === 'http.request') {
          outboundRequest = input;
          return { ok: true, data: { statusCode: 200, body: {} } };
        }
        throw new Error(`unexpected host method ${method}`);
      },
    });
    assert.equal(result.success, true);
    assert.ok(outboundRequest);
    const signedUrl = new URL(String(outboundRequest.url));
    assert.equal(signedUrl.searchParams.get('Timestamp'), '2026-08-11T00:00:00Z');
    assert.equal(signedUrl.searchParams.get('SignatureTimestamp'), null);
  } finally {
    for (const key of envKeys) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
  }
});

test('阿里云 DCDN 证书更新使用表单正文传递 PEM，且不将私钥写入 URL', async () => {
  const envKeys = ['GCAC_PLUGIN_VERSION_ID', 'GCAC_PLUGIN_PACKAGE_HASH', 'GCAC_PLUGIN_MANIFEST_HASH', 'GCAC_PLUGIN_RESOURCE_HASH'];
  const previous = Object.fromEntries(envKeys.map((key) => [key, process.env[key]]));
  Object.assign(process.env, {
    GCAC_PLUGIN_VERSION_ID: pluginVersionId,
    GCAC_PLUGIN_PACKAGE_HASH: `sha256:${'1'.repeat(64)}`,
    GCAC_PLUGIN_MANIFEST_HASH: `sha256:${'2'.repeat(64)}`,
    GCAC_PLUGIN_RESOURCE_HASH: `sha256:${'3'.repeat(64)}`,
  });
  let outboundRequest: Record<string, unknown> | undefined;
  let hmacInput: Record<string, unknown> | undefined;
  try {
    const executor = createPluginRunnerExecutor();
    const result = await executor.execute({
      pluginVersionId, pluginId: 'cloud.aliyun.dcdn', pluginVersion, capability: 'cloud.service.execute', actionId: 'cloud.service.execute.v1', actionContractVersion: 'v1',
      packageHash: `sha256:${'1'.repeat(64)}`, manifestHash: `sha256:${'2'.repeat(64)}`, resourceHash: `sha256:${'3'.repeat(64)}`,
      planDigest: 'd'.repeat(64), idempotencyKey: 'a'.repeat(64), deadlineAt: new Date(Date.now() + 10_000).toISOString(), signal: new AbortController().signal, grantRefs: ['grant-cloud'], writeEffect: true,
      input: {
        target: 'nas-cdn.jacksonz.cn', certificateName: 'GCAC-jacksonz',
        credential: { secretRefs: { accessKeyId: 'secret://cloud/access-key-id#v1', accessKeySecret: 'secret://cloud/access-key-secret#v1' } },
        leafPem: '-----BEGIN CERTIFICATE-----\nLEAF\n-----END CERTIFICATE-----',
        privateKeyPem: '-----BEGIN PRIVATE KEY-----\nPRIVATE-KEY-MATERIAL\n-----END PRIVATE KEY-----',
        orderedChainPem: '-----BEGIN CERTIFICATE-----\nCHAIN\n-----END CERTIFICATE-----',
      },
    }, {
      async call(method, input) {
        if (method === 'crypto.public-identifier') return { ok: true, data: { publicValue: 'fixture-access-key-id', fieldClass: 'PUBLIC_IDENTIFIER' } };
        if (method === 'crypto.hmac') { hmacInput = input; return { ok: true, data: { signature: 'fixture-signature', resultEncoding: 'base64' } }; }
        if (method === 'http.request') { outboundRequest = input; return { ok: true, data: { statusCode: 200, body: { RequestId: 'request-fixture' } } }; }
        throw new Error(`unexpected host method ${method}`);
      },
    });
    assert.equal(result.success, true);
    assert.deepEqual(result.output, {
      provider: 'cloud.aliyun.dcdn', operation: 'certificate.deploy', status: 'ACCEPTED', domainName: 'nas-cdn.jacksonz.cn', certificateName: 'GCAC-jacksonz-aaaaaaaaaaaa', requestId: 'request-fixture',
    });
    assert.deepEqual(result.externalReceipt, { provider: 'cloud.aliyun.dcdn', operation: 'SetCdnDomainSSLCertificate', requestId: 'request-fixture', domainName: 'nas-cdn.jacksonz.cn' });
    assert.ok(outboundRequest);
    const url = String(outboundRequest.url);
    assert.equal(new URL(url).search, '');
    assert.equal(url.includes('PRIVATE-KEY-MATERIAL'), false);
    assert.equal(url.includes('-----BEGIN'), false);
    assert.equal((outboundRequest.headers as Record<string, string>)['content-type'], 'application/x-www-form-urlencoded');
    const form = new URLSearchParams(String(outboundRequest.body));
    assert.equal(form.get('DomainName'), 'nas-cdn.jacksonz.cn');
    assert.equal(form.get('CertName'), 'GCAC-jacksonz-aaaaaaaaaaaa');
    assert.equal(form.get('CertType'), 'upload');
    assert.equal(form.get('SSLProtocol'), 'on');
    assert.equal(form.get('Action'), 'SetCdnDomainSSLCertificate');
    assert.equal(form.get('AccessKeyId'), 'fixture-access-key-id');
    assert.equal(form.get('SignatureMethod'), 'HMAC-SHA1');
    assert.equal(form.get('SignatureVersion'), '1.0');
    assert.match(String(form.get('SignatureNonce')), /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    assert.notEqual(form.get('SignatureNonce'), 'a'.repeat(64));
    assert.equal(form.get('Version'), '2018-05-10');
     assert.equal(form.get('Signature'), 'fixture-signature');
     assert.match(String(form.get('SSLPub')), /LEAF[\s\S]*CHAIN/);
     assert.match(String(form.get('SSLPri')), /PRIVATE-KEY-MATERIAL/);
     assert.ok(hmacInput);
     assert.equal(hmacInput.contractVersion, 'gcac.crypto-hmac/v1');
     const operations = hmacInput.operations as Array<Record<string, unknown>>;
     assert.equal(operations.at(-1)?.op, 'hmac');
     const stringToSign = String(operations.find((item) => item.id === 'stringToSign')?.value);
     assert.match(stringToSign, /^POST&%2F&/);
     assert.match(stringToSign, /SSLPri/);
     assert.match(stringToSign, /fixture-access-key-id/);
     assert.equal(stringToSign.includes('__GCAC_ALIYUN_ACCESS_KEY_ID__'), false);
  } finally {
    for (const key of envKeys) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
  }
});

test('阿里云 DCDN 重试同一证书时复用已有 CertId', async () => {
  const envKeys = ['GCAC_PLUGIN_VERSION_ID', 'GCAC_PLUGIN_PACKAGE_HASH', 'GCAC_PLUGIN_MANIFEST_HASH', 'GCAC_PLUGIN_RESOURCE_HASH'];
  const previous = Object.fromEntries(envKeys.map((key) => [key, process.env[key]]));
  Object.assign(process.env, {
    GCAC_PLUGIN_VERSION_ID: pluginVersionId,
    GCAC_PLUGIN_PACKAGE_HASH: `sha256:${'1'.repeat(64)}`,
    GCAC_PLUGIN_MANIFEST_HASH: `sha256:${'2'.repeat(64)}`,
    GCAC_PLUGIN_RESOURCE_HASH: `sha256:${'3'.repeat(64)}`,
  });
  const requests: Array<{ url: string; parameters: URLSearchParams }> = [];
  try {
    const executor = createPluginRunnerExecutor();
    const result = await executor.execute({
      pluginVersionId, pluginId: 'cloud.aliyun.dcdn', pluginVersion, capability: 'cloud.service.execute', actionId: 'cloud.service.execute.v1', actionContractVersion: 'v1',
      packageHash: `sha256:${'1'.repeat(64)}`, manifestHash: `sha256:${'2'.repeat(64)}`, resourceHash: `sha256:${'3'.repeat(64)}`,
      planDigest: 'd'.repeat(64), idempotencyKey: 'b'.repeat(64), deadlineAt: new Date(Date.now() + 10_000).toISOString(), signal: new AbortController().signal, grantRefs: ['grant-cloud'], writeEffect: true,
      input: {
        target: 'nas-cdn.jacksonz.cn', certificateName: 'GCAC-existing',
        credential: { secretRefs: { accessKeyId: 'secret://cloud/access-key-id#v1', accessKeySecret: 'secret://cloud/access-key-secret#v1' } },
        leafPem: '-----BEGIN CERTIFICATE-----\nSAME-LEAF\n-----END CERTIFICATE-----',
        privateKeyPem: '-----BEGIN PRIVATE KEY-----\nPRIVATE-KEY-MATERIAL\n-----END PRIVATE KEY-----',
      },
    }, {
      async call(method, input) {
        if (method === 'crypto.public-identifier') return { ok: true, data: { publicValue: 'fixture-access-key-id', fieldClass: 'PUBLIC_IDENTIFIER' } };
        if (method === 'crypto.hmac') return { ok: true, data: { signature: 'fixture-signature', resultEncoding: 'base64' } };
        if (method !== 'http.request') throw new Error(`unexpected host method ${method}`);
        const url = String(input.url);
        const signedUrl = new URL(url);
        const parameters = signedUrl.search ? signedUrl.searchParams : new URLSearchParams(String(input.body));
        requests.push({ url, parameters });
        if (requests.length === 1) return { ok: true, data: { statusCode: 400, body: { Code: 'CertNameAlreadyExists', RequestId: 'request-upload-conflict' } } };
        if (requests.length === 2) return { ok: true, data: { statusCode: 200, body: { CertName: 'GCAC-existing-bbbbbbbbbbbb', CertId: 8089870, Cert: '-----BEGIN CERTIFICATE-----\r\nSAME-LEAF\r\n-----END CERTIFICATE-----', RequestId: 'request-certificate-detail' } } };
        return { ok: true, data: { statusCode: 200, body: { RequestId: 'request-reuse-success' } } };
      },
    });

    assert.equal(result.success, true);
    assert.equal(requests.length, 3);
    assert.equal(requests[0]?.parameters.get('CertType'), 'upload');
    assert.equal(requests[0]?.parameters.get('CertName'), 'GCAC-existing-bbbbbbbbbbbb');
    assert.equal(new URL(requests[0]!.url).search, '');
    assert.equal(requests[1]?.parameters.get('Action'), 'DescribeCdnCertificateDetail');
    assert.equal(requests[1]?.parameters.get('CertName'), 'GCAC-existing-bbbbbbbbbbbb');
    assert.equal(requests[2]?.parameters.get('Action'), 'SetCdnDomainSSLCertificate');
    assert.equal(requests[2]?.parameters.get('CertType'), 'cas');
    assert.equal(requests[2]?.parameters.get('CertId'), '8089870');
    assert.equal(requests[2]?.parameters.get('SSLPri'), null);
    assert.notEqual(requests[0]?.url, requests[1]?.url);
    assert.notEqual(requests[1]?.url, requests[2]?.url);
    assert.equal((result.output as Record<string, unknown>).requestId, 'request-reuse-success');
  } finally {
    for (const key of envKeys) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
  }
});

test('阿里云 DCDN 不复用同名但内容不同的证书', async () => {
  const envKeys = ['GCAC_PLUGIN_VERSION_ID', 'GCAC_PLUGIN_PACKAGE_HASH', 'GCAC_PLUGIN_MANIFEST_HASH', 'GCAC_PLUGIN_RESOURCE_HASH'];
  const previous = Object.fromEntries(envKeys.map((key) => [key, process.env[key]]));
  Object.assign(process.env, {
    GCAC_PLUGIN_VERSION_ID: pluginVersionId,
    GCAC_PLUGIN_PACKAGE_HASH: `sha256:${'1'.repeat(64)}`,
    GCAC_PLUGIN_MANIFEST_HASH: `sha256:${'2'.repeat(64)}`,
    GCAC_PLUGIN_RESOURCE_HASH: `sha256:${'3'.repeat(64)}`,
  });
  let httpCallCount = 0;
  try {
    const executor = createPluginRunnerExecutor();
    const result = await executor.execute({
      pluginVersionId, pluginId: 'cloud.aliyun.dcdn', pluginVersion, capability: 'cloud.service.execute', actionId: 'cloud.service.execute.v1', actionContractVersion: 'v1',
      packageHash: `sha256:${'1'.repeat(64)}`, manifestHash: `sha256:${'2'.repeat(64)}`, resourceHash: `sha256:${'3'.repeat(64)}`,
      planDigest: 'd'.repeat(64), idempotencyKey: 'aliyun-deploy-name-collision', deadlineAt: new Date(Date.now() + 10_000).toISOString(), signal: new AbortController().signal, grantRefs: ['grant-cloud'], writeEffect: true,
      input: {
        target: 'nas-cdn.jacksonz.cn', certificateName: 'GCAC-collision',
        credential: { secretRefs: { accessKeyId: 'secret://cloud/access-key-id#v1', accessKeySecret: 'secret://cloud/access-key-secret#v1' } },
        leafPem: '-----BEGIN CERTIFICATE-----\nEXPECTED-LEAF\n-----END CERTIFICATE-----',
        privateKeyPem: '-----BEGIN PRIVATE KEY-----\nPRIVATE-KEY-MATERIAL\n-----END PRIVATE KEY-----',
      },
    }, {
      async call(method) {
        if (method === 'crypto.public-identifier') return { ok: true, data: { publicValue: 'fixture-access-key-id', fieldClass: 'PUBLIC_IDENTIFIER' } };
        if (method === 'crypto.hmac') return { ok: true, data: { signature: 'fixture-signature', resultEncoding: 'base64' } };
        if (method !== 'http.request') throw new Error(`unexpected host method ${method}`);
        httpCallCount += 1;
        if (httpCallCount === 1) return { ok: true, data: { statusCode: 400, body: { Code: 'CertNameAlreadyExists', RequestId: 'request-upload-conflict' } } };
        return { ok: true, data: { statusCode: 200, body: { CertId: 8089870, Cert: '-----BEGIN CERTIFICATE-----\nDIFFERENT-LEAF\n-----END CERTIFICATE-----', RequestId: 'request-certificate-detail' } } };
      },
    });

    assert.equal(result.success, false);
    assert.equal(httpCallCount, 2);
    assert.equal((result.error as Record<string, unknown>).code, 'CLOUD_WRITE_FAILED');
    assert.match(String((result.error as Record<string, unknown>).message), /同名但内容不同/);
  } finally {
    for (const key of envKeys) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
  }
});

test('阿里云 DCDN 证书更新在私钥缺失时失败关闭', async () => {
  const envKeys = ['GCAC_PLUGIN_VERSION_ID', 'GCAC_PLUGIN_PACKAGE_HASH', 'GCAC_PLUGIN_MANIFEST_HASH', 'GCAC_PLUGIN_RESOURCE_HASH'];
  const previous = Object.fromEntries(envKeys.map((key) => [key, process.env[key]]));
  Object.assign(process.env, {
    GCAC_PLUGIN_VERSION_ID: pluginVersionId, GCAC_PLUGIN_PACKAGE_HASH: `sha256:${'1'.repeat(64)}`, GCAC_PLUGIN_MANIFEST_HASH: `sha256:${'2'.repeat(64)}`, GCAC_PLUGIN_RESOURCE_HASH: `sha256:${'3'.repeat(64)}`,
  });
  try {
    const executor = createPluginRunnerExecutor();
    const result = await executor.execute({
      pluginVersionId, pluginId: 'cloud.aliyun.dcdn', pluginVersion, capability: 'cloud.service.execute', actionId: 'cloud.service.execute.v1', actionContractVersion: 'v1', packageHash: `sha256:${'1'.repeat(64)}`, manifestHash: `sha256:${'2'.repeat(64)}`, resourceHash: `sha256:${'3'.repeat(64)}`,
      planDigest: 'd'.repeat(64), idempotencyKey: 'aliyun-deploy-missing-key', deadlineAt: new Date(Date.now() + 10_000).toISOString(), signal: new AbortController().signal, grantRefs: ['grant-cloud'], writeEffect: true,
      input: { target: 'nas-cdn.jacksonz.cn', certificateName: 'GCAC-jacksonz', credential: { secretRefs: { accessKeyId: 'secret://cloud/access-key-id#v1', accessKeySecret: 'secret://cloud/access-key-secret#v1' } }, leafPem: '-----BEGIN CERTIFICATE-----\nLEAF\n-----END CERTIFICATE-----' },
    }, {
      async call(method) {
        throw new Error(`unexpected host method ${method}`);
      },
    });
    assert.equal(result.success, false);
    const error = result.error as Record<string, unknown>;
    assert.equal(error.code, 'CLOUD_ARTIFACT_INVALID');
    assert.equal(error.secretRedacted, true);
  } finally {
    for (const key of envKeys) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
  }
});

test('阿里云 DCDN 写入错误不会回显私钥', async () => {
  const envKeys = ['GCAC_PLUGIN_VERSION_ID', 'GCAC_PLUGIN_PACKAGE_HASH', 'GCAC_PLUGIN_MANIFEST_HASH', 'GCAC_PLUGIN_RESOURCE_HASH'];
  const previous = Object.fromEntries(envKeys.map((key) => [key, process.env[key]]));
  Object.assign(process.env, {
    GCAC_PLUGIN_VERSION_ID: pluginVersionId, GCAC_PLUGIN_PACKAGE_HASH: `sha256:${'1'.repeat(64)}`, GCAC_PLUGIN_MANIFEST_HASH: `sha256:${'2'.repeat(64)}`, GCAC_PLUGIN_RESOURCE_HASH: `sha256:${'3'.repeat(64)}`,
  });
  try {
    const executor = createPluginRunnerExecutor();
    const result = await executor.execute({
      pluginVersionId, pluginId: 'cloud.aliyun.dcdn', pluginVersion, capability: 'cloud.service.execute', actionId: 'cloud.service.execute.v1', actionContractVersion: 'v1', packageHash: `sha256:${'1'.repeat(64)}`, manifestHash: `sha256:${'2'.repeat(64)}`, resourceHash: `sha256:${'3'.repeat(64)}`,
      planDigest: 'd'.repeat(64), idempotencyKey: 'aliyun-deploy-vendor-error', deadlineAt: new Date(Date.now() + 10_000).toISOString(), signal: new AbortController().signal, grantRefs: ['grant-cloud'], writeEffect: true,
      input: { target: 'nas-cdn.jacksonz.cn', certificateName: 'GCAC-jacksonz', credential: { secretRefs: { accessKeyId: 'secret://cloud/access-key-id#v1', accessKeySecret: 'secret://cloud/access-key-secret#v1' } }, leafPem: '-----BEGIN CERTIFICATE-----\nLEAF\n-----END CERTIFICATE-----', privateKeyPem: '-----BEGIN PRIVATE KEY-----\nPRIVATE-KEY-MATERIAL\n-----END PRIVATE KEY-----' },
    }, {
      async call(method) {
        if (method === 'crypto.public-identifier') return { ok: true, data: { publicValue: 'fixture-access-key-id', fieldClass: 'PUBLIC_IDENTIFIER' } };
        if (method === 'crypto.hmac') return { ok: true, data: { signature: 'fixture-signature', resultEncoding: 'base64' } };
        if (method === 'http.request') return { ok: true, data: { statusCode: 400, body: { Code: 'InvalidCertificate', RequestId: 'request-error-fixture', Message: `${'vendor diagnostic '.repeat(600)}PRIVATE-KEY-MATERIAL fixture-access-key-id` } } };
        throw new Error(`unexpected host method ${method}`);
      },
    });
    assert.equal(result.success, false);
    const error = result.error as Record<string, unknown>;
    assert.equal(error.code, 'CLOUD_WRITE_FAILED');
    assert.match(String(error.message), /InvalidCertificate/);
    assert.match(String(error.message), /request-error-fixture/);
    assert.ok(String(error.message).length <= 512);
    assert.equal(String(error.message).includes('PRIVATE-KEY-MATERIAL'), false);
    assert.equal(String(error.message).includes('fixture-access-key-id'), false);
    assert.equal(String(error.message).includes('vendor diagnostic'), false);
  } finally {
    for (const key of envKeys) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
  }
});

test('阿里云 DCDN 写入连接中断时返回 UNKNOWN，避免把可能成功的请求误报为失败', async () => {
  const envKeys = ['GCAC_PLUGIN_VERSION_ID', 'GCAC_PLUGIN_PACKAGE_HASH', 'GCAC_PLUGIN_MANIFEST_HASH', 'GCAC_PLUGIN_RESOURCE_HASH'];
  const previous = Object.fromEntries(envKeys.map((key) => [key, process.env[key]]));
  Object.assign(process.env, {
    GCAC_PLUGIN_VERSION_ID: pluginVersionId, GCAC_PLUGIN_PACKAGE_HASH: `sha256:${'1'.repeat(64)}`, GCAC_PLUGIN_MANIFEST_HASH: `sha256:${'2'.repeat(64)}`, GCAC_PLUGIN_RESOURCE_HASH: `sha256:${'3'.repeat(64)}`,
  });
  try {
    const executor = createPluginRunnerExecutor();
    const result = await executor.execute({
      pluginVersionId, pluginId: 'cloud.aliyun.dcdn', pluginVersion, capability: 'cloud.service.execute', actionId: 'cloud.service.execute.v1', actionContractVersion: 'v1', packageHash: `sha256:${'1'.repeat(64)}`, manifestHash: `sha256:${'2'.repeat(64)}`, resourceHash: `sha256:${'3'.repeat(64)}`,
      planDigest: 'd'.repeat(64), idempotencyKey: 'aliyun-deploy-unknown', deadlineAt: new Date(Date.now() + 10_000).toISOString(), signal: new AbortController().signal, grantRefs: ['grant-cloud'], writeEffect: true,
      input: { target: 'nas-cdn.jacksonz.cn', certificateName: 'GCAC-jacksonz', credential: { secretRefs: { accessKeyId: 'secret://cloud/access-key-id#v1', accessKeySecret: 'secret://cloud/access-key-secret#v1' } }, leafPem: '-----BEGIN CERTIFICATE-----\nLEAF\n-----END CERTIFICATE-----', privateKeyPem: '-----BEGIN PRIVATE KEY-----\nPRIVATE-KEY-MATERIAL\n-----END PRIVATE KEY-----' },
    }, {
      async call(method) {
        if (method === 'crypto.public-identifier') return { ok: true, data: { publicValue: 'fixture-access-key-id', fieldClass: 'PUBLIC_IDENTIFIER' } };
        if (method === 'crypto.hmac') return { ok: true, data: { signature: 'fixture-signature', resultEncoding: 'base64' } };
        if (method === 'http.request') throw new Error('socket closed');
        throw new Error(`unexpected host method ${method}`);
      },
    });
    assert.equal(result.success, false);
    assert.equal(result.status, 'UNKNOWN');
    const error = result.error as Record<string, unknown>;
    assert.equal(error.code, 'CLOUD_WRITE_UNKNOWN');
    assert.equal(error.mayBeUnknown, true);
  } finally {
    for (const key of envKeys) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
  }
});

test('阿里云 DCDN 发现兼容 DescribeUserDomains 的 Domains.Domain 响应', () => {
  const result = normalizeDiscoveryResponse({
    Domains: {
      Domain: [
        { DomainName: 'example.com', Region: 'cn-hangzhou', Cname: 'example.com.w.kunlunsl.com', DomainStatus: 'online' },
        { DomainName: 'example.cn', Region: 'cn-shanghai', DomainStatus: 'online' },
      ],
    },
  }, descriptor);
  assert.deepEqual(result.map((item) => ({
    stableKey: item.stableKey,
    resourceId: item.resourceId,
    resourceType: item.resourceType,
    region: item.region,
    displayName: item.displayName,
  })), [
    { stableKey: 'cloud.aliyun.dcdn:cdn.domain:example.com', resourceId: 'example.com', resourceType: 'cdn.domain', region: 'mainland', displayName: 'example.com' },
    { stableKey: 'cloud.aliyun.dcdn:cdn.domain:example.cn', resourceId: 'example.cn', resourceType: 'cdn.domain', region: 'mainland', displayName: 'example.cn' },
  ]);
  assert.equal(result[0]?.metadata?.cname, 'example.com.w.kunlunsl.com');
  assert.equal(result[0]?.metadata?.cdnRegionName, '中国大陆');
});

test('阿里云 DCDN 域名未返回 CertId 时仍声明证书更新目标', () => {
  const result = normalizeDiscoveryResponse({
    Domains: {
      Domain: [{ DomainName: 'no-cert-fact.example', Region: 'overseas', DomainStatus: 'online' }],
    },
  }, descriptor);
  assert.deepEqual(result[0]?.metadata?.certificateEndpoints, [{
    endpointKey: 'no-cert-fact.example',
    targetType: 'cloud.aliyun.dcdn.certificate',
    targetKey: 'no-cert-fact.example',
    bindingKey: 'no-cert-fact.example',
    supportedCapabilities: ['cloud.service.discover', 'certificate.deploy'],
    executionLocations: ['CONTROL_PLANE'],
  }]);
});

test('归一化资源格式优先于厂商响应格式并保留非敏感元数据', () => {
  const result = normalizeDiscoveryResponse({ resources: [{ id: 'fixture-domain', type: 'cdn.domain', region: 'cn-test', displayName: 'fixture.example', metadata: { status: 'online' } }] }, descriptor);
  assert.equal(result[0]?.provider, 'cloud.aliyun.dcdn');
  assert.equal(result[0]?.metadata?.status, 'online');
  assert.equal(result[0]?.region, 'mainland');
});

test('标准资源声明的证书端点字段会原样保留，供宿主投影 ManagedTarget', () => {
  const result = normalizeDiscoveryResponse({
    resources: [{
      id: 'fixture-endpoint',
      type: 'cdn.edge',
      region: 'global',
      displayName: 'edge.example',
      targetType: 'cloud.aliyun.dcdn.certificate',
      targetKey: 'edge.example',
      bindingKey: 'edge-certificate',
      supportedCapabilities: ['certificate.deploy'],
      executionLocations: ['CONTROL_PLANE'],
    }],
  }, descriptor);
  assert.deepEqual(result[0], {
    apiVersion: 'gcac.cloud-service/v1',
    kind: 'CloudServiceResource',
    stableKey: 'cloud.aliyun.dcdn:cdn.edge:fixture-endpoint',
    pluginId: 'cloud.aliyun.dcdn',
    pluginVersionId,
    provider: 'cloud.aliyun.dcdn',
    resourceId: 'fixture-endpoint',
    resourceType: 'cdn.edge',
    region: 'global',
    displayName: 'edge.example',
    targetType: 'cloud.aliyun.dcdn.certificate',
    targetKey: 'edge.example',
    bindingKey: 'edge-certificate',
    supportedCapabilities: ['certificate.deploy'],
    executionLocations: ['CONTROL_PLANE'],
  });
});

test('阿里云 DCDN 发现只输出 DCDN 域名，不把 ECS 区域转换为资源', () => {
  const result = normalizeDiscoveryResponse([
    { Regions: { Region: [{ RegionId: 'cn-hangzhou', LocalName: '华东1（杭州）', RegionEndpoint: 'ecs.cn-hangzhou.aliyuncs.com' }] } },
    { Domains: { Domain: [{ DomainName: 'global.example', Scope: 'overseas' }] } },
  ], descriptor);
  assert.deepEqual(result.map((item) => [item.resourceType, item.resourceId, item.region]), [
    ['cdn.domain', 'global.example', 'global'],
  ]);
  assert.equal(result[0]?.metadata?.cdnRegionName, '国际站');
});

test('阿里云 DCDN 发现解析 DescribeUserDomains 的 Domains.PageData 响应', () => {
  const result = normalizeDiscoveryResponse({
    Domains: {
      PageData: [{ DomainName: 'overseas.example', Coverage: 'overseas', DomainStatus: 'online' }],
    },
  }, descriptor);
  assert.deepEqual(result.map((item) => [item.resourceId, item.resourceType, item.region]), [
    ['overseas.example', 'cdn.domain', 'global'],
  ]);
});

test('同一 DescribeUserDomains 响应可将中国大陆与国际站域名分别归一化', () => {
  const result = normalizeDiscoveryResponse({
    Domains: {
      PageData: [
        { DomainName: 'mainland.example', Coverage: 'domestic' },
        { DomainName: 'international.example', Coverage: 'overseas' },
      ],
    },
  }, descriptor);
  assert.deepEqual(result.map((item) => [item.resourceId, item.region, item.metadata?.cdnRegionName]), [
    ['mainland.example', 'mainland', '中国大陆'],
    ['international.example', 'global', '国际站'],
  ]);
});

test('重复或大小写不同的 DCDN 域名只归一化为一个国际站实例', () => {
  const result = normalizeDiscoveryResponse({
    Domains: {
      PageData: [
        { DomainName: 'NAS-DCDN.JACKSONZ.CN', Coverage: 'overseas', DomainStatus: 'online' },
        { DomainName: 'nas-cdn.jacksonz.cn', Coverage: 'overseas', DomainStatus: 'online', CertId: 'cert-valid' },
      ],
    },
  }, descriptor);
  assert.equal(result.length, 1);
  assert.equal(result[0]?.resourceId, 'nas-cdn.jacksonz.cn');
  assert.equal((result[0]?.metadata?.certificate as Record<string, unknown>)?.providerCertificateId, 'cert-valid');
});

test('DCDN 域名未返回证书事实时仍声明证书更新端点', () => {
  const result = normalizeDiscoveryResponse({
    Domains: {
      Domain: [{ DomainName: 'certificate.example', Coverage: 'domestic', DomainStatus: 'online' }],
    },
  }, descriptor);
  assert.deepEqual(result[0]?.metadata?.certificateEndpoints, [{
    endpointKey: 'certificate.example',
    targetType: 'cloud.aliyun.dcdn.certificate',
    targetKey: 'certificate.example',
    bindingKey: 'certificate.example',
    supportedCapabilities: ['cloud.service.discover', 'certificate.deploy'],
    executionLocations: ['CONTROL_PLANE'],
  }]);
});

test('DCDN 域名响应中的 CertId 会恢复证书事实和控制面目标', () => {
  const result = normalizeDiscoveryResponse({
    Domains: {
      Domain: [{
        DomainName: 'bound.example',
        Coverage: 'domestic',
        CertId: 'cas-cert-001',
        CertificateFingerprint: 'sha256:' + 'a'.repeat(64),
        Subject: 'CN=bound.example',
        Issuer: 'CN=Example CA',
        NotBefore: '2026-01-01T00:00:00Z',
        NotAfter: '2027-01-01T00:00:00Z',
      }],
    },
  }, descriptor);
  const certificate = result[0]?.metadata?.certificate as Record<string, unknown> | undefined;
  assert.equal(certificate?.providerCertificateId, 'cas-cert-001');
  assert.equal(certificate?.fingerprintSha256, 'sha256:' + 'a'.repeat(64));
  assert.deepEqual(result[0]?.metadata?.certificateEndpoints, [{
    endpointKey: 'bound.example',
    targetType: 'cloud.aliyun.dcdn.certificate',
    targetKey: 'bound.example',
    bindingKey: 'bound.example',
    supportedCapabilities: ['cloud.service.discover', 'certificate.deploy'],
    executionLocations: ['CONTROL_PLANE'],
    metadata: { providerCertificateId: 'cas-cert-001' },
  }]);
});

test('DCDN 域名仅返回 CertId 时仍保留域名证书关联键', () => {
  const result = normalizeDiscoveryResponse({
    Domains: {
      Domain: [{ DomainName: 'cert-only.example', Coverage: 'overseas', CertId: 'cas-cert-only', CertName: 'cert-only.example' }],
    },
  }, descriptor);
  const certificate = result[0]?.metadata?.certificate as Record<string, unknown> | undefined;
  assert.equal(certificate?.providerCertificateId, 'cas-cert-only');
  assert.equal(certificate?.domainName, 'cert-only.example');
  const endpoints = result[0]?.metadata?.certificateEndpoints as Array<Record<string, unknown>> | undefined;
  assert.equal(endpoints?.[0]?.targetKey, 'cert-only.example');
});
