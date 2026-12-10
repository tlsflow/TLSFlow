import { createHash } from 'node:crypto';
import { AppError } from '../../../common/errors/app-error.js';
import { isSemVerRange, normalizeMinimumGcacVersion } from '../../../common/version.js';
import { CREDENTIAL_ACQUIRE_INPUT_SCHEMA_ID, CREDENTIAL_OUTPUT_SCHEMA_ID } from '../capabilities/plugin-capability.registry.js';
import type {
  CredentialAcquireContract,
  UnifiedPluginCapabilityDescriptor,
  UnifiedPluginAgentScript,
  UnifiedPluginCapabilityCompatibility,
  UnifiedPluginLogoResources,
  UnifiedPluginManifestV1,
  UnifiedPluginRuntime,
  UnifiedPluginScope,
  UnifiedPluginSource,
  UnifiedPluginSupport,
  UnifiedPluginTrust,
} from '../dto/unified-plugins.dto.js';
import { ProductCategories, type ProductCategory } from '../../../shared/enums/core.enums.js';

export const unifiedPluginSources = ['BUILTIN', 'USER'] as const satisfies readonly UnifiedPluginSource[];
export const unifiedPluginScopes = ['MANAGED', 'STANDALONE', 'BOTH'] as const satisfies readonly UnifiedPluginScope[];
export const unifiedPluginTrustLevels = ['OFFICIAL_SIGNED', 'USER_SIGNED', 'UNSIGNED'] as const satisfies readonly UnifiedPluginTrust[];
export const unifiedPluginSupportLevels = ['OFFICIAL', 'COMMUNITY', 'SELF_MANAGED'] as const satisfies readonly UnifiedPluginSupport[];

export const unifiedPluginRuntimes = ['AGENT_PLAN', 'WORKFLOW_DSL'] as const satisfies readonly UnifiedPluginRuntime[];
/** Manifest 版本必须是完整的 SemVer 2.0.0，不接受 v 前缀或隐式版本。 */
export const semanticVersionPattern = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;
const executableCodeExtensions = ['.js', '.mjs', '.cjs'];
const forbiddenExecutableExtensions = ['.ts', '.tsx', '.vue', '.ps1', '.sh', '.bat', '.cmd', '.exe', '.dll', '.so', '.dylib'];
const maximumResourceCount = 500;
const maximumResourceBytes = 20 * 1024 * 1024;
const maximumAgentScriptBytes = 256 * 1024;
const manifestKeys = new Set([
  'apiVersion', 'kind', 'pluginId', 'version', 'displayNameKey', 'descriptionKey', 'productCategory', 'logoUrl', 'logoSquareUrl', 'defaultLocale', 'publisher', 'runtime',
  'source', 'scope', 'trust', 'support', 'minGcacVersion', 'capabilities',
  'credentialAcquire', 'permissions', 'compatibility', 'resources',
]);

export function validateUnifiedPluginManifest(input: unknown): UnifiedPluginManifestV1 {
  const manifest = requireRecord(input, 'manifest');
  assertKnownKeys(manifest, manifestKeys, 'manifest');
  if (manifest.apiVersion !== 'gcac.plugin-manifest/v1') fail('apiVersion', '仅支持 gcac.plugin-manifest/v1');
  if (manifest.kind !== 'GcacPlugin') fail('kind', '仅支持 GcacPlugin');
  const version = requireSemanticVersion(manifest.version, 'version');
  const runtime = requireEnum(manifest.runtime, unifiedPluginRuntimes, 'runtime');
  const source = requireEnum(manifest.source, unifiedPluginSources, 'source');
  const scope = requireEnum(manifest.scope, unifiedPluginScopes, 'scope');
  const trust = requireEnum(manifest.trust, unifiedPluginTrustLevels, 'trust');
  const support = requireEnum(manifest.support, unifiedPluginSupportLevels, 'support');
  const productCategory = manifest.productCategory === undefined ? undefined : requireEnum(manifest.productCategory, ProductCategories, 'productCategory');
  const minGcacVersion = manifest.minGcacVersion === undefined
    ? undefined
    : normalizeMinimumGcacVersion(manifest.minGcacVersion);
  const capabilities = requireArray(manifest.capabilities, 'capabilities').map(validateCapability);
  if (capabilities.length === 0) fail('capabilities', '至少声明一项能力');
  const resources = requireRecord(manifest.resources, 'resources');
  validateResourceMaps(resources);
  if (runtime === 'AGENT_PLAN' && Object.keys(readStringMap(resources.agentPlans)).length === 0) {
    fail('resources.agentPlans', 'AGENT_PLAN 插件必须声明 Agent Plan 模板');
  }
  if (runtime === 'WORKFLOW_DSL' && Object.keys(readStringMap(resources.workflows)).length === 0) {
    fail('resources.workflows', 'WORKFLOW_DSL 插件必须声明 Workflow DSL');
  }
  const permissions = requireStringArray(manifest.permissions ?? [], 'permissions');
  const credentialAcquire = validateCredentialAcquire(manifest.credentialAcquire, capabilities);
  return {
    apiVersion: 'gcac.plugin-manifest/v1',
    kind: 'GcacPlugin',
    pluginId: requireString(manifest.pluginId, 'pluginId'),
    version,
    displayNameKey: requireString(manifest.displayNameKey, 'displayNameKey'),
    descriptionKey: optionalString(manifest.descriptionKey, 'descriptionKey'),
    ...(productCategory ? { productCategory: productCategory as ProductCategory } : {}),
    logoUrl: optionalLogoUrl(manifest.logoUrl, 'logoUrl'),
    logoSquareUrl: optionalLogoUrl(manifest.logoSquareUrl, 'logoSquareUrl'),
    defaultLocale: optionalString(manifest.defaultLocale, 'defaultLocale'),
    publisher: requireString(manifest.publisher, 'publisher'),
    runtime,
    source,
    scope,
    trust,
    support,
    minGcacVersion,
    capabilities,
    ...(credentialAcquire ? { credentialAcquire } : {}),
    permissions,
    compatibility: readCompatibility(manifest.compatibility),
    resources: {
      ...(resources.logos === undefined ? {} : { logos: validateLogoResources(resources.logos) }),
      ...(resources.runtimeEntrypoint === undefined
        ? {}
        : { runtimeEntrypoint: readResourcePath(resources.runtimeEntrypoint, 'resources.runtimeEntrypoint') }),
      agentPlans: readStringMap(resources.agentPlans),
      workflows: readStringMap(resources.workflows),
      ...(resources.inputContracts === undefined
        ? {}
        : { inputContracts: readStringMap(resources.inputContracts) }),
      ...(resources.agentScripts === undefined
        ? {}
        : { agentScripts: validateAgentScripts(resources.agentScripts, source, trust) }),
      actionContracts: readStringMap(resources.actionContracts),
      credentialContracts: readStringMap(resources.credentialContracts),
      forms: readStringMap(resources.forms),
      presentations: readStringMap(resources.presentations),
      locales: readStringMap(resources.locales),
      discoveryMappings: readStringMap(resources.discoveryMappings),
      agentDiscoveryMappings: readStringMap(resources.agentDiscoveryMappings),
      ...(resources.onboarding === undefined ? {} : { onboarding: validateOnboardingResources(resources.onboarding) }),
    },
  };
}

export function isSemanticVersion(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const match = semanticVersionPattern.exec(value);
  if (!match) return false;
  const prerelease = match[4]?.split('.') ?? [];
  return !prerelease.some((part) => /^0[0-9]+$/.test(part));
}

function validateCredentialAcquire(input: unknown, capabilities: UnifiedPluginCapabilityDescriptor[]): CredentialAcquireContract | undefined {
  const declared = capabilities.some((item) => item.key === 'credential.acquire');
  if (!declared && input !== undefined) fail('credentialAcquire', '未声明 credential.acquire 时不能提供获取合同');
  if (!declared) return undefined;
  const value = requireRecord(input, 'credentialAcquire');
  assertKnownKeys(value, new Set(['inputContractVersion', 'loginUrl', 'allowedOrigins', 'output']), 'credentialAcquire');
  const inputContractVersion = requireString(value.inputContractVersion, 'credentialAcquire.inputContractVersion');
  if (inputContractVersion !== CREDENTIAL_ACQUIRE_INPUT_SCHEMA_ID) {
    fail('credentialAcquire.inputContractVersion', `必须是 ${CREDENTIAL_ACQUIRE_INPUT_SCHEMA_ID}`);
  }
  const loginUrl = requireString(value.loginUrl, 'credentialAcquire.loginUrl');
  if (!/^https?:\/\//i.test(loginUrl)) fail('credentialAcquire.loginUrl', '必须是 HTTP(S) URL');
  const allowedOrigins = requireStringArray(value.allowedOrigins, 'credentialAcquire.allowedOrigins');
  if (allowedOrigins.length === 0 || allowedOrigins.some((origin) => !/^https?:\/\//i.test(origin))) {
    fail('credentialAcquire.allowedOrigins', '必须是非空 HTTP(S) Origin 数组');
  }
  const output = requireRecord(value.output, 'credentialAcquire.output');
  assertKnownKeys(output, new Set(['version', 'parameters']), 'credentialAcquire.output');
  const outputVersion = requireString(output.version, 'credentialAcquire.output.version');
  if (outputVersion !== CREDENTIAL_OUTPUT_SCHEMA_ID) {
    fail('credentialAcquire.output.version', `必须是 ${CREDENTIAL_OUTPUT_SCHEMA_ID}`);
  }
  const parameters = requireRecord(output.parameters, 'credentialAcquire.output.parameters');
  const normalizedParameters: CredentialAcquireContract['output']['parameters'] = {};
  for (const [name, raw] of Object.entries(parameters)) {
    if (!/^[A-Za-z][A-Za-z0-9_.-]{0,127}$/.test(name)) fail(`credentialAcquire.output.parameters.${name}`, '参数名不合法');
    const parameter = requireRecord(raw, `credentialAcquire.output.parameters.${name}`);
    assertKnownKeys(parameter, new Set(['secretType', 'required', 'delivery']), `credentialAcquire.output.parameters.${name}`);
    const secretType = requireEnum(parameter.secretType, ['password', 'api_token', 'session_id', 'ssh_key', 'private_key', 'certificate_private_key'] as const, `${name}.secretType`);
    if (typeof parameter.required !== 'boolean') fail(`${name}.required`, '必须是布尔值');
    const delivery = requireRecord(parameter.delivery, `${name}.delivery`);
    assertKnownKeys(delivery, new Set(['location', 'name']), `${name}.delivery`);
    const location = requireEnum(delivery.location, ['header', 'query', 'cookie', 'local_storage', 'session_storage'] as const, `${name}.delivery.location`);
    normalizedParameters[name] = {
      secretType,
      required: parameter.required,
      delivery: { location, name: requireString(delivery.name, `${name}.delivery.name`) },
    };
  }
  if (Object.keys(normalizedParameters).length === 0) fail('credentialAcquire.output.parameters', '至少声明一个输出参数');
  return {
    inputContractVersion,
    loginUrl,
    allowedOrigins,
    output: { version: outputVersion, parameters: normalizedParameters },
  };
}

function optionalLogoUrl(input: unknown, path: 'logoUrl' | 'logoSquareUrl'): string | undefined {
  const value = optionalString(input, path);
  if (value === undefined) return undefined;
  if (/^https?:\/\//i.test(value)) return value;
  if (/^[a-z][a-z\d+.-]*:/i.test(value)) fail(path, '只支持 HTTP(S) URL 或本地 Web 路径');
  const normalized = value.replace(/\\/g, '/');
  if (normalized.split('/').includes('..')) fail(path, '本地路径不能包含 ..');
  return value;
}

export function assertUnifiedPluginResources(manifest: UnifiedPluginManifestV1, resources: Record<string, string>): void {
  const entries = Object.entries(resources);
  if (entries.length > maximumResourceCount) fail('resources', '资源文件数量超限', { maximumResourceCount });
  const totalBytes = entries.reduce((total, [, content]) => total + Buffer.byteLength(content, 'utf8'), 0);
  if (totalBytes > maximumResourceBytes) fail('resources', '资源总大小超限', { maximumResourceBytes });
  const declared = collectDeclaredResourcePaths(manifest);
  const runtimeEntrypoint = manifest.resources.runtimeEntrypoint;
  const missing = declared.filter((path) => !(path in resources));
  if (missing.length > 0) fail('resources', '插件资源缺失', { missing });
  if (manifest.resources.logos) {
    validateLogoResourceContent(manifest.resources.logos.horizontal, resources[manifest.resources.logos.horizontal], 'horizontal');
    validateLogoResourceContent(manifest.resources.logos.square, resources[manifest.resources.logos.square], 'square');
  }
  validateAgentScriptContents(manifest, resources);
  for (const path of Object.keys(resources)) {
    const normalized = path.replaceAll('\\', '/');
    if (normalized.startsWith('/') || normalized.includes('../')) fail(`resources.${path}`, '资源路径不安全');
    assertResourceExtensionAllowed(manifest.runtime, normalized, path, runtimeEntrypoint, manifest.resources.agentScripts);
  }
}

function assertKnownKeys(record: Record<string, unknown>, allowed: Set<string>, path: string): void {
  const unknown = Object.keys(record).filter((key) => !allowed.has(key));
  if (unknown.length > 0) fail(path, '包含未知字段', { unknown });
}

function validateCapability(input: unknown, index: number): UnifiedPluginCapabilityDescriptor {
  const item = requireRecord(input, `capabilities.${index}`);
  assertKnownKeys(item, new Set(['key', 'contractVersion', 'actionContractId', 'riskLevel', 'executionLocations', 'compatibility']), `capabilities.${index}`);
  const locations = requireStringArray(item.executionLocations, `capabilities.${index}.executionLocations`);
  const allowed = ['AGENT', 'CONTROL_PLANE', 'GATEWAY'] as const;
  if (locations.some((location) => !allowed.includes(location as typeof allowed[number]))) {
    fail(`capabilities.${index}.executionLocations`, '执行位置不支持');
  }
  const riskLevel = requireEnum(item.riskLevel, ['LOW', 'MEDIUM', 'HIGH'] as const, `capabilities.${index}.riskLevel`);
  return {
    key: requireString(item.key, `capabilities.${index}.key`),
    contractVersion: requireString(item.contractVersion, `capabilities.${index}.contractVersion`),
    actionContractId: requireString(item.actionContractId, `capabilities.${index}.actionContractId`),
    riskLevel,
    executionLocations: locations as UnifiedPluginCapabilityDescriptor['executionLocations'],
    ...(item.compatibility === undefined ? {} : { compatibility: readCapabilityCompatibility(item.compatibility, locations, index) }),
  };
}

function readCapabilityCompatibility(input: unknown, locations: string[], index: number): UnifiedPluginCapabilityCompatibility {
  const path = `capabilities.${index}.compatibility`;
  const record = requireRecord(input, path);
  assertKnownKeys(record, new Set(['host', 'targets', 'execution', 'testedVersions']), path);
  let host: UnifiedPluginCapabilityCompatibility['host'];
  if (record.host !== undefined) {
    const value = requireRecord(record.host, `${path}.host`);
    assertKnownKeys(value, new Set(['minVersion', 'requiredFeatures']), `${path}.host`);
    host = {
      ...(value.minVersion === undefined ? {} : { minVersion: requireSemanticVersion(value.minVersion, `${path}.host.minVersion`) }),
      ...(value.requiredFeatures === undefined ? {} : { requiredFeatures: requireStringArray(value.requiredFeatures, `${path}.host.requiredFeatures`) }),
    };
    if (host.requiredFeatures && host.requiredFeatures.length === 0) fail(`${path}.host.requiredFeatures`, '必须至少声明一个特性');
  }
  const targets = record.targets === undefined ? undefined : requireArray(record.targets, `${path}.targets`).map((raw, targetIndex) => {
    const target = requireRecord(raw, `${path}.targets.${targetIndex}`);
    assertKnownKeys(target, new Set(['productFamily', 'versionRange']), `${path}.targets.${targetIndex}`);
    const versionRange = requireString(target.versionRange, `${path}.targets.${targetIndex}.versionRange`);
    if (!isSemVerRange(versionRange)) fail(`${path}.targets.${targetIndex}.versionRange`, '必须是合法 SemVer 版本范围');
    return {
      productFamily: requireString(target.productFamily, `${path}.targets.${targetIndex}.productFamily`),
      versionRange,
    };
  });
  const execution = record.execution === undefined ? undefined : requireArray(record.execution, `${path}.execution`).map((raw, executionIndex) => {
    const value = requireRecord(raw, `${path}.execution.${executionIndex}`);
    assertKnownKeys(value, new Set(['location', 'minRuntimeVersion']), `${path}.execution.${executionIndex}`);
    const location = requireEnum(value.location, ['AGENT', 'CONTROL_PLANE', 'GATEWAY'] as const, `${path}.execution.${executionIndex}.location`);
    if (!locations.includes(location)) fail(`${path}.execution.${executionIndex}.location`, '能力兼容执行位置必须包含在 executionLocations 中');
    return {
      location,
      ...(value.minRuntimeVersion === undefined ? {} : { minRuntimeVersion: requireSemanticVersion(value.minRuntimeVersion, `${path}.execution.${executionIndex}.minRuntimeVersion`) }),
    };
  });
  const testedVersions = record.testedVersions === undefined ? undefined : readStringArrayMap(record.testedVersions, `${path}.testedVersions`);
  return {
    ...(host ? { host } : {}),
    ...(targets ? { targets } : {}),
    ...(execution ? { execution } : {}),
    ...(testedVersions ? { testedVersions } : {}),
  };
}

function validateResourceMaps(resources: Record<string, unknown>): void {
  const resourceKeys = ['logos', 'runtimeEntrypoint', 'agentPlans', 'workflows', 'inputContracts', 'agentScripts', 'actionContracts', 'credentialContracts', 'forms', 'presentations', 'locales', 'discoveryMappings', 'agentDiscoveryMappings', 'onboarding'];
  assertKnownKeys(resources, new Set(resourceKeys), 'resources');
  if (resources.runtimeEntrypoint !== undefined) {
    const runtimeEntrypoint = readResourcePath(resources.runtimeEntrypoint, 'resources.runtimeEntrypoint');
    if (runtimeEntrypoint !== 'runtime/index.js') fail('resources.runtimeEntrypoint', 'Runner 入口必须固定为 runtime/index.js');
  }
  for (const key of resourceKeys) {
    if (key === 'runtimeEntrypoint' || key === 'logos' || key === 'onboarding' || key === 'agentScripts') continue;
    readStringMap(resources[key], `resources.${key}`);
  }
  if (resources.logos !== undefined) validateLogoResources(resources.logos);
  if (resources.onboarding !== undefined) {
    validateOnboardingResources(resources.onboarding);
  }
}

function validateAgentScripts(input: unknown, source: UnifiedPluginSource, trust: UnifiedPluginTrust): Record<string, UnifiedPluginAgentScript> {
  if (trust !== 'OFFICIAL_SIGNED' || source !== 'BUILTIN') {
    fail('resources.agentScripts', '脚本资源只允许来自已验证的官方签名内置插件包');
  }
  const scripts = requireRecord(input, 'resources.agentScripts');
  const result: Record<string, UnifiedPluginAgentScript> = {};
  for (const [ref, raw] of Object.entries(scripts)) {
    if (!/^[A-Za-z][A-Za-z0-9_.:-]{0,127}$/.test(ref)) fail(`resources.agentScripts.${ref}`, '脚本引用格式不合法');
    const script = requireRecord(raw, `resources.agentScripts.${ref}`);
    assertKnownKeys(script, new Set(['path', 'platform', 'interpreter', 'minInterpreterVersion', 'sha256', 'maxTimeoutSeconds', 'writeEffect', 'compensateRef']), `resources.agentScripts.${ref}`);
    const platform = requireEnum(script.platform, ['windows', 'linux'] as const, `resources.agentScripts.${ref}.platform`);
    const interpreter = requireEnum(script.interpreter, ['powershell', 'sh', 'bash'] as const, `resources.agentScripts.${ref}.interpreter`);
    if (platform === 'windows' && interpreter !== 'powershell') fail(`resources.agentScripts.${ref}.interpreter`, 'Windows 脚本必须使用 powershell');
    if (platform === 'linux' && interpreter === 'powershell') fail(`resources.agentScripts.${ref}.interpreter`, 'Linux 脚本不得使用 powershell');
    const path = readResourcePath(script.path, `resources.agentScripts.${ref}.path`);
    const lowerPath = path.toLowerCase();
    if (platform === 'windows' && !lowerPath.endsWith('.ps1')) fail(`resources.agentScripts.${ref}.path`, 'PowerShell 脚本必须使用 .ps1 扩展名');
    if (platform === 'linux' && !lowerPath.endsWith('.sh')) fail(`resources.agentScripts.${ref}.path`, 'Linux 脚本必须使用 .sh 扩展名');
    if (!path.startsWith('agent-scripts/')) fail(`resources.agentScripts.${ref}.path`, '脚本必须位于 agent-scripts/ 目录');
    const minInterpreterVersion = requireString(script.minInterpreterVersion, `resources.agentScripts.${ref}.minInterpreterVersion`);
    if (!/^\d+(?:\.\d+){0,2}$/.test(minInterpreterVersion)) fail(`resources.agentScripts.${ref}.minInterpreterVersion`, '解释器最低版本格式不合法');
    const sha256 = requireString(script.sha256, `resources.agentScripts.${ref}.sha256`);
    if (!/^[a-f0-9]{64}$/.test(sha256)) fail(`resources.agentScripts.${ref}.sha256`, '必须是 SHA-256 十六进制摘要');
    if (!Number.isInteger(script.maxTimeoutSeconds) || (script.maxTimeoutSeconds as number) < 1 || (script.maxTimeoutSeconds as number) > 3600) {
      fail(`resources.agentScripts.${ref}.maxTimeoutSeconds`, '必须是 1 到 3600 的整数');
    }
    if (typeof script.writeEffect !== 'boolean') fail(`resources.agentScripts.${ref}.writeEffect`, '必须是布尔值');
    const compensateRef = script.compensateRef === undefined ? undefined : requireString(script.compensateRef, `resources.agentScripts.${ref}.compensateRef`);
    result[ref] = { path, platform, interpreter, minInterpreterVersion, sha256, maxTimeoutSeconds: script.maxTimeoutSeconds as number, writeEffect: script.writeEffect as boolean, ...(compensateRef ? { compensateRef } : {}) };
  }
  return result;
}

function validateAgentScriptContents(manifest: UnifiedPluginManifestV1, resources: Record<string, string>): void {
  for (const [ref, script] of Object.entries(manifest.resources.agentScripts ?? {})) {
    const content = resources[script.path];
    if (content === undefined) fail(`resources.agentScripts.${ref}.path`, '脚本资源不存在', { path: script.path });
    const bytes = Buffer.byteLength(content, 'utf8');
    if (bytes === 0 || bytes > maximumAgentScriptBytes) fail(`resources.agentScripts.${ref}.path`, '脚本大小必须不超过 256 KiB', { bytes, maximumAgentScriptBytes });
    if (script.interpreter === 'powershell' && !content.startsWith('\uFEFF')) fail(`resources.agentScripts.${ref}.path`, 'PowerShell 2.0 脚本必须使用 UTF-8 BOM');
    const actual = createSha256(content);
    if (actual !== script.sha256) fail(`resources.agentScripts.${ref}.sha256`, '脚本摘要校验失败', { expected: script.sha256, actual });
  }
}

function validateLogoResources(input: unknown): UnifiedPluginLogoResources {
  const logos = requireRecord(input, 'resources.logos');
  assertKnownKeys(logos, new Set(['horizontal', 'square']), 'resources.logos');
  return {
    horizontal: validateLogoResourcePath(logos.horizontal, 'resources.logos.horizontal'),
    square: validateLogoResourcePath(logos.square, 'resources.logos.square'),
  };
}

function validateLogoResourcePath(input: unknown, path: string): string {
  const resourcePath = readResourcePath(input, path);
  if (!resourcePath.startsWith('logos/')) fail(path, 'Logo 资源必须位于插件包 logos/ 目录');
  if (!resourcePath.toLowerCase().endsWith('.svg')) fail(path, 'Logo 资源必须使用 SVG 文件');
  return resourcePath;
}

/** 校验 Logo 资源的尺寸合同和 SVG 安全边界。 */
export function validateLogoResourceContent(path: string, content: string | undefined, variant: 'horizontal' | 'square'): void {
  if (content === undefined) fail(`resources.logos.${variant}`, 'Logo 资源不存在', { path });
  if (!/^\s*<svg\b/i.test(content)) fail(`resources.logos.${variant}`, 'Logo 资源必须是 SVG 文档', { path });
  const expectedViewBox = variant === 'horizontal' ? '0 0 72 48' : '0 0 72 72';
  const viewBox = content.match(/\bviewBox\s*=\s*["']([^"']+)["']/i)?.[1]?.trim();
  if (viewBox !== expectedViewBox) fail(`resources.logos.${variant}`, `Logo viewBox 必须为 ${expectedViewBox}`, { path, viewBox });
  if (/<(?:script|image|foreignObject|animate|animateTransform|set)\b/i.test(content)
    || /(?:xlink:href|href)\s*=\s*["'](?:https?:|data:|\/)/i.test(content)
    || /@import|url\s*\(\s*(?!#)/i.test(content)
    || /<!DOCTYPE/i.test(content)) {
    fail(`resources.logos.${variant}`, 'Logo SVG 包含不允许的外部资源或可执行内容', { path });
  }
}

function validateOnboardingResources(input: unknown): NonNullable<UnifiedPluginManifestV1['resources']['onboarding']> {
  const onboarding = requireRecord(input, 'resources.onboarding');
  assertKnownKeys(onboarding, new Set(['applicationAsset', 'applicationAssets', 'cloudAccount']), 'resources.onboarding');
  const result: NonNullable<UnifiedPluginManifestV1['resources']['onboarding']> = {};
  const paths = new Set<string>();
  if (onboarding.applicationAsset !== undefined) {
    result.applicationAsset = validateOnboardingResourcePath(onboarding.applicationAsset, 'resources.onboarding.applicationAsset');
    paths.add(result.applicationAsset);
  }
  if (onboarding.applicationAssets !== undefined) {
    const resources = readStringMap(onboarding.applicationAssets, 'resources.onboarding.applicationAssets');
    if (Object.keys(resources).length === 0) fail('resources.onboarding.applicationAssets', '至少声明一个接入配方资源');
    result.applicationAssets = Object.fromEntries(Object.entries(resources).map(([key, path]) => {
      const normalized = validateOnboardingResourcePath(path, `resources.onboarding.applicationAssets.${key}`);
      if (paths.has(normalized)) fail(`resources.onboarding.applicationAssets.${key}`, '接入配方资源路径不能重复');
      paths.add(normalized);
      return [key, normalized];
    }));
  }
  if (onboarding.cloudAccount !== undefined) {
    const normalized = validateOnboardingResourcePath(onboarding.cloudAccount, 'resources.onboarding.cloudAccount');
    if (paths.has(normalized)) fail('resources.onboarding.cloudAccount', '接入配方资源路径不能重复');
    result.cloudAccount = normalized;
    paths.add(normalized);
  }
  if (paths.size === 0) fail('resources.onboarding', '必须声明至少一个接入配方资源');
  return result;
}

function validateOnboardingResourcePath(input: unknown, path: string): string {
  const resourcePath = readResourcePath(input, path);
  if (resourcePath.includes('://')) fail(path, '接入配方资源不能使用 URL');
  if (!resourcePath.toLowerCase().endsWith('.json')) fail(path, '接入配方必须是 JSON 资源');
  return resourcePath;
}

function readCompatibility(input: unknown): UnifiedPluginManifestV1['compatibility'] {
  if (input === undefined) return undefined;
  const record = requireRecord(input, 'compatibility');
  assertKnownKeys(record, new Set(['productFamilies', 'frameworkTypes', 'targetTypes', 'managementMethods', 'executionLocations', 'artifactContracts', 'serviceEndpoints']), 'compatibility');
  return {
    productFamilies: record.productFamilies === undefined ? undefined : requireStringArray(record.productFamilies, 'compatibility.productFamilies'),
    frameworkTypes: record.frameworkTypes === undefined ? undefined : requireStringArray(record.frameworkTypes, 'compatibility.frameworkTypes'),
    targetTypes: record.targetTypes === undefined ? undefined : requireStringArray(record.targetTypes, 'compatibility.targetTypes'),
    managementMethods: record.managementMethods === undefined ? undefined : requireArray(record.managementMethods, 'compatibility.managementMethods').map((item, index) => requireEnum(item, ['AGENT', 'PLUGIN', 'MANUAL'] as const, `compatibility.managementMethods.${index}`)),
    executionLocations: record.executionLocations === undefined ? undefined : requireArray(record.executionLocations, 'compatibility.executionLocations').map((item, index) => requireEnum(item, ['AGENT', 'CONTROL_PLANE', 'GATEWAY'] as const, `compatibility.executionLocations.${index}`)),
    artifactContracts: record.artifactContracts === undefined ? undefined : requireStringArray(record.artifactContracts, 'compatibility.artifactContracts'),
    serviceEndpoints: record.serviceEndpoints === undefined ? undefined : requireStringArray(record.serviceEndpoints, 'compatibility.serviceEndpoints'),
  };
}

function readStringArrayMap(input: unknown, path: string): Record<string, string[]> {
  const record = requireRecord(input, path);
  const result: Record<string, string[]> = {};
  for (const [key, value] of Object.entries(record)) result[key] = requireStringArray(value, `${path}.${key}`);
  return result;
}

function readStringMap(input: unknown, path = 'resources'): Record<string, string> {
  if (input === undefined) return {};
  const record = requireRecord(input, path);
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(record)) result[key] = requireString(value, `${path}.${key}`);
  return result;
}

function readResourcePath(input: unknown, path: string): string {
  const value = requireString(input, path).replaceAll('\\', '/');
  if (value.startsWith('/') || value.includes('../') || value.includes('\0')) fail(path, '资源路径不安全');
  return value;
}

function createSha256(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex');
}

function collectDeclaredResourcePaths(manifest: UnifiedPluginManifestV1): string[] {
  const paths: string[] = [];
  const collect = (value: unknown): void => {
    if (typeof value === 'string') {
      paths.push(value);
      return;
    }
    if (value && typeof value === 'object') Object.values(value).forEach(collect);
  };
  for (const [key, value] of Object.entries(manifest.resources)) {
    if (key === 'agentScripts' && value && typeof value === 'object') {
      for (const script of Object.values(value)) {
        if (script && typeof script === 'object' && typeof (script as { path?: unknown }).path === 'string') {
          paths.push((script as { path: string }).path);
        }
      }
      continue;
    }
    collect(value);
  }
  return [...new Set(paths)];
}

function assertResourceExtensionAllowed(_runtime: UnifiedPluginRuntime, normalizedPath: string, originalPath: string, runtimeEntrypoint?: string, agentScripts?: Record<string, UnifiedPluginAgentScript>): void {
  const lower = normalizedPath.toLowerCase();
  if (runtimeEntrypoint !== undefined && normalizedPath === runtimeEntrypoint && lower === 'runtime/index.js') return;
  if (Object.values(agentScripts ?? {}).some((script) => script.path === normalizedPath)) return;
  if ([...executableCodeExtensions, ...forbiddenExecutableExtensions].some((extension) => lower.endsWith(extension))) {
    fail(`resources.${originalPath}`, '普通插件不得携带可执行代码');
  }
}

function requireRecord(input: unknown, path: string): Record<string, unknown> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) fail(path, '必须是对象');
  return input as Record<string, unknown>;
}

function requireArray(input: unknown, path: string): unknown[] {
  if (!Array.isArray(input)) fail(path, '必须是数组');
  return input;
}

function requireString(input: unknown, path: string): string {
  if (typeof input !== 'string' || input.trim() === '') fail(path, '必须是非空字符串');
  return input;
}

function requireSemanticVersion(input: unknown, path: string): string {
  if (!isSemanticVersion(input)) fail(path, '必须是合法 SemVer');
  return input;
}

function optionalString(input: unknown, path: string): string | undefined {
  return input === undefined ? undefined : requireString(input, path);
}

function requireStringArray(input: unknown, path: string): string[] {
  return requireArray(input, path).map((item, index) => requireString(item, `${path}.${index}`));
}

function requireEnum<T extends string>(input: unknown, allowed: readonly T[], path: string): T {
  if (typeof input !== 'string' || !allowed.includes(input as T)) fail(path, `必须是 ${allowed.join('、')} 之一`);
  return input as T;
}

function fail(path: string, message: string, details: Record<string, unknown> = {}): never {
  throw new AppError('VALIDATION_FAILED', `统一插件 Manifest 无效：${message}`, { path, ...details });
}
