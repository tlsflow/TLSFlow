import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const runtimeDirectory = dirname(fileURLToPath(import.meta.url));
const packageDirectory = resolve(runtimeDirectory, '..');
const packageManifest = JSON.parse(readPackageResource('manifest.json'));
const PLUGIN_ID = packageManifest.pluginId;
const PLUGIN_VERSION = packageManifest.version;
const PROVIDER = 'cloud.tencent.cos';
const SIGNATURE_ALGORITHM = 'TC3-HMAC-SHA256';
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
// COS 证书生命周期由腾讯云 SSL 的 DeployCertificateInstance 统一承载，
// 所有厂商请求仍使用 TC3；COS REST 的 q-signature 不在本插件能力范围内。
const ENDPOINTS = Object.freeze({
  ssl: Object.freeze({ endpoint: 'https://ssl.tencentcloudapi.com', version: '2019-12-05' }),
});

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
  const actions = Object.entries(contracts).map(([actionId, resourcePath]) => {
    let contract;
    try { contract = JSON.parse(readPackageResource(String(resourcePath))); } catch { throw contractError('CLOUD_DESCRIPTOR_MISSING', `Action Contract 资源无效：${actionId}`); }
    if (!contract || typeof contract !== 'object' || Array.isArray(contract) || contract.apiVersion !== 'gcac.plugin-action-contract/v1' || contract.actionId !== actionId || !CAPABILITIES.includes(contract.capability) || contract.actionContractVersion !== 'v1' || !contract.inputSchema || !contract.outputSchema) throw contractError('CLOUD_DESCRIPTOR_MISSING', `Action Contract 内容无效：${actionId}`);
    return Object.freeze({ actionId, capability: contract.capability, actionContractVersion: contract.actionContractVersion, inputSchemaSha256: schemaHash(contract.inputSchema), outputSchemaSha256: schemaHash(contract.outputSchema), resourceHash });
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
    if (context?.capability === 'certificate.deploy') throw contractError('PLUGIN_RUNNER_SCOPE_FORBIDDEN', '腾讯云证书生命周期必须由普通 DSL 通过 cloud.service.execute 原子 Action 执行');
    assertContext(context, descriptor, operation);
    const input = record(context.input, 'input');
    const grantRefs = [...context.grantRefs];
    const grantId = requiredGrantRef(grantRefs[0]);
    const idempotencyKey = requiredIdempotencyKey(context.idempotencyKey);
    const credential = resolveCredential(input.credential);
    if (WRITE_CAPABILITIES.has(context.capability)) return await deployCosCertificate(hostApi, credential, input, idempotencyKey, grantId, grantRefs);

    const service = await hostCloudServiceGet(hostApi, { cloudServiceRef: requiredIdentifier(input.cloudServiceRef, 'cloudServiceRef') }, grantRefs);
    const requestInput = record(input.request, 'input.request');
    const responses = [];
    for (const requestItem of normalizeRequestInputs(requestInput)) {
      const body = requestItem.body === undefined ? {} : requestItem.body;
      const request = await signRequest(hostApi, service, credential, requestItem, body, idempotencyKey, operation, grantId, grantRefs);
      responses.push(await hostHttpRequest(hostApi, request, grantRefs));
    }
    return operation === 'connection-test' ? readResult(operation, responses[0]) : discoverResult(responses, descriptor);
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
  const write = WRITE_CAPABILITIES.has(context.capability);
  if (context.writeEffect !== write) throw contractError('CLOUD_CONTRACT_DENIED', write ? 'Cloud 证书更新 Action 必须声明写入效果' : 'Cloud 识别 Action 必须为只读');
  for (const key of ['packageHash', 'manifestHash', 'resourceHash']) if (context[key] !== descriptor[key]) throw contractError('CLOUD_CONTRACT_DENIED', '执行绑定摘要与固定 PluginVersion 不一致');
}

function readResult(operation, response) {
  const body = responseBody(response);
  assertVendorSuccess(response, body, 'CLOUD_READ_FAILED', '云厂商只读请求失败');
  return successResult({ provider: PROVIDER, operation, signatureAlgorithm: SIGNATURE_ALGORITHM, signatureVerified: response.signatureVerified === true, status: 'SUCCEEDED', requestId: safeVendorIdentifier(body.RequestId ?? body.requestId) });
}

function discoverResult(responses, descriptor) {
  if (!Array.isArray(responses) || responses.length === 0) throw contractError('CLOUD_DISCOVERY_FAILED', '云厂商发现没有响应');
  for (const response of responses) assertVendorSuccess(response, responseBody(response), 'CLOUD_DISCOVERY_FAILED', '云厂商发现请求失败');
  return successResult({ provider: PROVIDER, operation: 'discover', signatureAlgorithm: SIGNATURE_ALGORITHM, signatureVerified: responses.every((response) => response.signatureVerified === true), status: 'SUCCEEDED', resources: normalizeDiscoveryResponse(responses.map(responseBody), descriptor) });
}

export function normalizeDiscoveryResponse(body, descriptor) {
  const bodies = Array.isArray(body) ? body : [body];
  const resources = bodies.flatMap((item) => {
    const response = item?.Response ?? item?.response ?? item;
    const resources = Array.isArray(response?.InstanceList) ? response.InstanceList : [];
    return resources.map((resource) => ({ source: resource, shape: 'tencent-cos-instance' }));
  });
  const normalized = resources.map(({ source }, index) => normalizeResource(record(source, `resources.${index}`), descriptor, index));
  const byStableKey = new Map();
  for (const item of normalized) {
    const previous = byStableKey.get(item.stableKey);
    if (!previous) {
      byStableKey.set(item.stableKey, item);
      continue;
    }
    byStableKey.set(item.stableKey, {
      ...previous,
      metadata: { ...(previous.metadata ?? {}), ...(item.metadata ?? {}) },
    });
  }
  return [...byStableKey.values()];
}

function normalizeResource(resource, descriptor, index) {
  const resourceType = 'cos.certificate';
  const region = firstString(resource.Area, resource.Region, resource.region);
  const bucketName = firstString(resource.Bucket, resource.BucketName);
  const domainName = firstString(resource.Domain, resource.DomainName, resource.CustomDomain);
  const deploymentTarget = region && bucketName && domainName ? `${region.toLowerCase()}|${bucketName.toLowerCase()}|${domainName.toLowerCase()}` : undefined;
  const resourceId = requiredCosTarget(deploymentTarget, `InstanceList.${index}.Region|Bucket|Domain`);
  const metadata = compactMetadata({
    domainName,
    bucketName,
    region: region.toLowerCase(),
    ...(deploymentTarget ? { deploymentTarget } : {}),
    status: resource.Status,
    projectId: resource.ProjectId,
    certificate: certificateFacts(resource),
  });
  const certificate = metadata.certificate;
  const endpoint = deploymentTarget ? [{
    endpointKey: resourceId,
    targetType: 'cloud.tencent.cos.certificate',
    targetKey: deploymentTarget,
    bindingKey: deploymentTarget,
    supportedCapabilities: ['cloud.service.discover', 'certificate.deploy'],
    executionLocations: ['CONTROL_PLANE'],
    ...(certificate?.providerCertificateId ? { metadata: { providerCertificateId: certificate.providerCertificateId } } : {}),
  }] : undefined;
  return {
    apiVersion: 'gcac.cloud-service/v1',
    kind: 'CloudServiceResource',
    stableKey: `${descriptor.pluginId}:${resourceType}:${resourceId}`,
    pluginId: descriptor.pluginId,
    pluginVersionId: descriptor.pluginVersionId,
    provider: PROVIDER,
    resourceId,
    resourceType,
    region: normalizeRegion(region),
    ...(resource.Domain ? { displayName: resource.Domain } : resource.displayName ? { displayName: resource.displayName } : {}),
    frameworkKey: 'cos.tencent',
    frameworkDisplayName: 'Tencent Cloud COS',
    ...(endpoint ? { targetType: endpoint[0].targetType, targetKey: endpoint[0].targetKey, bindingKey: endpoint[0].bindingKey, supportedCapabilities: endpoint[0].supportedCapabilities, executionLocations: endpoint[0].executionLocations } : {}),
    ...(Object.keys(metadata).length > 0 ? { metadata: { ...metadata, ...(endpoint ? { certificateEndpoints: endpoint } : {}) } } : endpoint ? { metadata: { certificateEndpoints: endpoint } } : {}),
  };
}

function certificateFacts(resource) {
  const cert = resource.Https?.CertInfo ?? resource.certificate ?? resource.Certificate ?? resource;
  if (!cert || typeof cert !== 'object' || Array.isArray(cert)) return undefined;
  return compactMetadata({
    providerCertificateId: firstString(cert.CertId, cert.CertificateId, cert.CertID),
    providerCertificateName: firstString(cert.CertName, cert.CertificateName),
    fingerprintSha256: firstString(cert.CertSha256, cert.Sha256Fingerprint, cert.CertificateFingerprint),
    subject: firstString(cert.CertSubject, cert.Subject),
    issuer: firstString(cert.CertIssuer, cert.Issuer),
    notBefore: firstString(cert.CertBeginTime, cert.NotBefore),
    notAfter: firstString(cert.CertExpireTime, cert.NotAfter),
    domainName: firstString(resource.Domain, resource.DomainName, resource.CustomDomain),
  });
}

function normalizeRegion(value) {
  const normalized = typeof value === 'string' ? value.trim().toLowerCase() : '';
  return normalized || 'global';
}

async function signRequest(hostApi, service, secretRefs, requestInput, body, idempotencyKey, operation, grantId, grantRefs) {
  const serviceName = requiredService(requestInput.service ?? 'ssl');
  if (serviceName !== 'ssl') throw contractError('CLOUD_INPUT_INVALID', '腾讯云 COS 仅允许使用 SSL 证书中心服务');
  const config = ENDPOINTS[serviceName];
  const url = new URL('/', config.endpoint);
  const method = requiredMethod(requestInput.method ?? 'POST');
  const action = requiredIdentifier(requestInput.action ?? 'DescribeHostCosInstanceList', 'request.action');
  const allowedActions = operation === 'connection-test' || operation === 'discover'
    ? ['DescribeHostCosInstanceList']
    : ['UploadCertificate', 'DeployCertificateInstance'];
  if (!allowedActions.includes(action)) throw contractError('CLOUD_INPUT_INVALID', '腾讯云 COS Action 不受支持');
  const apiVersion = requiredIdentifier(requestInput.apiVersion ?? config.version, 'request.apiVersion');
  if (apiVersion !== '2019-12-05') throw contractError('CLOUD_INPUT_INVALID', '腾讯云 COS SSL API 版本不受支持');
  const time = tencentTimestamp(requestInput.timestamp ?? new Date().toISOString());
  const region = requestInput.region === undefined ? '' : requiredRegion(requestInput.region);
  const contentType = typeof requestInput.contentType === 'string' && requestInput.contentType.trim() ? requestInput.contentType.trim() : 'application/json; charset=utf-8';
  const bodyText = typeof requestInput.bodyText === 'string' ? requestInput.bodyText : stableJson(body);
  const canonicalHeaders = `content-type:${contentType.toLowerCase()}\nhost:${url.host}\nx-tc-action:${action.toLowerCase()}\n`;
  const signedHeaders = 'content-type;host;x-tc-action';
  const canonicalRequest = `${method}\n/\n\n${canonicalHeaders}\n${signedHeaders}\n${sha256Hex(bodyText)}`;
  const scope = `${time.date}/${serviceName}/tc3_request`;
  const stringToSign = `${SIGNATURE_ALGORITHM}\n${time.seconds}\n${scope}\n${sha256Hex(canonicalRequest)}`;
  const publicIdentifier = await hostCryptoPublicIdentifier(hostApi, { grantId, secretRef: requiredSecretRef(secretRefs.secretId), fieldClass: 'PUBLIC_IDENTIFIER' }, grantRefs);
  const signature = await hostCryptoHmac(hostApi, {
    grantId,
    contractVersion: 'gcac.crypto-hmac/v1',
    operations: tc3Operations(secretRefs.secretKey, time.date, serviceName, stringToSign),
    resultNodeId: 'signature',
    resultEncoding: 'hex',
  }, grantRefs);
  const secretId = requiredCredential(publicIdentifier.publicValue, 'publicValue');
  const authorization = `${SIGNATURE_ALGORITHM} Credential=${secretId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${requiredCredential(signature.signature, 'signature')}`;
  return {
    provider: PLUGIN_ID,
    algorithm: SIGNATURE_ALGORITHM,
    method,
    url: url.toString(),
    path: '/',
    headers: {
      authorization,
      host: url.host,
      'content-type': contentType,
      'x-tc-action': action,
      'x-tc-timestamp': String(time.seconds),
      'x-tc-version': apiVersion,
      ...(region ? { 'x-tc-region': region } : {}),
      'x-gcac-request-nonce': idempotencyKey,
    },
    signedHeaders: signedHeaders.split(';'),
    body: bodyText,
  };
}

function tc3Operations(secretRef, date, service, stringToSign) {
  return [
    { id: 'prefix', op: 'literal', encoding: 'utf8', value: 'TC3' },
    { id: 'root', op: 'secret', secretRef: requiredSecretRef(secretRef), encoding: 'utf8' },
    { id: 'key', op: 'concat', refs: ['prefix', 'root'] },
    { id: 'date', op: 'literal', encoding: 'utf8', value: date },
    { id: 'secretDate', op: 'hmac', algorithm: 'SHA-256', keyRef: 'key', dataRef: 'date' },
    { id: 'service', op: 'literal', encoding: 'utf8', value: service },
    { id: 'secretService', op: 'hmac', algorithm: 'SHA-256', keyRef: 'secretDate', dataRef: 'service' },
    { id: 'terminal', op: 'literal', encoding: 'utf8', value: 'tc3_request' },
    { id: 'secretSigning', op: 'hmac', algorithm: 'SHA-256', keyRef: 'secretService', dataRef: 'terminal' },
    { id: 'stringToSign', op: 'literal', encoding: 'utf8', value: stringToSign },
    { id: 'signature', op: 'hmac', algorithm: 'SHA-256', keyRef: 'secretSigning', dataRef: 'stringToSign' },
  ];
}

async function deployCosCertificate(hostApi, secretRefs, input, idempotencyKey, grantId, grantRefs) {
  const target = requiredCosTarget(input.target ?? input.domainName);
  const region = target.split('|', 1)[0];
  const leafPem = requiredPem(input.leafPem, 'leafPem', 'CERTIFICATE');
  const privateKeyPem = requiredPem(input.privateKeyPem, 'privateKeyPem', 'PRIVATE KEY');
  const orderedChainPem = input.orderedChainPem === undefined || input.orderedChainPem === '' ? '' : requiredPem(input.orderedChainPem, 'orderedChainPem', 'CERTIFICATE');
  const aliasBase = input.certificateName ?? target.split('|')[2];
  const alias = versionedCertificateName(requiredCertificateName(aliasBase), idempotencyKey);
  const uploadResponse = await callTencentWrite(hostApi, secretRefs, grantId, grantRefs, idempotencyKey, 'ssl', 'UploadCertificate', {
    CertificatePublicKey: `${leafPem}${orderedChainPem ? `\n${orderedChainPem}` : ''}`,
    CertificatePrivateKey: privateKeyPem,
    CertificateType: 'SVR',
    Alias: alias,
    Repeatable: false,
  });
  const uploadBody = responseBody(uploadResponse);
  const certificateId = requiredCertificateId(uploadBody.CertificateId ?? uploadBody.RepeatCertId ?? uploadBody.Response?.CertificateId ?? uploadBody.Response?.RepeatCertId);
  const deployResponse = await callTencentWrite(hostApi, secretRefs, grantId, grantRefs, idempotencyKey, 'ssl', 'DeployCertificateInstance', {
    CertificateId: certificateId,
    InstanceIdList: [target],
    ResourceType: 'cos',
  }, region);
  const deployBody = responseBody(deployResponse);
  const deployRecordId = deployBody.DeployRecordId ?? deployBody.Response?.DeployRecordId;
  const deployStatus = deployBody.DeployStatus ?? deployBody.Response?.DeployStatus;
  const requestId = safeVendorIdentifier(deployBody.RequestId ?? deployBody.Response?.RequestId);
  return successResult({ provider: PROVIDER, operation: 'certificate.deploy', status: 'ACCEPTED', target, certificateId, certificateName: alias, resourceType: 'cos', instanceIdList: [target], ...(deployRecordId !== undefined ? { deployRecordId } : {}), ...(deployStatus !== undefined ? { deployStatus } : {}), ...(requestId ? { requestId } : {}) }, { provider: PROVIDER, operation: 'DeployCertificateInstance', certificateId, target, resourceType: 'cos', instanceIdList: [target], ...(deployRecordId !== undefined ? { deployRecordId } : {}), ...(requestId ? { requestId } : {}) });
}

async function callTencentWrite(hostApi, secretRefs, grantId, grantRefs, idempotencyKey, service, action, body, region = '') {
  const request = await signRequest(hostApi, { scope: { endpoint: ENDPOINTS[service].endpoint } }, secretRefs, { service, action, apiVersion: ENDPOINTS[service].version, bodyText: stableJson(body), ...(region ? { region } : {}) }, body, idempotencyKey, 'certificate.deploy', grantId, grantRefs);
  return hostWriteHttpRequest(hostApi, request, grantRefs);
}

async function hostWriteHttpRequest(hostApi, input, grantRefs) {
  if (!hostApi || typeof hostApi.call !== 'function') throw hostError('Host API 不可用');
  let result;
  try { result = await hostApi.call('http.request', { url: input.url, method: input.method, headers: input.headers, body: input.body }, grantRefs); } catch { throw unknownWriteError('腾讯云 COS 写入请求结果未知'); }
  if (!result || result.ok !== true || !result.data || typeof result.data !== 'object' || Array.isArray(result.data)) throw unknownWriteError('腾讯云 COS 写入请求未返回有效回执');
  const body = responseBody(result.data);
  assertVendorSuccess(result.data, body, 'CLOUD_WRITE_FAILED', '腾讯云 COS 证书更新失败');
  return result.data;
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
function hostHttpRequest(hostApi, input, grantRefs) { return hostData(hostApi, () => hostApi.call('http.request', { url: input.url, method: input.method, headers: input.headers, body: input.body }, grantRefs)); }

function resolveCredential(value) {
  const credential = record(value, 'input.credential');
  if (credential.secretRefs === undefined) {
    const legacyRef = requiredSecretRef(credential.secretRef);
    return { secretId: legacyRef, secretKey: legacyRef };
  }
  const refs = record(credential.secretRefs, 'input.credential.secretRefs');
  return { secretId: requiredSecretRef(refs.secretId), secretKey: requiredSecretRef(refs.secretKey) };
}

function normalizeRequestInputs(requestInput) { if (!Array.isArray(requestInput.requests) || requestInput.requests.length === 0) return [requestInput]; return requestInput.requests.map((item, index) => record(item, `input.request.requests.${index}`)); }
function assertVendorSuccess(response, body, code, message) { const vendorCode = body.Response?.Error?.Code ?? body.Code ?? body.code ?? body.Response?.Code; if (statusCode(response) < 200 || statusCode(response) >= 300 || typeof vendorCode === 'string') throw contractError(code, `${message}${safeVendorIdentifier(vendorCode) ? `：${safeVendorIdentifier(vendorCode)}` : ''}`); }
function responseBody(response) { if (!response || typeof response !== 'object') return {}; if (response.body && typeof response.body === 'object' && !Array.isArray(response.body)) return response.body; if (typeof response.body === 'string') { try { return JSON.parse(response.body); } catch { return {}; } } return {}; }
function statusCode(response) { return typeof response?.statusCode === 'number' && Number.isInteger(response.statusCode) ? response.statusCode : 0; }
function successResult(output, externalReceipt) { return { success: true, status: 'SUCCESS', output, ...(externalReceipt ? { externalReceipt } : {}), warnings: [] }; }
function failureResult(error) { const item = error && typeof error === 'object' ? error : {}; const mayBeUnknown = item.mayBeUnknown === true; return { success: false, status: mayBeUnknown ? 'UNKNOWN' : 'FAILED', output: {}, warnings: [], error: { code: typeof item.code === 'string' ? item.code : 'CLOUD_PLUGIN_FAILED', message: safeErrorMessage(item.safeMessage), retryable: item.retryable === true, mayBeUnknown, secretRedacted: true } }; }
function requiredDescriptorEnv(name) { const value = process.env[name]?.trim(); if (!value || !/^[A-Za-z0-9._:-]{1,256}$/.test(value)) throw contractError('CLOUD_DESCRIPTOR_MISSING', `${name} 缺失或格式无效`); return value; }
function requiredDigestEnv(name) { const value = process.env[name]?.trim(); if (!value || !HASH_PATTERN.test(value)) throw contractError('CLOUD_DESCRIPTOR_MISSING', `${name} 缺失或格式无效`); return value; }
function record(value, path) { if (!value || typeof value !== 'object' || Array.isArray(value)) throw contractError('CLOUD_INPUT_INVALID', `${path} 必须是对象`); return value; }
function requiredService(value) { if (typeof value !== 'string' || !Object.hasOwn(ENDPOINTS, value)) throw contractError('CLOUD_INPUT_INVALID', '腾讯云服务不在固定集合'); return value; }
function requiredIdentifier(value, path) { if (typeof value !== 'string' || !/^[A-Za-z0-9._:/-]{1,512}$/.test(value)) throw contractError('CLOUD_INPUT_INVALID', `${path} 缺少固定标识`); return value; }
function requiredGrantRef(value) { if (typeof value !== 'string' || !/^[A-Za-z0-9._:-]{1,256}$/.test(value)) throw contractError('CLOUD_CONTRACT_DENIED', 'Cloud Action Grant 格式无效'); return value; }
function requiredIdempotencyKey(value) { if (typeof value !== 'string' || value.trim().length === 0 || value.length > 512) throw contractError('CLOUD_CONTRACT_DENIED', 'Cloud Action 幂等键无效'); return value; }
function requiredSecretRef(value) { if (typeof value !== 'string' || !/^secret:\/\/[A-Za-z0-9._:/#-]{1,512}$/.test(value)) throw contractError('CLOUD_INPUT_INVALID', 'SecretRef 格式无效'); return value; }
function requiredCredential(value, path) { if (typeof value !== 'string' || value.length === 0 || value.length > 512) throw contractError('CLOUD_CREDENTIAL_INVALID', `${path} 缺失`); return value; }
function requiredMethod(value) { if (typeof value !== 'string' || value.toUpperCase() !== 'POST') throw contractError('CLOUD_INPUT_INVALID', '腾讯云 API 只允许 POST'); return 'POST'; }
function requiredRegion(value) { if (typeof value !== 'string' || !/^[a-z0-9-]{1,64}$/.test(value)) throw contractError('CLOUD_INPUT_INVALID', '腾讯云地域无效'); return value; }
function tencentTimestamp(value) { if (typeof value !== 'string' || !Number.isFinite(Date.parse(value))) throw contractError('CLOUD_INPUT_INVALID', '请求时间戳无效'); const date = new Date(value); return { seconds: Math.floor(date.getTime() / 1000), date: date.toISOString().slice(0, 10) }; }
function requiredDomainName(value, path = 'target') { if (typeof value !== 'string' || !/^(?=.{1,253}$)(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z]{2,63}$/.test(value.trim())) throw contractError('CLOUD_INPUT_INVALID', `${path} 域名无效`); return value.trim().toLowerCase(); }
function requiredCosTarget(value) {
  if (typeof value !== 'string') throw contractError('CLOUD_INPUT_INVALID', 'COS 部署目标必须为 Region|Bucket|Domain');
  const parts = value.trim().toLowerCase().split('|');
  if (parts.length !== 3 || !/^[a-z0-9-]{1,64}$/.test(parts[0]) || !/^[a-z0-9][a-z0-9.-]{1,127}$/.test(parts[1]) || !/^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(parts[2])) throw contractError('CLOUD_INPUT_INVALID', 'COS 部署目标必须为 Region|Bucket|Domain');
  return parts.join('|');
}
function requiredCertificateName(value) { if (typeof value !== 'string' || !/^[A-Za-z0-9._-]{1,128}$/.test(value)) throw contractError('CLOUD_INPUT_INVALID', '证书名称无效'); return value; }
function requiredCertificateId(value) { if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(value)) throw contractError('CLOUD_WRITE_FAILED', '腾讯云证书上传响应缺少有效证书 ID'); return value; }
function versionedCertificateName(baseName, idempotencyKey) { const normalizedKey = String(idempotencyKey).replace(/^sha256:/i, ''); const suffix = /^[a-f0-9]{64}$/i.test(normalizedKey) ? normalizedKey.slice(0, 12).toLowerCase() : createHash('sha256').update(normalizedKey).digest('hex').slice(0, 12); return `${baseName.slice(0, 114)}-${suffix}`; }
function requiredPem(value, name, marker) {
  const valid = typeof value === 'string' && (value.includes(`-----BEGIN ${marker}`) || (marker === 'PRIVATE KEY' && value.includes('-----BEGIN RSA PRIVATE KEY')));
  if (!valid) throw contractError('CLOUD_ARTIFACT_INVALID', `证书 Artifact 的 ${name} 缺失或格式无效`);
  return value.trim();
}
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
