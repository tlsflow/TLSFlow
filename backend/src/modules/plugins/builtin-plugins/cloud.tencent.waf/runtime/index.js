import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const runtimeDirectory = dirname(fileURLToPath(import.meta.url));
const packageDirectory = resolve(runtimeDirectory, '..');
const packageManifest = JSON.parse(readPackageResource('manifest.json'));
const PLUGIN_ID = packageManifest.pluginId;
const PLUGIN_VERSION = packageManifest.version;
const PROVIDER = 'cloud.tencent.waf';
const SIGNATURE_ALGORITHM = 'TC3-HMAC-SHA256';
const SSL_ENDPOINT = 'https://ssl.tencentcloudapi.com';
const SSL_API_VERSION = '2019-12-05';
const CAPABILITIES = Object.freeze(packageManifest.capabilities.map((item) => item.key));
const PERMISSIONS = Object.freeze([...packageManifest.permissions]);
const OPERATION_BY_CAPABILITY = Object.freeze({ 'cloud.service.connection-test': 'connection-test', 'cloud.service.discover': 'discover', 'cloud.service.execute': 'certificate.deploy', 'certificate.deploy': 'certificate.deploy' });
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
  if (!contracts || typeof contracts !== 'object' || Array.isArray(contracts)) throw contractError('CLOUD_DESCRIPTOR_MISSING', 'WAF 插件缺少 Action Contract 资源声明');
  const actions = Object.entries(contracts).map(([actionId, resourcePath]) => {
    let contract;
    try { contract = JSON.parse(readPackageResource(String(resourcePath))); } catch { throw contractError('CLOUD_DESCRIPTOR_MISSING', `Action Contract 资源无效：${actionId}`); }
    if (!contract || typeof contract !== 'object' || Array.isArray(contract) || contract.apiVersion !== 'gcac.plugin-action-contract/v1' || contract.actionId !== actionId || !CAPABILITIES.includes(contract.capability) || contract.actionContractVersion !== 'v1' || !contract.inputSchema || !contract.outputSchema) throw contractError('CLOUD_DESCRIPTOR_MISSING', `Action Contract 内容无效：${actionId}`);
    return Object.freeze({ actionId, capability: contract.capability, actionContractVersion: 'v1', inputSchemaSha256: schemaHash(contract.inputSchema), outputSchemaSha256: schemaHash(contract.outputSchema), resourceHash });
  });
  if (actions.length === 0) throw contractError('CLOUD_DESCRIPTOR_MISSING', 'WAF 插件没有可执行 Action Contract');
  return Object.freeze(actions);
}

export function createPluginRunnerExecutor() {
  const resourceHash = requiredDigestEnv('GCAC_PLUGIN_RESOURCE_HASH');
  const descriptor = Object.freeze({ pluginVersionId: requiredDescriptorEnv('GCAC_PLUGIN_VERSION_ID'), pluginId: PLUGIN_ID, pluginVersion: PLUGIN_VERSION, capabilities: CAPABILITIES, actions: actionDescriptors(resourceHash), permissions: PERMISSIONS, packageHash: requiredDigestEnv('GCAC_PLUGIN_PACKAGE_HASH'), resourceHash, manifestHash: requiredDigestEnv('GCAC_PLUGIN_MANIFEST_HASH') });
  return Object.freeze({ descriptor, execute: (context, hostApi) => execute(context, hostApi, descriptor) });
}

async function execute(context, hostApi, descriptor) {
  const operation = OPERATION_BY_CAPABILITY[context?.capability];
  try {
    if (context?.capability === 'certificate.deploy') throw contractError('PLUGIN_RUNNER_SCOPE_FORBIDDEN', '腾讯云 WAF 证书生命周期必须由普通 DSL 通过 cloud.service.execute 原子 Action 执行');
    assertContext(context, descriptor, operation);
    const input = record(context.input, 'input');
    const grantRefs = [...context.grantRefs];
    const grantId = requiredGrantRef(grantRefs[0]);
    const idempotencyKey = requiredIdempotencyKey(context.idempotencyKey);
    const credential = resolveCredential(input.credential);
    if (WRITE_CAPABILITIES.has(context.capability)) return await deployWafCertificate(hostApi, credential, input, idempotencyKey, grantId, grantRefs);
    const service = await hostCloudServiceGet(hostApi, { cloudServiceRef: requiredIdentifier(input.cloudServiceRef, 'cloudServiceRef') }, grantRefs);
    const requestInput = record(input.request, 'input.request');
    const requestItems = normalizeRequestInputs(requestInput);
    const responses = [];
    for (const item of requestItems) {
      const body = item.body === undefined ? {} : item.body;
      const request = await signRequest(hostApi, service, credential, item, body, idempotencyKey, operation, grantId, grantRefs);
      responses.push(await hostHttpRequest(hostApi, request, grantRefs));
    }
    return operation === 'connection-test' ? readResult(operation, responses[0]) : discoverResult(responses, descriptor, requestItems);
  } catch (error) {
    return failureResult(error);
  }
}

function assertContext(context, descriptor, operation) {
  if (!context || typeof context !== 'object') throw contractError('CLOUD_CONTRACT_DENIED', '执行上下文缺失');
  if (context.pluginVersionId !== descriptor.pluginVersionId || context.pluginId !== descriptor.pluginId || context.pluginVersion !== descriptor.pluginVersion) throw contractError('CLOUD_CONTRACT_DENIED', '执行上下文身份未绑定到固定 PluginVersion');
  if (!CAPABILITIES.includes(context.capability) || !operation) throw contractError('PLUGIN_RUNNER_SCOPE_FORBIDDEN', '当前 WAF 插件未声明该 Capability');
  if (!Array.isArray(context.grantRefs) || context.grantRefs.length === 0) throw contractError('CLOUD_CONTRACT_DENIED', 'WAF 插件执行缺少 Grant');
  if (context.actionId !== `${context.capability}.v1` || context.actionContractVersion !== 'v1') throw contractError('CLOUD_CONTRACT_DENIED', 'WAF Action 身份未绑定到固定合同');
  if (context.writeEffect !== WRITE_CAPABILITIES.has(context.capability)) throw contractError('CLOUD_CONTRACT_DENIED', 'WAF Action 写入效果声明不匹配');
  for (const key of ['packageHash', 'manifestHash', 'resourceHash']) if (context[key] !== descriptor[key]) throw contractError('CLOUD_CONTRACT_DENIED', '执行绑定摘要与固定 PluginVersion 不一致');
}

function readResult(operation, response) {
  const body = responseBody(response);
  assertVendorSuccess(response, body, 'CLOUD_READ_FAILED', '腾讯云 WAF 只读请求失败');
  return successResult({ provider: PROVIDER, operation, signatureAlgorithm: SIGNATURE_ALGORITHM, signatureVerified: response.signatureVerified === true, status: 'SUCCEEDED', requestId: safeVendorIdentifier(body.Response?.RequestId ?? body.RequestId) });
}

function discoverResult(responses, descriptor, requestItems = []) {
  if (!Array.isArray(responses) || responses.length === 0) throw contractError('CLOUD_DISCOVERY_FAILED', '腾讯云 WAF 发现没有响应');
  for (const response of responses) assertVendorSuccess(response, responseBody(response), 'CLOUD_DISCOVERY_FAILED', '腾讯云 WAF 发现请求失败');
  return successResult({ provider: PROVIDER, operation: 'discover', signatureAlgorithm: SIGNATURE_ALGORITHM, signatureVerified: responses.every((response) => response.signatureVerified === true), status: 'SUCCEEDED', resources: normalizeDiscoveryResponse(responses.map(responseBody), descriptor, requestItems.map((item) => item?.region)) });
}

export function normalizeDiscoveryResponse(body, descriptor, requestRegions = []) {
  const bodies = Array.isArray(body) ? body : [body];
  const resources = bodies.flatMap((item, bodyIndex) => {
    const response = item?.Response ?? item?.response ?? item;
    if (Array.isArray(response?.InstanceList)) return response.InstanceList.map((resource) => ({ resource, requestRegion: requestRegions[bodyIndex] }));
    return [];
  });
  const normalized = resources.map(({ resource, requestRegion }, index) => normalizeResource(record(resource, `InstanceList.${index}`), descriptor, index, requestRegion));
  const byStableKey = new Map();
  for (const item of normalized) {
    const previous = byStableKey.get(item.stableKey);
    byStableKey.set(item.stableKey, previous ? { ...previous, metadata: { ...(previous.metadata ?? {}), ...(item.metadata ?? {}) } } : item);
  }
  return [...byStableKey.values()];
}

function normalizeResource(resource, descriptor, index, requestRegion = '') {
  const domain = requiredDomainName(resource.Domain, `InstanceList.${index}.Domain`);
  const instanceId = domain;
  const region = firstString(resource.Region, requestRegion);
  const certificate = compactMetadata({ providerCertificateId: firstString(resource.CertId), domainName: domain });
  return { apiVersion: 'gcac.cloud-service/v1', kind: 'CloudServiceResource', stableKey: `${descriptor.pluginId}:waf.domain:${domain}`, pluginId: descriptor.pluginId, pluginVersionId: descriptor.pluginVersionId, provider: PROVIDER, resourceId: domain, resourceType: 'waf.domain', region: normalizeRegion(region), displayName: domain, frameworkKey: 'waf.tencent', frameworkDisplayName: 'Tencent Cloud WAF', targetType: 'cloud.tencent.waf.certificate', targetKey: domain, bindingKey: instanceId, supportedCapabilities: ['cloud.service.discover', 'certificate.deploy'], executionLocations: ['CONTROL_PLANE'], metadata: compactMetadata({ domain, instanceId, ...(region ? { region: region.toLowerCase() } : {}), status: resource.Status, keepalive: resource.Keepalive, certificate }) };
}

async function signRequest(hostApi, _serviceContext, credential, requestInput, body, idempotencyKey, operation, grantId, grantRefs) {
  const method = requiredMethod(requestInput.method ?? 'POST');
  const action = requiredIdentifier(requestInput.action ?? 'DescribeHostWafInstanceList', 'request.action');
  const service = requestInput.service ?? 'ssl';
  const endpoint = SSL_ENDPOINT;
  const apiVersion = requestInput.apiVersion ?? SSL_API_VERSION;
  const allowedActions = operation === 'connection-test' || operation === 'discover'
    ? ['DescribeHostWafInstanceList']
    : ['UploadCertificate', 'DeployCertificateInstance'];
  if (service !== 'ssl' || !allowedActions.includes(action) || apiVersion !== SSL_API_VERSION) throw contractError('CLOUD_INPUT_INVALID', '腾讯云 WAF 必须使用 SSL 证书中心官方动作');
  const time = tencentTimestamp(requestInput.timestamp ?? new Date().toISOString());
  const region = requestInput.region === undefined ? '' : requiredRegion(requestInput.region);
  const contentType = typeof requestInput.contentType === 'string' && requestInput.contentType.trim() ? requestInput.contentType.trim() : 'application/json; charset=utf-8';
  const bodyText = typeof requestInput.bodyText === 'string' ? requestInput.bodyText : stableJson(body);
  const host = new URL(endpoint).host;
  const canonicalHeaders = `content-type:${contentType.toLowerCase()}\nhost:${host}\nx-tc-action:${action.toLowerCase()}\n`;
  const signedHeaders = 'content-type;host;x-tc-action';
  const canonicalRequest = `${method}\n/\n\n${canonicalHeaders}\n${signedHeaders}\n${sha256Hex(bodyText)}`;
  const scope = `${time.date}/ssl/tc3_request`;
  const stringToSign = `${SIGNATURE_ALGORITHM}\n${time.seconds}\n${scope}\n${sha256Hex(canonicalRequest)}`;
  const publicIdentifier = await hostCryptoPublicIdentifier(hostApi, { grantId, secretRef: credential.secretId, fieldClass: 'PUBLIC_IDENTIFIER' }, grantRefs);
  const signature = await hostCryptoHmac(hostApi, { grantId, contractVersion: 'gcac.crypto-hmac/v1', operations: tc3Operations(credential.secretKey, time.date, 'ssl', stringToSign), resultNodeId: 'signature', resultEncoding: 'hex' }, grantRefs);
  return { provider: PLUGIN_ID, algorithm: SIGNATURE_ALGORITHM, method, url: `${endpoint}/`, path: '/', headers: { authorization: `${SIGNATURE_ALGORITHM} Credential=${requiredCredential(publicIdentifier.publicValue, 'publicValue')}/${scope}, SignedHeaders=${signedHeaders}, Signature=${requiredCredential(signature.signature, 'signature')}`, host, 'content-type': contentType, 'x-tc-action': action, 'x-tc-timestamp': String(time.seconds), 'x-tc-version': apiVersion, ...(region ? { 'x-tc-region': region } : {}), 'x-gcac-request-nonce': idempotencyKey }, signedHeaders: signedHeaders.split(';'), body: bodyText };
}

function tc3Operations(secretRef, date, service, stringToSign) { return [{ id: 'prefix', op: 'literal', encoding: 'utf8', value: 'TC3' }, { id: 'root', op: 'secret', secretRef, encoding: 'utf8' }, { id: 'key', op: 'concat', refs: ['prefix', 'root'] }, { id: 'date', op: 'literal', encoding: 'utf8', value: date }, { id: 'secretDate', op: 'hmac', algorithm: 'SHA-256', keyRef: 'key', dataRef: 'date' }, { id: 'service', op: 'literal', encoding: 'utf8', value: service }, { id: 'secretService', op: 'hmac', algorithm: 'SHA-256', keyRef: 'secretDate', dataRef: 'service' }, { id: 'terminal', op: 'literal', encoding: 'utf8', value: 'tc3_request' }, { id: 'secretSigning', op: 'hmac', algorithm: 'SHA-256', keyRef: 'secretService', dataRef: 'terminal' }, { id: 'stringToSign', op: 'literal', encoding: 'utf8', value: stringToSign }, { id: 'signature', op: 'hmac', algorithm: 'SHA-256', keyRef: 'secretSigning', dataRef: 'stringToSign' }]; }

async function deployWafCertificate(hostApi, credential, input, idempotencyKey, grantId, grantRefs) {
  const target = requiredDomainName(input.target ?? input.domainName);
  const region = requiredRegion(input.region, 'region');
  const leafPem = requiredPem(input.leafPem, 'leafPem', 'CERTIFICATE');
  const privateKeyPem = requiredPem(input.privateKeyPem, 'privateKeyPem', 'PRIVATE KEY');
  const orderedChainPem = input.orderedChainPem === undefined || input.orderedChainPem === '' ? '' : requiredPem(input.orderedChainPem, 'orderedChainPem', 'CERTIFICATE');
  const alias = versionedCertificateName(requiredCertificateName(input.certificateName ?? target), idempotencyKey);
  const upload = await callSslWrite(hostApi, credential, grantId, grantRefs, idempotencyKey, 'UploadCertificate', { CertificatePublicKey: `${leafPem}${orderedChainPem ? `\n${orderedChainPem}` : ''}`, CertificatePrivateKey: privateKeyPem, CertificateType: 'SVR', CertificateUse: 'WAF', Alias: alias, Repeatable: false }, '');
  const uploadBody = responseBody(upload);
  const certificateId = requiredCertificateId(uploadBody.CertificateId ?? uploadBody.RepeatCertId ?? uploadBody.Response?.CertificateId ?? uploadBody.Response?.RepeatCertId);
  const instanceIdList = [target];
  const deployed = await callSslWrite(hostApi, credential, grantId, grantRefs, idempotencyKey, 'DeployCertificateInstance', { CertificateId: certificateId, InstanceIdList: instanceIdList, ResourceType: 'waf' }, region);
  const deployBody = responseBody(deployed);
  const deployRecordId = deployBody.DeployRecordId ?? deployBody.Response?.DeployRecordId;
  const deployStatus = deployBody.DeployStatus ?? deployBody.Response?.DeployStatus;
  const requestId = safeVendorIdentifier(deployBody.RequestId ?? deployBody.Response?.RequestId);
  return successResult({ provider: PROVIDER, operation: 'certificate.deploy', status: 'ACCEPTED', domainName: target, certificateId, certificateName: alias, resourceType: 'waf', instanceIdList, ...(deployRecordId !== undefined ? { deployRecordId } : {}), ...(deployStatus !== undefined ? { deployStatus } : {}), ...(requestId ? { requestId } : {}) }, { provider: PROVIDER, operation: 'DeployCertificateInstance', resourceType: 'waf', instanceIdList, ...(requestId ? { requestId } : {}) });
}

async function callSslWrite(hostApi, credential, grantId, grantRefs, idempotencyKey, action, body, region) { const request = await signRequest(hostApi, { scope: { endpoint: SSL_ENDPOINT } }, credential, { service: 'ssl', action, apiVersion: SSL_API_VERSION, bodyText: stableJson(body), ...(region ? { region } : {}) }, body, idempotencyKey, 'certificate.deploy', grantId, grantRefs); return hostWriteHttpRequest(hostApi, request, grantRefs); }
async function hostWriteHttpRequest(hostApi, input, grantRefs) { if (!hostApi || typeof hostApi.call !== 'function') throw hostError('Host API 不可用'); let result; try { result = await hostApi.call('http.request', { url: input.url, method: input.method, headers: input.headers, body: input.body }, grantRefs); } catch { throw unknownWriteError('腾讯云 WAF/SSL 写入请求结果未知'); } if (!result || result.ok !== true || !result.data || typeof result.data !== 'object' || Array.isArray(result.data)) throw unknownWriteError('腾讯云 WAF/SSL 写入请求未返回有效回执'); const body = responseBody(result.data); assertVendorSuccess(result.data, body, 'CLOUD_WRITE_FAILED', '腾讯云 WAF 证书更新失败'); return result.data; }
async function hostHttpRequest(hostApi, input, grantRefs) { if (!hostApi || typeof hostApi.call !== 'function') throw hostError('Host API 不可用'); const result = await hostApi.call('http.request', { url: input.url, method: input.method, headers: input.headers, body: input.body }, grantRefs); if (!result || result.ok !== true || !result.data || typeof result.data !== 'object' || Array.isArray(result.data)) throw hostError('WAF Host HTTP API 返回无效结果'); return result.data; }
async function hostCloudServiceGet(hostApi, input, grantRefs) { const result = await hostApi.call('cloudService.get', input, grantRefs); if (!result || result.ok !== true || !result.data || typeof result.data !== 'object') throw hostError('WAF Cloud Service 不可用'); return result.data; }
async function hostCryptoHmac(hostApi, input, grantRefs) { const result = await hostApi.call('crypto.hmac', input, grantRefs); if (!result || result.ok !== true || !result.data || typeof result.data !== 'object') throw hostError('WAF crypto.hmac 调用失败'); return result.data; }
async function hostCryptoPublicIdentifier(hostApi, input, grantRefs) { const result = await hostApi.call('crypto.public-identifier', input, grantRefs); if (!result || result.ok !== true || !result.data || typeof result.data !== 'object') throw hostError('WAF crypto.public-identifier 调用失败'); return result.data; }
function resolveCredential(value) { const credential = record(value, 'input.credential'); const refs = record(credential.secretRefs, 'input.credential.secretRefs'); return { secretId: requiredSecretRef(refs.secretId), secretKey: requiredSecretRef(refs.secretKey) }; }
function normalizeRequestInputs(requestInput) { return Array.isArray(requestInput.requests) && requestInput.requests.length > 0 ? requestInput.requests.map((item, index) => record(item, `input.request.requests.${index}`)) : [requestInput]; }
function assertVendorSuccess(response, body, code, message) { const vendorCode = body.Response?.Error?.Code ?? body.Code ?? body.code ?? body.Response?.Code; if (statusCode(response) < 200 || statusCode(response) >= 300 || typeof vendorCode === 'string') throw contractError(code, `${message}${safeVendorIdentifier(vendorCode) ? `：${safeVendorIdentifier(vendorCode)}` : ''}`); }
function responseBody(response) { if (!response || typeof response !== 'object') return {}; if (response.body && typeof response.body === 'object' && !Array.isArray(response.body)) return response.body; if (typeof response.body === 'string') { try { return JSON.parse(response.body); } catch { return {}; } } return {}; }
function statusCode(response) { return typeof response?.statusCode === 'number' && Number.isInteger(response.statusCode) ? response.statusCode : 0; }
function successResult(output, externalReceipt) { return { success: true, status: 'SUCCESS', output, ...(externalReceipt ? { externalReceipt } : {}), warnings: [] }; }
function failureResult(error) { const item = error && typeof error === 'object' ? error : {}; const mayBeUnknown = item.mayBeUnknown === true; return { success: false, status: mayBeUnknown ? 'UNKNOWN' : 'FAILED', output: {}, warnings: [], error: { code: typeof item.code === 'string' ? item.code : 'CLOUD_PLUGIN_FAILED', message: safeErrorMessage(item.safeMessage), retryable: item.retryable === true, mayBeUnknown, secretRedacted: true } }; }
function requiredDescriptorEnv(name) { const value = process.env[name]?.trim(); if (!value || !/^[A-Za-z0-9._:-]{1,256}$/.test(value)) throw contractError('CLOUD_DESCRIPTOR_MISSING', `${name} 缺失或格式无效`); return value; }
function requiredDigestEnv(name) { const value = process.env[name]?.trim(); if (!value || !HASH_PATTERN.test(value)) throw contractError('CLOUD_DESCRIPTOR_MISSING', `${name} 缺失或格式无效`); return value; }
function record(value, path) { if (!value || typeof value !== 'object' || Array.isArray(value)) throw contractError('CLOUD_INPUT_INVALID', `${path} 必须是对象`); return value; }
function requiredIdentifier(value, path) { if (typeof value !== 'string' || !/^[A-Za-z0-9._:/-]{1,512}$/.test(value)) throw contractError('CLOUD_INPUT_INVALID', `${path} 缺少固定标识`); return value; }
function requiredGrantRef(value) { if (typeof value !== 'string' || !/^[A-Za-z0-9._:-]{1,256}$/.test(value)) throw contractError('CLOUD_CONTRACT_DENIED', 'WAF Grant 格式无效'); return value; }
function requiredIdempotencyKey(value) { if (typeof value !== 'string' || value.trim().length === 0 || value.length > 512) throw contractError('CLOUD_CONTRACT_DENIED', 'WAF 幂等键无效'); return value; }
function requiredSecretRef(value) { if (typeof value !== 'string' || !/^secret:\/\/[A-Za-z0-9._:/#-]{1,512}$/.test(value)) throw contractError('CLOUD_INPUT_INVALID', 'SecretRef 格式无效'); return value; }
function requiredCredential(value, path) { if (typeof value !== 'string' || value.length === 0 || value.length > 512) throw contractError('CLOUD_CREDENTIAL_INVALID', `${path} 缺失`); return value; }
function requiredMethod(value) { if (typeof value !== 'string' || value.toUpperCase() !== 'POST') throw contractError('CLOUD_INPUT_INVALID', '腾讯云 WAF API 只允许 POST'); return 'POST'; }
function requiredRegion(value, path = 'region') { if (typeof value !== 'string' || !/^[a-z0-9-]{1,64}$/.test(value.trim().toLowerCase())) throw contractError('CLOUD_INPUT_INVALID', `${path} 无效且为必填项`); return value.trim().toLowerCase(); }
function tencentTimestamp(value) { if (typeof value !== 'string' || !Number.isFinite(Date.parse(value))) throw contractError('CLOUD_INPUT_INVALID', '请求时间戳无效'); const date = new Date(value); return { seconds: Math.floor(date.getTime() / 1000), date: date.toISOString().slice(0, 10) }; }
function requiredDomainName(value, path = 'target') { if (typeof value !== 'string' || !/^(?=.{1,253}$)(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z]{2,63}$/.test(value.trim())) throw contractError('CLOUD_INPUT_INVALID', `${path} 域名无效`); return value.trim().toLowerCase(); }
function requiredCertificateName(value) { if (typeof value !== 'string' || !/^[A-Za-z0-9._-]{1,128}$/.test(value)) throw contractError('CLOUD_INPUT_INVALID', '证书名称无效'); return value; }
function requiredCertificateId(value) { if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(value)) throw contractError('CLOUD_WRITE_FAILED', '腾讯云证书上传响应缺少有效证书 ID'); return value; }
function versionedCertificateName(baseName, idempotencyKey) { const normalizedKey = String(idempotencyKey).replace(/^sha256:/i, ''); const suffix = /^[a-f0-9]{64}$/i.test(normalizedKey) ? normalizedKey.slice(0, 12).toLowerCase() : createHash('sha256').update(normalizedKey).digest('hex').slice(0, 12); return `${baseName.slice(0, 114)}-${suffix}`; }
function requiredPem(value, name, marker) { const valid = typeof value === 'string' && (value.includes(`-----BEGIN ${marker}`) || (marker === 'PRIVATE KEY' && value.includes('-----BEGIN RSA PRIVATE KEY'))); if (!valid) throw contractError('CLOUD_ARTIFACT_INVALID', `证书 Artifact 的 ${name} 缺失或格式无效`); return value.trim(); }
function certTypeName(value) { return Number(value) === 1 ? 'CUSTOM' : Number(value) === 2 ? 'MANAGED' : Number(value) === 0 ? 'NONE' : ''; }
function normalizeRegion(value) { const normalized = typeof value === 'string' ? value.trim().toLowerCase() : ''; return normalized || 'global'; }
function firstString(...values) { return values.find((value) => typeof value === 'string' && value.trim())?.trim() ?? ''; }
function compactMetadata(value) { if (!value || typeof value !== 'object' || Array.isArray(value)) return {}; return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined && item !== null && item !== '' && !(typeof item === 'object' && !Array.isArray(item) && Object.keys(item).length === 0))); }
function safeVendorIdentifier(value) { return typeof value === 'string' && /^[A-Za-z0-9._:-]{1,128}$/.test(value.trim()) ? value.trim() : ''; }
function safeErrorMessage(value) { const message = typeof value === 'string' && value.trim() ? value.trim() : 'Cloud 插件执行失败'; return message.slice(0, 512); }
function stableJson(value) { if (value === null || typeof value !== 'object') return JSON.stringify(value); if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`; return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableJson(value[key])}`).join(',')}}`; }
function sha256Hex(value) { return createHash('sha256').update(value).digest('hex'); }
function schemaHash(schema) { return `sha256:${sha256Hex(stableJson(schema))}`; }
function contractError(code, safeMessage) { const error = new Error(safeMessage); error.code = code; error.safeMessage = safeMessage; error.retryable = false; error.mayBeUnknown = false; return error; }
function hostError(safeMessage) { const error = contractError('CLOUD_HOST_CALL_FAILED', safeMessage); error.retryable = true; return error; }
function unknownWriteError(safeMessage) { const error = contractError('CLOUD_WRITE_UNKNOWN', safeMessage); error.mayBeUnknown = true; return error; }
