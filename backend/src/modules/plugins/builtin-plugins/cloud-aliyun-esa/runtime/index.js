import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const runtimeDirectory = dirname(fileURLToPath(import.meta.url));
const packageDirectory = resolve(runtimeDirectory, '..');
const packageManifest = JSON.parse(readPackageResource('manifest.json'));
const PLUGIN_ID = packageManifest.pluginId;
const PLUGIN_VERSION = packageManifest.version;
const PROVIDER = 'cloud.aliyun.esa';
const SIGNATURE_ALGORITHM = 'ALIYUN-RPC-HMAC-SHA1';
const CAPABILITIES = Object.freeze(packageManifest.capabilities.map((item) => item.key));
const PERMISSIONS = Object.freeze([...packageManifest.permissions]);
const OPERATION_BY_CAPABILITY = Object.freeze({
  'cloud.service.connection-test': 'connection-test',
  'cloud.service.discover': 'discover',
  'cloud.service.execute': 'certificate.deploy',
});
const WRITE_CAPABILITIES = new Set(['cloud.service.execute']);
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
    if (context.capability === 'cloud.service.execute') {
      return await deployEsaCertificate(hostApi, credential, input, idempotencyKey, grantId, grantRefs);
    }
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
  if (WRITE_CAPABILITIES.has(context.capability) ? context.writeEffect !== true : context.writeEffect !== false) throw contractError('CLOUD_CONTRACT_DENIED', WRITE_CAPABILITIES.has(context.capability) ? 'Cloud 证书部署 Action 必须声明写入效果' : 'Cloud 识别 Action 必须为只读');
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
    : esaSiteItems(item).map((resource) => ({ source: resource, shape: 'aliyun-esa' })));
  return normalizeDiscoveryResources(resources, descriptor);
}

export function normalizeDiscoveryResources(resources, descriptor) {
  const normalized = resources.map(({ source, shape }, index) => {
    const resource = record(source, `resources.${index}`);
    const siteName = shape === 'aliyun-esa'
      ? firstString(resource.SiteName, resource.DomainName, resource.Name)
      : '';
    const siteId = shape === 'aliyun-esa'
      ? firstIdentifier(resource.SiteId, resource.siteId)
      : '';
    const resourceId = shape === 'aliyun-esa'
      ? requiredIdentifier(siteId || siteName, `Sites.${index}.SiteId`).toLowerCase()
      : requiredIdentifier(resource.id, `resources.${index}.id`);
    const resourceType = shape === 'aliyun-esa'
      ? 'esa.site'
      : requiredIdentifier(resource.type, `resources.${index}.type`);
    const region = shape === 'aliyun-esa'
      ? normalizeRegion(resource.Region ?? resource.region)
      : requiredIdentifier(resource.region, `resources.${index}.region`);
    const displayName = shape === 'aliyun-esa' ? (siteName || siteId) : resource.displayName;
    const metadata = shape === 'aliyun-esa'
      ? compactMetadata({
        siteId: siteId || undefined,
        siteName: siteName || undefined,
        domainName: siteName || undefined,
        status: resource.DomainStatus ?? resource.Status,
        cname: resource.Cname,
        createTime: resource.CreateTime ?? resource.GmtCreated,
        updateTime: resource.UpdateTime ?? resource.GmtModified,
      })
      : compactMetadata({
        ...(resource.metadata ?? {}),
      });
    const certificate = resourceType === 'esa.site'
      ? readCertificateFacts(resource, metadata)
      : undefined;
    const certificateMetadata = certificate ? { ...metadata, certificate } : metadata;
    const certificateEndpoints = resourceType === 'esa.site'
      ? declaredCertificateEndpoints(resource, shape, resourceId, certificateMetadata, certificate)
      : undefined;
    const normalizedMetadata = certificateEndpoints && certificateEndpoints.length > 0
      ? { ...certificateMetadata, certificateEndpoints }
      : certificateMetadata;
    const frameworkKey = typeof resource.frameworkKey === 'string' && resource.frameworkKey.trim()
      ? resource.frameworkKey.trim()
      : 'aliyun.esa';
    const frameworkDisplayName = typeof resource.frameworkDisplayName === 'string' && resource.frameworkDisplayName.trim()
      ? resource.frameworkDisplayName.trim()
      : '阿里云 ESA';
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
  // 阿里云 ESA 域名的证书更新目标由域名本身确定；ListSites
  // 未必返回 CertId，因此不能把当前证书事实是否完整当成目标是否存在的条件。
  // 当前包只发布只读发现目标；历史写入实现不会通过 Manifest 能力门禁。
  if (shape === 'aliyun-esa' && metadata.siteId) {
    return [{
      endpointKey: metadata.siteName ?? resourceId,
      targetType: 'cloud.aliyun.esa.certificate',
      targetKey: resourceId,
      bindingKey: metadata.siteId,
      supportedCapabilities: ['cloud.service.discover', 'certificate.deploy'],
      executionLocations: ['CONTROL_PLANE'],
      metadata: { siteId: metadata.siteId, ...(certificate?.providerCertificateId ? { providerCertificateId: certificate.providerCertificateId } : {}) },
    }];
  }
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
    // ESA 资源的顶层端点会进入 certificateEndpoints；不把不完整字段继续传播到标准资源。
    if (resourceType === 'esa.site') return undefined;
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

function esaSiteItems(body) {
  const sites = body?.Sites;
  if (Array.isArray(sites)) return sites;
  if (Array.isArray(sites?.Site)) return sites.Site;
  const domains = body?.Domains;
  if (Array.isArray(domains?.PageData)) return domains.PageData;
  return Array.isArray(domains?.Domain) ? domains.Domain : [];
}

function normalizeRegion(value) { const normalized = typeof value === 'string' ? value.trim().toLowerCase() : ''; return normalized || 'global'; }

function firstString(...values) {
  return values.find((value) => typeof value === 'string' && value.trim())?.trim() ?? '';
}

function firstIdentifier(...values) {
  const value = values.find((item) => (typeof item === 'string' && item.trim()) || (typeof item === 'number' && Number.isSafeInteger(item)));
  return value === undefined ? '' : String(value).trim();
}

function compactMetadata(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined && item !== null && item !== ''));
}

const DEFAULT_ENDPOINT = 'https://esa.cn-hangzhou.aliyuncs.com';
const READ_ACTION = 'ListSites';
const WRITE_ACTION = 'SetCertificate';

async function signRequest(hostApi, service, secretRefs, requestInput, body, idempotencyKey, operation, grantId, grantRefs, internal = false) {
  const { endpoint: serviceEndpoint } = cloudServiceScope(service);
  const endpoint = requestInput.endpoint === undefined ? serviceEndpoint : requiredEndpoint(requestInput.endpoint);
  if (endpoint !== serviceEndpoint || endpoint !== DEFAULT_ENDPOINT) throw contractError('CLOUD_SERVICE_INVALID', '阿里云 ESA 请求端点必须为固定官方端点');
  const path = requiredPath(requestInput.uri);
  if (path !== '/') throw contractError('CLOUD_INPUT_INVALID', '阿里云 ESA RPC 请求路径必须为 /');
  const url = new URL(path, endpoint);
  const method = requiredMethod(requestInput.method ?? (internal ? 'POST' : 'GET'));
  if (internal ? method !== 'POST' : method !== 'GET') throw contractError('CLOUD_INPUT_INVALID', internal ? '阿里云 ESA 写入 RPC 只允许 POST' : '阿里云 ESA 只读 RPC 只允许 GET');
  const action = requiredIdentifier(requestInput.action ?? READ_ACTION, 'request.action');
  if ((internal && action !== WRITE_ACTION) || (!internal && (operation !== 'connection-test' && operation !== 'discover' || action !== READ_ACTION))) throw contractError('CLOUD_INPUT_INVALID', '阿里云 ESA Action 不在插件声明的白名单');
  const timestamp = aliTimestamp(requestInput.timestamp ?? new Date().toISOString());
  const query = sanitizeQuery(requestInput.query);
  const form = requestInput.form === undefined ? undefined : sanitizeForm(requestInput.form);
  const bodyText = form ? undefined : stableJson(body);
  const publicIdentifier = await hostCryptoPublicIdentifier(hostApi, {
    grantId,
    secretRef: requiredSecretRef(secretRefs.accessKeyId),
    fieldClass: 'PUBLIC_IDENTIFIER',
  }, grantRefs);
  const params = {
    Action: action,
    AccessKeyId: requiredCredential(publicIdentifier.publicValue, 'publicValue'),
    Format: 'JSON',
    SignatureMethod: 'HMAC-SHA1',
    // 中文说明：SignatureNonce 是厂商防重放随机数，不能复用宿主的业务幂等键。
    SignatureNonce: randomUUID(),
    SignatureVersion: '1.0',
    // 中文说明：阿里云 RPC 公共参数名称是 Timestamp，不能使用签名算法自定义字段。
    Timestamp: timestamp,
    Version: requiredIdentifier(requestInput.apiVersion ?? '2024-09-10', 'request.apiVersion'),
    ...query,
    ...(form ?? {}),
  };
  const unsigned = canonicalQuery(params);
  const stringToSign = `${method}&%2F&${rfc3986(unsigned)}`;
  const signature = await hostCryptoHmac(hostApi, {
    grantId,
    contractVersion: 'gcac.crypto-hmac/v1',
    operations: [
      { id: 'secret', op: 'secret', secretRef: requiredSecretRef(secretRefs.accessKeySecret), encoding: 'utf8' },
      { id: 'suffix', op: 'literal', encoding: 'utf8', value: '&' },
      { id: 'signingKey', op: 'concat', refs: ['secret', 'suffix'] },
      { id: 'stringToSign', op: 'literal', encoding: 'utf8', value: stringToSign },
      { id: 'signature', op: 'hmac', algorithm: 'SHA-1', keyRef: 'signingKey', dataRef: 'stringToSign' },
    ],
    resultNodeId: 'signature',
    resultEncoding: 'base64',
  }, grantRefs);
  params.Signature = requiredCredential(signature.signature, 'signature');
  // 中文说明：阿里云 RPC 的 POST 表单必须把公共参数、业务参数和 Signature 放在同一正文中。
  // URL 查询串与正文拆分即使使用同一待签名集合，服务端也不会按相同方式验签。
  const requestUrl = form
    ? `${endpoint.replace(/\/$/, '')}/`
    : `${endpoint.replace(/\/$/, '')}/?${canonicalQuery(params)}`;
  return { provider: PLUGIN_ID, algorithm: SIGNATURE_ALGORITHM, method, url: requestUrl, path: '/', operationPath: url.pathname, query: params, headers: { host: url.host, 'content-type': form ? 'application/x-www-form-urlencoded' : 'application/json', 'x-gcac-request-nonce': idempotencyKey }, signedHeaders: ['content-type', 'host'], ...(form ? { body: canonicalQuery(params) } : {}) };
}

async function deployEsaCertificate(hostApi, secretRefs, input, idempotencyKey, grantId, grantRefs) {
  const siteId = requiredSiteId(input.target ?? input.siteId);
  const certificateName = versionedCertificateName(requiredCertificateName(input.certificateName), idempotencyKey);
  const certificate = requiredPem(input.leafPem, 'leafPem', 'CERTIFICATE');
  const orderedChainPem = input.orderedChainPem === undefined ? '' : requiredPem(input.orderedChainPem, 'orderedChainPem', 'CERTIFICATE');
  const request = await signRequest(hostApi, { scope: { endpoint: DEFAULT_ENDPOINT } }, secretRefs, {
    uri: '/', method: 'POST', action: WRITE_ACTION, apiVersion: '2024-09-10',
    // 中文说明：证书和私钥不能进入 URL；阿里云 RPC 写请求必须把业务参数与签名放在表单正文中，避免触发 Host API URL 长度限制。
    form: { SiteId: siteId, Type: 'upload', Name: certificateName, Certificate: `${certificate}${orderedChainPem ? `\n${orderedChainPem}` : ''}`, PrivateKey: requiredPem(input.privateKeyPem, 'privateKeyPem', 'PRIVATE KEY') },
  }, {}, idempotencyKey, 'certificate.deploy', grantId, grantRefs, true);
  const response = await hostWriteHttpRequest(hostApi, request, grantRefs);
  const body = responseBody(response);
  const status = statusCode(response);
  const vendorCode = typeof body.Code === 'string' ? body.Code : typeof body.code === 'string' ? body.code : '';
  if (status < 200 || status >= 300 || vendorCode) {
    const requestId = typeof body.RequestId === 'string' ? body.RequestId : typeof body.requestId === 'string' ? body.requestId : '';
    throw contractError('CLOUD_WRITE_FAILED', `阿里云 ESA 证书部署失败${vendorCode ? `：${vendorCode}` : ''}${requestId ? `，RequestId=${requestId}` : ''}`);
  }
  const requestId = typeof body.RequestId === 'string' ? body.RequestId : typeof body.requestId === 'string' ? body.requestId : '';
  if (!requestId) throw contractError('CLOUD_WRITE_FAILED', '阿里云 ESA 证书部署响应缺少 RequestId');
  return successResult({ provider: PROVIDER, operation: 'certificate.deploy', status: 'ACCEPTED', siteId, certificateName, requestId });
}

function sanitizeForm(value) { const form = record(value, 'request.form'); const result = {}; for (const [key, item] of Object.entries(form)) { if (!/^[A-Za-z0-9_.-]{1,128}$/.test(key) || typeof item !== 'string' || item.length > 1024 * 1024) throw contractError('CLOUD_INPUT_INVALID', '请求表单参数无效'); result[key] = item; } return result; }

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
function hostWriteHttpRequest(hostApi, input, grantRefs) {
  const request = { url: input.url, method: input.method, headers: input.headers, ...(input.body !== undefined ? { body: input.body } : {}) };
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
function responseBody(response) { if (!response || typeof response !== 'object') return {}; if (response.body && typeof response.body === 'object' && !Array.isArray(response.body)) return response.body; if (typeof response.body === 'string') { try { return JSON.parse(response.body); } catch { return {}; } } return {}; }
function statusCode(response) { return typeof response?.statusCode === 'number' && Number.isInteger(response.statusCode) ? response.statusCode : 0; }
function requiredDescriptorEnv(name) { const value = process.env[name]?.trim(); if (!value || !/^[A-Za-z0-9._:-]{1,256}$/.test(value)) throw contractError('CLOUD_DESCRIPTOR_MISSING', `${name} 缺失或格式无效`); return value; }
function requiredDigestEnv(name) { const value = process.env[name]?.trim(); if (!value || !HASH_PATTERN.test(value)) throw contractError('CLOUD_DESCRIPTOR_MISSING', `${name} 缺失或格式无效`); return value; }
function record(value, path) { if (!value || typeof value !== 'object' || Array.isArray(value)) throw contractError('CLOUD_INPUT_INVALID', `${path} 必须是对象`); return value; }
function cloudServiceScope(service) { const serviceRecord = record(service, 'service'); const scope = record(serviceRecord.scope, 'service.scope'); const endpoint = requiredEndpoint(scope.endpoint ?? DEFAULT_ENDPOINT); if (endpoint !== DEFAULT_ENDPOINT) throw contractError('CLOUD_SERVICE_INVALID', '阿里云 ESA CloudService 端点必须为固定官方端点'); return { endpoint }; }
function requiredIdentifier(value, path) { if (typeof value !== 'string' || !/^[A-Za-z0-9._:/-]{1,512}$/.test(value)) throw contractError('CLOUD_INPUT_INVALID', `${path} 缺少固定标识`); return value; }
function requiredGrantRef(value) { if (typeof value !== 'string' || !/^[A-Za-z0-9._:-]{1,256}$/.test(value)) throw contractError('CLOUD_CONTRACT_DENIED', 'Cloud Action Grant 格式无效'); return value; }
function requiredIdempotencyKey(value) { if (typeof value !== 'string' || value.trim().length === 0 || value.length > 512) throw contractError('CLOUD_CONTRACT_DENIED', 'Cloud Action 幂等键无效'); return value; }
function requiredSecretRef(value) { if (typeof value !== 'string' || !/^secret:\/\/[A-Za-z0-9._:/#-]{1,512}$/.test(value)) throw contractError('CLOUD_INPUT_INVALID', 'SecretRef 格式无效'); return value; }
function requiredCredential(value, path) { if (typeof value !== 'string' || value.length === 0 || value.length > 512) throw contractError('CLOUD_CREDENTIAL_INVALID', `${path} 缺失`); return value; }
function requiredEndpoint(value) { if (typeof value !== 'string' || !/^https:\/\/[^/\s]+$/i.test(value)) throw contractError('CLOUD_SERVICE_INVALID', 'Cloud Service Endpoint 无效'); return value; }
function requiredSiteId(value) { const normalized = typeof value === 'number' ? String(value) : typeof value === 'string' ? value.trim() : ''; if (!/^\d{1,32}$/.test(normalized)) throw contractError('CLOUD_INPUT_INVALID', 'ESA SiteId 必须是数字'); return normalized; }
function requiredPem(value, name, marker) { if (typeof value !== 'string' || !(value.includes(`-----BEGIN ${marker}`) || (marker === 'PRIVATE KEY' && value.includes('-----BEGIN RSA PRIVATE KEY')))) throw contractError('CLOUD_ARTIFACT_INVALID', `证书 Artifact 的 ${name} 缺失或格式无效`); return value.trim(); }
function requiredCertificateName(value) { if (typeof value !== 'string' || !/^[A-Za-z0-9._-]{1,128}$/.test(value)) throw contractError('CLOUD_INPUT_INVALID', '证书名称无效'); return value; }
function versionedCertificateName(baseName, idempotencyKey) { const normalizedKey = String(idempotencyKey).trim().replace(/^sha256:/i, ''); const suffix = /^[a-f0-9]{64}$/i.test(normalizedKey) ? normalizedKey.slice(0, 12).toLowerCase() : createHash('sha256').update(normalizedKey).digest('hex').slice(0, 12); const prefix = baseName.slice(0, 128 - suffix.length - 1).replace(/[-_.]+$/, ''); return `${prefix || 'certificate'}-${suffix}`; }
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
