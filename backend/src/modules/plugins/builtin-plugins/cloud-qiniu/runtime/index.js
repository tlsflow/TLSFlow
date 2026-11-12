import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const runtimeDirectory = dirname(fileURLToPath(import.meta.url));
const packageDirectory = resolve(runtimeDirectory, '..');
const packageManifest = JSON.parse(readPackageResource('manifest.json'));
const PLUGIN_ID = packageManifest.pluginId;
const PLUGIN_VERSION = packageManifest.version;
const PROVIDER = 'cloud.qiniu';
const SIGNATURE_ALGORITHM = 'QBOX-HMAC-SHA1';
const CAPABILITIES = Object.freeze(packageManifest.capabilities.map((item) => item.key));
const PERMISSIONS = Object.freeze([...packageManifest.permissions]);
const OPERATION_BY_CAPABILITY = Object.freeze({ 'cloud.service.connection-test': 'connection-test', 'cloud.service.discover': 'discover', 'cloud.service.execute': 'certificate.deploy', 'certificate.deploy': 'certificate.deploy' });
const WRITE_CAPABILITIES = new Set(['cloud.service.execute', 'certificate.deploy']);
const HASH_PATTERN = /^sha256:[0-9a-f]{64}$/;
const ENDPOINTS = Object.freeze({ api: Object.freeze({ endpoint: 'https://api.qiniu.com', auth: 'qiniu' }), fusion: Object.freeze({ endpoint: 'https://fusion.qiniuapi.com', auth: 'qbox' }) });
const DOMAIN_PATTERN = /^(?=.{1,253}$)(?:\*\.)?(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z]{2,63}$/;

function readPackageResource(resourcePath) { const normalized = String(resourcePath).replaceAll('\\', '/'); const absolute = resolve(packageDirectory, normalized); const relativePath = relative(packageDirectory, absolute).replaceAll('\\', '/'); if (!normalized || normalized.startsWith('/') || normalized.includes(String.fromCharCode(0)) || relativePath === '..' || relativePath.startsWith('../')) throw new Error('插件包资源路径越界'); return readFileSync(join(packageDirectory, relativePath), 'utf8'); }
function actionDescriptors(resourceHash) { const contracts = packageManifest.resources?.actionContracts; if (!contracts || typeof contracts !== 'object' || Array.isArray(contracts)) throw contractError('QINIU_DESCRIPTOR_MISSING', '七牛插件缺少 Action Contract 资源声明'); return Object.freeze(Object.entries(contracts).map(([actionId, resourcePath]) => { let contract; try { contract = JSON.parse(readPackageResource(String(resourcePath))); } catch { throw contractError('QINIU_DESCRIPTOR_MISSING', `Action Contract 资源无效：${actionId}`); } if (!contract || typeof contract !== 'object' || Array.isArray(contract) || contract.apiVersion !== 'gcac.plugin-action-contract/v1' || contract.actionId !== actionId || !CAPABILITIES.includes(contract.capability) || contract.actionContractVersion !== 'v1' || !contract.inputSchema || !contract.outputSchema) throw contractError('QINIU_DESCRIPTOR_MISSING', `Action Contract 内容无效：${actionId}`); return Object.freeze({ actionId, capability: contract.capability, actionContractVersion: 'v1', inputSchemaSha256: schemaHash(contract.inputSchema), outputSchemaSha256: schemaHash(contract.outputSchema), resourceHash }); })); }
export function createPluginRunnerExecutor() { const resourceHash = requiredDigestEnv('GCAC_PLUGIN_RESOURCE_HASH'); const descriptor = Object.freeze({ pluginVersionId: requiredDescriptorEnv('GCAC_PLUGIN_VERSION_ID'), pluginId: PLUGIN_ID, pluginVersion: PLUGIN_VERSION, capabilities: CAPABILITIES, actions: actionDescriptors(resourceHash), permissions: PERMISSIONS, packageHash: requiredDigestEnv('GCAC_PLUGIN_PACKAGE_HASH'), resourceHash, manifestHash: requiredDigestEnv('GCAC_PLUGIN_MANIFEST_HASH') }); return Object.freeze({ descriptor, execute: (context, hostApi) => execute(context, hostApi, descriptor) }); }

async function execute(context, hostApi, descriptor) { const operation = OPERATION_BY_CAPABILITY[context?.capability]; try { if (context?.capability === 'certificate.deploy') throw contractError('PLUGIN_RUNNER_SCOPE_FORBIDDEN', '七牛证书生命周期必须由普通 DSL 通过 cloud.service.execute 原子 Action 执行'); assertContext(context, descriptor, operation); const input = record(context.input, 'input'); const grantRefs = [...context.grantRefs]; const grantId = requiredGrantRef(grantRefs[0]); const idempotencyKey = requiredIdempotencyKey(context.idempotencyKey); const credential = resolveCredential(input.credential); if (WRITE_CAPABILITIES.has(context.capability)) return await deployCertificate(hostApi, credential, input, idempotencyKey, grantId, grantRefs); await hostCloudServiceGet(hostApi, { cloudServiceRef: requiredIdentifier(input.cloudServiceRef, 'cloudServiceRef') }, grantRefs); const requestInput = record(input.request, 'input.request'); const responses = []; for (const requestItem of normalizeRequestInputs(requestInput)) { const body = requestItem.body === undefined ? {} : requestItem.body; const request = await signRequest(hostApi, credential, requestItem, body, idempotencyKey, grantId, grantRefs); responses.push(await hostHttpRequest(hostApi, request, grantRefs)); } return operation === 'connection-test' ? readResult(operation, responses[0]) : discoverResult(responses, descriptor); } catch (error) { return failureResult(error); } }
function assertContext(context, descriptor, operation) { if (!context || typeof context !== 'object') throw contractError('QINIU_CONTRACT_DENIED', '执行上下文缺失'); if (context.pluginVersionId !== descriptor.pluginVersionId || context.pluginId !== descriptor.pluginId || context.pluginVersion !== descriptor.pluginVersion) throw contractError('QINIU_CONTRACT_DENIED', '执行上下文身份未绑定到固定 PluginVersion'); if (!CAPABILITIES.includes(context.capability) || !operation) throw contractError('QINIU_CONTRACT_DENIED', 'Capability 未绑定到七牛插件'); if (!Array.isArray(context.grantRefs) || context.grantRefs.length === 0 || context.actionId !== `${context.capability}.v1` || context.actionContractVersion !== 'v1') throw contractError('QINIU_CONTRACT_DENIED', '七牛 Cloud Action 合同无效'); if (context.writeEffect !== WRITE_CAPABILITIES.has(context.capability)) throw contractError('QINIU_CONTRACT_DENIED', '七牛 Cloud Action 写入效果不匹配'); for (const key of ['packageHash', 'manifestHash', 'resourceHash']) if (context[key] !== descriptor[key]) throw contractError('QINIU_CONTRACT_DENIED', '执行绑定摘要与固定 PluginVersion 不一致'); }
function readResult(operation, response) { const body = responseBody(response); assertVendorSuccess(response, body, 'QINIU_READ_FAILED', '七牛云只读请求失败'); return successResult({ provider: PROVIDER, operation, signatureAlgorithm: SIGNATURE_ALGORITHM, signatureVerified: response.signatureVerified === true, status: 'SUCCEEDED', requestId: safeVendorIdentifier(body.requestId ?? body.RequestId) }); }
function discoverResult(responses, descriptor) { if (!Array.isArray(responses) || responses.length === 0) throw contractError('QINIU_DISCOVERY_FAILED', '七牛云发现没有响应'); for (const response of responses) assertVendorSuccess(response, responseBody(response), 'QINIU_DISCOVERY_FAILED', '七牛云发现请求失败'); return successResult({ provider: PROVIDER, operation: 'discover', signatureAlgorithm: SIGNATURE_ALGORITHM, signatureVerified: responses.every((response) => response.signatureVerified === true), status: 'SUCCEEDED', resources: normalizeDiscoveryResponse(responses.map(responseBody), descriptor) }); }
export function normalizeDiscoveryResponse(body, descriptor) {
  const bodies = Array.isArray(body) ? body : [body];
  const resources = bodies.flatMap((item) => {
    if (Array.isArray(item?.resources)) return item.resources.map((resource) => ({ source: resource, shape: 'normalized' }));
    // 七牛 CDN 域名列表是 api.qiniu.com GET /domain 的直接响应；证书列表则来自
    // fusion.qiniuapi.com GET /sslcert 的 data.certs。两类集合必须保持独立，避免把
    // 证书中心记录当成可部署的 CDN 域名。
    const response = item?.data ?? item?.Response ?? item?.response ?? item;
    const domains = firstArray(response?.domains, response?.Domains);
    const certs = firstArray(response?.certs, response?.certificates, response?.Certificates);
    return [
      ...domains.map((resource) => ({ source: resource, shape: 'qiniu-domain' })),
      ...certs.map((resource) => ({ source: resource, shape: 'qiniu-cert' })),
    ];
  });
  const normalized = resources.map(({ source, shape }, index) => normalizeResource(record(source, `resources.${index}`), shape, descriptor, index));
  const byStableKey = new Map();
  for (const item of normalized) {
    const previous = byStableKey.get(item.stableKey);
    byStableKey.set(item.stableKey, previous ? { ...previous, metadata: { ...(previous.metadata ?? {}), ...(item.metadata ?? {}) } } : item);
  }
  return [...byStableKey.values()];
}
function normalizeResource(resource, shape, descriptor, index) {
  const declaredType = firstString(resource.type, resource.resourceType);
  const domainCandidate = firstString(
    resource.name,
    resource.domain,
    resource.Domain,
    declaredType === 'cdn.domain' ? resource.id : undefined,
    declaredType === 'cdn.domain' ? resource.resourceId : undefined,
    declaredType === 'cdn.domain' ? resource.targetKey : undefined,
    declaredType === 'cdn.domain' ? resource.displayName : undefined,
  );
  const domain = shape === 'qiniu-domain' ? requiredDomainName(domainCandidate, `domains.${index}.name`) : domainCandidate;
  const resourceId = shape === 'qiniu-domain'
    ? domain
    : shape === 'qiniu-cert'
      ? requiredIdentifier(firstString(resource.certid, resource.certID, resource.certId, resource.id), `certs.${index}.certid`)
      : requiredIdentifier(firstString(resource.id, resource.resourceId), `resources.${index}.id`);
  const resourceType = shape === 'qiniu-domain'
    ? 'cdn.domain'
    : shape === 'qiniu-cert'
      ? 'ssl.certificate'
      : requiredIdentifier(declaredType, `resources.${index}.type`);
  const metadata = shape === 'qiniu-domain'
    ? compactMetadata({
      domainName: domain,
      cname: firstString(resource.cname, resource.Cname),
      status: firstString(resource.status, resource.operatingState, resource.state),
      operatingState: firstString(resource.operatingState),
      protocol: firstString(resource.protocol),
      geoCover: firstString(resource.geoCover, resource.geo_cover),
      certificate: certificateFacts(resource),
    })
    : shape === 'qiniu-cert'
      ? compactMetadata({ certificate: certificateFacts(resource), name: resource.name, dnsNames: resource.dnsnames ?? resource.dnsNames })
      : compactMetadata(resource.metadata);
  const isCdnDomain = resourceType === 'cdn.domain' && looksLikeDomain(domain);
  const certificateEndpoint = isCdnDomain
    ? [{
      endpointKey: domain,
      targetType: 'cloud.qiniu.cdn.certificate',
      targetKey: domain,
      bindingKey: domain,
      supportedCapabilities: ['cloud.service.discover', 'certificate.deploy'],
      executionLocations: ['CONTROL_PLANE'],
      ...(metadata.certificate?.providerCertificateId ? { metadata: { providerCertificateId: metadata.certificate.providerCertificateId } } : {}),
    }]
    : undefined;
  return {
    apiVersion: 'gcac.cloud-service/v1',
    kind: 'CloudServiceResource',
    stableKey: `${descriptor.pluginId}:${resourceType}:${resourceId}`,
    pluginId: descriptor.pluginId,
    pluginVersionId: descriptor.pluginVersionId,
    provider: PROVIDER,
    resourceId,
    resourceType,
    region: normalizeRegion(resource.region),
    ...(domain ? { displayName: domain } : {}),
    ...(resourceType === 'cdn.domain' ? { frameworkKey: 'cdn.qiniu', frameworkDisplayName: 'Qiniu Fusion CDN' } : {}),
    ...(certificateEndpoint ? {
      targetType: certificateEndpoint[0].targetType,
      targetKey: certificateEndpoint[0].targetKey,
      bindingKey: certificateEndpoint[0].bindingKey,
      supportedCapabilities: certificateEndpoint[0].supportedCapabilities,
      executionLocations: certificateEndpoint[0].executionLocations,
    } : {}),
    ...(Object.keys(metadata).length > 0 || certificateEndpoint ? {
      metadata: { ...metadata, ...(certificateEndpoint ? { certificateEndpoints: certificateEndpoint } : {}) },
    } : {}),
  };
}
function certificateFacts(resource) {
  const certificate = objectValue(resource.certificate ?? resource.Certificate);
  const https = objectValue(resource.https ?? resource.Https);
  const certificateId = firstString(resource.certid, resource.certID, resource.certId, certificate.certid, certificate.certID, certificate.certId, https.certid, https.certID, https.certId);
  const facts = compactMetadata({
    providerCertificateId: certificateId,
    providerCertificateName: firstString(resource.certName, resource.certificateName, certificate.name, certificate.certName, certificateId ? resource.name : undefined),
    fingerprintSha256: firstString(resource.fingerprint, resource.sha256, certificate.fingerprint, certificate.sha256, https.fingerprint),
    subject: firstString(resource.common_name, resource.commonName, certificate.common_name, certificate.commonName),
    notBefore: unixSeconds(resource.not_before ?? certificate.not_before ?? https.not_before),
    notAfter: unixSeconds(resource.not_after ?? certificate.not_after ?? https.not_after),
    domainName: firstString(resource.domain, resource.Domain, resource.common_name, resource.commonName, certificate.domain, certificate.common_name),
  });
  return Object.keys(facts).length > 0 ? facts : undefined;
}
function unixSeconds(value) { return typeof value === 'number' && Number.isFinite(value) ? new Date(value * 1000).toISOString() : firstString(value); }
function normalizeRegion(value) { const normalized = typeof value === 'string' ? value.trim().toLowerCase() : ''; return normalized || 'global'; }

async function signRequest(hostApi, credential, requestInput, body, idempotencyKey, grantId, grantRefs, internal = false) {
  const service = requiredService(requestInput.service ?? 'fusion');
  const config = ENDPOINTS[service];
  const auth = requestInput.authOverride === 'qiniu' || requestInput.authOverride === 'qbox' ? requestInput.authOverride : config.auth;
  if (requestInput.authOverride !== undefined && !internal) throw contractError('QINIU_INPUT_INVALID', '七牛认证模式只能由插件内部固定流程选择');
  const path = requiredPath(requestInput.path ?? '/');
  const url = new URL(path, config.endpoint);
  if (requestInput.query && typeof requestInput.query === 'object') Object.entries(requestInput.query).forEach(([key, value]) => url.searchParams.set(key, String(value ?? '')));
  const method = requiredMethod(requestInput.method ?? 'GET');
  assertQiniuRoute(service, path, auth, method, internal);
  const contentType = typeof requestInput.contentType === 'string' && requestInput.contentType.trim() ? requestInput.contentType.trim() : 'application/json';
  const bodyText = typeof requestInput.bodyText === 'string' ? requestInput.bodyText : stableJson(body);
  const hasBody = !['GET', 'DELETE'].includes(method) && bodyText.length > 0;
  const qiniuDate = requiredQiniuDate(requestInput.timestamp);
  // Qiniu 鉴权要求实际发送的 Content-Type 与签名串一致；QBox 不把 JSON 正文纳入签名。
  const signedHeaders = auth === 'qiniu'
    ? { host: url.host, 'content-type': contentType, 'x-qiniu-date': qiniuDate }
    : { host: url.host, 'content-type': contentType };
  const canonicalHeaders = auth === 'qiniu'
    ? Object.entries(signedHeaders).filter(([key]) => key.toLowerCase() !== 'host').sort(([left], [right]) => left.localeCompare(right)).map(([key, value]) => `${headerName(key)}: ${value}`).join('\n')
    : '';
  const data = auth === 'qbox'
    ? `${url.pathname}${url.search}\n`
    : `${method} ${url.pathname}${url.search}\nHost: ${url.host}\n${canonicalHeaders}\n\n${hasBody && contentType !== 'application/octet-stream' ? bodyText : ''}`;
  const access = await hostCryptoPublicIdentifier(hostApi, { grantId, secretRef: credential.accessKey, fieldClass: 'PUBLIC_IDENTIFIER' }, grantRefs);
  const ak = requiredCredential(access.publicValue, 'publicValue');
  // Host 的 base64url 编码会去掉尾部 padding；Qiniu 文档要求保留 '='，因此先取标准 Base64，再仅替换 URL 不安全字符。
  const signature = await hostCryptoHmac(hostApi, { grantId, contractVersion: 'gcac.crypto-hmac/v1', operations: [{ id: 'secret', op: 'secret', secretRef: credential.secretKey, encoding: 'utf8' }, { id: 'data', op: 'literal', encoding: 'utf8', value: data }, { id: 'signature', op: 'hmac', algorithm: 'SHA-1', keyRef: 'secret', dataRef: 'data' }], resultNodeId: 'signature', resultEncoding: 'base64' }, grantRefs);
  const token = `${ak}:${qiniuUrlSafeBase64(requiredCredential(signature.signature ?? signature.signatureBase64, 'signature'))}`;
  return { provider: PLUGIN_ID, algorithm: auth === 'qbox' ? 'QBOX-HMAC-SHA1' : 'QINIU-HMAC-SHA1', method, url: url.toString(), path: `${url.pathname}${url.search}`, headers: { authorization: `${auth === 'qbox' ? 'QBox' : 'Qiniu'} ${token}`, ...signedHeaders }, signedHeaders: Object.keys(signedHeaders), body: hasBody ? bodyText : '' };
}
function headerName(value) { return value.split('-').map((part) => part ? `${part[0].toUpperCase()}${part.slice(1)}` : part).join('-'); }
function qiniuUrlSafeBase64(value) { return value.replaceAll('+', '-').replaceAll('/', '_'); }

async function deployCertificate(hostApi, credential, input, idempotencyKey, grantId, grantRefs) { const target = requiredDomainName(input.target ?? input.domainName); const leafPem = requiredPem(input.leafPem, 'leafPem', 'CERTIFICATE'); const privateKeyPem = requiredPem(input.privateKeyPem, 'privateKeyPem', 'PRIVATE KEY'); const chain = input.orderedChainPem ? requiredPem(input.orderedChainPem, 'orderedChainPem', 'CERTIFICATE') : ''; const name = versionedCertificateName(requiredCertificateName(input.certificateName ?? target), idempotencyKey); const upload = await callWrite(hostApi, credential, idempotencyKey, grantId, grantRefs, 'fusion', '/sslcert', 'POST', { name, pri: privateKeyPem, ca: `${leafPem}${chain ? `\n${chain}` : ''}` }); const certId = requiredCertificateId(responseBody(upload).certID ?? responseBody(upload).certId); const config = await callWrite(hostApi, credential, idempotencyKey, grantId, grantRefs, 'api', `/domain/${encodeURIComponent(target)}/sslize`, 'PUT', { certId, forceHttps: input.forceHttps === true, http2Enable: input.http2Enable !== false }); const verification = await verifyDomain(hostApi, credential, target, idempotencyKey, grantId, grantRefs); const body = responseBody(config); return successResult({ provider: PROVIDER, operation: 'certificate.deploy', status: 'ACCEPTED', domainName: target, certificateId: certId, certificateName: name, verificationStatus: verification.certificateId === certId ? 'CONFIRMED' : 'UNKNOWN', ...(safeVendorIdentifier(body.requestId) ? { requestId: body.requestId } : {}) }, { provider: PROVIDER, operation: 'sslize', domainName: target, certificateId: certId, verification }); }
async function verifyDomain(hostApi, credential, target, idempotencyKey, grantId, grantRefs) { const response = await callRead(hostApi, credential, idempotencyKey, grantId, grantRefs, 'api', `/domain/${encodeURIComponent(target)}`, 'GET'); const body = responseBody(response); assertVendorSuccess(response, body, 'QINIU_STATUS_FAILED', '七牛云证书状态确认失败'); const ssl = body.ssl ?? body.https ?? {}; return { domainName: target, certificateId: safeVendorIdentifier(ssl.certId ?? ssl.certificateId) || undefined, status: safeVendorIdentifier(body.status) || 'UNKNOWN' }; }
async function callRead(hostApi, credential, idempotencyKey, grantId, grantRefs, service, path, method) { const request = await signRequest(hostApi, credential, { service, path, method }, {}, idempotencyKey, grantId, grantRefs, false); return hostHttpRequest(hostApi, request, grantRefs); }
async function callWrite(hostApi, credential, idempotencyKey, grantId, grantRefs, service, path, method, body, authOverride) { const request = await signRequest(hostApi, credential, { service, path, method, contentType: 'application/json', ...(authOverride ? { authOverride } : {}) }, body, idempotencyKey, grantId, grantRefs, true); return hostWriteHttpRequest(hostApi, request, grantRefs); }
async function hostWriteHttpRequest(hostApi, input, grantRefs) { let result; try { result = await hostApi.call('http.request', { url: input.url, method: input.method, headers: input.headers, body: input.body }, grantRefs); } catch { throw unknownWriteError('七牛云证书写入请求结果未知'); } if (!result || result.ok !== true || !result.data || typeof result.data !== 'object') throw unknownWriteError('七牛云证书写入请求未返回有效回执'); const body = responseBody(result.data); assertVendorSuccess(result.data, body, 'QINIU_WRITE_FAILED', '七牛云证书更新失败'); return result.data; }
async function hostData(hostApi, invoke) { let result; try { result = await invoke(); } catch { throw hostError('Cloud Host API 调用失败'); } if (!result || result.ok !== true || !result.data || typeof result.data !== 'object') throw hostError('Cloud Host API 返回无效结果'); return result.data; }
function hostCloudServiceGet(hostApi, input, refs) { return hostData(hostApi, () => hostApi.call('cloudService.get', input, refs)); }
function hostCryptoHmac(hostApi, input, refs) { return hostData(hostApi, () => hostApi.call('crypto.hmac', input, refs)); }
function hostCryptoPublicIdentifier(hostApi, input, refs) { return hostData(hostApi, () => hostApi.call('crypto.public-identifier', input, refs)); }
function hostHttpRequest(hostApi, input, refs) { return hostData(hostApi, () => hostApi.call('http.request', { url: input.url, method: input.method, headers: input.headers, body: input.body }, refs)); }
function resolveCredential(value) { const refs = record(record(value, 'input.credential').secretRefs, 'input.credential.secretRefs'); return { accessKey: requiredSecretRef(refs.accessKey), secretKey: requiredSecretRef(refs.secretKey) }; }
function normalizeRequestInputs(input) { return Array.isArray(input.requests) && input.requests.length > 0 ? input.requests.map((item, index) => record(item, `input.request.requests.${index}`)) : [input]; }
function assertVendorSuccess(response, body, code, message) { const vendorCode = body.code ?? body.error ?? body.Response?.Error?.Code; if (statusCode(response) < 200 || statusCode(response) >= 300 || (typeof vendorCode === 'number' && vendorCode !== 200) || (typeof vendorCode === 'string' && vendorCode)) throw contractError(code, `${message}${safeVendorIdentifier(vendorCode) ? `：${safeVendorIdentifier(vendorCode)}` : ''}`); }
function responseBody(response) { if (!response || typeof response !== 'object') return {}; if (response.body && typeof response.body === 'object' && !Array.isArray(response.body)) return response.body; if (typeof response.body === 'string') { try { return JSON.parse(response.body); } catch { return {}; } } return {}; }
function statusCode(response) { return typeof response?.statusCode === 'number' ? response.statusCode : 0; }
function successResult(output, externalReceipt) { return { success: true, status: 'SUCCESS', output, ...(externalReceipt ? { externalReceipt } : {}), warnings: [] }; }
function failureResult(error) { const item = error && typeof error === 'object' ? error : {}; const unknown = item.mayBeUnknown === true; return { success: false, status: unknown ? 'UNKNOWN' : 'FAILED', output: {}, warnings: [], error: { code: typeof item.code === 'string' ? item.code : 'QINIU_PLUGIN_FAILED', message: safeErrorMessage(item.safeMessage), retryable: item.retryable === true, mayBeUnknown: unknown, secretRedacted: true } }; }
function requiredDescriptorEnv(name) { const value = process.env[name]?.trim(); if (!value || !/^[A-Za-z0-9._:-]{1,256}$/.test(value)) throw contractError('QINIU_DESCRIPTOR_MISSING', `${name} 缺失或格式无效`); return value; }
function requiredDigestEnv(name) { const value = process.env[name]?.trim(); if (!value || !HASH_PATTERN.test(value)) throw contractError('QINIU_DESCRIPTOR_MISSING', `${name} 缺失或格式无效`); return value; }
function record(value, path) { if (!value || typeof value !== 'object' || Array.isArray(value)) throw contractError('QINIU_INPUT_INVALID', `${path} 必须是对象`); return value; }
function requiredService(value) { if (typeof value !== 'string' || !Object.hasOwn(ENDPOINTS, value)) throw contractError('QINIU_INPUT_INVALID', '七牛服务不在固定集合'); return value; }
function requiredPath(value) { if (typeof value !== 'string' || !value.startsWith('/') || value.length > 2048 || value.includes('..') || /[\s#?]/.test(value)) throw contractError('QINIU_INPUT_INVALID', '七牛请求路径无效'); return value; }
function assertQiniuRoute(service, path, auth, method, internal) {
  let decoded;
  try { decoded = decodeURIComponent(path); } catch { throw contractError('QINIU_INPUT_INVALID', '七牛请求路径编码无效'); }
  const domainPath = /^(?:\/domain\/)(?:\*\.)?[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+(\/sslize)?$/i.test(decoded);
  const isDomainStatus = domainPath && !decoded.endsWith('/sslize');
  const isDomainSslize = domainPath && decoded.endsWith('/sslize');
  if (service === 'fusion' && auth === 'qbox' && decoded === '/sslcert' && (method === 'GET' || (internal && method === 'POST'))) return;
  if (service === 'api' && auth === 'qiniu' && method === 'GET' && (decoded === '/domain' || isDomainStatus)) return;
  if (service === 'api' && auth === 'qiniu' && internal && method === 'PUT' && isDomainSslize) return;
  if (service === 'api' && auth === 'qbox' && internal && method === 'GET' && decoded === '/sslcert') return;
  throw contractError('QINIU_INPUT_INVALID', '七牛请求未匹配插件声明的官方端点和动作');
}
function requiredIdentifier(value, path) { if (typeof value !== 'string' || !/^[A-Za-z0-9._:/-]{1,512}$/.test(value)) throw contractError('QINIU_INPUT_INVALID', `${path} 缺少固定标识`); return value; }
function requiredGrantRef(value) { if (typeof value !== 'string' || !/^[A-Za-z0-9._:-]{1,256}$/.test(value)) throw contractError('QINIU_CONTRACT_DENIED', 'Grant 格式无效'); return value; }
function requiredIdempotencyKey(value) { if (typeof value !== 'string' || !value.trim() || value.length > 512) throw contractError('QINIU_CONTRACT_DENIED', '幂等键无效'); return value; }
function requiredSecretRef(value) { if (typeof value !== 'string' || !/^secret:\/\/[A-Za-z0-9._:/#-]{1,512}$/.test(value)) throw contractError('QINIU_INPUT_INVALID', 'SecretRef 格式无效'); return value; }
function requiredCredential(value, path) { if (typeof value !== 'string' || !value || value.length > 512) throw contractError('QINIU_CREDENTIAL_INVALID', `${path} 缺失`); return value; }
function requiredDomainName(value, path = 'target') { if (typeof value !== 'string' || !DOMAIN_PATTERN.test(value.trim())) throw contractError('QINIU_INPUT_INVALID', `${path} 域名无效`); return value.trim().toLowerCase(); }
function requiredMethod(value) { const method = String(value).toUpperCase(); if (!['GET', 'POST', 'PUT'].includes(method)) throw contractError('QINIU_INPUT_INVALID', '七牛 API 方法不允许'); return method; }
function requiredQiniuDate(value) { if (value === undefined) return new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z'); if (typeof value !== 'string' || (!/^\d{8}T\d{6}Z$/.test(value) && !Number.isFinite(Date.parse(value)))) throw contractError('QINIU_INPUT_INVALID', '七牛请求时间戳无效'); return /^\d{8}T\d{6}Z$/.test(value) ? value : new Date(value).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z'); }
function requiredCertificateName(value) { if (typeof value !== 'string' || !/^[A-Za-z0-9._-]{1,128}$/.test(value)) throw contractError('QINIU_INPUT_INVALID', '证书名称无效'); return value; }
function requiredCertificateId(value) { if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(value)) throw contractError('QINIU_WRITE_FAILED', '七牛上传响应缺少证书 ID'); return value; }
function versionedCertificateName(base, key) { return `${base.slice(0, 114)}-${createHash('sha256').update(String(key)).digest('hex').slice(0, 12)}`; }
function requiredPem(value, name, marker) { if (typeof value !== 'string' || !(value.includes(`-----BEGIN ${marker}`) || marker === 'PRIVATE KEY' && value.includes('-----BEGIN RSA PRIVATE KEY'))) throw contractError('QINIU_ARTIFACT_INVALID', `证书 Artifact 的 ${name} 缺失或格式无效`); return value.trim(); }
function firstString(...values) { return values.find((value) => typeof value === 'string' && value.trim())?.trim() ?? ''; }
function firstArray(...values) { return values.find((value) => Array.isArray(value) && value.length > 0) ?? values.find((value) => Array.isArray(value)) ?? []; }
function objectValue(value) { return value && typeof value === 'object' && !Array.isArray(value) ? value : {}; }
function looksLikeDomain(value) { return typeof value === 'string' && DOMAIN_PATTERN.test(value.trim()); }
function compactMetadata(value) { if (!value || typeof value !== 'object' || Array.isArray(value)) return {}; return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined && item !== null && item !== '')); }
function safeVendorIdentifier(value) { return typeof value === 'string' && /^[A-Za-z0-9._:-]{1,128}$/.test(value.trim()) ? value.trim() : ''; }
function safeErrorMessage(value) { return (typeof value === 'string' && value.trim() ? value.trim() : '七牛插件执行失败').slice(0, 512); }
function stableJson(value) { if (value === null || typeof value !== 'object') return JSON.stringify(value); if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`; return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableJson(value[key])}`).join(',')}}`; }
function sha256Hex(value) { return createHash('sha256').update(value).digest('hex'); }
function schemaHash(schema) { return `sha256:${sha256Hex(stableJson(schema))}`; }
function contractError(code, safeMessage) { const error = new Error(safeMessage); error.code = code; error.safeMessage = safeMessage; error.retryable = false; error.mayBeUnknown = false; return error; }
function hostError(message) { const error = contractError('QINIU_HOST_CALL_FAILED', message); error.retryable = true; return error; }
function unknownWriteError(message) { const error = contractError('QINIU_WRITE_UNKNOWN', message); error.mayBeUnknown = true; return error; }
