
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const runtimeDirectory = dirname(fileURLToPath(import.meta.url));
const packageDirectory = resolve(runtimeDirectory, '..');
const packageManifest = JSON.parse(readPackageResource('manifest.json'));
const PLUGIN_ID = packageManifest.pluginId;
const PLUGIN_VERSION = packageManifest.version;
const PROVIDER = 'cloud.volcengine';
const SIGNATURE_ALGORITHM = 'VOLCENGINE-V4-HMAC-SHA256';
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
const VOLC_DUPLICATED_CERTIFICATE_CODE = 'InvalidParameter.Certificate.Duplicated';
const VOLC_CERTIFICATE_ID_PATTERN = /^cert-[a-f0-9]{32}$/;
const VOLC_CERTIFICATE_ID_IN_MESSAGE_PATTERN = /(?:^|[^A-Za-z0-9_-])(cert-[a-f0-9]{32})(?![A-Za-z0-9_-])/;

const SERVICE = Object.freeze({
  key: 'cdn',
  // name 用于产品/日志展示；signingService 是火山 V4 协议要求的小写服务名。
  name: 'CDN',
  signingService: 'cdn',
  endpoint: 'https://cdn.volcengineapi.com',
  version: '2021-03-01',
  readAction: 'ListCdnDomains',
  productFamily: 'cloud.volcengine.cdn',
  targetType: 'cloud.volcengine.cdn.certificate',
  resourceType: 'cdn.domain',
  frameworkKey: 'cdn.volcengine',
  frameworkDisplayName: 'Volcengine CDN',
  discoveryCollections: ['Data'],
  resourceIdFields: ['Domain', 'DomainName', 'domain', 'Name', 'name', 'id'],
  regionFields: ['ServiceRegion', 'Region', 'region'],
  metadataFields: [['httpsStatus', ['HttpsStatus', 'HTTPSStatus']], ['projectId', ['ProjectId', 'ProjectID']]],
});

const DEPLOYMENT = Object.freeze({
  upload: Object.freeze({
    key: 'cdn',
    name: 'CDN',
    signingService: 'cdn',
    endpoint: 'https://cdn.volcengineapi.com',
    version: '2021-03-01',
    action: 'AddCertificate',
    allowedActions: ['AddCertificate'],
    body: (certificate, privateKey) => ({
      Certificate: certificate,
      PrivateKey: privateKey,
      Repeatable: false,
      Source: 'volc_cert_center',
    }),
  }),
  bind: Object.freeze({
    key: 'cdn',
    name: 'CDN',
    signingService: 'cdn',
    endpoint: 'https://cdn.volcengineapi.com',
    version: '2021-03-01',
    action: 'BatchDeployCert',
    allowedActions: ['BatchDeployCert'],
    body: (certificateId, target) => ({ CertId: certificateId, Domain: target }),
  }),
  verify: Object.freeze({
    key: 'cdn',
    name: 'CDN',
    signingService: 'cdn',
    endpoint: 'https://cdn.volcengineapi.com',
    version: '2021-03-01',
    action: 'ListCdnDomains',
    allowedActions: ['ListCdnDomains'],
    body: (target) => ({ Domain: target, PageNum: 1, PageSize: 100 }),
  }),
});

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
      throw contractError('CLOUD_DESCRIPTOR_MISSING', 'Action Contract 资源无效：' + actionId);
    }
    if (!contract || typeof contract !== 'object' || Array.isArray(contract)
      || contract.apiVersion !== 'gcac.plugin-action-contract/v1'
      || contract.actionId !== actionId
      || !CAPABILITIES.includes(contract.capability)
      || contract.actionContractVersion !== 'v1'
      || !contract.inputSchema || !contract.outputSchema) {
      throw contractError('CLOUD_DESCRIPTOR_MISSING', 'Action Contract 内容无效：' + actionId);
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
  return Object.freeze({
    descriptor,
    execute: (context, hostApi) => execute(context, hostApi, descriptor),
  });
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

    if (WRITE_CAPABILITIES.has(context.capability)) {
      return await deployCertificate(hostApi, credential, input, idempotencyKey, grantId, grantRefs);
    }

    const service = await hostCloudServiceGet(
      hostApi,
      { cloudServiceRef: requiredIdentifier(input.cloudServiceRef, 'cloudServiceRef') },
      grantRefs,
    );
    const requestInput = record(input.request, 'input.request');
    const body = requestInput.body === undefined ? {} : record(requestInput.body, 'input.request.body');
    const request = await signRequest(
      hostApi,
      service,
      SERVICE,
      credential,
      requestInput,
      body,
      idempotencyKey,
      grantId,
      grantRefs,
      [SERVICE.readAction],
    );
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
  if (context.pluginVersionId !== descriptor.pluginVersionId
    || context.pluginId !== descriptor.pluginId
    || context.pluginVersion !== descriptor.pluginVersion) {
    throw contractError('CLOUD_CONTRACT_DENIED', '执行上下文身份未绑定到固定 PluginVersion');
  }
  if (!CAPABILITIES.includes(context.capability)) {
    throw contractError('PLUGIN_RUNNER_SCOPE_FORBIDDEN', '当前火山引擎插件未声明该 Capability');
  }
  if (!operation) throw contractError('CLOUD_CONTRACT_DENIED', 'Capability 未绑定到 Cloud 插件');
  if (!Array.isArray(context.grantRefs) || context.grantRefs.length === 0) {
    throw contractError('CLOUD_CONTRACT_DENIED', 'Cloud 插件执行缺少 Grant');
  }
  if (context.actionId !== context.capability + '.v1' || context.actionContractVersion !== 'v1') {
    throw contractError('CLOUD_CONTRACT_DENIED', 'Cloud Action 身份未绑定到固定合同');
  }
  const write = WRITE_CAPABILITIES.has(context.capability);
  if (context.writeEffect !== write) {
    throw contractError(
      'CLOUD_CONTRACT_DENIED',
      write ? 'Cloud 证书更新 Action 必须声明写入效果' : 'Cloud 识别 Action 必须为只读',
    );
  }
  for (const key of ['packageHash', 'manifestHash', 'resourceHash']) {
    if (context[key] !== descriptor[key]) {
      throw contractError('CLOUD_CONTRACT_DENIED', '执行绑定摘要与固定 PluginVersion 不一致');
    }
  }
}

function readResult(operation, response) {
  const body = responseBody(response);
  assertVendorSuccess(response, body, 'CLOUD_READ_FAILED', '火山引擎只读请求失败');
  return successResult({
    provider: PROVIDER,
    operation,
    signatureAlgorithm: SIGNATURE_ALGORITHM,
    signatureVerified: response.signatureVerified === true,
    status: 'SUCCEEDED',
    ...(safeVendorIdentifier(body.ResponseMetadata?.RequestId ?? body.RequestId ?? body.requestId)
      ? { requestId: safeVendorIdentifier(body.ResponseMetadata?.RequestId ?? body.RequestId ?? body.requestId) }
      : {}),
  });
}

function discoverResult(response, descriptor) {
  const body = responseBody(response);
  assertVendorSuccess(response, body, 'CLOUD_DISCOVERY_FAILED', '火山引擎发现请求失败');
  const resources = extractDiscoveryItems(body);
  const outputResources = resources.map((item, index) => normalizeResource(record(item, 'resources.' + index), descriptor, index));
  return successResult({
    provider: PROVIDER,
    operation: 'discover',
    signatureAlgorithm: SIGNATURE_ALGORITHM,
    signatureVerified: response.signatureVerified === true,
    status: 'SUCCEEDED',
    resources: deduplicateResources(outputResources),
  });
}

function extractDiscoveryItems(body) {
  if (Array.isArray(body.resources)) return body.resources;
  const result = record(body.Result ?? body.result ?? body, 'response');
  const items = [];
  for (const collection of SERVICE.discoveryCollections) {
    if (Array.isArray(result[collection])) items.push(...result[collection]);
  }
  return items;
}

function normalizeResource(resource, descriptor, index) {
  const resourceId = requiredIdentifier(firstStringByFields(resource, SERVICE.resourceIdFields), 'resources.' + index + '.id').toLowerCase();
  const region = (firstStringByFields(resource, SERVICE.regionFields) || 'global').toLowerCase();
  const metadata = compactMetadata({
    domainName: firstString(resource.Domain, resource.DomainName, resource.domain, resource.Name, resource.name),
    status: firstString(resource.Status, resource.status, resource.DeployStatus, resource.deployStatus),
    cname: firstString(resource.Cname, resource.CNAME, resource.cname),
    certificateId: firstString(resource.CertId, resource.CertificateId, resource.certId),
    httpsSwitch: firstString(resource.Https?.Switch, resource.HTTPS?.Switch, resource.HttpsSwitch, resource.httpsSwitch),
    ...Object.fromEntries(SERVICE.metadataFields.map(([key, fields]) => [key, firstStringByFields(resource, fields)])),
  });
  const certificateEndpoint = [{
    endpointKey: resourceId,
    targetType: SERVICE.targetType,
    targetKey: resourceId,
    bindingKey: resourceId,
    supportedCapabilities: ['cloud.service.discover', 'certificate.deploy'],
    executionLocations: ['CONTROL_PLANE'],
  }];
  return {
    apiVersion: 'gcac.cloud-service/v1',
    kind: 'CloudServiceResource',
    stableKey: descriptor.pluginId + ':' + SERVICE.resourceType + ':' + resourceId,
    pluginId: descriptor.pluginId,
    pluginVersionId: descriptor.pluginVersionId,
    provider: PROVIDER,
    resourceId,
    resourceType: SERVICE.resourceType,
    region,
    displayName: firstString(resource.Domain, resource.DomainName, resource.domain, resource.Name, resource.name) || resourceId,
    frameworkKey: SERVICE.frameworkKey,
    frameworkDisplayName: SERVICE.frameworkDisplayName,
    targetType: SERVICE.targetType,
    targetKey: resourceId,
    bindingKey: resourceId,
    supportedCapabilities: ['cloud.service.discover', 'certificate.deploy'],
    executionLocations: ['CONTROL_PLANE'],
    metadata: {
      ...metadata,
      certificateEndpoints: certificateEndpoint,
    },
  };
}

function deduplicateResources(resources) {
  const byKey = new Map();
  for (const resource of resources) {
    const previous = byKey.get(resource.stableKey);
    if (!previous) {
      byKey.set(resource.stableKey, resource);
      continue;
    }
    byKey.set(resource.stableKey, {
      ...previous,
      metadata: { ...(previous.metadata ?? {}), ...(resource.metadata ?? {}) },
    });
  }
  return [...byKey.values()];
}

async function signRequest(hostApi, serviceAsset, config, credential, requestInput, body, idempotencyKey, grantId, grantRefs, allowedActions) {
  const scopeInfo = serviceAsset ? cloudServiceScope(serviceAsset) : { endpoint: config.endpoint, metadata: {} };
  assertEndpoint(scopeInfo.endpoint, config.endpoint);
  const serviceName = fixedService(requestInput.service ?? config.signingService ?? config.key, config, 'request.service');
  const action = requiredAction(requestInput.action ?? config.readAction ?? config.action, allowedActions ?? config.allowedActions);
  const apiVersion = requiredApiVersion(requestInput.apiVersion ?? config.version, config.version);
  const url = new URL(requiredPath(requestInput.uri ?? '/'), scopeInfo.endpoint);
  const method = requiredMethod(requestInput.method ?? 'POST');
  const region = requiredRegion(requestInput.region ?? scopeInfo.metadata.region ?? 'cn-north-1');
  const time = volcTimestamp(requestInput.timestamp ?? new Date().toISOString());
  const queryObject = {
    ...sanitizeQuery(requestInput.query),
    Action: action,
    Version: apiVersion,
  };
  const query = canonicalQuery(queryObject);
  const bodyText = requestInput.bodyText === undefined ? stableJson(body) : String(requestInput.bodyText);
  if (bodyText.length > 1048576) throw contractError('CLOUD_INPUT_INVALID', '请求体过大');
  const payloadHash = sha256Hex(bodyText);
  const canonicalHeaders = 'content-type:application/json\n'
    + 'host:' + url.host + '\n'
    + 'x-content-sha256:' + payloadHash + '\n'
    + 'x-date:' + time.compact + '\n';
  const signedHeaders = 'content-type;host;x-content-sha256;x-date';
  const canonicalRequest = method + '\n' + url.pathname + '\n' + query + '\n'
    + canonicalHeaders + '\n' + signedHeaders + '\n' + payloadHash;
  const scope = time.date + '/' + region + '/' + serviceName + '/request';
  const stringToSign = 'HMAC-SHA256\n' + time.compact + '\n' + scope + '\n' + sha256Hex(canonicalRequest);
  const publicIdentifier = await hostCryptoPublicIdentifier(hostApi, {
    grantId,
    secretRef: requiredSecretRef(credential.secretId),
    fieldClass: 'PUBLIC_IDENTIFIER',
  }, grantRefs);
  const signature = await hostCryptoHmac(hostApi, {
    grantId,
    contractVersion: 'gcac.crypto-hmac/v1',
    operations: volcengineOperations(credential.secretKey, time.date, region, serviceName, stringToSign),
    resultNodeId: 'signature',
    resultEncoding: 'hex',
  }, grantRefs);
  const accessKey = requiredCredential(publicIdentifier.publicValue, 'publicValue');
  const signatureValue = requiredCredential(signature.signature, 'signature');
  const authorization = 'HMAC-SHA256 Credential=' + accessKey + '/' + scope
    + ', SignedHeaders=' + signedHeaders + ', Signature=' + signatureValue;
  return {
    provider: PLUGIN_ID,
    algorithm: SIGNATURE_ALGORITHM,
    method,
    action,
    apiVersion,
    url: scopeInfo.endpoint.replace(/\/$/, '') + url.pathname + (query ? '?' + query : ''),
    path: url.pathname,
    query: queryObject,
    headers: {
      authorization,
      host: url.host,
      'content-type': 'application/json',
      'x-content-sha256': payloadHash,
      'x-date': time.compact,
      'x-gcac-request-nonce': idempotencyKey,
    },
    signedHeaders: signedHeaders.split(';'),
    body: bodyText,
  };
}

function volcengineOperations(secretRef, date, region, service, stringToSign) {
  return [
    { id: 'root', op: 'secret', secretRef: requiredSecretRef(secretRef), encoding: 'utf8' },
    { id: 'date', op: 'literal', encoding: 'utf8', value: date },
    { id: 'secretDate', op: 'hmac', algorithm: 'SHA-256', keyRef: 'root', dataRef: 'date' },
    { id: 'region', op: 'literal', encoding: 'utf8', value: region },
    { id: 'secretRegion', op: 'hmac', algorithm: 'SHA-256', keyRef: 'secretDate', dataRef: 'region' },
    { id: 'service', op: 'literal', encoding: 'utf8', value: service },
    { id: 'secretService', op: 'hmac', algorithm: 'SHA-256', keyRef: 'secretRegion', dataRef: 'service' },
    { id: 'terminal', op: 'literal', encoding: 'utf8', value: 'request' },
    { id: 'secretSigning', op: 'hmac', algorithm: 'SHA-256', keyRef: 'secretService', dataRef: 'terminal' },
    { id: 'stringToSign', op: 'literal', encoding: 'utf8', value: stringToSign },
    { id: 'signature', op: 'hmac', algorithm: 'SHA-256', keyRef: 'secretSigning', dataRef: 'stringToSign' },
  ];
}

async function deployCertificate(hostApi, credential, input, idempotencyKey, grantId, grantRefs) {
  const target = requiredDomainName(input.target ?? input.domainName, 'target');
  const leafPem = requiredPem(input.leafPem, 'leafPem', 'CERTIFICATE');
  const privateKeyPem = requiredPem(input.privateKeyPem, 'privateKeyPem', 'PRIVATE KEY');
  const chainPem = input.orderedChainPem ? requiredPem(input.orderedChainPem, 'orderedChainPem', 'CERTIFICATE') : '';
  const certificate = leafPem + (chainPem ? '\n' + chainPem : '');
  const certificateName = requiredCertificateName(input.certificateName ?? target);
  const region = requiredRegion(input.region ?? 'cn-north-1');

  const uploadResponse = await callVendor(
    hostApi,
    credential,
    grantId,
    grantRefs,
    idempotencyKey,
    DEPLOYMENT.upload,
    DEPLOYMENT.upload.action,
    DEPLOYMENT.upload.body(certificate, privateKeyPem),
    region,
  );
  const uploadBody = responseBody(uploadResponse);
  const certificateId = requiredCertificateId(
    uploadBody.Result?.CertId
      ?? uploadBody.Result?.CertificateId
      ?? uploadBody.CertId
      ?? uploadBody.CertificateId,
  );

  const bindResponse = await callVendor(
    hostApi,
    credential,
    grantId,
    grantRefs,
    idempotencyKey,
    DEPLOYMENT.bind,
    DEPLOYMENT.bind.action,
    DEPLOYMENT.bind.body(certificateId, target),
    region,
  );
  assertDeploymentAccepted(bindResponse);
  const bindBody = responseBody(bindResponse);
  const requestId = safeVendorIdentifier(bindBody.ResponseMetadata?.RequestId ?? bindBody.RequestId ?? bindBody.requestId);
  const verified = await verifyDeployment(hostApi, credential, grantId, grantRefs, idempotencyKey, region, certificateId, target);
  return successResult({
    provider: PROVIDER,
    operation: 'certificate.deploy',
    status: 'ACCEPTED',
    target,
    service: SERVICE.key,
    certificateId,
    certificateName,
    verified,
    ...(requestId ? { requestId } : {}),
  });
}

async function verifyDeployment(hostApi, credential, grantId, grantRefs, idempotencyKey, region, certificateId, target) {
  try {
    const response = await callVendor(
      hostApi,
      credential,
      grantId,
      grantRefs,
      idempotencyKey,
      DEPLOYMENT.verify,
      DEPLOYMENT.verify.action,
      DEPLOYMENT.verify.body(target, certificateId),
      region,
    );
    const body = responseBody(response);
    const items = extractDiscoveryItems(body);
    return items.some((item) => {
      const resource = record(item, 'verify.resource');
      const id = firstStringByFields(resource, SERVICE.resourceIdFields).toLowerCase();
      if (id !== target) return false;
      const status = firstString(resource.Status, resource.status, resource.DeployStatus, resource.deployStatus).toLowerCase();
      return status !== 'failed' && status !== 'error';
    });
  } catch {
    return false;
  }
}

async function callVendor(hostApi, credential, grantId, grantRefs, idempotencyKey, config, action, body, region) {
  const request = await signRequest(
    hostApi,
    { scope: { endpoint: config.endpoint, metadata: { region, serviceName: config.signingService ?? config.key } } },
    config,
    credential,
    { service: config.signingService ?? config.key, action, apiVersion: config.version, uri: '/', bodyText: stableJson(body) },
    body,
    idempotencyKey,
    grantId,
    grantRefs,
    config.allowedActions,
  );
  let result;
  try {
    result = await hostApi.call('http.request', {
      url: request.url,
      method: request.method,
      headers: request.headers,
      body: request.body,
    }, grantRefs);
  } catch {
    throw unknownWriteError('火山引擎证书请求结果未知');
  }
  if (!result || result.ok !== true || !result.data || typeof result.data !== 'object' || Array.isArray(result.data)) {
    throw unknownWriteError('火山引擎证书请求未返回有效回执');
  }
  const response = result.data;
  const bodyResult = responseBody(response);
  try {
    assertVendorSuccess(response, bodyResult, 'CLOUD_WRITE_FAILED', '火山引擎证书操作失败');
  } catch (error) {
    const duplicate = config.action === 'AddCertificate' && isDuplicateCertificateError(bodyResult);
    const existingId = duplicate ? findExistingCertificateId(bodyResult) : '';
    if (!existingId) throw error;
    // AddCertificate 在重复证书时返回错误状态和消息中的既有 CertId；只复用严格匹配的 ID。
    const result = bodyResult.Result && typeof bodyResult.Result === 'object' && !Array.isArray(bodyResult.Result)
      ? bodyResult.Result
      : {};
    return { ...response, statusCode: 200, body: { ...bodyResult, Result: { ...result, CertId: existingId } } };
  }
  return response;
}

function isDuplicateCertificateError(body) {
  return vendorErrorCode(body) === VOLC_DUPLICATED_CERTIFICATE_CODE;
}

function findExistingCertificateId(body) {
  const messages = [
    body?.ResponseMetadata?.Error?.Message,
    body?.ResponseMetadata?.Error?.message,
    body?.Metadata?.Error?.Message,
    body?.Metadata?.Error?.message,
    body?.Response?.Error?.Message,
    body?.Response?.Error?.message,
    body?.Error?.Message,
    body?.Error?.message,
    body?.Message,
    body?.message,
  ];
  for (const message of messages) {
    if (typeof message !== 'string') continue;
    const match = VOLC_CERTIFICATE_ID_IN_MESSAGE_PATTERN.exec(message);
    const candidate = match?.[1] ?? '';
    if (VOLC_CERTIFICATE_ID_PATTERN.test(candidate)) return candidate;
  }
  return '';
}

function assertDeploymentAccepted(response) {
  const body = responseBody(response);
  const records = body.Result?.DeployResult;
  if (!Array.isArray(records) || records.length === 0 || records.some((item) => {
    const status = firstString(item?.Status, item?.status).toLowerCase();
    return !['success', 'succeeded', 'successed', 'online'].includes(status);
  })) {
    throw contractError('CLOUD_WRITE_FAILED', '火山引擎 CDN 证书绑定失败');
  }
}

function hostData(hostApi, invoke) {
  if (!hostApi || typeof hostApi.call !== 'function') throw hostError('Host API 不可用');
  return Promise.resolve().then(invoke).then((result) => {
    if (!result || result.ok !== true || !result.data || typeof result.data !== 'object' || Array.isArray(result.data)) {
      throw hostError('Cloud Host API 返回无效结果');
    }
    return result.data;
  }).catch((error) => {
    if (error?.code === 'CLOUD_HOST_CALL_FAILED') throw error;
    throw hostError('Cloud Host API 调用失败');
  });
}

function hostCloudServiceGet(hostApi, input, grantRefs) {
  return hostData(hostApi, () => hostApi.call('cloudService.get', input, grantRefs));
}
function hostCryptoHmac(hostApi, input, grantRefs) {
  return hostData(hostApi, () => hostApi.call('crypto.hmac', input, grantRefs));
}
function hostCryptoPublicIdentifier(hostApi, input, grantRefs) {
  return hostData(hostApi, () => hostApi.call('crypto.public-identifier', input, grantRefs));
}
function hostHttpRequest(hostApi, input, grantRefs) {
  return hostData(hostApi, () => hostApi.call('http.request', input, grantRefs));
}

function resolveCredential(value) {
  const credential = record(value, 'input.credential');
  const refs = record(credential.secretRefs, 'input.credential.secretRefs');
  return {
    secretId: requiredSecretRef(refs.secretId),
    secretKey: requiredSecretRef(refs.secretKey),
  };
}

function cloudServiceScope(service) {
  const serviceRecord = record(service, 'service');
  const scope = record(serviceRecord.scope, 'service.scope');
  const metadata = scope.metadata === undefined ? {} : record(scope.metadata, 'service.scope.metadata');
  return { endpoint: requiredEndpoint(scope.endpoint), metadata };
}

function assertEndpoint(actual, expected) {
  const actualOrigin = new URL(requiredEndpoint(actual)).origin;
  const expectedOrigin = new URL(requiredEndpoint(expected)).origin;
  if (actualOrigin !== expectedOrigin) {
    throw contractError('CLOUD_SERVICE_INVALID', '火山引擎服务 Endpoint 与固定服务不匹配');
  }
}

function fixedService(value, config, path) {
  const normalized = typeof value === 'string' ? value.trim().toLowerCase() : '';
  const signingService = (config.signingService ?? config.key).toLowerCase();
  if (normalized !== config.key && normalized !== signingService && normalized !== config.name.toLowerCase()) {
    throw contractError('CLOUD_INPUT_INVALID', path + ' 必须固定为当前插件服务');
  }
  return signingService;
}

function requiredAction(value, allowedActions) {
  const action = requiredIdentifier(value, 'request.action');
  if (!Array.isArray(allowedActions) || !allowedActions.includes(action)) {
    throw contractError('CLOUD_INPUT_INVALID', '火山引擎 Action 不属于当前插件服务');
  }
  return action;
}

function requiredApiVersion(value, expected) {
  const version = requiredIdentifier(value, 'request.apiVersion');
  if (version !== expected) throw contractError('CLOUD_INPUT_INVALID', '火山引擎 API 版本不属于当前插件服务');
  return version;
}

function requiredIdentifier(value, path) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9._:/-]{1,512}$/.test(value)) {
    throw contractError('CLOUD_INPUT_INVALID', path + ' 缺少固定标识');
  }
  return value;
}
function requiredGrantRef(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9._:-]{1,256}$/.test(value)) {
    throw contractError('CLOUD_CONTRACT_DENIED', 'Cloud Action Grant 格式无效');
  }
  return value;
}
function requiredIdempotencyKey(value) {
  if (typeof value !== 'string' || value.trim().length === 0 || value.length > 512) {
    throw contractError('CLOUD_CONTRACT_DENIED', 'Cloud Action 幂等键无效');
  }
  return value;
}
function requiredSecretRef(value) {
  if (typeof value !== 'string' || !/^secret:\/\/[A-Za-z0-9._:/#-]{1,512}$/.test(value)) {
    throw contractError('CLOUD_INPUT_INVALID', 'SecretRef 格式无效');
  }
  return value;
}
function requiredCredential(value, path) {
  if (typeof value !== 'string' || value.length === 0 || value.length > 512) {
    throw contractError('CLOUD_CREDENTIAL_INVALID', path + ' 缺失');
  }
  return value;
}
function requiredEndpoint(value) {
  if (typeof value !== 'string' || !/^https:\/\/[^/\s]+$/i.test(value)) {
    throw contractError('CLOUD_SERVICE_INVALID', 'Cloud Service Endpoint 无效');
  }
  return value;
}
function requiredPath(value) {
  if (typeof value !== 'string' || !value.startsWith('/') || value.includes('..') || value.length > 2048) {
    throw contractError('CLOUD_INPUT_INVALID', '请求路径无效');
  }
  return value;
}
function requiredMethod(value) {
  if (typeof value !== 'string' || value.toUpperCase() !== 'POST') {
    throw contractError('CLOUD_INPUT_INVALID', '火山引擎 API 只允许 POST');
  }
  return 'POST';
}
function requiredRegion(value) {
  if (typeof value !== 'string' || !/^[a-z0-9-]{1,64}$/.test(value)) {
    throw contractError('CLOUD_INPUT_INVALID', '火山引擎地域无效');
  }
  return value.toLowerCase();
}
function requiredDomainName(value, path) {
  if (typeof value !== 'string' || !/^(?=.{1,253}$)(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z]{2,63}$/.test(value.trim())) {
    throw contractError('CLOUD_INPUT_INVALID', path + ' 域名无效');
  }
  return value.trim().toLowerCase();
}
function requiredCertificateName(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9._-]{1,128}$/.test(value.trim())) {
    throw contractError('CLOUD_INPUT_INVALID', '证书名称无效');
  }
  return value.trim();
}
function requiredCertificateId(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9._:/-]{1,256}$/.test(value.trim())) {
    throw contractError('CLOUD_WRITE_FAILED', '火山引擎证书响应缺少证书 ID');
  }
  return value.trim();
}
function requiredPem(value, name, marker) {
  const valid = typeof value === 'string'
    && (value.includes('-----BEGIN ' + marker) || (marker === 'PRIVATE KEY' && value.includes('-----BEGIN RSA PRIVATE KEY')));
  if (!valid) throw contractError('CLOUD_ARTIFACT_INVALID', '证书 Artifact 的 ' + name + ' 缺失或格式无效');
  return value.trim();
}
function firstString(...values) {
  return values.find((value) => typeof value === 'string' && value.trim())?.trim() ?? '';
}
function firstStringByFields(resource, fields) {
  for (const field of fields) {
    const value = resource[field];
    if (typeof value === 'string' && value.trim()) return value.trim();
    if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  }
  return '';
}
function compactMetadata(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined && item !== null && item !== ''));
}
function sanitizeQuery(value) {
  if (value === undefined) return {};
  const query = record(value, 'request.query');
  const result = {};
  for (const [key, item] of Object.entries(query)) {
    if (!/^[A-Za-z0-9_.-]{1,128}$/.test(key) || !['string', 'number', 'boolean'].includes(typeof item)) {
      throw contractError('CLOUD_INPUT_INVALID', '请求查询参数无效');
    }
    result[key] = String(item);
  }
  return result;
}
function volcTimestamp(value) {
  if (typeof value !== 'string' || !Number.isFinite(Date.parse(value))) {
    throw contractError('CLOUD_INPUT_INVALID', '请求时间戳无效');
  }
  const date = new Date(value);
  const compact = date.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
  return { compact, date: compact.slice(0, 8) };
}
function canonicalQuery(query) {
  return Object.entries(query).sort(([left], [right]) => left.localeCompare(right))
    .map(([key, value]) => rfc3986(key) + '=' + rfc3986(String(value))).join('&');
}
function rfc3986(value) {
  return encodeURIComponent(value).replace(/[!'()*]/g, (character) => '%' + character.charCodeAt(0).toString(16).toUpperCase());
}
function sha256Hex(value) {
  return createHash('sha256').update(value).digest('hex');
}
function stableJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(stableJson).join(',') + ']';
  return '{' + Object.keys(value).sort().map((key) => JSON.stringify(key) + ':' + stableJson(value[key])).join(',') + '}';
}
function schemaHash(schema) {
  return 'sha256:' + createHash('sha256').update(stableJson(schema)).digest('hex');
}
function responseBody(response) {
  if (!response || typeof response !== 'object') return {};
  if (response.body && typeof response.body === 'object' && !Array.isArray(response.body)) return response.body;
  if (typeof response.body === 'string') {
    try { return JSON.parse(response.body); } catch { return {}; }
  }
  return {};
}
function statusCode(response) {
  return typeof response?.statusCode === 'number' && Number.isInteger(response.statusCode) ? response.statusCode : 0;
}
function assertVendorSuccess(response, body, code, message) {
  const vendorCode = vendorErrorCode(body);
  if (statusCode(response) < 200 || statusCode(response) >= 300 || typeof vendorCode === 'string') {
    const safeCode = safeVendorIdentifier(vendorCode);
    throw contractError(code, message + (safeCode ? '：' + safeCode : ''));
  }
}
function vendorErrorCode(body) {
  return body?.ResponseMetadata?.Error?.Code
    ?? body?.ResponseMetadata?.Error?.code
    ?? body?.Metadata?.Error?.Code
    ?? body?.Metadata?.Error?.code
    ?? body?.Response?.Error?.Code
    ?? body?.Response?.Error?.code
    ?? body?.Error?.Code
    ?? body?.Error?.code
    ?? body?.Code
    ?? body?.code;
}
function safeVendorIdentifier(value) {
  return typeof value === 'string' && /^[A-Za-z0-9._:-]{1,128}$/.test(value.trim()) ? value.trim() : '';
}
function successResult(output) {
  return { success: true, status: 'SUCCESS', output, warnings: [] };
}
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
      message: typeof item.safeMessage === 'string' ? item.safeMessage : 'Cloud 插件执行失败',
      retryable: item.retryable === true,
      mayBeUnknown,
      secretRedacted: true,
    },
  };
}
function unknownWriteError(message) {
  const error = contractError('CLOUD_WRITE_UNKNOWN', message);
  error.mayBeUnknown = true;
  return error;
}
function contractError(code, safeMessage) {
  const error = new Error(safeMessage);
  error.code = code;
  error.safeMessage = safeMessage;
  error.retryable = false;
  error.mayBeUnknown = false;
  return error;
}
function hostError(safeMessage) {
  const error = contractError('CLOUD_HOST_CALL_FAILED', safeMessage);
  error.retryable = true;
  return error;
}
// 固定摘要与身份来自 Runner 注入的环境变量；缺失或格式不符时必须失败关闭，避免用伪造身份执行签名动作。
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
// 统一把请求/响应载荷收敛为普通对象，避免数组或原始值透传进签名与投影逻辑。
function record(value, path) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw contractError('CLOUD_INPUT_INVALID', `${path} 必须是对象`);
  return value;
}
