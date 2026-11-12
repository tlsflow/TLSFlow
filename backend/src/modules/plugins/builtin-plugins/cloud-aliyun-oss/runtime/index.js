import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const runtimeDirectory = dirname(fileURLToPath(import.meta.url));
const packageDirectory = resolve(runtimeDirectory, '..');
const packageManifest = JSON.parse(readPackageResource('manifest.json'));
const PLUGIN_ID = packageManifest.pluginId;
const PLUGIN_VERSION = packageManifest.version;
const PROVIDER = 'cloud.aliyun.oss';
// OSS 使用独立的 REST 鉴权协议；不能把 OSS GetService 当成阿里云 RPC Action。
const SIGNATURE_ALGORITHM = 'ALIYUN-OSS-HMAC-SHA1';
const CAPABILITIES = Object.freeze(packageManifest.capabilities.map((item) => item.key));
const PERMISSIONS = Object.freeze([...packageManifest.permissions]);
const OPERATION_BY_CAPABILITY = Object.freeze({
  'cloud.service.connection-test': 'connection-test',
  'cloud.service.discover': 'discover',
});
const HASH_PATTERN = /^sha256:[0-9a-f]{64}$/;

function readPackageResource(resourcePath) {
  const normalized = String(resourcePath).replaceAll('\\', '/');
  const absolute = resolve(packageDirectory, normalized);
  const relativePath = relative(packageDirectory, absolute).replaceAll('\\', '/');
  if (!normalized || normalized.startsWith('/') || normalized.includes(String.fromCharCode(0)) || relativePath === '..' || relativePath.startsWith('../')) throw new Error('插件包资源路径越界');
  return readFileSync(join(packageDirectory, relativePath), 'utf8');
}

function actionDescriptors(resourceHash) {
  const contracts = packageManifest.resources?.actionContracts;
  if (!contracts || typeof contracts !== 'object' || Array.isArray(contracts)) throw contractError('CLOUD_DESCRIPTOR_MISSING', 'Cloud 插件缺少 Action Contract 资源声明');
  const actions = Object.entries(contracts).flatMap(([actionId, resourcePath]) => {
    let contract;
    try { contract = JSON.parse(readPackageResource(String(resourcePath))); } catch { throw contractError('CLOUD_DESCRIPTOR_MISSING', `Action Contract 资源无效：${actionId}`); }
    if (!contract || typeof contract !== 'object' || Array.isArray(contract) || contract.apiVersion !== 'gcac.plugin-action-contract/v1' || contract.actionId !== actionId || !CAPABILITIES.includes(contract.capability) || contract.actionContractVersion !== 'v1' || !contract.inputSchema || !contract.outputSchema) throw contractError('CLOUD_DESCRIPTOR_MISSING', `Action Contract 内容无效：${actionId}`);
    return [Object.freeze({ actionId, capability: contract.capability, actionContractVersion: contract.actionContractVersion, inputSchemaSha256: schemaHash(contract.inputSchema), outputSchemaSha256: schemaHash(contract.outputSchema), resourceHash })];
  });
  if (actions.length === 0) throw contractError('CLOUD_DESCRIPTOR_MISSING', 'Cloud 插件没有可执行 Action Contract');
  return Object.freeze(actions);
}

export function createPluginRunnerExecutor() {
  const resourceHash = requiredDigestEnv('GCAC_PLUGIN_RESOURCE_HASH');
  const descriptor = Object.freeze({
    pluginVersionId: requiredDescriptorEnv('GCAC_PLUGIN_VERSION_ID'),
    pluginId: PLUGIN_ID,
    pluginVersion: PLUGIN_VERSION,
    capabilities: CAPABILITIES,
    actions: actionDescriptors(resourceHash),
    permissions: PERMISSIONS,
    packageHash: requiredDigestEnv('GCAC_PLUGIN_PACKAGE_HASH'),
    resourceHash,
    manifestHash: requiredDigestEnv('GCAC_PLUGIN_MANIFEST_HASH'),
  });
  return Object.freeze({ descriptor, execute: (context, hostApi) => execute(context, hostApi, descriptor) });
}

async function execute(context, hostApi, descriptor) {
  const operation = OPERATION_BY_CAPABILITY[context?.capability];
  try {
    assertContext(context, descriptor, operation);
    const input = record(context.input, 'input');
    const grantRefs = [...context.grantRefs];
    const grantId = requiredGrantRef(grantRefs[0]);
    const idempotencyKey = requiredIdempotencyKey(context.idempotencyKey);
    const credential = resolveCredential(input.credential);
    const service = await hostCloudServiceGet(hostApi, { cloudServiceRef: requiredIdentifier(input.cloudServiceRef, 'cloudServiceRef') }, grantRefs);
    const requestInput = record(input.request, 'input.request');
    const responses = [];
    for (const requestItem of normalizeRequestInputs(requestInput)) {
      const body = requestItem.body === undefined ? {} : requestItem.body;
      const request = await signRequest(hostApi, service, credential, requestItem, body, idempotencyKey, operation, grantId, grantRefs);
      responses.push(await hostHttpRequest(hostApi, request, grantRefs));
    }
    return operation === 'connection-test'
      ? readResult(operation, responses[0])
      : discoverResult(responses, descriptor);
  } catch (error) {
    return failureResult(error);
  }
}

function assertContext(context, descriptor, operation) {
  if (!context || typeof context !== 'object') throw contractError('CLOUD_CONTRACT_DENIED', '执行上下文缺失');
  if (context.pluginVersionId !== descriptor.pluginVersionId || context.pluginId !== descriptor.pluginId || context.pluginVersion !== descriptor.pluginVersion) throw contractError('CLOUD_CONTRACT_DENIED', '执行上下文身份未绑定到固定 PluginVersion');
  if (!CAPABILITIES.includes(context.capability)) throw contractError('PLUGIN_RUNNER_SCOPE_FORBIDDEN', '当前 Cloud 插件未声明该 Capability');
  if (!operation) throw contractError('CLOUD_CONTRACT_DENIED', 'Capability 未绑定到 Cloud 插件');
  if (!Array.isArray(context.grantRefs) || context.grantRefs.length === 0) throw contractError('CLOUD_CONTRACT_DENIED', 'Cloud 插件执行缺少 Grant');
  if (context.actionId !== `${context.capability}.v1` || context.actionContractVersion !== 'v1') throw contractError('CLOUD_CONTRACT_DENIED', 'Cloud Action 身份未绑定到固定合同');
  if (context.writeEffect !== false) throw contractError('CLOUD_CONTRACT_DENIED', 'Cloud 识别 Action 必须为只读');
  for (const key of ['packageHash', 'manifestHash', 'resourceHash']) if (context[key] !== descriptor[key]) throw contractError('CLOUD_CONTRACT_DENIED', '执行绑定摘要与固定 PluginVersion 不一致');
}

function readResult(operation, response) {
  const code = statusCode(response);
  const body = responseBody(response);
  if (code < 200 || code >= 300 || typeof body.Code === 'string' || typeof body.code === 'string') {
    const vendorCode = typeof body.Code === 'string' ? body.Code : typeof body.code === 'string' ? body.code : '';
    const vendorMessage = typeof body.Message === 'string' ? body.Message : typeof body.message === 'string' ? body.message : '';
    const detail = vendorCode ? `：${vendorCode}${vendorMessage ? ` ${vendorMessage}` : ''}` : '';
    throw contractError('CLOUD_READ_FAILED', `云厂商只读请求失败${detail}`);
  }
  return successResult({ provider: PROVIDER, operation, signatureAlgorithm: SIGNATURE_ALGORITHM, signatureVerified: response.signatureVerified === true, status: 'SUCCEEDED' });
}

function discoverResult(responses, descriptor) {
  if (!Array.isArray(responses) || responses.length === 0 || responses.some((response) => statusCode(response) < 200 || statusCode(response) >= 300)) throw contractError('CLOUD_DISCOVERY_FAILED', '云厂商发现请求失败');
  const outputResources = normalizeDiscoveryResponse(responses.map(responseBody), descriptor);
  return successResult({ provider: PROVIDER, operation: 'discover', signatureAlgorithm: SIGNATURE_ALGORITHM, signatureVerified: responses.every((response) => response.signatureVerified === true), status: 'SUCCEEDED', resources: outputResources });
}

export function normalizeDiscoveryResponse(body, descriptor) {
  const bodies = Array.isArray(body) ? body : [body];
  const resources = bodies.flatMap((item) => Array.isArray(item?.resources)
    ? item.resources.map((resource) => ({ source: resource, shape: 'normalized' }))
    : ossBucketItems(item).map((resource) => ({ source: resource, shape: 'aliyun-oss' })));
  return normalizeDiscoveryResources(resources, descriptor);
}

export function normalizeDiscoveryResources(resources, descriptor) {
  const normalized = resources.map(({ source, shape }, index) => {
    const resource = record(source, `resources.${index}`);
    const bucketName = shape === 'aliyun-oss'
      ? firstString(resource.Name, resource.name, resource.BucketName, resource.id)
      : '';
    const bucketRegion = shape === 'aliyun-oss'
      ? firstString(resource.Location, resource.Region, resource.region)
      : '';
    const resourceId = shape === 'aliyun-oss'
      ? requiredIdentifier(bucketName, `Buckets.Bucket.${index}.Name`).toLowerCase()
      : requiredIdentifier(resource.id, `resources.${index}.id`);
    const resourceType = shape === 'aliyun-oss'
      ? 'oss.bucket'
      : requiredIdentifier(resource.type, `resources.${index}.type`);
    const region = shape === 'aliyun-oss'
      ? normalizeRegion(bucketRegion)
      : requiredIdentifier(resource.region, `resources.${index}.region`);
    const displayName = shape === 'aliyun-oss' ? bucketName : resource.displayName;
    const metadata = shape === 'aliyun-oss'
      ? compactMetadata({
        bucket: bucketName,
        region: bucketRegion,
        creationDate: firstString(resource.CreationDate, resource.creationDate),
        endpoint: firstString(resource.ExtranetEndpoint, resource.endpoint),
      })
      : compactMetadata({
        ...(resource.metadata ?? {}),
      });
    const certificate = resourceType === 'oss.bucket'
      ? readCertificateFacts(resource, metadata)
      : undefined;
    const certificateMetadata = certificate ? { ...metadata, certificate } : metadata;
    const certificateEndpoints = resourceType === 'oss.bucket'
      ? declaredCertificateEndpoints(resource, shape, resourceId, certificateMetadata, certificate)
      : undefined;
    const normalizedMetadata = certificateEndpoints && certificateEndpoints.length > 0
      ? { ...certificateMetadata, certificateEndpoints }
      : certificateMetadata;
    const frameworkKey = typeof resource.frameworkKey === 'string' && resource.frameworkKey.trim()
      ? resource.frameworkKey.trim()
      : 'aliyun.oss';
    const frameworkDisplayName = typeof resource.frameworkDisplayName === 'string' && resource.frameworkDisplayName.trim()
      ? resource.frameworkDisplayName.trim()
      : '阿里云 OSS';
    const explicitTarget = readExplicitTarget(resource, resourceId, resourceType);
    return {
      apiVersion: 'gcac.cloud-service/v1',
      kind: 'CloudServiceResource',
      stableKey: `${descriptor.pluginId}:${resourceType}:${resourceId}`,
      pluginId: descriptor.pluginId,
      pluginVersionId: descriptor.pluginVersionId,
      provider: PROVIDER,
      resourceId,
      resourceType,
      region,
      ...(typeof displayName === 'string' && displayName.trim() ? { displayName: displayName.trim() } : {}),
      ...(frameworkKey ? { frameworkKey } : {}),
      ...(frameworkDisplayName ? { frameworkDisplayName } : {}),
      ...(explicitTarget ? explicitTarget : {}),
      ...(Object.keys(normalizedMetadata).length > 0 ? { metadata: normalizedMetadata } : {}),
    };
  });
  // 厂商分页或兼容接口可能重复返回同一域名；稳定键只允许一个实例，
  // 同时合并重复记录的元数据，优先保留包含证书事实的记录。
  const byStableKey = new Map();
  for (const item of normalized) {
    const previous = byStableKey.get(item.stableKey);
    if (!previous) {
      byStableKey.set(item.stableKey, item);
      continue;
    }
    byStableKey.set(item.stableKey, {
      ...previous,
      ...(item.displayName ? { displayName: item.displayName } : {}),
      metadata: { ...(previous.metadata ?? {}), ...(item.metadata ?? {}) },
    });
  }
  return [...byStableKey.values()];
}

function declaredCertificateEndpoints(resource, shape, resourceId, metadata, certificate) {
  const declared = metadata.certificateEndpoints;
  if (Array.isArray(declared) && declared.length > 0) {
    return declared.map((endpoint) => ({
      ...endpoint,
      // 只读包不得让旧资源元数据重新注入写能力。
      supportedCapabilities: ['cloud.service.discover'],
      executionLocations: ['CONTROL_PLANE'],
    }));
  }
  if (resource.targetType !== undefined || resource.targetKey !== undefined) {
    return [{
      endpointKey: resource.bindingKey ?? resource.targetKey,
      targetType: resource.targetType,
      targetKey: resource.targetKey,
      ...(resource.bindingKey !== undefined ? { bindingKey: resource.bindingKey } : {}),
      // 只读包不得从厂商响应透传已撤销的写能力。
      supportedCapabilities: ['cloud.service.discover'],
      executionLocations: ['CONTROL_PLANE'],
    }];
  }
  // ListBuckets 只返回桶清单，不返回 CNAME；没有明确域名时不能凭空投影证书部署目标。
  // 发现结果没有明确证书更换端点时，只投影 Framework/Site，禁止凭空制造 ManagedTarget。
  return [];
}

function readCertificateFacts(resource, metadata) {
  const nested = resource.certificate ?? resource.Certificate ?? metadata.certificate;
  const nestedRecord = nested && typeof nested === 'object' && !Array.isArray(nested) ? nested : {};
  const providerCertificateId = firstString(
    nestedRecord.providerCertificateId,
    nestedRecord.certId,
    nestedRecord.CertId,
    nestedRecord.certificateId,
    nestedRecord.CertificateId,
    resource.CertId,
    resource.CertificateId,
    resource.ServerCertificateId,
  );
  const providerCertificateName = firstString(
    nestedRecord.providerCertificateName,
    nestedRecord.certificateName,
    nestedRecord.CertName,
    nestedRecord.CertificateName,
    resource.CertName,
    resource.CertificateName,
  );
  const fingerprintSha256 = firstString(
    nestedRecord.fingerprintSha256,
    nestedRecord.FingerprintSha256,
    nestedRecord.Sha256Fingerprint,
    nestedRecord.CertificateFingerprint,
    nestedRecord.Fingerprint,
    resource.FingerprintSha256,
    resource.Sha256Fingerprint,
    resource.CertificateFingerprint,
    resource.Fingerprint,
  );
  const subject = textOrCommonName(nestedRecord.subject ?? nestedRecord.Subject ?? resource.Subject);
  const issuer = textOrCommonName(nestedRecord.issuer ?? nestedRecord.Issuer ?? resource.Issuer);
  const notBefore = firstString(nestedRecord.notBefore, nestedRecord.NotBefore, resource.NotBefore);
  const notAfter = firstString(nestedRecord.notAfter, nestedRecord.NotAfter, nestedRecord.CertExpireTime, resource.NotAfter, resource.CertExpireTime);
  const domainName = firstString(
    nestedRecord.domainName,
    nestedRecord.DomainName,
    nestedRecord.CertDomain,
    resource.DomainName,
    resource.CertDomain,
    metadata.domainName,
  );
  if (!providerCertificateId && !providerCertificateName && !fingerprintSha256 && !subject && !issuer && !notBefore && !notAfter) return undefined;
  return compactMetadata({ providerCertificateId, providerCertificateName, fingerprintSha256, subject, issuer, notBefore, notAfter, domainName });
}

function textOrCommonName(value) {
  if (typeof value === 'string' && value.trim()) return value.trim();
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const commonName = firstString(value.commonName, value.common_name, value.CN);
    if (commonName) return `CN=${commonName}`;
  }
  return '';
}

function readExplicitTarget(resource, resourceId, resourceType) {
  if (resource.targetType === undefined && resource.targetKey === undefined && resource.bindingKey === undefined
    && resource.supportedCapabilities === undefined && resource.executionLocations === undefined) return undefined;
  if (resource.targetType === undefined || resource.targetKey === undefined) {
    // OSS 资源的顶层端点会进入 certificateEndpoints；不把不完整字段继续传播到标准资源。
    if (resourceType === 'oss.bucket') return undefined;
    throw new Error(`resources.${resourceId} 的 targetType 和 targetKey 必须同时声明`);
  }
  return {
    targetType: resource.targetType,
    targetKey: resource.targetKey,
    ...(resource.bindingKey !== undefined ? { bindingKey: resource.bindingKey } : {}),
    // 只读包的端点能力固定为 Manifest 白名单中的发现能力。
    supportedCapabilities: ['cloud.service.discover'],
    executionLocations: ['CONTROL_PLANE'],
  };
}

function aliyunDomainItems(body) {
  const domains = body?.Domains;
  if (Array.isArray(domains?.PageData)) return domains.PageData;
  return Array.isArray(domains?.Domain) ? domains.Domain : [];
}

// OSS ListBuckets 返回 XML；同时接受测试夹具或代理已经归一化的 buckets 数组。
function ossBucketItems(body) {
  if (Array.isArray(body?.buckets)) return body.buckets;
  const result = body?.ListAllMyBucketsResult ?? body;
  const buckets = result?.Buckets?.Bucket ?? result?.Bucket;
  if (Array.isArray(buckets)) return buckets;
  return buckets && typeof buckets === 'object' ? [buckets] : [];
}

function firstString(...values) {
  return values.find((value) => typeof value === 'string' && value.trim())?.trim() ?? '';
}

function compactMetadata(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined && item !== null && item !== ''));
}

async function signRequest(hostApi, service, secretRefs, requestInput, body, idempotencyKey, operation, grantId, grantRefs) {
  // OSS 的只读 ListBuckets/GetService 使用 OSS V1（HMAC-SHA1）鉴权，
  // 不携带 Action/Version 等 RPC 公共参数。
  return signOssRequest(hostApi, service, secretRefs, requestInput, body, idempotencyKey, grantId, grantRefs);
}

const DEFAULT_ENDPOINT = 'https://oss.aliyuncs.com';

async function signOssRequest(hostApi, service, secretRefs, requestInput, body, idempotencyKey, grantId, grantRefs) {
  const { endpoint: serviceEndpoint } = cloudServiceScope(service);
  const endpoint = requestInput.endpoint === undefined ? serviceEndpoint : requiredEndpoint(requestInput.endpoint);
  if (endpoint !== serviceEndpoint || endpoint !== DEFAULT_ENDPOINT) throw contractError('CLOUD_SERVICE_INVALID', '阿里云 OSS 请求端点必须为固定官方端点');
  const path = requiredPath(requestInput.uri);
  if (path !== '/') throw contractError('CLOUD_INPUT_INVALID', '阿里云 OSS 只读请求路径必须为 /');
  const url = new URL(path, endpoint);
  const method = requiredMethod(requestInput.method ?? 'GET');
  if (method !== 'GET') throw contractError('CLOUD_INPUT_INVALID', '阿里云 OSS 只读请求只允许 GET');
  const query = sanitizeQuery(requestInput.query);
  for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value);
  const bodyText = method === 'GET' ? '' : stableJson(body);
  const contentType = bodyText ? 'application/json' : '';
  const contentMd5 = '';
  const date = ossTimestamp(requestInput.timestamp ?? new Date().toISOString());
  const canonicalHeaders = canonicalOssHeaders(requestInput.headers);
  const canonicalResource = canonicalOssResource(url);
  const stringToSign = `${method}\n${contentMd5}\n${contentType}\n${date}\n${canonicalHeaders}${canonicalResource}`;
  const publicIdentifier = await hostCryptoPublicIdentifier(hostApi, {
    grantId,
    secretRef: requiredSecretRef(secretRefs.accessKeyId),
    fieldClass: 'PUBLIC_IDENTIFIER',
  }, grantRefs);
  const accessKey = requiredCredential(publicIdentifier.publicValue, 'publicValue');
  const signature = await hostCryptoHmac(hostApi, {
    grantId,
    contractVersion: 'gcac.crypto-hmac/v1',
    operations: [
      { id: 'secret', op: 'secret', secretRef: requiredSecretRef(secretRefs.accessKeySecret), encoding: 'utf8' },
      { id: 'stringToSign', op: 'literal', encoding: 'utf8', value: stringToSign },
      { id: 'signature', op: 'hmac', algorithm: 'SHA-1', keyRef: 'secret', dataRef: 'stringToSign' },
    ],
    resultNodeId: 'signature',
    resultEncoding: 'base64',
  }, grantRefs);
  const signatureValue = requiredCredential(signature.signature ?? signature.signatureBase64, 'signature');
  const headers = {
    host: url.host,
    date,
    authorization: `OSS ${accessKey}:${signatureValue}`,
    ...(contentType ? { 'content-type': contentType } : {}),
  };
  return {
    provider: PLUGIN_ID,
    algorithm: SIGNATURE_ALGORITHM,
    method,
    url: url.toString(),
    path: `${url.pathname}${url.search}`,
    operationPath: url.pathname,
    headers,
    signedHeaders: Object.keys(headers),
    ...(bodyText ? { body: bodyText } : {}),
  };
}

function ossTimestamp(value) {
  if (typeof value !== 'string' || !Number.isFinite(Date.parse(value))) throw contractError('CLOUD_INPUT_INVALID', 'OSS 请求时间戳无效');
  return new Date(value).toUTCString();
}

function canonicalOssHeaders(value) {
  if (value === undefined) return '';
  const headers = record(value, 'request.headers');
  const entries = Object.entries(headers)
    .filter(([key]) => key.toLowerCase().startsWith('x-oss-'))
    .map(([key, item]) => {
      if (typeof item !== 'string' || !/^[A-Za-z0-9-]{1,128}$/.test(key)) throw contractError('CLOUD_INPUT_INVALID', 'OSS 扩展请求头无效');
      return [key.toLowerCase(), item.trim().replace(/[\t ]+/g, ' ')];
    })
    .sort(([left], [right]) => left.localeCompare(right));
  return entries.length > 0 ? `${entries.map(([key, item]) => `${key}:${item}`).join('\n')}\n` : '';
}

function canonicalOssResource(url) {
  const pathname = url.pathname || '/';
  const allowed = new Set(['acl', 'append', 'bucketInfo', 'cname', 'comp', 'continuation-token', 'cors', 'delete', 'encryption', 'inventory', 'lifecycle', 'location', 'logging', 'max-keys', 'marker', 'mimeType', 'objectInfo', 'prefix', 'qos', 'referer', 'replication', 'replicationLocation', 'requestPayment', 'response-cache-control', 'response-content-disposition', 'response-content-encoding', 'response-content-language', 'response-content-type', 'response-expires', 'restore', 'security-token', 'stat', 'tagging', 'uploadId', 'uploads', 'versionId', 'versioning', 'website']);
  const items = [...url.searchParams.entries()]
    .filter(([key]) => allowed.has(key))
    .sort(([left], [right]) => left.localeCompare(right));
  return items.length > 0 ? `${pathname}?${items.map(([key, value]) => `${key}${value === '' ? '' : `=${value}`}`).join('&')}` : pathname;
}

function normalizeRequestInputs(requestInput) {
  if (!Array.isArray(requestInput.requests) || requestInput.requests.length === 0) return [requestInput];
  return requestInput.requests.map((item, index) => record(item, `input.request.requests.${index}`));
}

async function hostData(hostApi, invoke) {
  if (!hostApi || typeof hostApi.call !== 'function') throw hostError('Host API 不可用');
  let result;
  try { result = await invoke(); } catch { throw hostError('Cloud Host API 调用失败'); }
  if (!result || result.ok !== true || !result.data || typeof result.data !== 'object' || Array.isArray(result.data)) throw hostError('Cloud Host API 返回无效结果');
  return result.data;
}

function hostCloudServiceGet(hostApi, input, grantRefs) { return hostData(hostApi, () => hostApi.call('cloudService.get', input, grantRefs)); }
function hostCryptoHmac(hostApi, input, grantRefs) { return hostData(hostApi, () => hostApi.call('crypto.hmac', input, grantRefs)); }
function hostCryptoPublicIdentifier(hostApi, input, grantRefs) { return hostData(hostApi, () => hostApi.call('crypto.public-identifier', input, grantRefs)); }
function hostHttpRequest(hostApi, input, grantRefs) {
  // 中文说明：签名阶段可以保留厂商诊断字段，但 Host API 只接收固定的 HTTP 合同字段。
  const request = {
    url: input.url,
    method: input.method,
    headers: input.headers,
    ...(input.body !== undefined ? { body: input.body } : {}),
  };
  return hostData(hostApi, () => hostApi.call('http.request', request, grantRefs));
}

function resolveCredential(value) {
  const credential = record(value, 'input.credential');
  if (credential.secretRefs !== undefined) {
    const refs = record(credential.secretRefs, 'input.credential.secretRefs');
    return {
      accessKeyId: requiredSecretRef(refs.accessKeyId),
      accessKeySecret: requiredSecretRef(refs.accessKeySecret),
    };
  }
  const legacyRef = requiredSecretRef(credential.secretRef);
  return { accessKeyId: legacyRef, accessKeySecret: legacyRef };
}

function successResult(output) { return { success: true, status: 'SUCCESS', output, warnings: [] }; }
function failureResult(error) { const item = error && typeof error === 'object' ? error : {}; const code = typeof item.code === 'string' ? item.code : 'CLOUD_PLUGIN_FAILED'; const mayBeUnknown = item.mayBeUnknown === true; return { success: false, status: mayBeUnknown ? 'UNKNOWN' : 'FAILED', output: {}, warnings: [], error: { code, message: safeErrorMessage(item.safeMessage), retryable: item.retryable === true, mayBeUnknown, secretRedacted: true } }; }
function responseBody(response) {
  if (!response || typeof response !== 'object') return {};
  if (response.body && typeof response.body === 'object' && !Array.isArray(response.body)) return response.body;
  if (typeof response.body !== 'string') return {};
  try { return JSON.parse(response.body); } catch { return parseOssXml(response.body); }
}

function parseOssXml(value) {
  const text = String(value);
  const errorCode = xmlTag(text, 'Code');
  const errorMessage = xmlTag(text, 'Message');
  const bucketBlocks = [...text.matchAll(/<(?:[A-Za-z0-9_-]+:)?Bucket\b[^>]*>([\s\S]*?)<\/(?:[A-Za-z0-9_-]+:)?Bucket>/g)];
  const buckets = bucketBlocks.map((match) => ({
    Name: xmlTag(match[1], 'Name'),
    Location: xmlTag(match[1], 'Location'),
    CreationDate: xmlTag(match[1], 'CreationDate'),
    ExtranetEndpoint: xmlTag(match[1], 'ExtranetEndpoint'),
  })).filter((item) => item.Name);
  return {
    ...(errorCode ? { Code: errorCode } : {}),
    ...(errorMessage ? { Message: errorMessage } : {}),
    ...(buckets.length > 0 ? { ListAllMyBucketsResult: { Buckets: { Bucket: buckets } }, buckets } : {}),
  };
}

function xmlTag(value, name) {
  const match = String(value).match(new RegExp(`<(?:(?:[A-Za-z0-9_-]+):)?${name}\\b[^>]*>([\\s\\S]*?)<\\/(?:(?:[A-Za-z0-9_-]+):)?${name}>`));
  return match ? match[1].trim() : '';
}
function statusCode(response) { return typeof response?.statusCode === 'number' && Number.isInteger(response.statusCode) ? response.statusCode : 0; }
function requiredDescriptorEnv(name) { const value = process.env[name]?.trim(); if (!value || !/^[A-Za-z0-9._:-]{1,256}$/.test(value)) throw contractError('CLOUD_DESCRIPTOR_MISSING', `${name} 缺失或格式无效`); return value; }
function requiredDigestEnv(name) { const value = process.env[name]?.trim(); if (!value || !HASH_PATTERN.test(value)) throw contractError('CLOUD_DESCRIPTOR_MISSING', `${name} 缺失或格式无效`); return value; }
function record(value, path) { if (!value || typeof value !== 'object' || Array.isArray(value)) throw contractError('CLOUD_INPUT_INVALID', `${path} 必须是对象`); return value; }
function cloudServiceScope(service) { const serviceRecord = record(service, 'service'); const scope = record(serviceRecord.scope, 'service.scope'); const endpoint = requiredEndpoint(scope.endpoint ?? DEFAULT_ENDPOINT); if (endpoint !== DEFAULT_ENDPOINT) throw contractError('CLOUD_SERVICE_INVALID', '阿里云 OSS CloudService 端点必须为固定官方端点'); return { endpoint }; }
function requiredIdentifier(value, path) { if (typeof value !== 'string' || !/^[A-Za-z0-9._:/-]{1,512}$/.test(value)) throw contractError('CLOUD_INPUT_INVALID', `${path} 缺少固定标识`); return value; }
function normalizeRegion(value) { const normalized = typeof value === 'string' ? value.trim().toLowerCase() : ''; return normalized || 'global'; }
function requiredGrantRef(value) { if (typeof value !== 'string' || !/^[A-Za-z0-9._:-]{1,256}$/.test(value)) throw contractError('CLOUD_CONTRACT_DENIED', 'Cloud Action Grant 格式无效'); return value; }
function requiredIdempotencyKey(value) { if (typeof value !== 'string' || value.trim().length === 0 || value.length > 512) throw contractError('CLOUD_CONTRACT_DENIED', 'Cloud Action 幂等键无效'); return value; }
function requiredSecretRef(value) { if (typeof value !== 'string' || !/^secret:\/\/[A-Za-z0-9._:/#-]{1,512}$/.test(value)) throw contractError('CLOUD_INPUT_INVALID', 'SecretRef 格式无效'); return value; }
function requiredCredential(value, path) { if (typeof value !== 'string' || value.length === 0 || value.length > 512) throw contractError('CLOUD_CREDENTIAL_INVALID', `${path} 缺失`); return value; }
function requiredEndpoint(value) { if (typeof value !== 'string' || !/^https:\/\/[^/\s]+$/i.test(value)) throw contractError('CLOUD_SERVICE_INVALID', 'Cloud Service Endpoint 无效'); return value; }
function requiredPath(value) { if (typeof value !== 'string' || !value.startsWith('/') || value.includes('..') || value.length > 2048) throw contractError('CLOUD_INPUT_INVALID', '请求路径无效'); return value; }
function requiredMethod(value) { if (typeof value !== 'string' || !['GET', 'POST'].includes(value.toUpperCase())) throw contractError('CLOUD_INPUT_INVALID', '请求方法不在固定集合'); return value.toUpperCase(); }
function sanitizeQuery(value) { if (value === undefined) return {}; const query = record(value, 'request.query'); const result = {}; for (const [key, item] of Object.entries(query)) { if (!/^[A-Za-z0-9_.-]{1,128}$/.test(key) || !['string', 'number', 'boolean'].includes(typeof item)) throw contractError('CLOUD_INPUT_INVALID', '请求查询参数无效'); result[key] = String(item); } return result; }
function aliTimestamp(value) { if (typeof value !== 'string' || !Number.isFinite(Date.parse(value))) throw contractError('CLOUD_INPUT_INVALID', '请求时间戳无效'); return new Date(value).toISOString().replace(/\.\d{3}Z$/, 'Z'); }
function canonicalQuery(query) { return Object.entries(query).sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0).map(([key, value]) => `${rfc3986(key)}=${rfc3986(String(value))}`).join('&'); }
function safeErrorMessage(value) { const message = typeof value === 'string' && value.trim() ? value.trim() : 'Cloud 插件执行失败'; return message.slice(0, 512); }
function rfc3986(value) { return encodeURIComponent(value).replace(/[!'()*]/g, (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`); }
function stableJson(value) { if (value === null || typeof value !== 'object') return JSON.stringify(value); if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`; return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableJson(value[key])}`).join(',')}}`; }
function schemaHash(schema) { return `sha256:${createHash('sha256').update(stableJson(schema)).digest('hex')}`; }
function contractError(code, safeMessage) { const error = new Error(safeMessage); error.code = code; error.safeMessage = safeMessage; error.retryable = false; error.mayBeUnknown = false; return error; }
function hostError(safeMessage) { const error = contractError('CLOUD_HOST_CALL_FAILED', safeMessage); error.retryable = true; return error; }
