import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const runtimeDirectory = dirname(fileURLToPath(import.meta.url));
const packageDirectory = resolve(runtimeDirectory, '..');
const packageManifest = JSON.parse(readPackageResource('manifest.json'));
const PLUGIN_ID = packageManifest.pluginId;
const PLUGIN_VERSION = packageManifest.version;
// 多吉云 CDN 只读发现适配器使用其 OpenAPI 的 TOKEN-HMAC-SHA1，不是 AWS 风格签名。
const PROVIDER = 'cloud.duojiyun';
const SIGNATURE_ALGORITHM = 'DUOJIYUN-TOKEN-HMAC-SHA1';
const API_ENDPOINT = 'https://api.dogecloud.com';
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
    if (!operation) throw contractError('PLUGIN_RUNNER_SCOPE_FORBIDDEN', 'Cloud Runner 未声明该能力');
    assertContext(context, descriptor, operation);
    const input = record(context.input, 'input');
    const grantRefs = [...context.grantRefs];
    const grantId = requiredGrantRef(grantRefs[0]);
    const idempotencyKey = requiredIdempotencyKey(context.idempotencyKey);
    const credential = resolveCredential(input.credential);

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
  if (!CAPABILITIES.includes(context.capability) || !operation) throw contractError('CLOUD_CONTRACT_DENIED', 'Capability 未绑定到多吉云插件');
  if (!Array.isArray(context.grantRefs) || context.grantRefs.length === 0) throw contractError('CLOUD_CONTRACT_DENIED', 'Cloud 插件执行缺少 Grant');
  if (context.actionId !== `${context.capability}.v1` || context.actionContractVersion !== 'v1') throw contractError('CLOUD_CONTRACT_DENIED', 'Cloud Action 身份未绑定到固定合同');
  if (context.writeEffect !== false) throw contractError('CLOUD_CONTRACT_DENIED', '多吉云插件只允许只读 Action');
  for (const key of ['packageHash', 'manifestHash', 'resourceHash']) if (context[key] !== descriptor[key]) throw contractError('CLOUD_CONTRACT_DENIED', '执行绑定摘要与固定 PluginVersion 不一致');
}

function readResult(operation, response) {
  const body = responseBody(response);
  assertDogeSuccess(response, body, 'CLOUD_READ_FAILED', '多吉云只读请求失败');
  return successResult({ provider: PROVIDER, operation, signatureAlgorithm: SIGNATURE_ALGORITHM, signatureVerified: response.signatureVerified === true, status: 'SUCCEEDED', ...(safeVendorIdentifier(body.requestId ?? body.request_id) ? { requestId: body.requestId ?? body.request_id } : {}) });
}

function discoverResult(response, descriptor) {
  const body = responseBody(response);
  assertDogeSuccess(response, body, 'CLOUD_DISCOVERY_FAILED', '多吉云发现请求失败');
  const data = body.data && typeof body.data === 'object' ? body.data : {};
  const resources = Array.isArray(body.resources) ? body.resources : Array.isArray(data.resources) ? data.resources : (Array.isArray(data.domains) ? data.domains.map((item) => ({ ...item, type: item.type ?? 'cdn.domain' })) : []);
  const outputResources = resources.map((item, index) => {
    const resource = record(item, `resources.${index}`);
    const resourceId = requiredIdentifier(String(resource.id ?? resource.domain ?? ''), `resources.${index}.id`);
    // 当前包只有 CDN 域名资源；不把厂商兼容响应中的证书/其他类型投影出来。
    const resourceType = 'cdn.domain';
    const region = requiredIdentifier(String(resource.region ?? 'global'), `resources.${index}.region`);
    const domain = typeof resource.domain === 'string' ? resource.domain.trim().toLowerCase() : '';
    return { apiVersion: 'gcac.cloud-service/v1', kind: 'CloudServiceResource', stableKey: `${descriptor.pluginId}:${resourceType}:${resourceId}`, pluginId: descriptor.pluginId, pluginVersionId: descriptor.pluginVersionId, provider: PROVIDER, resourceId, resourceType, region, ...(domain ? { displayName: domain } : {}) };
  });
  return successResult({ provider: PROVIDER, operation: 'discover', signatureAlgorithm: SIGNATURE_ALGORITHM, signatureVerified: response.signatureVerified === true, status: 'SUCCEEDED', resources: outputResources });
}

/** 多吉云 TOKEN 签名：HMAC-SHA1(apiPath + "\\n" + 紧凑 JSON)，结果为小写十六进制。 */
async function signRequest(hostApi, credential, requestInput, body, grantId, grantRefs) {
  const url = new URL(requiredPath(requestInput.uri ?? '/cdn/domain/list.json'), API_ENDPOINT);
  const method = requiredMethod(requestInput.method ?? 'GET');
  const queryObject = sanitizeQuery(requestInput.query);
  const query = canonicalQuery(queryObject);
  const bodyText = stableJson(body);
  const apiPath = `${url.pathname}${query ? `?${query}` : ''}`;
  assertDogeRoute(url.pathname, method);
  const access = await hostCryptoPublicIdentifier(hostApi, { grantId, secretRef: credential.accessKey, fieldClass: 'PUBLIC_IDENTIFIER' }, grantRefs);
  const accessKey = requiredCredential(access.publicValue, 'publicValue');
  const signature = await hostCryptoHmac(hostApi, {
    grantId,
    contractVersion: 'gcac.crypto-hmac/v1',
    operations: [
      { id: 'secret', op: 'secret', secretRef: credential.secretKey, encoding: 'utf8' },
      { id: 'data', op: 'literal', encoding: 'utf8', value: `${apiPath}\n${bodyText}` },
      { id: 'signature', op: 'hmac', algorithm: 'SHA-1', keyRef: 'secret', dataRef: 'data' },
    ],
    resultNodeId: 'signature',
    resultEncoding: 'hex',
  }, grantRefs);
  return { provider: PLUGIN_ID, algorithm: SIGNATURE_ALGORITHM, method, url: `${API_ENDPOINT}${apiPath}`, path: apiPath, query: queryObject, headers: { authorization: `TOKEN ${accessKey}:${requiredCredential(signature.signature, 'signature')}`, host: url.host, 'content-type': 'application/json' }, signedHeaders: ['authorization', 'content-type', 'host'], body: bodyText };
}

async function hostReadHttpRequest(hostApi, input, grantRefs) {
  try { return await hostData(hostApi, () => hostApi.call('http.request', { url: input.url, method: input.method, headers: input.headers, body: input.body }, grantRefs)); } catch { throw hostError('多吉云只读请求失败'); }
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

function resolveCredential(value) {
  const credential = record(value, 'input.credential');
  if (credential.secretRefs && typeof credential.secretRefs === 'object') {
    return { accessKey: requiredSecretRef(credential.secretRefs.accessKey), secretKey: requiredSecretRef(credential.secretRefs.secretKey) };
  }
  // 兼容旧工作流；正式凭据合同应始终提供两个独立引用。
  const legacy = requiredSecretRef(credential.secretRef);
  return { accessKey: legacy, secretKey: legacy };
}

function assertDogeSuccess(response, body, code, message) {
  const vendorCode = body.code ?? body.Code;
  const validCode = vendorCode === 200 || vendorCode === '200';
  if (statusCode(response) < 200 || statusCode(response) >= 300 || !validCode) throw contractError(code, `${message}${safeVendorIdentifier(String(vendorCode ?? '')) ? `：${vendorCode}` : ''}`);
}
function responseBody(response) { if (!response || typeof response !== 'object') return {}; if (response.body && typeof response.body === 'object' && !Array.isArray(response.body)) return response.body; if (typeof response.body === 'string') { try { return JSON.parse(response.body); } catch { return {}; } } return {}; }
function statusCode(response) { return typeof response?.statusCode === 'number' && Number.isInteger(response.statusCode) ? response.statusCode : 0; }
function successResult(output) { return { success: true, status: 'SUCCESS', output, warnings: [] }; }
function failureResult(error) { const item = error && typeof error === 'object' ? error : {}; const unknown = item.mayBeUnknown === true; return { success: false, status: unknown ? 'UNKNOWN' : 'FAILED', output: {}, warnings: [], error: { code: typeof item.code === 'string' ? item.code : 'CLOUD_PLUGIN_FAILED', message: typeof item.safeMessage === 'string' ? item.safeMessage : '多吉云插件执行失败', retryable: item.retryable === true, mayBeUnknown: unknown, secretRedacted: true } }; }
function requiredDescriptorEnv(name) { const value = process.env[name]?.trim(); if (!value || !/^[A-Za-z0-9._:-]{1,256}$/.test(value)) throw contractError('CLOUD_DESCRIPTOR_MISSING', `${name} 缺失或格式无效`); return value; }
function requiredDigestEnv(name) { const value = process.env[name]?.trim(); if (!value || !HASH_PATTERN.test(value)) throw contractError('CLOUD_DESCRIPTOR_MISSING', `${name} 缺失或格式无效`); return value; }
function record(value, path) { if (!value || typeof value !== 'object' || Array.isArray(value)) throw contractError('CLOUD_INPUT_INVALID', `${path} 必须是对象`); return value; }
function requiredIdentifier(value, path) { if (typeof value !== 'string' || !/^[A-Za-z0-9._:/-]{1,512}$/.test(value)) throw contractError('CLOUD_INPUT_INVALID', `${path} 缺少固定标识`); return value; }
function requiredGrantRef(value) { if (typeof value !== 'string' || !/^[A-Za-z0-9._:-]{1,256}$/.test(value)) throw contractError('CLOUD_CONTRACT_DENIED', 'Cloud Action Grant 格式无效'); return value; }
function requiredIdempotencyKey(value) { if (typeof value !== 'string' || value.trim().length === 0 || value.length > 512) throw contractError('CLOUD_CONTRACT_DENIED', 'Cloud Action 幂等键无效'); return value; }
function requiredSecretRef(value) { if (typeof value !== 'string' || !/^secret:\/\/[A-Za-z0-9._:/#-]{1,512}$/.test(value)) throw contractError('CLOUD_INPUT_INVALID', 'SecretRef 格式无效'); return value; }
function requiredCredential(value, path) { if (typeof value !== 'string' || value.length === 0 || value.length > 2048) throw contractError('CLOUD_CREDENTIAL_INVALID', `${path} 缺失`); return value; }
function safeVendorIdentifier(value) { return typeof value === 'string' && /^[A-Za-z0-9._:-]{1,128}$/.test(value.trim()) ? value.trim() : ''; }
function requiredPath(value) { if (typeof value !== 'string' || !value.startsWith('/') || value.includes('..') || /[\s#]/.test(value) || value.length > 2048) throw contractError('CLOUD_INPUT_INVALID', '请求路径无效'); return value; }
function requiredMethod(value) { if (typeof value !== 'string' || value.toUpperCase() !== 'GET') throw contractError('CLOUD_INPUT_INVALID', '多吉云只读 API 只允许 GET'); return 'GET'; }
function assertDogeRoute(path, method) {
  if (method === 'GET' && path === '/cdn/domain/list.json') return;
  throw contractError('CLOUD_INPUT_INVALID', '多吉云请求未匹配官方域名只读端点');
}
function sanitizeQuery(value) { if (value === undefined) return {}; const query = record(value, 'request.query'); const result = {}; for (const [key, item] of Object.entries(query)) { if (!/^[A-Za-z0-9_.-]{1,128}$/.test(key) || !['string', 'number', 'boolean'].includes(typeof item)) throw contractError('CLOUD_INPUT_INVALID', '请求查询参数无效'); result[key] = String(item); } return result; }
function canonicalQuery(query) { return Object.entries(query).sort(([left], [right]) => left.localeCompare(right)).map(([key, value]) => `${rfc3986(key)}=${rfc3986(String(value))}`).join('&'); }
function rfc3986(value) { return encodeURIComponent(value).replace(/[!'()*]/g, (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`); }
function stableJson(value) { if (value === null || typeof value !== 'object') return JSON.stringify(value); if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`; return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableJson(value[key])}`).join(',')}}`; }
function sha256Hex(value) { return createHash('sha256').update(value, 'utf8').digest('hex'); }
function schemaHash(schema) { return `sha256:${sha256Hex(stableJson(schema))}`; }
function contractError(code, safeMessage) { const error = new Error(safeMessage); error.code = code; error.safeMessage = safeMessage; error.retryable = false; error.mayBeUnknown = false; return error; }
function hostError(safeMessage) { const error = contractError('CLOUD_HOST_CALL_FAILED', safeMessage); error.retryable = true; return error; }
