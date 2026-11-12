import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const runtimeDirectory = dirname(fileURLToPath(import.meta.url));
const packageDirectory = resolve(runtimeDirectory, '..');
const packageManifest = JSON.parse(readPackageResource('manifest.json'));
const PLUGIN_ID = packageManifest.pluginId;
const PLUGIN_VERSION = packageManifest.version;
const PROVIDER = 'cloud.aliyun.waf';
const SIGNATURE_ALGORITHM = 'ALIYUN-RPC-HMAC-SHA1';
const CAPABILITIES = Object.freeze(packageManifest.capabilities.map((item) => item.key));
const PERMISSIONS = Object.freeze([...packageManifest.permissions]);
const OPERATION_BY_ACTION = Object.freeze({
  'cloud.service.connection-test.v1': 'connection-test',
  'cloud.service.discover.v1': 'discover',
  'cloud.service.execute.v1': 'certificate.upload',
  'cloud.service.execute.bind-certificate.v1': 'certificate.bind',
});
const WRITE_ACTIONS = new Set(['cloud.service.execute.v1', 'cloud.service.execute.bind-certificate.v1']);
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
  const operation = OPERATION_BY_ACTION[context?.actionId];
  try {
    assertContext(context, descriptor, operation);
    const input = record(context.input, 'input');
    const grantRefs = [...context.grantRefs];
    const grantId = requiredGrantRef(grantRefs[0]);
    const idempotencyKey = requiredIdempotencyKey(context.idempotencyKey);
    const credential = resolveCredential(input.credential);
    if (operation === 'certificate.upload') return await uploadWafCertificate(hostApi, credential, input, idempotencyKey, grantId, grantRefs);
    if (operation === 'certificate.bind') return await bindWafCertificate(hostApi, credential, input, idempotencyKey, grantId, grantRefs);
    const service = await hostCloudServiceGet(hostApi, { cloudServiceRef: requiredIdentifier(input.cloudServiceRef, 'cloudServiceRef') }, grantRefs);
    const requestInput = record(input.request, 'input.request');
    const responses = [];
    const requestItems = normalizeRequestInputs(requestInput);
    for (const requestItem of requestItems) {
      const body = requestItem.body === undefined ? {} : requestItem.body;
      const request = await signRequest(hostApi, service, credential, requestItem, body, idempotencyKey, operation, grantId, grantRefs);
      responses.push(await hostHttpRequest(hostApi, request, grantRefs));
    }
    // DescribeDomains 必须携带 WAF 实例 ID。域名列表不包含完整证书事实，
    // 因此继续逐域名读取详情，让宿主能投影真实的证书绑定关系。
    if (operation === 'discover' && requestItems.length === 1 && isDescribeInstanceRequest(requestItems[0])) {
      const instanceId = requiredInstanceId(responseBody(responses[0]));
      const instanceRequest = requestItems[0];
      const query = { ...sanitizeQuery(instanceRequest.query), InstanceId: instanceId, PageNumber: '1', PageSize: '20' };
      const domainRequest = { ...instanceRequest, action: 'DescribeDomains', apiVersion: '2021-10-01', query };
      const domainSignedRequest = await signRequest(hostApi, service, credential, domainRequest, {}, idempotencyKey, operation, grantId, grantRefs);
      const domainResponse = await hostHttpRequest(hostApi, domainSignedRequest, grantRefs);
      responses.push(domainResponse);
      for (const domain of aliyunDomainItems(responseBody(domainResponse))) {
        const domainName = requiredIdentifier(firstString(domain?.Domain, domain?.DomainName, domain?.domain), 'DescribeDomains.Domain');
        const detailRequest = {
          ...instanceRequest,
          action: 'DescribeDomainDetail',
          apiVersion: '2021-10-01',
          query: { ...sanitizeQuery(instanceRequest.query), InstanceId: instanceId, Domain: domainName },
        };
        const detailSignedRequest = await signRequest(hostApi, service, credential, detailRequest, {}, idempotencyKey, operation, grantId, grantRefs);
        responses.push(await hostHttpRequest(hostApi, detailSignedRequest, grantRefs));
      }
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
  const action = descriptor.actions.find((item) => item.actionId === context.actionId);
  if (!action || action.capability !== context.capability || action.actionContractVersion !== context.actionContractVersion || action.inputSchemaSha256 !== context.inputSchemaSha256 || action.outputSchemaSha256 !== context.outputSchemaSha256 || action.resourceHash !== context.resourceHash) throw contractError('CLOUD_CONTRACT_DENIED', 'Cloud Action 身份未绑定到固定合同');
  if (WRITE_ACTIONS.has(context.actionId) ? context.writeEffect !== true : context.writeEffect !== false) throw contractError('CLOUD_CONTRACT_DENIED', WRITE_ACTIONS.has(context.actionId) ? 'Cloud 证书写入 Action 必须声明写入效果' : 'Cloud 识别 Action 必须为只读');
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
  if (!Array.isArray(responses) || responses.length === 0) throw contractError('CLOUD_DISCOVERY_FAILED', '云厂商发现请求失败');
  const failed = responses.find((response) => {
    const body = responseBody(response);
    return statusCode(response) < 200 || statusCode(response) >= 300 || safeVendorIdentifier(body.Code ?? body.code);
  });
  if (failed) {
    const body = responseBody(failed);
    const vendorCode = safeVendorIdentifier(body.Code ?? body.code);
    const vendorMessage = safeVendorIdentifier(body.Message ?? body.message);
    const detail = vendorCode ? `：${vendorCode}${vendorMessage ? ` ${vendorMessage}` : ''}` : '';
    throw contractError('CLOUD_DISCOVERY_FAILED', `云厂商发现请求失败${detail}`);
  }
  const outputResources = normalizeDiscoveryResponse(responses.map(responseBody), descriptor);
  return successResult({ provider: PROVIDER, operation: 'discover', signatureAlgorithm: SIGNATURE_ALGORITHM, signatureVerified: responses.every((response) => response.signatureVerified === true), status: 'SUCCEEDED', resources: outputResources });
}

export function normalizeDiscoveryResponse(body, descriptor) {
  const bodies = Array.isArray(body) ? body : [body];
  const instanceId = firstString(...bodies.map((item) => item?.InstanceId ?? item?.instanceId ?? item?.Instance?.InstanceId));
  const resources = bodies.flatMap((item) => Array.isArray(item?.resources)
    ? item.resources.map((resource) => ({ source: resource, shape: 'normalized' }))
    : aliyunDomainItems(item).map((resource) => ({ source: { ...resource, ...(instanceId && resource.InstanceId === undefined ? { InstanceId: instanceId } : {}) }, shape: 'aliyun-waf' })));
  return normalizeDiscoveryResources(resources, descriptor);
}

export function normalizeDiscoveryResources(resources, descriptor) {
  const normalized = resources.map(({ source, shape }, index) => {
    const resource = record(source, `resources.${index}`);
    const domainName = shape === 'aliyun-waf'
      ? firstString(resource.Domain, resource.DomainName, resource.domain)
      : '';
    const resourceId = shape === 'aliyun-waf'
      ? requiredIdentifier(domainName, `Domains.${index}.Domain`).toLowerCase()
      : requiredIdentifier(resource.id, `resources.${index}.id`);
    const resourceType = shape === 'aliyun-waf'
      ? 'waf.domain'
      : requiredIdentifier(resource.type, `resources.${index}.type`);
    const region = shape === 'aliyun-waf'
      ? requiredIdentifier(resource.Region ?? resource.region ?? 'global', `resources.${index}.region`)
      : requiredIdentifier(resource.region, `resources.${index}.region`);
    const displayName = shape === 'aliyun-waf' ? domainName : resource.displayName;
    const metadata = shape === 'aliyun-waf'
      ? compactMetadata({
        domainName,
        domainId: resource.DomainId,
        instanceId: resource.InstanceId,
        status: resource.DomainStatus ?? resource.Status,
        cname: resource.Cname,
        listenPorts: resource.ListenPorts,
        https: resource.Https,
      })
      : compactMetadata({
        ...(resource.metadata ?? {}),
      });
    const certificate = resourceType === 'waf.domain'
      ? readCertificateFacts(resource, metadata)
      : undefined;
    const certificateMetadata = certificate ? { ...metadata, certificate } : metadata;
    const certificateEndpoints = resourceType === 'waf.domain'
      ? declaredCertificateEndpoints(resource, shape, resourceId, certificateMetadata, certificate)
      : undefined;
    const normalizedMetadata = certificateEndpoints && certificateEndpoints.length > 0
      ? { ...certificateMetadata, certificateEndpoints }
      : certificateMetadata;
    const frameworkKey = typeof resource.frameworkKey === 'string' && resource.frameworkKey.trim()
      ? resource.frameworkKey.trim()
      : 'aliyun.waf';
    const frameworkDisplayName = typeof resource.frameworkDisplayName === 'string' && resource.frameworkDisplayName.trim()
      ? resource.frameworkDisplayName.trim()
      : '阿里云 WAF';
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
  // 阿里云 WAF 域名的证书更新目标由域名本身确定；DescribeDomains
  // 未必返回 CertId，因此不能把当前证书事实是否完整当成目标是否存在的条件。
  // 当前包只发布只读发现目标；历史写入实现不会通过 Manifest 能力门禁。
  if (shape === 'aliyun-waf') {
    return [{
      endpointKey: resourceId,
      targetType: 'cloud.aliyun.waf.certificate',
      targetKey: resourceId,
      bindingKey: firstString(resource.InstanceId, metadata.instanceId) || resourceId,
      supportedCapabilities: ['cloud.service.discover', 'certificate.deploy'],
      executionLocations: ['CONTROL_PLANE'],
      ...(certificate?.providerCertificateId ? { metadata: { providerCertificateId: certificate.providerCertificateId } } : {}),
    }];
  }
  // 发现结果没有明确证书更换端点时，只投影 Framework/Site，禁止凭空制造 ManagedTarget。
  return [];
}

function readCertificateFacts(resource, metadata) {
  const nested = resource.certificate ?? resource.Certificate ?? resource.CertDetail ?? resource.certDetail ?? metadata.certificate;
  const nestedRecord = nested && typeof nested === 'object' && !Array.isArray(nested) ? nested : {};
  const listen = resource.Listen ?? resource.listen;
  const listenRecord = listen && typeof listen === 'object' && !Array.isArray(listen) ? listen : {};
  const providerCertificateId = firstString(
    nestedRecord.providerCertificateId,
    nestedRecord.Id,
    nestedRecord.id,
    nestedRecord.certId,
    nestedRecord.CertId,
    nestedRecord.certificateId,
    nestedRecord.CertificateId,
    resource.CertId,
    resource.CertificateId,
    resource.ServerCertificateId,
    listenRecord.CertId,
    listenRecord.certId,
  );
  const providerCertificateName = firstString(
    nestedRecord.providerCertificateName,
    nestedRecord.Name,
    nestedRecord.name,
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
  const commonName = firstString(nestedRecord.CommonName, nestedRecord.commonName);
  const subject = textOrCommonName(nestedRecord.subject ?? nestedRecord.Subject ?? resource.Subject) || (commonName ? `CN=${commonName}` : '');
  const issuer = textOrCommonName(nestedRecord.issuer ?? nestedRecord.Issuer ?? resource.Issuer);
  const notBefore = certificateTimestamp(nestedRecord.notBefore ?? nestedRecord.NotBefore ?? nestedRecord.StartTime ?? nestedRecord.startTime ?? resource.NotBefore);
  const notAfter = certificateTimestamp(nestedRecord.notAfter ?? nestedRecord.NotAfter ?? nestedRecord.EndTime ?? nestedRecord.endTime ?? nestedRecord.CertExpireTime ?? resource.NotAfter ?? resource.CertExpireTime);
  const domainName = firstString(
    nestedRecord.domainName,
    nestedRecord.DomainName,
    nestedRecord.CertDomain,
    resource.DomainName,
    resource.CertDomain,
    resource.Domain,
    resource.domain,
    metadata.domainName,
  );
  if (!providerCertificateId && !providerCertificateName && !fingerprintSha256 && !subject && !issuer && !notBefore && !notAfter) return undefined;
  return compactMetadata({ providerCertificateId, providerCertificateName, fingerprintSha256, subject, issuer, notBefore, notAfter, domainName });
}

function certificateTimestamp(value) {
  if (typeof value === 'string' && value.trim()) {
    const timestamp = Number(value);
    if (!Number.isFinite(timestamp)) return value.trim();
    value = timestamp;
  }
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return '';
  const milliseconds = value < 10_000_000_000 ? value * 1000 : value;
  return new Date(milliseconds).toISOString();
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
    // WAF 资源的顶层端点会进入 certificateEndpoints；不把不完整字段继续传播到标准资源。
    if (resourceType === 'waf.domain') return undefined;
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
  if (Array.isArray(domains)) return domains;
  if (Array.isArray(domains?.PageData)) return domains.PageData;
  if (Array.isArray(domains?.Domain)) return domains.Domain;
  // DescribeDomainDetail 以顶层 Domain/CertDetail/Listen 返回单个域名详情。
  return firstString(body?.Domain, body?.domain) ? [body] : [];
}

function isDescribeInstanceRequest(request) {
  return (request?.action ?? 'DescribeInstance') === 'DescribeInstance';
}

function requiredInstanceId(body) {
  const instanceId = firstString(body?.InstanceId, body?.instanceId, body?.Instance?.InstanceId, body?.Data?.InstanceId);
  if (!instanceId) throw contractError('CLOUD_DISCOVERY_FAILED', '阿里云 WAF DescribeInstance 响应缺少 InstanceId');
  return requiredIdentifier(instanceId, 'DescribeInstance.InstanceId');
}

function firstString(...values) {
  return values.find((value) => typeof value === 'string' && value.trim())?.trim() ?? '';
}

function compactMetadata(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined && item !== null && item !== ''));
}

const DEFAULT_ENDPOINT = 'https://wafopenapi.cn-hangzhou.aliyuncs.com';
const SUPPORTED_ENDPOINTS = new Set([
  DEFAULT_ENDPOINT,
  'https://wafopenapi.ap-southeast-1.aliyuncs.com',
]);
const SUPPORTED_REGIONS = new Set(['cn-hangzhou', 'ap-southeast-1']);
const READ_ACTIONS = new Set(['DescribeInstance', 'DescribeDomains', 'DescribeDomainDetail', 'DescribeCerts']);
const WAF_WRITE_ACTIONS = new Set(['CreateCerts', 'ModifyDomainCert']);

async function signRequest(hostApi, service, secretRefs, requestInput, body, idempotencyKey, operation, grantId, grantRefs, internal = false) {
  const serviceEndpoint = service ? cloudServiceScope(service).endpoint : requiredEndpoint(requestInput.endpoint);
  const endpoint = requestInput.endpoint === undefined ? serviceEndpoint : requiredEndpoint(requestInput.endpoint);
  if (endpoint !== serviceEndpoint || !isWafEndpoint(endpoint)) throw contractError('CLOUD_SERVICE_INVALID', '阿里云 WAF 请求端点必须为固定官方端点');
  const path = requiredPath(requestInput.uri);
  if (path !== '/') throw contractError('CLOUD_INPUT_INVALID', '阿里云 WAF RPC 请求路径必须为 /');
  const url = new URL(path, endpoint);
  const method = requiredMethod(requestInput.method ?? 'POST');
  if (method !== 'POST') throw contractError('CLOUD_INPUT_INVALID', '阿里云 WAF RPC 只允许 POST');
  const action = requiredIdentifier(requestInput.action ?? 'DescribeInstance', 'request.action');
  const allowed = internal ? WAF_WRITE_ACTIONS.has(action) : ((operation === 'connection-test' || operation === 'discover' || operation === 'certificate.upload' || operation === 'certificate.bind') && READ_ACTIONS.has(action));
  if (!allowed) throw contractError('CLOUD_INPUT_INVALID', '阿里云 WAF Action 不在插件声明的白名单');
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
    Version: requiredIdentifier(requestInput.apiVersion ?? '2021-10-01', 'request.apiVersion'),
    ...(inferWafRegion(endpoint) ? { RegionId: inferWafRegion(endpoint) } : {}),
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
  return { provider: PLUGIN_ID, algorithm: SIGNATURE_ALGORITHM, method, url: requestUrl, path: '/', operationPath: url.pathname, query: params, headers: { host: url.host, 'content-type': form ? 'application/x-www-form-urlencoded' : 'application/json', 'x-gcac-request-nonce': idempotencyKey }, signedHeaders: ['content-type', 'host'], body: form ? canonicalQuery(params) : bodyText };
}

async function uploadWafCertificate(hostApi, secretRefs, input, idempotencyKey, grantId, grantRefs) {
  const region = requiredRegion(input.region);
  const endpoint = wafEndpoint(region);
  const certificateName = versionedCertificateName(requiredCertificateName(input.certificateName), idempotencyKey);
  const leafPem = requiredPem(input.leafPem, 'leafPem', 'CERTIFICATE');
  const orderedChainPem = optionalPem(input.orderedChainPem, 'orderedChainPem', 'CERTIFICATE');
  const privateKeyPem = requiredPem(input.privateKeyPem, 'privateKeyPem', 'PRIVATE KEY');

  const describeInstance = await executeWafRequest(hostApi, secretRefs, {
    endpoint, uri: '/', method: 'POST', action: 'DescribeInstance', apiVersion: '2021-10-01',
    query: { RegionId: region },
  }, {}, idempotencyKey, 'certificate.upload', grantId, grantRefs, false);
  assertWafResponse(describeInstance, '获取 WAF 实例失败');
  const instanceId = requiredInstanceId(responseBody(describeInstance));

  // CreateCerts 不支持客户端幂等键。先按确定性名称查询，复用已经成功上传的证书，
  // 这样即使上一次运行在收到写响应后中断，也不会再次创建同名证书。
  const describeCertificates = await executeWafRequest(hostApi, secretRefs, {
    endpoint, uri: '/', method: 'POST', action: 'DescribeCerts', apiVersion: '2021-10-01',
    query: { RegionId: region, InstanceId: instanceId, PageNumber: '1', PageSize: '100' },
  }, {}, idempotencyKey, 'certificate.upload', grantId, grantRefs, false);
  assertWafResponse(describeCertificates, '查询 WAF 证书失败');
  const describeBody = responseBody(describeCertificates);
  const existingCertificate = findCertificateByName(describeBody, certificateName);
  if (existingCertificate) {
    const certificateId = requiredCertificateId(existingCertificate.CertIdentifier ?? existingCertificate.CertId ?? existingCertificate.CertificateId);
    const requestId = requiredRequestId(describeBody.RequestId ?? describeBody.requestId);
    return successResult(
      { provider: PROVIDER, operation: 'certificate.upload', status: 'ACCEPTED', instanceId, certificateId, certificateName, requestId },
      { provider: PROVIDER, operation: 'DescribeCerts', requestId, instanceId, certificateId },
    );
  }

  const createCertificate = await executeWafRequest(hostApi, secretRefs, {
    endpoint, uri: '/', method: 'POST', action: 'CreateCerts', apiVersion: '2021-10-01',
    form: {
      RegionId: region,
      InstanceId: instanceId,
      CertName: certificateName,
      CertContent: `${leafPem}${orderedChainPem ? `\n${orderedChainPem}` : ''}`,
      CertKey: privateKeyPem,
    },
  }, {}, idempotencyKey, 'certificate.upload', grantId, grantRefs, true);
  assertWafResponse(createCertificate, '上传 WAF 证书失败');
  const createBody = responseBody(createCertificate);
  const certificateId = requiredCertificateId(createBody.CertIdentifier ?? createBody.CertId ?? createBody.CertificateId ?? createBody.Data?.CertIdentifier ?? createBody.Data?.CertId);
  const requestId = requiredRequestId(createBody.RequestId ?? createBody.requestId);
  return successResult({ provider: PROVIDER, operation: 'certificate.upload', status: 'ACCEPTED', instanceId, certificateId, certificateName, requestId }, { provider: PROVIDER, operation: 'CreateCerts', requestId, instanceId, certificateId });
}

async function bindWafCertificate(hostApi, secretRefs, input, idempotencyKey, grantId, grantRefs) {
  const target = requiredDomainName(input.target ?? input.domainName);
  const region = requiredRegion(input.region);
  const endpoint = wafEndpoint(region);
  const certificateId = requiredCertificateId(input.certificateId);

  const describeInstance = await executeWafRequest(hostApi, secretRefs, {
    endpoint, uri: '/', method: 'POST', action: 'DescribeInstance', apiVersion: '2021-10-01',
    query: { RegionId: region },
  }, {}, idempotencyKey, 'certificate.bind', grantId, grantRefs, false);
  assertWafResponse(describeInstance, '获取 WAF 实例失败');
  const instanceId = requiredInstanceId(responseBody(describeInstance));

  // ModifyDomainCert 是 WAF 为 CNAME 接入域名提供的证书专用更新接口。
  // 只提交证书相关字段，避免通过 ModifyDomain 回写整份监听和回源配置。
  const modifyCertificate = await executeWafRequest(hostApi, secretRefs, {
    endpoint, uri: '/', method: 'POST', action: 'ModifyDomainCert', apiVersion: '2021-10-01', form: {
    RegionId: region,
    InstanceId: instanceId,
      Domain: target,
      CertId: certificateId,
    },
  }, {}, idempotencyKey, 'certificate.bind', grantId, grantRefs, true);
  assertWafResponse(modifyCertificate, '绑定 WAF 域名证书失败');
  const requestId = requiredRequestId(responseBody(modifyCertificate).RequestId ?? responseBody(modifyCertificate).requestId);
  return successResult({ provider: PROVIDER, operation: 'certificate.bind', status: 'ACCEPTED', domainName: target, instanceId, certificateId, requestId }, { provider: PROVIDER, operation: 'ModifyDomainCert', requestId, domainName: target, instanceId, certificateId });
}

async function executeWafRequest(hostApi, secretRefs, requestInput, body, idempotencyKey, operation, grantId, grantRefs, internal) {
  const request = await signRequest(hostApi, undefined, secretRefs, requestInput, body, idempotencyKey, operation, grantId, grantRefs, internal);
  return internal
    ? hostWriteHttpRequest(hostApi, request, grantRefs)
    : hostHttpRequest(hostApi, request, grantRefs);
}

function findCertificateByName(body, certificateName) {
  const certificates = Array.isArray(body?.Certs)
    ? body.Certs
    : Array.isArray(body?.Data?.Certs)
      ? body.Data.Certs
      : [];
  return certificates.find((certificate) => certificate && typeof certificate === 'object' && !Array.isArray(certificate) && certificate.CertName === certificateName);
}

function assertWafResponse(response, message) {
  const body = responseBody(response);
  const vendorCode = safeVendorIdentifier(body.Code ?? body.code);
  const vendorMessage = safeVendorIdentifier(body.Message ?? body.message);
  if (statusCode(response) < 200 || statusCode(response) >= 300 || vendorCode) throw contractError('CLOUD_WRITE_FAILED', `${message}${vendorCode ? `：${vendorCode}${vendorMessage ? ` ${vendorMessage}` : ''}` : ''}`);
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
  if (!hostApi || typeof hostApi.call !== 'function') throw hostError('Host API 不可用');
  const request = { url: input.url, method: input.method, headers: input.headers, ...(input.body !== undefined ? { body: input.body } : {}) };
  let result;
  try { result = hostApi.call('http.request', request, grantRefs); } catch { throw unknownWriteError('阿里云 WAF 写入请求结果未知'); }
  return Promise.resolve(result).then((value) => {
    if (!value || value.ok !== true || !value.data || typeof value.data !== 'object' || Array.isArray(value.data)) throw unknownWriteError('阿里云 WAF 写入请求未返回有效回执');
    return value.data;
  }).catch((error) => {
    if (error?.code === 'CLOUD_WRITE_UNKNOWN') throw error;
    throw unknownWriteError('阿里云 WAF 写入请求结果未知');
  });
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

function successResult(output, externalReceipt) { return { success: true, status: 'SUCCESS', output, ...(externalReceipt ? { externalReceipt } : {}), warnings: [] }; }
function failureResult(error) { const item = error && typeof error === 'object' ? error : {}; const code = typeof item.code === 'string' ? item.code : 'CLOUD_PLUGIN_FAILED'; const mayBeUnknown = item.mayBeUnknown === true; return { success: false, status: mayBeUnknown ? 'UNKNOWN' : 'FAILED', output: {}, warnings: [], error: { code, message: safeErrorMessage(item.safeMessage), retryable: item.retryable === true, mayBeUnknown, secretRedacted: true } }; }
function responseBody(response) { if (!response || typeof response !== 'object') return {}; if (response.body && typeof response.body === 'object' && !Array.isArray(response.body)) return response.body; if (typeof response.body === 'string') { try { return JSON.parse(response.body); } catch { return {}; } } return {}; }
function statusCode(response) { return typeof response?.statusCode === 'number' && Number.isInteger(response.statusCode) ? response.statusCode : 0; }
function requiredDescriptorEnv(name) { const value = process.env[name]?.trim(); if (!value || !/^[A-Za-z0-9._:-]{1,256}$/.test(value)) throw contractError('CLOUD_DESCRIPTOR_MISSING', `${name} 缺失或格式无效`); return value; }
function requiredDigestEnv(name) { const value = process.env[name]?.trim(); if (!value || !HASH_PATTERN.test(value)) throw contractError('CLOUD_DESCRIPTOR_MISSING', `${name} 缺失或格式无效`); return value; }
function record(value, path) { if (!value || typeof value !== 'object' || Array.isArray(value)) throw contractError('CLOUD_INPUT_INVALID', `${path} 必须是对象`); return value; }
function cloudServiceScope(service) { const serviceRecord = record(service, 'service'); const scope = record(serviceRecord.scope, 'service.scope'); const endpoint = requiredEndpoint(scope.endpoint ?? DEFAULT_ENDPOINT); if (!SUPPORTED_ENDPOINTS.has(endpoint)) throw contractError('CLOUD_SERVICE_INVALID', '阿里云 WAF CloudService 端点必须为受支持的官方端点'); return { endpoint }; }
function isWafEndpoint(endpoint) { return /^https:\/\/wafopenapi\.[a-z0-9-]+\.aliyuncs\.com$/i.test(endpoint); }
function requiredRegion(value) { const region = typeof value === 'string' ? value.trim().toLowerCase() : ''; if (!SUPPORTED_REGIONS.has(region)) throw contractError('CLOUD_INPUT_INVALID', 'WAF 地域无效'); return region; }
function wafEndpoint(region) { return `https://wafopenapi.${requiredRegion(region)}.aliyuncs.com`; }
function inferWafRegion(endpoint) {
  try {
    const host = new URL(endpoint).host;
    const match = host.match(/^wafopenapi\.([a-z0-9-]+)\.aliyuncs\.com$/i);
    return match?.[1] ?? '';
  } catch {
    return '';
  }
}
function requiredIdentifier(value, path) { if (typeof value !== 'string' || !/^[A-Za-z0-9._:/-]{1,512}$/.test(value)) throw contractError('CLOUD_INPUT_INVALID', `${path} 缺少固定标识`); return value; }
function requiredGrantRef(value) { if (typeof value !== 'string' || !/^[A-Za-z0-9._:-]{1,256}$/.test(value)) throw contractError('CLOUD_CONTRACT_DENIED', 'Cloud Action Grant 格式无效'); return value; }
function requiredIdempotencyKey(value) { if (typeof value !== 'string' || value.trim().length === 0 || value.length > 512) throw contractError('CLOUD_CONTRACT_DENIED', 'Cloud Action 幂等键无效'); return value; }
function requiredSecretRef(value) { if (typeof value !== 'string' || !/^secret:\/\/[A-Za-z0-9._:/#-]{1,512}$/.test(value)) throw contractError('CLOUD_INPUT_INVALID', 'SecretRef 格式无效'); return value; }
function requiredCredential(value, path) { if (typeof value !== 'string' || value.length === 0 || value.length > 512) throw contractError('CLOUD_CREDENTIAL_INVALID', `${path} 缺失`); return value; }
function requiredEndpoint(value) { if (typeof value !== 'string' || !/^https:\/\/[^/\s]+$/i.test(value)) throw contractError('CLOUD_SERVICE_INVALID', 'Cloud Service Endpoint 无效'); return value; }
function requiredDomainName(value) { if (typeof value !== 'string' || !/^(?=.{1,253}$)(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z]{2,63}$/.test(value.trim())) throw contractError('CLOUD_INPUT_INVALID', 'WAF 域名无效'); return value.trim().toLowerCase(); }
function requiredPem(value, name, marker) { if (typeof value !== 'string' || !(value.includes(`-----BEGIN ${marker}`) || (marker === 'PRIVATE KEY' && value.includes('-----BEGIN RSA PRIVATE KEY')))) throw contractError('CLOUD_ARTIFACT_INVALID', `证书 Artifact 的 ${name} 缺失或格式无效`); return value.trim(); }
function optionalPem(value, name, marker) { if (value === undefined || value === null || (typeof value === 'string' && value.trim() === '')) return ''; return requiredPem(value, name, marker); }
function requiredCertificateName(value) { if (typeof value !== 'string' || !/^[A-Za-z0-9._-]{1,128}$/.test(value.trim())) throw contractError('CLOUD_INPUT_INVALID', '证书名称无效'); return value.trim(); }
function versionedCertificateName(baseName, idempotencyKey) { const normalizedKey = String(idempotencyKey).trim().replace(/^sha256:/i, ''); const suffix = /^[a-f0-9]{64}$/i.test(normalizedKey) ? normalizedKey.slice(0, 12).toLowerCase() : createHash('sha256').update(normalizedKey).digest('hex').slice(0, 12); const prefix = baseName.slice(0, 128 - suffix.length - 1).replace(/[-_.]+$/, ''); return `${prefix || 'certificate'}-${suffix}`; }
function requiredCertificateId(value) { const normalized = typeof value === 'number' ? String(value) : typeof value === 'string' ? value.trim() : ''; if (!/^[A-Za-z0-9._:-]{1,256}$/.test(normalized)) throw contractError('CLOUD_WRITE_FAILED', '阿里云 WAF 创建证书响应缺少有效证书 ID'); return normalized; }
function requiredRequestId(value) { if (typeof value !== 'string' || !value.trim() || value.length > 512) throw contractError('CLOUD_WRITE_FAILED', '阿里云 WAF 写入响应缺少 RequestId'); return value.trim(); }
function requiredPath(value) { if (typeof value !== 'string' || !value.startsWith('/') || value.includes('..') || value.length > 2048) throw contractError('CLOUD_INPUT_INVALID', '请求路径无效'); return value; }
function requiredMethod(value) { if (typeof value !== 'string' || !['GET', 'POST'].includes(value.toUpperCase())) throw contractError('CLOUD_INPUT_INVALID', '请求方法不在固定集合'); return value.toUpperCase(); }
function sanitizeQuery(value) { if (value === undefined) return {}; const query = record(value, 'request.query'); const result = {}; for (const [key, item] of Object.entries(query)) { if (!/^[A-Za-z0-9_.-]{1,128}$/.test(key) || !['string', 'number', 'boolean'].includes(typeof item)) throw contractError('CLOUD_INPUT_INVALID', '请求查询参数无效'); result[key] = String(item); } return result; }
function aliTimestamp(value) { if (typeof value !== 'string' || !Number.isFinite(Date.parse(value))) throw contractError('CLOUD_INPUT_INVALID', '请求时间戳无效'); return new Date(value).toISOString().replace(/\.\d{3}Z$/, 'Z'); }
function canonicalQuery(query) { return Object.entries(query).sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0).map(([key, value]) => `${rfc3986(key)}=${rfc3986(String(value))}`).join('&'); }
function safeVendorIdentifier(value) { return typeof value === 'string' && /^[A-Za-z0-9._:-]{1,128}$/.test(value.trim()) ? value.trim() : ''; }
function safeErrorMessage(value) { const message = typeof value === 'string' && value.trim() ? value.trim() : 'Cloud 插件执行失败'; return message.slice(0, 512); }
function rfc3986(value) { return encodeURIComponent(value).replace(/[!'()*]/g, (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`); }
function stableJson(value) { if (value === null || typeof value !== 'object') return JSON.stringify(value); if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`; return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableJson(value[key])}`).join(',')}}`; }
function schemaHash(schema) { return `sha256:${createHash('sha256').update(stableJson(schema)).digest('hex')}`; }
function contractError(code, safeMessage) { const error = new Error(safeMessage); error.code = code; error.safeMessage = safeMessage; error.retryable = false; error.mayBeUnknown = false; return error; }
function hostError(safeMessage) { const error = contractError('CLOUD_HOST_CALL_FAILED', safeMessage); error.retryable = true; return error; }
function unknownWriteError(safeMessage) { const error = contractError('CLOUD_WRITE_UNKNOWN', safeMessage); error.mayBeUnknown = true; return error; }
