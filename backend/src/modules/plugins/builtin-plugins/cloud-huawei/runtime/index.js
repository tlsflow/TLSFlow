import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const runtimeDirectory = dirname(fileURLToPath(import.meta.url));
const packageDirectory = resolve(runtimeDirectory, '..');
const packageManifest = JSON.parse(readPackageResource('manifest.json'));
const PLUGIN_ID = packageManifest.pluginId;
const PLUGIN_VERSION = packageManifest.version;
const PROVIDER = 'cloud.huawei';
const SIGNATURE_ALGORITHM = 'SDK-HMAC-SHA256';
const CDN_READ_PATH = '/v1.0/cdn/domains';
const CDN_DEPLOY_PATH = '/v1.0/cdn/domains/config-https-info';
const CDN_HOST_PATTERN = /^cdn(?:\.[a-z0-9-]+)?\.myhuaweicloud\.(?:com|cn|eu)$/i;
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
  if (!normalized || normalized.startsWith('/') || normalized.includes(String.fromCharCode(0)) || relativePath === '..' || relativePath.startsWith('../')) {
    throw new Error('插件包资源路径越界');
  }
  return readFileSync(join(packageDirectory, relativePath), 'utf8');
}

function actionDescriptors(resourceHash) {
  const contracts = packageManifest.resources?.actionContracts;
  if (!contracts || typeof contracts !== 'object' || Array.isArray(contracts)) {
    throw contractError('CLOUD_DESCRIPTOR_MISSING', 'Cloud 插件缺少 Action Contract 资源声明');
  }
  const actions = Object.entries(contracts).map(([actionId, resourcePath]) => {
    let contract;
    try {
      contract = JSON.parse(readPackageResource(String(resourcePath)));
    } catch {
      throw contractError('CLOUD_DESCRIPTOR_MISSING', `Action Contract 资源无效：${actionId}`);
    }
    if (!contract || typeof contract !== 'object' || Array.isArray(contract)
      || contract.apiVersion !== 'gcac.plugin-action-contract/v1'
      || contract.actionId !== actionId
      || !CAPABILITIES.includes(contract.capability)
      || contract.actionContractVersion !== 'v1'
      || !contract.inputSchema
      || !contract.outputSchema) {
      throw contractError('CLOUD_DESCRIPTOR_MISSING', `Action Contract 内容无效：${actionId}`);
    }
    return Object.freeze({
      actionId,
      capability: contract.capability,
      actionContractVersion: contract.actionContractVersion,
      inputSchemaSha256: schemaHash(contract.inputSchema),
      outputSchemaSha256: schemaHash(contract.outputSchema),
      resourceHash,
    });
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
  try {
    if (context?.capability === 'certificate.deploy') {
      throw contractError('PLUGIN_RUNNER_SCOPE_FORBIDDEN', '华为云证书生命周期必须由普通 DSL 通过 cloud.service.execute 原子 Action 执行');
    }
    const operation = OPERATION_BY_CAPABILITY[context?.capability];
    if (!operation) throw contractError('PLUGIN_RUNNER_SCOPE_FORBIDDEN', 'Cloud Runner 未声明该能力');
    assertContext(context, descriptor, operation);
    const input = record(context.input, 'input');
    const grantRefs = [...context.grantRefs];
    const grantId = requiredGrantRef(grantRefs[0]);
    const idempotencyKey = requiredIdempotencyKey(context.idempotencyKey);
    const credential = resolveCredential(input.credential);
    const service = await hostCloudServiceGet(hostApi, { cloudServiceRef: requiredIdentifier(input.cloudServiceRef, 'cloudServiceRef') }, grantRefs);

    if (WRITE_CAPABILITIES.has(context.capability)) {
      return await deployCdnCertificate(hostApi, service, credential, input, idempotencyKey, grantId, grantRefs);
    }

    const requestInput = normalizeReadRequest(input.request);
    const request = await signRequest(hostApi, service, credential, {
      path: CDN_READ_PATH,
      method: 'GET',
      query: requestInput.query,
      timestamp: requestInput.timestamp,
      bodyText: '',
    }, idempotencyKey, grantId, grantRefs);
    const response = await hostHttpRequest(hostApi, request, grantRefs);
    return operation === 'connection-test'
      ? readResult(operation, response)
      : discoverResult(response, descriptor);
  } catch (error) {
    return failureResult(error);
  }
}

function assertContext(context, descriptor, operation) {
  if (!context || typeof context !== 'object') throw contractError('CLOUD_CONTRACT_DENIED', '执行上下文缺失');
  if (context.pluginVersionId !== descriptor.pluginVersionId || context.pluginId !== descriptor.pluginId || context.pluginVersion !== descriptor.pluginVersion) {
    throw contractError('CLOUD_CONTRACT_DENIED', '执行上下文身份未绑定到固定 PluginVersion');
  }
  if (!CAPABILITIES.includes(context.capability)) throw contractError('PLUGIN_RUNNER_SCOPE_FORBIDDEN', '当前华为云插件未声明该 Capability');
  if (!operation) throw contractError('CLOUD_CONTRACT_DENIED', 'Capability 未绑定到 Cloud 插件');
  if (!Array.isArray(context.grantRefs) || context.grantRefs.length === 0) throw contractError('CLOUD_CONTRACT_DENIED', 'Cloud 插件执行缺少 Grant');
  if (context.actionId !== `${context.capability}.v1` || context.actionContractVersion !== 'v1') {
    throw contractError('CLOUD_CONTRACT_DENIED', 'Cloud Action 身份未绑定到固定合同');
  }
  const write = WRITE_CAPABILITIES.has(context.capability);
  if (context.writeEffect !== write) throw contractError('CLOUD_CONTRACT_DENIED', write ? 'Cloud 证书更新 Action 必须声明写入效果' : 'Cloud 识别 Action 必须为只读');
  for (const key of ['packageHash', 'manifestHash', 'resourceHash']) {
    if (context[key] !== descriptor[key]) throw contractError('CLOUD_CONTRACT_DENIED', '执行绑定摘要与固定 PluginVersion 不一致');
  }
}

function readResult(operation, response) {
  const body = responseBody(response);
  assertVendorSuccess(response, body, 'CLOUD_READ_FAILED', '华为云 CDN 只读请求失败');
  const requestId = safeVendorIdentifier(body.request_id ?? body.requestId ?? responseHeader(response, 'x-request-id'));
  return successResult({
    provider: PROVIDER,
    operation,
    signatureAlgorithm: SIGNATURE_ALGORITHM,
    signatureVerified: response.signatureVerified === true,
    status: 'SUCCEEDED',
    ...(requestId ? { requestId } : {}),
  });
}

function discoverResult(response, descriptor) {
  const body = responseBody(response);
  assertVendorSuccess(response, body, 'CLOUD_DISCOVERY_FAILED', '华为云 CDN 域名发现请求失败');
  if (body.domains !== undefined && !Array.isArray(body.domains)) {
    throw contractError('CLOUD_DISCOVERY_FAILED', '华为云 CDN 返回的 domains 字段格式无效');
  }
  const resources = normalizeDiscoveryResponse(body, descriptor);
  const requestId = safeVendorIdentifier(body.request_id ?? body.requestId ?? responseHeader(response, 'x-request-id'));
  return successResult({
    provider: PROVIDER,
    operation: 'discover',
    signatureAlgorithm: SIGNATURE_ALGORITHM,
    signatureVerified: response.signatureVerified === true,
    status: 'SUCCEEDED',
    resources,
    ...(requestId ? { requestId } : {}),
  });
}

export function normalizeDiscoveryResponse(body, descriptor) {
  const response = record(body, 'response');
  const domains = Array.isArray(response.domains) ? response.domains : [];
  return domains.map((item, index) => {
    const domain = record(item, `domains.${index}`);
    const domainName = requiredDomainName(domain.domain_name, `domains.${index}.domain_name`);
    const resourceId = typeof domain.id === 'string' && domain.id.trim() ? requiredIdentifier(domain.id, `domains.${index}.id`) : domainName;
    const region = normalizeRegion(domain.service_area);
    const metadata = compactMetadata({
      domainId: typeof domain.id === 'string' ? domain.id : undefined,
      domainName,
      businessType: domain.business_type,
      serviceArea: domain.service_area,
      domainStatus: domain.domain_status,
      httpsStatus: domain.https_status,
      cname: domain.cname,
      enterpriseProjectId: domain.enterprise_project_id,
    });
    const certificateEndpoint = {
      endpointKey: domainName,
      targetType: 'cloud.huawei.cdn.certificate',
      targetKey: domainName,
      bindingKey: domainName,
      supportedCapabilities: ['cloud.service.discover', 'certificate.deploy'],
      executionLocations: ['CONTROL_PLANE'],
    };
    return {
      apiVersion: 'gcac.cloud-service/v1',
      kind: 'CloudServiceResource',
      stableKey: `${descriptor.pluginId}:cdn.domain:${resourceId}`,
      pluginId: descriptor.pluginId,
      pluginVersionId: descriptor.pluginVersionId,
      provider: PROVIDER,
      resourceId,
      resourceType: 'cdn.domain',
      region,
      displayName: domainName,
      frameworkKey: 'cdn.huawei',
      frameworkDisplayName: 'Huawei Cloud CDN',
      targetType: certificateEndpoint.targetType,
      targetKey: certificateEndpoint.targetKey,
      bindingKey: certificateEndpoint.bindingKey,
      supportedCapabilities: certificateEndpoint.supportedCapabilities,
      executionLocations: certificateEndpoint.executionLocations,
      metadata: { ...metadata, certificateEndpoints: [certificateEndpoint] },
    };
  });
}

async function deployCdnCertificate(hostApi, service, credential, input, idempotencyKey, grantId, grantRefs) {
  const target = requiredDomainName(input.target, 'target');
  const certificateName = requiredCertificateName(input.certificateName);
  const leafPem = requiredPem(input.leafPem, 'leafPem', 'CERTIFICATE');
  const privateKeyPem = requiredPem(input.privateKeyPem, 'privateKeyPem', 'PRIVATE KEY');
  const orderedChainPem = input.orderedChainPem === undefined || input.orderedChainPem === ''
    ? ''
    : requiredPem(input.orderedChainPem, 'orderedChainPem', 'CERTIFICATE');
  const certificatePem = `${leafPem}${orderedChainPem ? `\n${orderedChainPem}` : ''}`;
  if (Buffer.byteLength(certificatePem, 'utf8') > 20 * 1024) {
    throw contractError('CLOUD_ARTIFACT_INVALID', '华为云 CDN 完整证书链不能超过 20KB');
  }
  const body = {
    https: {
      domain_name: target,
      https_switch: 1,
      cert_name: certificateName,
      certificate: certificatePem,
      private_key: privateKeyPem,
    },
  };
  const enterpriseProjectId = input.enterpriseProjectId === undefined
    ? undefined
    : requiredEnterpriseProjectId(input.enterpriseProjectId);
  const request = await signRequest(hostApi, service, credential, {
    path: CDN_DEPLOY_PATH,
    method: 'PUT',
    query: enterpriseProjectId ? { enterprise_project_id: enterpriseProjectId } : {},
    bodyText: stableJson(body),
  }, idempotencyKey, grantId, grantRefs);
  const response = await hostWriteHttpRequest(hostApi, request, grantRefs);
  const result = responseBody(response);
  const vendorStatus = typeof result.status === 'string' ? result.status.trim().toLowerCase() : undefined;
  if (vendorStatus && vendorStatus !== 'success') throw contractError('CLOUD_WRITE_FAILED', '华为云 CDN 证书配置失败');
  if (Array.isArray(result.result)) {
    const failed = result.result.some((item) => String(item?.status ?? '').toLowerCase() !== 'success');
    if (failed) throw contractError('CLOUD_WRITE_FAILED', '华为云 CDN 至少一个域名证书配置失败');
  }
  const requestId = safeVendorIdentifier(result.request_id ?? result.requestId ?? responseHeader(response, 'x-request-id'));
  return successResult({
    provider: PROVIDER,
    operation: 'certificate.deploy',
    status: 'ACCEPTED',
    target,
    certificateName,
    httpsSwitch: 1,
    ...(vendorStatus ? { vendorStatus } : {}),
    ...(requestId ? { requestId } : {}),
  });
}

async function signRequest(hostApi, service, credential, options, idempotencyKey, grantId, grantRefs) {
  const { endpoint } = cloudServiceScope(service);
  const path = requiredPath(options.path);
  const method = requiredMethod(options.method);
  const url = new URL(path, endpoint);
  const timestamp = huaweiTimestamp(options.timestamp ?? new Date().toISOString());
  const queryObject = sanitizeQuery(options.query);
  const query = canonicalQuery(queryObject);
  const bodyText = typeof options.bodyText === 'string' ? options.bodyText : '';
  if (bodyText.length > 1024 * 1024) throw contractError('CLOUD_INPUT_INVALID', '请求体超过 1MiB 限制');
  const payloadHash = sha256Hex(bodyText);
  const canonicalHeaders = `content-type:application/json\nhost:${url.host}\nx-sdk-date:${timestamp}\n`;
  const signedHeaders = 'content-type;host;x-sdk-date';
  const canonicalRequest = `${method}\n${url.pathname}\n${query}\n${canonicalHeaders}\n${signedHeaders}\n${payloadHash}`;
  const stringToSign = `${SIGNATURE_ALGORITHM}\n${timestamp}\n${sha256Hex(canonicalRequest)}`;
  const publicIdentifier = await hostCryptoPublicIdentifier(hostApi, {
    grantId,
    secretRef: credential.accessKey,
    fieldClass: 'PUBLIC_IDENTIFIER',
  }, grantRefs);
  const hmacResult = await hostCryptoHmac(hostApi, {
    grantId,
    contractVersion: 'gcac.crypto-hmac/v1',
    operations: [
      { id: 'signingKey', op: 'secret', secretRef: credential.secretKey, encoding: 'utf8' },
      { id: 'stringToSign', op: 'literal', encoding: 'utf8', value: stringToSign },
      { id: 'signature', op: 'hmac', algorithm: 'SHA-256', keyRef: 'signingKey', dataRef: 'stringToSign' },
    ],
    resultNodeId: 'signature',
    resultEncoding: 'hex',
  }, grantRefs);
  const accessKey = requiredCredential(publicIdentifier.publicValue, 'publicValue');
  const signature = requiredCredential(hmacResult.signature, 'signature');
  const authorization = `${SIGNATURE_ALGORITHM} Access=${accessKey}, SignedHeaders=${signedHeaders}, Signature=${signature}`;
  return {
    provider: PLUGIN_ID,
    algorithm: SIGNATURE_ALGORITHM,
    method,
    url: `${endpoint}${url.pathname}${query ? `?${query}` : ''}`,
    path: url.pathname,
    query: queryObject,
    headers: {
      authorization,
      host: url.host,
      'content-type': 'application/json',
      'x-sdk-date': timestamp,
      'x-gcac-request-nonce': idempotencyKey,
    },
    signedHeaders: signedHeaders.split(';'),
    body: bodyText,
  };
}

async function hostWriteHttpRequest(hostApi, input, grantRefs) {
  if (!hostApi || typeof hostApi.call !== 'function') throw unknownWriteError('Host API 不可用，华为云 CDN 写入结果未知');
  let result;
  try {
    result = await hostApi.call('http.request', { url: input.url, method: input.method, headers: input.headers, body: input.body }, grantRefs);
  } catch {
    throw unknownWriteError('华为云 CDN 写入连接中断，外部状态未知');
  }
  if (!result || result.ok !== true || !result.data || typeof result.data !== 'object' || Array.isArray(result.data)) {
    throw unknownWriteError('华为云 CDN 写入未返回有效回执');
  }
  const body = responseBody(result.data);
  assertVendorSuccess(result.data, body, 'CLOUD_WRITE_FAILED', '华为云 CDN 证书配置失败');
  return result.data;
}

async function hostData(hostApi, invoke) {
  if (!hostApi || typeof hostApi.call !== 'function') throw hostError('Host API 不可用');
  let result;
  try {
    result = await invoke();
  } catch {
    throw hostError('Cloud Host API 调用失败');
  }
  if (!result || result.ok !== true || !result.data || typeof result.data !== 'object' || Array.isArray(result.data)) {
    throw hostError('Cloud Host API 返回无效结果');
  }
  return result.data;
}

function hostCloudServiceGet(hostApi, input, grantRefs) { return hostData(hostApi, () => hostApi.call('cloudService.get', input, grantRefs)); }
function hostCryptoHmac(hostApi, input, grantRefs) { return hostData(hostApi, () => hostApi.call('crypto.hmac', input, grantRefs)); }
function hostCryptoPublicIdentifier(hostApi, input, grantRefs) { return hostData(hostApi, () => hostApi.call('crypto.public-identifier', input, grantRefs)); }
function hostHttpRequest(hostApi, input, grantRefs) { return hostData(hostApi, () => hostApi.call('http.request', { url: input.url, method: input.method, headers: input.headers, body: input.body }, grantRefs)); }

function resolveCredential(value) {
  const credential = record(value, 'input.credential');
  const refs = record(credential.secretRefs, 'input.credential.secretRefs');
  return {
    accessKey: requiredSecretRef(refs.accessKey),
    secretKey: requiredSecretRef(refs.secretKey),
  };
}

function normalizeReadRequest(value) {
  const request = record(value, 'input.request');
  if (requiredMethod(request.method) !== 'GET' || requiredPath(request.uri) !== CDN_READ_PATH) {
    throw contractError('CLOUD_INPUT_INVALID', '华为云 CDN 发现只允许 GET /v1.0/cdn/domains');
  }
  return { query: sanitizeQuery(request.query), timestamp: request.timestamp };
}

function assertVendorSuccess(response, body, code, message) {
  const status = typeof body.status === 'string' ? body.status.trim().toLowerCase() : '';
  const error = body.error ?? body.Error;
  if (status === 'fail' || status === 'failed' || status === 'error' || error || statusCode(response) < 200 || statusCode(response) >= 300) {
    throw contractError(code, message);
  }
}

function responseBody(response) {
  if (!response || typeof response !== 'object') return {};
  if (response.body && typeof response.body === 'object' && !Array.isArray(response.body)) return response.body;
  if (typeof response.body === 'string') {
    try { return JSON.parse(response.body); } catch { return {}; }
  }
  if (typeof response.bodyText === 'string') {
    try { return JSON.parse(response.bodyText); } catch { return {}; }
  }
  return {};
}

function responseHeader(response, name) {
  const headers = response?.headers;
  if (!headers || typeof headers !== 'object') return '';
  const wanted = name.toLowerCase();
  const entry = Object.entries(headers).find(([key]) => key.toLowerCase() === wanted);
  return typeof entry?.[1] === 'string' ? entry[1] : '';
}

function statusCode(response) { return typeof response?.statusCode === 'number' && Number.isInteger(response.statusCode) ? response.statusCode : 0; }
function successResult(output) { return { success: true, status: 'SUCCESS', output, warnings: [] }; }
function failureResult(error) {
  const item = error && typeof error === 'object' ? error : {};
  const mayBeUnknown = item.mayBeUnknown === true;
  return {
    success: false,
    status: mayBeUnknown ? 'UNKNOWN' : 'FAILED',
    output: {},
    warnings: [],
    error: {
      code: typeof item.code === 'string' ? item.code : 'CLOUD_PLUGIN_FAILED',
      message: safeErrorMessage(item.safeMessage),
      retryable: item.retryable === true,
      mayBeUnknown,
      secretRedacted: true,
    },
  };
}

function requiredDescriptorEnv(name) {
  const value = process.env[name]?.trim();
  if (!value || !/^[A-Za-z0-9._:-]{1,256}$/.test(value)) throw contractError('CLOUD_DESCRIPTOR_MISSING', `${name} 缺失或格式无效`);
  return value;
}
function requiredDigestEnv(name) {
  const value = process.env[name]?.trim();
  if (!value || !HASH_PATTERN.test(value)) throw contractError('CLOUD_DESCRIPTOR_MISSING', `${name} 缺失或格式无效`);
  return value;
}
function record(value, path) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw contractError('CLOUD_INPUT_INVALID', `${path} 必须是对象`);
  return value;
}
function cloudServiceScope(service) {
  const serviceRecord = record(service, 'service');
  const scope = record(serviceRecord.scope, 'service.scope');
  const endpoint = requiredEndpoint(scope.endpoint);
  return { endpoint };
}
function requiredIdentifier(value, path) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9._:/-]{1,512}$/.test(value.trim())) throw contractError('CLOUD_INPUT_INVALID', `${path} 缺少固定标识`);
  return value.trim();
}
function requiredGrantRef(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9._:-]{1,256}$/.test(value)) throw contractError('CLOUD_CONTRACT_DENIED', 'Cloud Action Grant 格式无效');
  return value;
}
function requiredIdempotencyKey(value) {
  if (typeof value !== 'string' || value.trim().length === 0 || value.length > 512) throw contractError('CLOUD_CONTRACT_DENIED', 'Cloud Action 幂等键无效');
  return value;
}
function requiredSecretRef(value) {
  if (typeof value !== 'string' || !/^secret:\/\/[A-Za-z0-9._:/#-]{1,512}$/.test(value)) throw contractError('CLOUD_INPUT_INVALID', 'SecretRef 格式无效');
  return value;
}
function requiredCredential(value, path) {
  if (typeof value !== 'string' || value.length === 0 || value.length > 2048) throw contractError('CLOUD_CREDENTIAL_INVALID', `${path} 缺失`);
  return value;
}
function requiredPem(value, name, marker) {
  const valid = typeof value === 'string' && (value.includes(`-----BEGIN ${marker}`)
    || (marker === 'PRIVATE KEY' && (value.includes('-----BEGIN RSA PRIVATE KEY') || value.includes('-----BEGIN EC PRIVATE KEY'))));
  if (!valid) throw contractError('CLOUD_ARTIFACT_INVALID', `证书 Artifact 的 ${name} 缺失或格式无效`);
  return value.trim();
}
function requiredDomainName(value, path = 'target') {
  if (typeof value !== 'string' || !/^(?=.{1,253}$)(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z]{2,63}$/.test(value.trim())) throw contractError('CLOUD_INPUT_INVALID', `${path} 域名无效`);
  return value.trim().toLowerCase();
}
function requiredCertificateName(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9._-]{3,64}$/.test(value.trim())) throw contractError('CLOUD_INPUT_INVALID', '华为云 CDN 证书名称必须为 3-64 位 ASCII 字符');
  return value.trim();
}
function requiredEnterpriseProjectId(value) {
  if (typeof value !== 'string' || value.trim().length < 1 || value.trim().length > 64 || !/^[A-Za-z0-9._-]+$/.test(value.trim())) throw contractError('CLOUD_INPUT_INVALID', '企业项目 ID 无效');
  return value.trim();
}
function requiredEndpoint(value) {
  if (typeof value !== 'string' || !/^https:\/\/[^/\s?#]+$/i.test(value)) throw contractError('CLOUD_SERVICE_INVALID', 'Cloud Service Endpoint 无效');
  let url;
  try { url = new URL(value); } catch { throw contractError('CLOUD_SERVICE_INVALID', 'Cloud Service Endpoint 无效'); }
  if (url.protocol !== 'https:' || url.pathname !== '/' || url.search || url.hash || !CDN_HOST_PATTERN.test(url.hostname)) {
    throw contractError('CLOUD_SERVICE_INVALID', 'Cloud Service Endpoint 必须属于华为云 CDN');
  }
  return url.origin;
}
function requiredPath(value) {
  if (typeof value !== 'string' || !value.startsWith('/') || value.includes('..') || value.includes('?') || value.includes('#') || value.length > 2048) throw contractError('CLOUD_INPUT_INVALID', '请求路径无效');
  return value;
}
function requiredMethod(value) {
  if (typeof value !== 'string' || !['GET', 'PUT'].includes(value.toUpperCase())) throw contractError('CLOUD_INPUT_INVALID', '华为云 CDN 请求方法不在固定集合');
  return value.toUpperCase();
}
function sanitizeQuery(value) {
  if (value === undefined) return {};
  const query = record(value, 'request.query');
  const allowed = new Set(['domain_name', 'business_type', 'domain_status', 'service_area', 'page_size', 'page_number', 'show_tags', 'exact_match', 'enterprise_project_id']);
  const result = {};
  for (const [key, item] of Object.entries(query)) {
    if (!allowed.has(key) || !['string', 'number', 'boolean'].includes(typeof item)) throw contractError('CLOUD_INPUT_INVALID', '华为云 CDN 查询参数无效');
    if (key === 'page_size' && (!Number.isInteger(item) || item < 1 || item > 10000)) throw contractError('CLOUD_INPUT_INVALID', 'page_size 超出华为云 CDN 范围');
    if (key === 'page_number' && (!Number.isInteger(item) || item < 1 || item > 65535)) throw contractError('CLOUD_INPUT_INVALID', 'page_number 超出华为云 CDN 范围');
    result[key] = String(item);
  }
  return result;
}
function huaweiTimestamp(value) {
  if (typeof value !== 'string' || !Number.isFinite(Date.parse(value))) throw contractError('CLOUD_INPUT_INVALID', '请求时间戳无效');
  return new Date(value).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
}
function canonicalQuery(query) {
  return Object.entries(query).sort(([left], [right]) => left.localeCompare(right)).map(([key, value]) => `${rfc3986(key)}=${rfc3986(String(value))}`).join('&');
}
function rfc3986(value) { return encodeURIComponent(value).replace(/[!'()*]/g, (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`); }
function sha256Hex(value) { return createHash('sha256').update(value).digest('hex'); }
function stableJson(value) {
  if (value === null) return 'null';
  if (value === undefined) return '';
  if (typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableJson(value[key])}`).join(',')}}`;
}
function schemaHash(schema) { return `sha256:${sha256Hex(stableJson(schema))}`; }
function normalizeRegion(value) {
  const normalized = typeof value === 'string' ? value.trim().toLowerCase() : '';
  return normalized || 'global';
}
function compactMetadata(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined && item !== null && item !== ''));
}
function safeVendorIdentifier(value) { return typeof value === 'string' && /^[A-Za-z0-9._:-]{1,128}$/.test(value.trim()) ? value.trim() : ''; }
function safeErrorMessage(value) { const message = typeof value === 'string' && value.trim() ? value.trim() : 'Cloud 插件执行失败'; return message.slice(0, 512); }
function contractError(code, safeMessage) { const error = new Error(safeMessage); error.code = code; error.safeMessage = safeMessage; error.retryable = false; error.mayBeUnknown = false; return error; }
function hostError(safeMessage) { const error = contractError('CLOUD_HOST_CALL_FAILED', safeMessage); error.retryable = true; return error; }
function unknownWriteError(safeMessage) { const error = contractError('CLOUD_WRITE_UNKNOWN', safeMessage); error.mayBeUnknown = true; return error; }
