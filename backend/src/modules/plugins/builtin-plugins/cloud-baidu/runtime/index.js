import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const runtimeDirectory = dirname(fileURLToPath(import.meta.url));
const packageDirectory = resolve(runtimeDirectory, '..');
const packageManifest = JSON.parse(readPackageResource('manifest.json'));
const PLUGIN_ID = packageManifest.pluginId;
const PLUGIN_VERSION = packageManifest.version;
const PROVIDER = 'cloud.baidu';
const SIGNATURE_ALGORITHM = 'BAIDU-BCE-AUTH-V1-HMAC-SHA256';
const DEFAULT_ENDPOINT = 'https://cdn.baidubce.com';
const CAPABILITIES = Object.freeze(packageManifest.capabilities.map((item) => item.key));
const PERMISSIONS = Object.freeze([...packageManifest.permissions]);
const OPERATION_BY_CAPABILITY = Object.freeze({
  'cloud.service.connection-test': 'connection-test',
  'cloud.service.discover': 'discover',
  'cloud.service.execute': 'certificate.deploy',
  'certificate.deploy': 'certificate.deploy',
});
const WRITE_CAPABILITIES = new Set(['cloud.service.execute', 'certificate.deploy']);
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
    if (context?.capability === 'certificate.deploy') throw contractError('PLUGIN_RUNNER_SCOPE_FORBIDDEN', '百度智能云证书部署必须由 cloud.service.execute 原子 Action 执行');
    if (!operation) throw contractError('PLUGIN_RUNNER_SCOPE_FORBIDDEN', 'Cloud Runner 未声明该能力');
    assertContext(context, descriptor, operation);
    const input = record(context.input, 'input');
    const grantRefs = [...context.grantRefs];
    const grantId = requiredGrantRef(grantRefs[0]);
    const idempotencyKey = requiredIdempotencyKey(context.idempotencyKey);
    const credential = resolveCredential(input.credential);
    if (WRITE_CAPABILITIES.has(context.capability)) return await deployCertificate(hostApi, credential, input, idempotencyKey, grantId, grantRefs);

    await hostCloudServiceGet(hostApi, { cloudServiceRef: requiredIdentifier(input.cloudServiceRef, 'cloudServiceRef') }, grantRefs);
    const requestInput = record(input.request, 'input.request');
    const body = requestInput.body === undefined ? {} : requestInput.body;
    const request = await signRequest(hostApi, credential, requestInput, body, grantId, grantRefs);
    const response = await hostReadHttpRequest(hostApi, request, grantRefs);
    return operation === 'connection-test' ? readResult(operation, response) : discoverResult(response, descriptor);
  } catch (error) {
    return failureResult(error);
  }
}

function assertContext(context, descriptor, operation) {
  if (!context || typeof context !== 'object') throw contractError('CLOUD_CONTRACT_DENIED', '执行上下文缺失');
  if (context.pluginVersionId !== descriptor.pluginVersionId || context.pluginId !== descriptor.pluginId || context.pluginVersion !== descriptor.pluginVersion) throw contractError('CLOUD_CONTRACT_DENIED', '执行上下文身份未绑定到固定 PluginVersion');
  if (!CAPABILITIES.includes(context.capability) || !operation) throw contractError('CLOUD_CONTRACT_DENIED', 'Capability 未绑定到百度智能云插件');
  if (!Array.isArray(context.grantRefs) || context.grantRefs.length === 0) throw contractError('CLOUD_CONTRACT_DENIED', 'Cloud 插件执行缺少 Grant');
  if (context.actionId !== `${context.capability}.v1` || context.actionContractVersion !== 'v1') throw contractError('CLOUD_CONTRACT_DENIED', 'Cloud Action 身份未绑定到固定合同');
  if (context.writeEffect !== WRITE_CAPABILITIES.has(context.capability)) throw contractError('CLOUD_CONTRACT_DENIED', 'Cloud Action 写入效果声明不匹配');
  for (const key of ['packageHash', 'manifestHash', 'resourceHash']) if (context[key] !== descriptor[key]) throw contractError('CLOUD_CONTRACT_DENIED', '执行绑定摘要与固定 PluginVersion 不一致');
}

function readResult(operation, response) {
  assertBaiduHttpSuccess(response, 'CLOUD_READ_FAILED', '百度智能云只读请求失败');
  return successResult({ provider: PROVIDER, operation, signatureAlgorithm: SIGNATURE_ALGORITHM, signatureVerified: response.signatureVerified === true, status: 'SUCCEEDED' });
}

function discoverResult(response, descriptor) {
  assertBaiduHttpSuccess(response, 'CLOUD_DISCOVERY_FAILED', '百度智能云发现请求失败');
  const body = responseBody(response);
  const resources = Array.isArray(body.resources) ? body.resources : Array.isArray(body.result?.resources) ? body.result.resources : Array.isArray(body.domains) ? body.domains.map((item) => ({ ...item, id: item.id ?? item.name, type: item.type ?? 'cdn.domain' })) : [];
  const outputResources = resources.map((item, index) => {
    const resource = record(item, `resources.${index}`);
    const resourceId = requiredIdentifier(String(resource.id ?? resource.domain ?? resource.name ?? ''), `resources.${index}.id`);
    const resourceType = requiredIdentifier(String(resource.type ?? 'cdn.domain'), `resources.${index}.type`);
    const region = requiredIdentifier(String(resource.region ?? 'global'), `resources.${index}.region`);
    const domain = firstString(resource.domain, resource.name, resourceId);
    const isCertificateTarget = resourceType === 'cdn.domain' && /^(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z]{2,63}$/.test(domain);
    const certificateEndpoint = isCertificateTarget
      ? { endpointKey: domain, targetType: 'cloud.baidu.certificate', targetKey: domain, bindingKey: resourceId, supportedCapabilities: ['cloud.service.discover', 'certificate.deploy'], executionLocations: ['CONTROL_PLANE'] }
      : undefined;
    return { apiVersion: 'gcac.cloud-service/v1', kind: 'CloudServiceResource', stableKey: `${descriptor.pluginId}:${resourceType}:${resourceId}`, pluginId: descriptor.pluginId, pluginVersionId: descriptor.pluginVersionId, provider: PROVIDER, resourceId, resourceType, region, ...(domain ? { displayName: domain } : {}), ...(certificateEndpoint ? { targetType: certificateEndpoint.targetType, targetKey: certificateEndpoint.targetKey, bindingKey: certificateEndpoint.bindingKey, supportedCapabilities: certificateEndpoint.supportedCapabilities, executionLocations: certificateEndpoint.executionLocations, metadata: { certificateEndpoints: [certificateEndpoint] } } : {}) };
  });
  return successResult({ provider: PROVIDER, operation: 'discover', signatureAlgorithm: SIGNATURE_ALGORITHM, signatureVerified: response.signatureVerified === true, status: 'SUCCEEDED', resources: outputResources });
}

/**
 * 百度智能云 BCE V1：先用 SK 派生 signKey，再用 signKey 对 canonical request 做第二次 HMAC。
 * 两次 HMAC 都在插件内编排，宿主只执行通用密码学节点，不接收派生密钥明文。
 */
async function signRequest(hostApi, credential, requestInput, body, grantId, grantRefs, internal = false) {
  const endpoint = requestInput.endpoint === undefined ? DEFAULT_ENDPOINT : requiredEndpoint(requestInput.endpoint);
  assertBaiduEndpoint(endpoint);
  const path = requiredPath(requestInput.uri ?? '/');
  const url = new URL(path, endpoint);
  const method = requiredMethod(requestInput.method ?? 'GET');
  assertBaiduRoute(url.pathname, method, internal);
  const queryObject = sanitizeQuery(requestInput.query);
  const canonicalQueryString = canonicalQuery(queryObject);
  const canonicalUri = canonicalUriPath(url.pathname);
  const bodyText = ['GET', 'HEAD', 'DELETE'].includes(method) ? '' : stableJson(body);
  const headers = method === 'GET' || method === 'HEAD' || method === 'DELETE' ? { host: url.host } : { 'content-type': 'application/json', host: url.host };
  const canonicalHeaders = canonicalHeadersText(headers);
  const signedHeaders = Object.keys(headers).map((key) => key.toLowerCase()).sort().join(';');
  const canonicalRequest = `${method}\n${canonicalUri}\n${canonicalQueryString}\n${canonicalHeaders}`;
  const timestamp = baiduTimestamp(requestInput.timestamp ?? new Date().toISOString());
  const expiration = requiredExpiration(requestInput.expiration);
  const access = await hostCryptoPublicIdentifier(hostApi, { grantId, secretRef: credential.accessKey, fieldClass: 'PUBLIC_IDENTIFIER' }, grantRefs);
  const accessKey = requiredCredential(access.publicValue, 'publicValue');
  const signKeyInfo = `bce-auth-v1/${accessKey}/${timestamp}/${expiration}`;
  const signKeyResult = await hostCryptoHmac(hostApi, {
    grantId,
    contractVersion: 'gcac.crypto-hmac/v1',
    operations: [
      { id: 'secret', op: 'secret', secretRef: credential.secretKey, encoding: 'utf8' },
      { id: 'signKeyInfo', op: 'literal', encoding: 'utf8', value: signKeyInfo },
      { id: 'signKey', op: 'hmac', algorithm: 'SHA-256', keyRef: 'secret', dataRef: 'signKeyInfo' },
    ],
    resultNodeId: 'signKey',
    resultEncoding: 'hex',
  }, grantRefs);
  const signKeyHex = requiredCredential(signKeyResult.signature, 'signKey');
  const signatureResult = await hostCryptoHmac(hostApi, {
    grantId,
    contractVersion: 'gcac.crypto-hmac/v1',
    operations: [
      { id: 'signKey', op: 'literal', encoding: 'utf8', value: signKeyHex },
      { id: 'canonicalRequest', op: 'literal', encoding: 'utf8', value: canonicalRequest },
      { id: 'signature', op: 'hmac', algorithm: 'SHA-256', keyRef: 'signKey', dataRef: 'canonicalRequest' },
    ],
    resultNodeId: 'signature',
    resultEncoding: 'hex',
  }, grantRefs);
  const signature = requiredCredential(signatureResult.signature, 'signature');
  const authorization = `bce-auth-v1/${accessKey}/${timestamp}/${expiration}/${signedHeaders}/${signature}`;
  return { provider: PLUGIN_ID, algorithm: SIGNATURE_ALGORITHM, method, url: `${endpoint.replace(/\/$/, '')}${url.pathname}${canonicalQueryString ? `?${canonicalQueryString}` : ''}`, path: url.pathname, query: queryObject, headers: { authorization, ...headers }, signedHeaders: signedHeaders.split(';'), body: bodyText };
}

async function deployCertificate(hostApi, credential, input, idempotencyKey, grantId, grantRefs) {
  const target = requiredDomainName(input.target);
  const certificate = record(input.certificate ?? input, 'input.certificate');
  const leafPem = requiredPem(certificate.leafPem, 'leafPem');
  const chainPem = certificate.orderedChainPem ? requiredPem(certificate.orderedChainPem, 'orderedChainPem') : '';
  const privateKeyPem = requiredPem(certificate.privateKeyPem, 'privateKeyPem');
  const certificateName = versionedCertificateName(input.certificateName ?? target.replace(/[^A-Za-z0-9._-]/g, '-'), idempotencyKey);
  const body = { certificate: { certName: certificateName, certServerData: leafPem, certPrivateData: privateKeyPem, certLinkData: chainPem }, httpsEnable: 'ON' };
  // BCE CDN PutCert 的 HTTP 等价动作是 PUT /v2/{domain}/certificates；不要沿用模板的泛化 JSON 字段。
  const request = await signRequest(hostApi, credential, { uri: `/v2/${encodeURIComponent(target)}/certificates`, method: 'PUT' }, body, grantId, grantRefs, true);
  const response = await hostWriteHttpRequest(hostApi, request, grantRefs);
  assertBaiduHttpSuccess(response, 'CLOUD_WRITE_FAILED', '百度智能云 CDN 证书部署失败');
  const responseData = responseBody(response);
  const certificateId = firstString(responseData.certId, responseData.certificateId, responseData.result?.certId, responseData.result?.certificateId);
  return successResult({ provider: PROVIDER, operation: 'certificate.deploy', status: 'ACCEPTED', target, ...(certificateId ? { certificateId } : {}), certificateName }, { provider: PROVIDER, operation: 'PutCert', method: 'PUT', path: `/v2/${target}/certificates`, target });
}

async function hostReadHttpRequest(hostApi, input, grantRefs) {
  try { return await hostData(hostApi, () => hostApi.call('http.request', { url: input.url, method: input.method, headers: input.headers, body: input.body }, grantRefs)); } catch { throw hostError('百度智能云只读请求失败'); }
}
async function hostWriteHttpRequest(hostApi, input, grantRefs) {
  try { return await hostData(hostApi, () => hostApi.call('http.request', { url: input.url, method: input.method, headers: input.headers, body: input.body }, grantRefs)); } catch { throw unknownWriteError('百度智能云 CDN 写请求结果未知'); }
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
function resolveCredential(value) { const credential = record(value, 'input.credential'); if (credential.secretRefs && typeof credential.secretRefs === 'object') return { accessKey: requiredSecretRef(credential.secretRefs.accessKey), secretKey: requiredSecretRef(credential.secretRefs.secretKey) }; const legacy = requiredSecretRef(credential.secretRef); return { accessKey: legacy, secretKey: legacy }; }
function assertBaiduHttpSuccess(response, code, message) { if (statusCode(response) < 200 || statusCode(response) >= 300) throw contractError(code, message); }
function responseBody(response) { if (!response || typeof response !== 'object') return {}; if (response.body && typeof response.body === 'object' && !Array.isArray(response.body)) return response.body; if (typeof response.body === 'string') { try { return JSON.parse(response.body); } catch { return {}; } } return {}; }
function statusCode(response) { return typeof response?.statusCode === 'number' && Number.isInteger(response.statusCode) ? response.statusCode : 0; }
function successResult(output) { return { success: true, status: 'SUCCESS', output, warnings: [] }; }
function failureResult(error) { const item = error && typeof error === 'object' ? error : {}; const unknown = item.mayBeUnknown === true; return { success: false, status: unknown ? 'UNKNOWN' : 'FAILED', output: {}, warnings: [], error: { code: typeof item.code === 'string' ? item.code : 'CLOUD_PLUGIN_FAILED', message: typeof item.safeMessage === 'string' ? item.safeMessage : '百度智能云插件执行失败', retryable: item.retryable === true, mayBeUnknown: unknown, secretRedacted: true } }; }
function requiredDescriptorEnv(name) { const value = process.env[name]?.trim(); if (!value || !/^[A-Za-z0-9._:-]{1,256}$/.test(value)) throw contractError('CLOUD_DESCRIPTOR_MISSING', `${name} 缺失或格式无效`); return value; }
function requiredDigestEnv(name) { const value = process.env[name]?.trim(); if (!value || !HASH_PATTERN.test(value)) throw contractError('CLOUD_DESCRIPTOR_MISSING', `${name} 缺失或格式无效`); return value; }
function record(value, path) { if (!value || typeof value !== 'object' || Array.isArray(value)) throw contractError('CLOUD_INPUT_INVALID', `${path} 必须是对象`); return value; }
function requiredIdentifier(value, path) { if (typeof value !== 'string' || !/^[A-Za-z0-9._:/-]{1,512}$/.test(value)) throw contractError('CLOUD_INPUT_INVALID', `${path} 缺少固定标识`); return value; }
function requiredGrantRef(value) { if (typeof value !== 'string' || !/^[A-Za-z0-9._:-]{1,256}$/.test(value)) throw contractError('CLOUD_CONTRACT_DENIED', 'Cloud Action Grant 格式无效'); return value; }
function requiredIdempotencyKey(value) { if (typeof value !== 'string' || value.trim().length === 0 || value.length > 512) throw contractError('CLOUD_CONTRACT_DENIED', 'Cloud Action 幂等键无效'); return value; }
function requiredSecretRef(value) { if (typeof value !== 'string' || !/^secret:\/\/[A-Za-z0-9._:/#-]{1,512}$/.test(value)) throw contractError('CLOUD_INPUT_INVALID', 'SecretRef 格式无效'); return value; }
function requiredCredential(value, path) { if (typeof value !== 'string' || value.length === 0 || value.length > 2048) throw contractError('CLOUD_CREDENTIAL_INVALID', `${path} 缺失`); return value; }
function requiredPem(value, path) { if (typeof value !== 'string' || !value.includes('-----BEGIN')) throw contractError('CLOUD_ARTIFACT_INVALID', `${path} 缺失或格式无效`); return value.trim(); }
function requiredDomainName(value) { if (typeof value !== 'string' || !/^(?:\*\.)?(?=.{1,253}$)(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z]{2,63}$/.test(value.trim())) throw contractError('CLOUD_INPUT_INVALID', 'target 域名无效'); return value.trim().toLowerCase(); }
function requiredEndpoint(value) { if (typeof value !== 'string' || !/^https:\/\/[^/\s]+$/i.test(value)) throw contractError('CLOUD_SERVICE_INVALID', 'Cloud Service Endpoint 无效'); return value; }
function assertBaiduEndpoint(value) { if (value !== DEFAULT_ENDPOINT) throw contractError('CLOUD_SERVICE_INVALID', '百度智能云插件只允许固定 CDN 官方端点'); }
function assertBaiduRoute(path, method, internal) {
  if (!internal && method === 'GET' && path === '/v2/domain') return;
  if (internal && method === 'PUT' && /^\/v2\/(?:\*\.)?(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z]{2,63}\/certificates$/.test(path)) return;
  throw contractError('CLOUD_INPUT_INVALID', '百度智能云请求未匹配插件声明的官方端点和动作');
}
function requiredPath(value) { if (typeof value !== 'string' || !value.startsWith('/') || value.includes('..') || /[\s#?]/.test(value) || value.length > 2048) throw contractError('CLOUD_INPUT_INVALID', '请求路径无效'); return value; }
function requiredMethod(value) { const method = String(value).toUpperCase(); if (!['GET', 'POST', 'PUT'].includes(method)) throw contractError('CLOUD_INPUT_INVALID', '百度智能云 API 方法不允许'); return method; }
function sanitizeQuery(value) { if (value === undefined) return {}; const query = record(value, 'request.query'); const result = {}; for (const [key, item] of Object.entries(query)) { if (!/^[A-Za-z0-9_.-]{1,128}$/.test(key) || !['string', 'number', 'boolean'].includes(typeof item)) throw contractError('CLOUD_INPUT_INVALID', '请求查询参数无效'); result[key] = String(item); } return result; }
function baiduTimestamp(value) { if (typeof value !== 'string' || !Number.isFinite(Date.parse(value))) throw contractError('CLOUD_INPUT_INVALID', '请求时间戳无效'); return new Date(value).toISOString().replace(/\.\d{3}Z$/, 'Z'); }
function requiredExpiration(value) { if (value === undefined) return '1800'; if (!/^[1-9]\d{0,5}$/.test(String(value))) throw contractError('CLOUD_INPUT_INVALID', 'BCE 签名有效期无效'); return String(value); }
function canonicalUriPath(pathname) { const encoded = uriEncode(pathname, false); return encoded.startsWith('/') ? encoded : `/${encoded}`; }
function canonicalQuery(query) { return Object.entries(query).map(([key, value]) => [uriEncode(key, true), uriEncode(String(value), true)]).sort(([leftKey, leftValue], [rightKey, rightValue]) => leftKey === rightKey ? leftValue.localeCompare(rightValue) : leftKey.localeCompare(rightKey)).map(([key, value]) => `${key}=${value}`).join('&'); }
function canonicalHeadersText(headers) { return Object.entries(headers).map(([key, value]) => [key.toLowerCase(), normalizeHeaderValue(value)]).sort(([left], [right]) => left.localeCompare(right)).map(([key, value]) => `${uriEncode(key, true)}:${uriEncode(value, true)}`).join('\n'); }
function normalizeHeaderValue(value) { return String(value).trim().replace(/[ \t]+/g, ' '); }
function uriEncode(value, encodeSlash) { return encodeURIComponent(String(value)).replace(/[!'()*]/g, (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`).replaceAll('%2F', encodeSlash ? '%2F' : '/'); }
function stableJson(value) { if (value === null || typeof value !== 'object') return JSON.stringify(value); if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`; return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableJson(value[key])}`).join(',')}}`; }
function sha256Hex(value) { return createHash('sha256').update(value, 'utf8').digest('hex'); }
function schemaHash(schema) { return `sha256:${sha256Hex(stableJson(schema))}`; }
function versionedCertificateName(base, key) { const normalized = String(base).slice(0, 110); return `${normalized}-${sha256Hex(String(key)).slice(0, 12)}`; }
function firstString(...values) { return values.find((value) => typeof value === 'string' && value.trim())?.trim() ?? ''; }
function safeVendorIdentifier(value) { return typeof value === 'string' && /^[A-Za-z0-9._:-]{1,128}$/.test(value.trim()) ? value.trim() : ''; }
function contractError(code, safeMessage) { const error = new Error(safeMessage); error.code = code; error.safeMessage = safeMessage; error.retryable = false; error.mayBeUnknown = false; return error; }
function hostError(safeMessage) { const error = contractError('CLOUD_HOST_CALL_FAILED', safeMessage); error.retryable = true; return error; }
function unknownWriteError(safeMessage) { const error = contractError('CLOUD_WRITE_UNKNOWN', safeMessage); error.mayBeUnknown = true; return error; }
