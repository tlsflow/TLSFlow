import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const runtimeDirectory = dirname(fileURLToPath(import.meta.url));
const packageDirectory = resolve(runtimeDirectory, '..');
const packageManifest = JSON.parse(readPackageResource('manifest.json'));
const PLUGIN_ID = packageManifest.pluginId;
const PLUGIN_VERSION = packageManifest.version;
const PROVIDER = 'cloud.qiniu.object-storage';
const SIGNATURE_ALGORITHM = 'QINIU-HMAC-SHA1';
const CAPABILITIES = Object.freeze(packageManifest.capabilities.map((item) => item.key));
const PERMISSIONS = Object.freeze([...packageManifest.permissions]);
const OPERATIONS = Object.freeze({
  'cloud.service.connection-test': 'connection-test',
  'cloud.service.discover': 'discover',
});
const ENDPOINTS = Object.freeze({ uc: Object.freeze({ endpoint: 'https://uc.qiniuapi.com', auth: 'qiniu' }) });
const HASH_PATTERN = /^sha256:[0-9a-f]{64}$/;
const MAX_DOMAIN_LOOKUPS = 100;

function readPackageResource(resourcePath) {
  const normalized = String(resourcePath).replaceAll('\\', '/');
  const absolute = resolve(packageDirectory, normalized);
  const relativePath = relative(packageDirectory, absolute).replaceAll('\\', '/');
  if (!normalized || normalized.startsWith('/') || normalized.includes(String.fromCharCode(0)) || relativePath === '..' || relativePath.startsWith('../')) throw new Error('插件包资源路径越界');
  return readFileSync(join(packageDirectory, relativePath), 'utf8');
}

function actionDescriptors(resourceHash) {
  const contracts = packageManifest.resources?.actionContracts;
  if (!contracts || typeof contracts !== 'object' || Array.isArray(contracts)) throw contractError('QINIU_DESCRIPTOR_MISSING', '七牛对象存储插件缺少 Action Contract 资源声明');
  return Object.freeze(Object.entries(contracts).map(([actionId, resourcePath]) => {
    let contract;
    try { contract = JSON.parse(readPackageResource(String(resourcePath))); } catch { throw contractError('QINIU_DESCRIPTOR_MISSING', `Action Contract 资源无效：${actionId}`); }
    if (!contract || typeof contract !== 'object' || Array.isArray(contract) || contract.apiVersion !== 'gcac.plugin-action-contract/v1' || contract.actionId !== actionId || !CAPABILITIES.includes(contract.capability) || contract.actionContractVersion !== 'v1' || !contract.inputSchema || !contract.outputSchema) throw contractError('QINIU_DESCRIPTOR_MISSING', `Action Contract 内容无效：${actionId}`);
    return Object.freeze({ actionId, capability: contract.capability, actionContractVersion: 'v1', inputSchemaSha256: schemaHash(contract.inputSchema), outputSchemaSha256: schemaHash(contract.outputSchema), resourceHash });
  }));
}

export function createPluginRunnerExecutor() {
  const resourceHash = requiredDigestEnv('GCAC_PLUGIN_RESOURCE_HASH');
  const descriptor = Object.freeze({ pluginVersionId: requiredDescriptorEnv('GCAC_PLUGIN_VERSION_ID'), pluginId: PLUGIN_ID, pluginVersion: PLUGIN_VERSION, capabilities: CAPABILITIES, actions: actionDescriptors(resourceHash), permissions: PERMISSIONS, packageHash: requiredDigestEnv('GCAC_PLUGIN_PACKAGE_HASH'), resourceHash, manifestHash: requiredDigestEnv('GCAC_PLUGIN_MANIFEST_HASH') });
  return Object.freeze({ descriptor, execute: (context, hostApi) => execute(context, hostApi, descriptor) });
}

async function execute(context, hostApi, descriptor) {
  const operation = OPERATIONS[context?.capability];
  try {
    assertContext(context, descriptor, operation);
    const input = record(context.input, 'input');
    const refs = [...context.grantRefs];
    const grantId = requiredGrantRef(refs[0]);
    const idempotencyKey = requiredIdempotencyKey(context.idempotencyKey);
    const credential = resolveCredential(input.credential);
    await hostCloudServiceGet(hostApi, { cloudServiceRef: requiredIdentifier(input.cloudServiceRef, 'cloudServiceRef') }, refs);
    const requestInput = record(input.request, 'input.request');
    const requestItems = normalizeRequestInputs(requestInput);
    const responses = [];
    for (const requestItem of requestItems) responses.push(await performRead(hostApi, credential, requestItem, idempotencyKey, grantId, refs));
    if (operation === 'connection-test') return readResult(operation, responses[0]);
    const followups = buildDomainFollowups(responses, requestItems);
    for (const requestItem of followups) responses.push(await performRead(hostApi, credential, requestItem, idempotencyKey, grantId, refs));
    return discoverResult(responses, descriptor);
  } catch (error) {
    return failureResult(error);
  }
}

async function performRead(hostApi, credential, requestItem, idempotencyKey, grantId, refs) {
  const request = await signRequest(hostApi, credential, requestItem, requestItem.body ?? {}, idempotencyKey, grantId, refs);
  return { request: requestItem, response: await hostHttpRequest(hostApi, request, refs) };
}

function buildDomainFollowups(responses, requestItems) {
  const requested = new Set(requestItems.filter(isDomainRequest).map((item) => String(item.query.tbl).trim().toLowerCase()));
  const buckets = new Set();
  for (const item of responses) if (isBucketRequest(item.request)) extractBucketNames(responseBody(item.response)).forEach((bucket) => buckets.add(bucket));
  const pending = [...buckets].filter((bucket) => !requested.has(bucket));
  if (pending.length > MAX_DOMAIN_LOOKUPS) throw contractError('QINIU_DISCOVERY_TOO_LARGE', `七牛对象存储 Bucket 数量超过单次发现上限（${MAX_DOMAIN_LOOKUPS}）`);
  return pending.map((bucket) => ({ service: 'uc', path: '/v2/domains', method: 'GET', query: { tbl: bucket }, contentType: 'application/x-www-form-urlencoded' }));
}

function assertContext(context, descriptor, operation) {
  if (!context || typeof context !== 'object') throw contractError('QINIU_CONTRACT_DENIED', '执行上下文缺失');
  if (context.pluginVersionId !== descriptor.pluginVersionId || context.pluginId !== descriptor.pluginId || context.pluginVersion !== descriptor.pluginVersion) throw contractError('QINIU_CONTRACT_DENIED', '执行上下文身份未绑定到固定 PluginVersion');
  if (!CAPABILITIES.includes(context.capability) || !operation) throw contractError('QINIU_CONTRACT_DENIED', 'Capability 未绑定到七牛对象存储插件');
  if (!Array.isArray(context.grantRefs) || context.grantRefs.length === 0 || context.actionId !== `${context.capability}.v1` || context.actionContractVersion !== 'v1') throw contractError('QINIU_CONTRACT_DENIED', '七牛 Cloud Action 合同无效');
  if (context.writeEffect !== false) throw contractError('QINIU_CONTRACT_DENIED', '七牛对象存储插件只允许只读 Action');
  for (const key of ['packageHash', 'manifestHash', 'resourceHash']) if (context[key] !== descriptor[key]) throw contractError('QINIU_CONTRACT_DENIED', '执行绑定摘要与固定 PluginVersion 不一致');
}

function readResult(operation, envelope) {
  const body = responseBody(envelope.response);
  assertVendorSuccess(envelope.response, body, 'QINIU_READ_FAILED', '七牛云只读请求失败');
  return successResult({ provider: PROVIDER, operation, signatureAlgorithm: SIGNATURE_ALGORITHM, signatureVerified: envelope.response.signatureVerified === true, status: 'SUCCEEDED', requestId: safeVendorIdentifier(body?.requestId ?? body?.RequestId) });
}

function discoverResult(responses, descriptor) {
  if (!Array.isArray(responses) || responses.length === 0) throw contractError('QINIU_DISCOVERY_FAILED', '七牛云发现没有响应');
  for (const item of responses) assertVendorSuccess(item.response, responseBody(item.response), 'QINIU_DISCOVERY_FAILED', '七牛云发现请求失败');
  return successResult({ provider: PROVIDER, operation: 'discover', signatureAlgorithm: SIGNATURE_ALGORITHM, signatureVerified: responses.every((item) => item.response.signatureVerified === true), status: 'SUCCEEDED', resources: normalizeDiscoveryResponse(responses, descriptor) });
}

/** Kodo /buckets 与 /v2/domains 均返回字符串数组；只归一化 Bucket 和域名，不生成证书资源。 */
export function normalizeDiscoveryResponse(input, descriptor) {
  const entries = normalizeEntries(input);
  const candidates = entries.flatMap((entry) => classifyEntry(entry));
  const normalized = candidates.map((item, index) => normalizeResource(item.source, item.shape, descriptor, index, item.bucket));
  const result = new Map();
  for (const item of normalized) {
    const previous = result.get(item.stableKey);
    result.set(item.stableKey, previous ? { ...previous, metadata: { ...(previous.metadata ?? {}), ...(item.metadata ?? {}) } } : item);
  }
  return [...result.values()];
}

function normalizeEntries(input) {
  if (!Array.isArray(input)) return [toEntry(input)];
  if (input.some(isEnvelope)) return input.map(toEntry);
  return [toEntry(input)];
}
function toEntry(value) {
  if (isEnvelope(value)) return { request: value.request, body: responseBody(value.response), response: value.response };
  if (isHttpResponse(value)) return { body: responseBody(value), response: value };
  return { body: value };
}
function classifyEntry(entry) {
  const path = entry.request?.path;
  if (path === '/v2/domains') {
    const requestBucket = firstString(entry.request?.query?.tbl);
    return domainValues(entry.body).map((value) => ({ source: value.value, shape: 'domain', bucket: value.bucket || requestBucket }));
  }
  if (path === '/buckets' || !path) return bucketValues(entry.body).map((value) => ({ source: value, shape: 'bucket' }));
  return [];
}
function bucketValues(body) { return Array.isArray(body) ? body : isRecord(body) && Array.isArray(body.buckets) ? body.buckets : []; }
function domainValues(body) { const values = Array.isArray(body) ? body : isRecord(body) && Array.isArray(body.domains) ? body.domains : []; return values.map((value) => typeof value === 'string' ? { value } : { value: firstString(value?.domain, value?.name, value?.Domain), bucket: firstString(value?.bucket, value?.bucketName) || undefined }); }
function extractBucketNames(body) { return bucketValues(body).map((value, index) => requiredBucketName(typeof value === 'string' ? value : firstString(value?.name, value?.bucket, value?.bucketName), `buckets.${index}`)); }

function normalizeResource(source, shape, descriptor, index, bucket) {
  if (shape === 'bucket') {
    const name = requiredBucketName(typeof source === 'string' ? source : firstString(source?.name, source?.bucket, source?.bucketName), `buckets.${index}`);
    const region = normalizeRegion(source?.region);
    return baseResource(descriptor, 'object-storage.bucket', name, name, region, compactMetadata({ bucket: name, region: source?.region, endpoint: firstString(source?.endpoint) }));
  }
  const domain = requiredDomainName(typeof source === 'string' ? source : firstString(source?.domain, source?.name, source?.Domain), `domains.${index}`);
  return baseResource(descriptor, 'object-storage.domain', domain, domain, normalizeRegion(source?.region), compactMetadata({ domainName: domain, bucket: firstString(source?.bucket, source?.bucketName, bucket), cname: firstString(source?.cname), status: firstString(source?.status) }));
}
function baseResource(descriptor, resourceType, resourceId, displayName, region, metadata) { return { apiVersion: 'gcac.cloud-service/v1', kind: 'CloudServiceResource', stableKey: `${descriptor.pluginId}:${resourceType}:${resourceId}`, pluginId: descriptor.pluginId, pluginVersionId: descriptor.pluginVersionId, provider: PROVIDER, resourceId, resourceType, region, displayName, frameworkKey: 'object-storage.qiniu', frameworkDisplayName: 'Qiniu Kodo Object Storage', ...(Object.keys(metadata).length ? { metadata } : {}) }; }

async function signRequest(hostApi, credential, requestInput, body, _idempotencyKey, grantId, refs) {
  const service = requiredService(requestInput.service ?? 'uc');
  const config = ENDPOINTS[service];
  if (requestInput.authOverride !== undefined) throw contractError('QINIU_INPUT_INVALID', '七牛对象存储认证模式由插件固定为 Qiniu');
  const path = requiredPath(requestInput.path ?? '/buckets');
  const url = new URL(path, config.endpoint);
  if (isRecord(requestInput.query)) Object.entries(requestInput.query).forEach(([key, value]) => url.searchParams.set(key, String(value ?? '')));
  const method = requiredMethod(requestInput.method ?? 'GET');
  assertKodoRoute(service, path, method, url);
  const contentType = firstString(requestInput.contentType) || 'application/x-www-form-urlencoded';
  const bodyText = typeof requestInput.bodyText === 'string' ? requestInput.bodyText : stableJson(body);
  const qiniuDate = requiredQiniuDate(requestInput.timestamp);
  const headers = { host: url.host, 'content-type': contentType, 'x-qiniu-date': qiniuDate };
  const canonicalHeaders = Object.entries(headers).filter(([key]) => key !== 'host').sort(([left], [right]) => left.localeCompare(right)).map(([key, value]) => `${headerName(key)}: ${value}`).join('\n');
  const data = `${method} ${url.pathname}${url.search}\nHost: ${url.host}\n${canonicalHeaders}\n\n${method === 'GET' ? '' : bodyText}`;
  const access = await hostCryptoPublicIdentifier(hostApi, { grantId, secretRef: credential.accessKey, fieldClass: 'PUBLIC_IDENTIFIER' }, refs);
  const ak = requiredCredential(access.publicValue, 'publicValue');
  const signature = await hostCryptoHmac(hostApi, { grantId, contractVersion: 'gcac.crypto-hmac/v1', operations: [{ id: 'secret', op: 'secret', secretRef: credential.secretKey, encoding: 'utf8' }, { id: 'data', op: 'literal', encoding: 'utf8', value: data }, { id: 'signature', op: 'hmac', algorithm: 'SHA-1', keyRef: 'secret', dataRef: 'data' }], resultNodeId: 'signature', resultEncoding: 'base64' }, refs);
  const token = `${ak}:${qiniuUrlSafeBase64(requiredCredential(signature.signature ?? signature.signatureBase64, 'signature'))}`;
  return { provider: PLUGIN_ID, algorithm: SIGNATURE_ALGORITHM, method, url: url.toString(), path: `${url.pathname}${url.search}`, headers: { authorization: `Qiniu ${token}`, ...headers }, signedHeaders: Object.keys(headers), body: '' };
}
function assertKodoRoute(service, path, method, url) { let decoded; try { decoded = decodeURIComponent(path); } catch { throw contractError('QINIU_INPUT_INVALID', '七牛请求路径编码无效'); } if (service !== 'uc' || method !== 'GET') throw contractError('QINIU_INPUT_INVALID', '七牛对象存储只允许 uc Kodo GET 请求'); const keys = [...url.searchParams.keys()]; if (decoded === '/buckets' && keys.every((key) => key === 'tagCondition')) return; if (decoded === '/v2/domains' && keys.length === 1 && keys[0] === 'tbl') { requiredBucketName(url.searchParams.get('tbl'), 'query.tbl'); return; } throw contractError('QINIU_INPUT_INVALID', '七牛对象存储请求未匹配官方 Kodo 只读端点'); }
function headerName(value) { return value.split('-').map((part) => part ? `${part[0].toUpperCase()}${part.slice(1)}` : part).join('-'); }
function qiniuUrlSafeBase64(value) { return value.replaceAll('+', '-').replaceAll('/', '_'); }

function hostData(hostApi, invoke) { return Promise.resolve().then(invoke).catch(() => { throw hostError('Cloud Host API 调用失败'); }).then((result) => { if (!result || result.ok !== true || result.data === undefined || result.data === null || typeof result.data !== 'object') throw hostError('Cloud Host API 返回无效结果'); return result.data; }); }
function hostCloudServiceGet(hostApi, input, refs) { return hostData(hostApi, () => hostApi.call('cloudService.get', input, refs)); }
function hostCryptoHmac(hostApi, input, refs) { return hostData(hostApi, () => hostApi.call('crypto.hmac', input, refs)); }
function hostCryptoPublicIdentifier(hostApi, input, refs) { return hostData(hostApi, () => hostApi.call('crypto.public-identifier', input, refs)); }
function hostHttpRequest(hostApi, input, refs) { return hostData(hostApi, () => hostApi.call('http.request', { url: input.url, method: input.method, headers: input.headers, body: input.body }, refs)); }
function resolveCredential(value) { const refs = record(record(value, 'input.credential').secretRefs, 'input.credential.secretRefs'); return { accessKey: requiredSecretRef(refs.accessKey), secretKey: requiredSecretRef(refs.secretKey) }; }
function normalizeRequestInputs(input) { return Array.isArray(input.requests) && input.requests.length ? input.requests.map((item, index) => record(item, `input.request.requests.${index}`)) : [input]; }
function isBucketRequest(request) { return request?.service === 'uc' && request?.path === '/buckets'; }
function isDomainRequest(request) { return request?.service === 'uc' && request?.path === '/v2/domains' && request?.query?.tbl; }
function isEnvelope(value) { return isRecord(value) && ('response' in value || 'request' in value && 'body' in value); }
function isHttpResponse(value) { return isRecord(value) && ('statusCode' in value || 'body' in value); }
function assertVendorSuccess(response, body, code, message) { const vendorCode = isRecord(body) ? body.code ?? body.error ?? body.Response?.Error?.Code : undefined; if (statusCode(response) < 200 || statusCode(response) >= 300 || (typeof vendorCode === 'number' && vendorCode !== 200) || (typeof vendorCode === 'string' && vendorCode)) throw contractError(code, `${message}${safeVendorIdentifier(vendorCode) ? `：${safeVendorIdentifier(vendorCode)}` : ''}`); }
function responseBody(response) { if (!response || typeof response !== 'object') return {}; if ('body' in response) { if (Array.isArray(response.body)) return response.body; if (response.body && typeof response.body === 'object') return response.body; if (typeof response.body === 'string') { try { return JSON.parse(response.body); } catch { return {}; } } } return response; }
function statusCode(response) { return typeof response?.statusCode === 'number' ? response.statusCode : 0; }
function successResult(output) { return { success: true, status: 'SUCCESS', output, warnings: [] }; }
function failureResult(error) { const item = error && typeof error === 'object' ? error : {}; return { success: false, status: item.mayBeUnknown === true ? 'UNKNOWN' : 'FAILED', output: {}, warnings: [], error: { code: typeof item.code === 'string' ? item.code : 'QINIU_PLUGIN_FAILED', message: safeErrorMessage(item.safeMessage), retryable: item.retryable === true, mayBeUnknown: item.mayBeUnknown === true, secretRedacted: true } }; }
function requiredDescriptorEnv(name) { const value = process.env[name]?.trim(); if (!value || !/^[A-Za-z0-9._:-]{1,256}$/.test(value)) throw contractError('QINIU_DESCRIPTOR_MISSING', `${name} 缺失或格式无效`); return value; }
function requiredDigestEnv(name) { const value = process.env[name]?.trim(); if (!value || !HASH_PATTERN.test(value)) throw contractError('QINIU_DESCRIPTOR_MISSING', `${name} 缺失或格式无效`); return value; }
function record(value, path) { if (!value || typeof value !== 'object' || Array.isArray(value)) throw contractError('QINIU_INPUT_INVALID', `${path} 必须是对象`); return value; }
function isRecord(value) { return Boolean(value && typeof value === 'object' && !Array.isArray(value)); }
function requiredService(value) { if (typeof value !== 'string' || !Object.hasOwn(ENDPOINTS, value)) throw contractError('QINIU_INPUT_INVALID', '七牛对象存储服务不在固定集合'); return value; }
function requiredPath(value) { if (typeof value !== 'string' || !value.startsWith('/') || value.length > 2048 || value.includes('..') || /[\s#?]/.test(value)) throw contractError('QINIU_INPUT_INVALID', '七牛请求路径无效'); return value; }
function requiredGrantRef(value) { if (typeof value !== 'string' || !/^[A-Za-z0-9._:-]{1,256}$/.test(value)) throw contractError('QINIU_CONTRACT_DENIED', 'Grant 格式无效'); return value; }
function requiredIdempotencyKey(value) { if (typeof value !== 'string' || !value.trim() || value.length > 512) throw contractError('QINIU_CONTRACT_DENIED', '幂等键无效'); return value; }
function requiredSecretRef(value) { if (typeof value !== 'string' || !/^secret:\/\/[A-Za-z0-9._:/#-]{1,512}$/.test(value)) throw contractError('QINIU_INPUT_INVALID', 'SecretRef 格式无效'); return value; }
function requiredCredential(value, path) { if (typeof value !== 'string' || !value || value.length > 512) throw contractError('QINIU_CREDENTIAL_INVALID', `${path} 缺失`); return value; }
function requiredBucketName(value, path = 'bucket') { if (typeof value !== 'string' || !/^[a-z0-9](?:[a-z0-9-]{1,61}[a-z0-9])$/.test(value.trim().toLowerCase())) throw contractError('QINIU_INPUT_INVALID', `${path} Bucket 名称无效`); return value.trim().toLowerCase(); }
function requiredDomainName(value, path = 'domain') { if (typeof value !== 'string' || !/^(?=.{1,253}$)(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z]{2,63}$/.test(value.trim())) throw contractError('QINIU_INPUT_INVALID', `${path} 域名无效`); return value.trim().toLowerCase(); }
function requiredMethod(value) { const method = String(value).toUpperCase(); if (method !== 'GET') throw contractError('QINIU_INPUT_INVALID', '七牛对象存储只允许 GET 发现请求'); return method; }
function requiredQiniuDate(value) { if (value === undefined) return new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z'); if (typeof value !== 'string' || (!/^\d{8}T\d{6}Z$/.test(value) && !Number.isFinite(Date.parse(value)))) throw contractError('QINIU_INPUT_INVALID', '七牛请求时间戳无效'); return /^\d{8}T\d{6}Z$/.test(value) ? value : new Date(value).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z'); }
function normalizeRegion(value) { const normalized = typeof value === 'string' ? value.trim().toLowerCase() : ''; return normalized || 'global'; }
function firstString(...values) { return values.find((value) => typeof value === 'string' && value.trim())?.trim() ?? ''; }
function compactMetadata(value) { if (!value || typeof value !== 'object' || Array.isArray(value)) return {}; return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined && item !== null && item !== '')); }
function safeVendorIdentifier(value) { return typeof value === 'string' && /^[A-Za-z0-9._:-]{1,128}$/.test(value.trim()) ? value.trim() : ''; }
function safeErrorMessage(value) { return (typeof value === 'string' && value.trim() ? value.trim() : '七牛对象存储插件执行失败').slice(0, 512); }
function stableJson(value) { if (value === null || typeof value !== 'object') return JSON.stringify(value); if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`; return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableJson(value[key])}`).join(',')}}`; }
function sha256Hex(value) { return createHash('sha256').update(value).digest('hex'); }
function schemaHash(schema) { return `sha256:${sha256Hex(stableJson(schema))}`; }
function contractError(code, safeMessage) { const error = new Error(safeMessage); error.code = code; error.safeMessage = safeMessage; error.retryable = false; error.mayBeUnknown = false; return error; }
function hostError(message) { const error = contractError('QINIU_HOST_CALL_FAILED', message); error.retryable = true; return error; }
