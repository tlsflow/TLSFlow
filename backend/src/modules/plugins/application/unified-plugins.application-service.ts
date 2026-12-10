import { createHash } from 'node:crypto';
import { AppError } from '../../../common/errors/app-error.js';
import { assertPluginGcacCompatibility, compareSemVer } from '../../../common/version.js';
import { newId } from '../../../shared/id.js';
import type {
  ImportUnifiedPluginVersionInput,
  UnifiedPluginCatalogItem,
  UnifiedPluginCapabilityDescriptor,
  UnifiedPluginLogoResources,
  UnifiedPluginManifestV1,
  UnifiedPluginSource,
  UnifiedPluginUpgradeDiff,
  UnifiedPluginValidationReport,
  UnifiedPluginVersionGroup,
  UnifiedPluginVersionManagementDetail,
  UnifiedPluginVersionSummary,
  UnifiedPluginWorkflowVersionSummary,
  UnifiedPluginVersionRecord,
} from '../dto/unified-plugins.dto.js';
import type { ProductCategory } from '../../../shared/enums/core.enums.js';
import { PgUnifiedPluginsRepository, type UnifiedPluginsRepository } from '../repository/unified-plugins.repository.js';
import type { PluginWorkflowBindingsRepositoryPort } from '../repository/plugin-workflow-bindings.repository.js';
import { assertUnifiedPluginResources, validateLogoResourceContent, validateUnifiedPluginManifest } from '../schema/unified-plugins.schema.js';
import { PluginPackageResourcesService } from './plugin-package-resources.service.js';
import { PluginLocaleService } from '../locales/plugin-locale.service.js';
import { PluginCapabilityRegistry } from '../capabilities/plugin-capability.registry.js';
import { ApplicationOnboardingRecipeLoader } from '../../application-onboarding/recipe/application-onboarding-recipe.loader.js';
import { structuredLogger } from '../../../common/logging/structured-logger.js';
import { currentApplicationExecutionResolver } from '../../assets/application/current-application-execution-resolver.js';

export class UnifiedPluginsApplicationService {
  constructor(
    private readonly repository: UnifiedPluginsRepository = new PgUnifiedPluginsRepository(),
    private readonly packageResources = new PluginPackageResourcesService(),
    private readonly capabilityRegistry = new PluginCapabilityRegistry(),
    private readonly workflowBindings?: PluginWorkflowBindingsRepositoryPort,
  ) {}

  async importVersion(
    tenantId: string,
    input: ImportUnifiedPluginVersionInput,
    sourceChannel: UnifiedPluginSource = 'USER',
  ): Promise<UnifiedPluginVersionRecord> {
    const manifest = validateUnifiedPluginManifest(input.manifest);
    assertSupportedPluginManifest(manifest);
    // 外部市场包和用户目录包都必须先满足当前宿主版本，不能把不兼容包写入运行链路。
    assertPluginGcacCompatibility(manifest.pluginId, manifest.minGcacVersion);
    manifest.capabilities.forEach((capability) => this.capabilityRegistry.validate(capability));
    if (manifest.source !== sourceChannel) {
      throw new AppError('VALIDATION_FAILED', '插件来源由安装通道决定，不能由 Manifest 伪造', {
        declaredSource: manifest.source,
        sourceChannel,
      });
    }
    const resources = input.resources ?? {};
    assertUnifiedPluginResources(manifest, resources);
    const validatedResources = this.packageResources.validate(manifest, resources);
    // 接入配方不能等到用户打开目录时才失败；导入即冻结所有资源、能力和 Locale 引用。
    new ApplicationOnboardingRecipeLoader().loadOptional({
      id: 'plugin-import-validation',
      pluginId: manifest.pluginId,
      version: manifest.version,
      manifest,
      resources,
    });
    const manifestJson = stableJson(manifest);
    const manifestSha256 = sha256(manifestJson);
    const resourceSha256 = Object.fromEntries(Object.entries(resources).sort(([left], [right]) => left.localeCompare(right)).map(
      ([path, content]) => [path, sha256(content)],
    ));
    const packageSha256 = sha256(input.packageContent ?? stableJson({ manifest, resources: resourceSha256 }));
    const existing = await this.repository.findByIdentity(tenantId, manifest.pluginId, manifest.version);
    if (existing) {
      if (existing.packageSha256 !== packageSha256 || existing.manifestSha256 !== manifestSha256) {
        throw new AppError('RESOURCE_VERSION_CONFLICT', '同一插件版本不可覆盖', { pluginId: manifest.pluginId, version: manifest.version });
      }
      // 用户插件发现后只保留手动启用边界；兼容刷新前已经落库的待审批记录。
      if (sourceChannel === 'USER') {
        const normalized = normalizeUserPluginLifecycle(existing);
        if (normalized !== existing) return this.repository.saveVersion(normalized);
      }
      return existing;
    }
    if (sourceChannel === 'USER') {
      const previous = (await this.repository.listVersions(tenantId))
        .filter((version) => version.source === 'USER' && version.pluginId === manifest.pluginId)
        .sort((left, right) => compareSemanticVersions(right.version, left.version))[0];
      if (previous && compareSemanticVersions(manifest.version, previous.version) <= 0) {
        throw new AppError('VALIDATION_FAILED', '用户插件新版本必须高于已导入版本', {
          pluginId: manifest.pluginId,
          previousVersion: previous.version,
          nextVersion: manifest.version,
        });
      }
    }
    const requiredPermissions = sourceChannel === 'USER' ? [] : requiredApprovalPermissions(manifest);
    const permissionApprovalStatus = requiredPermissions.length === 0 ? 'NOT_REQUIRED' : 'PENDING';
    const validationReport: UnifiedPluginValidationReport = {
      valid: true,
      errors: [],
      warnings: validatedResources.locales
        ? Object.entries(validatedResources.locales.coverage)
          .filter(([, coverage]) => coverage < 100)
          .map(([locale, coverage]) => ({ code: 'PLUGIN_LOCALE_COVERAGE_INCOMPLETE', path: `resources.locales.${locale}`, message: `翻译覆盖率 ${coverage}%` }))
        : [],
      manifestSha256,
      resourceSha256,
    };
    const now = new Date().toISOString();
    return this.repository.saveVersion({
      id: newId('uplgv'),
      tenantId,
      ownerType: sourceChannel === 'BUILTIN' ? 'SYSTEM' : 'TENANT',
      ...(sourceChannel === 'BUILTIN' ? {} : { ownerId: tenantId }),
      pluginId: manifest.pluginId,
      version: manifest.version,
      source: manifest.source,
      runtime: manifest.runtime,
      scope: manifest.scope,
      trust: manifest.trust,
      support: manifest.support,
      manifest,
      packageSha256,
      manifestSha256,
      resourceSha256,
      resources,
      status: permissionApprovalStatus === 'PENDING' ? 'PENDING_APPROVAL' : 'DISABLED',
      permissionApprovalStatus,
      approvedPermissions: sourceChannel === 'USER' ? uniquePermissions(manifest.permissions) : [],
      validationReport,
      createdAt: now,
      updatedAt: now,
    });
  }

  async listVersions(tenantId: string): Promise<UnifiedPluginVersionRecord[]> {
    return (await this.repository.listVersions(tenantId)).filter((version) => isSupportedPluginRuntime(version.runtime));
  }

  async listBuiltinVersions(): Promise<UnifiedPluginVersionRecord[]> {
    const versions = await this.repository.listVersionsBySource('BUILTIN');
    return versions.filter((version) => isSupportedPluginRuntime(version.runtime));
  }

  async listVersionGroups(tenantId: string): Promise<UnifiedPluginVersionGroup[]> {
    // 管理查询仍保留历史快照；运行时入口使用 listAccessibleVersions 的当前投影。
    const versions = (await this.repository.listAccessibleVersions(tenantId))
      .filter((version) => isSupportedPluginRuntime(version.runtime));
    const summaries = await Promise.all(versions.map((version) => this.toVersionSummary(tenantId, version)));
    const grouped = new Map<string, UnifiedPluginVersionSummary[]>();
    for (const summary of summaries) grouped.set(summary.pluginId, [...(grouped.get(summary.pluginId) ?? []), summary]);
    return [...grouped.entries()].map(([pluginId, items]) => {
      const ordered = items.sort((left, right) => compareSemanticVersions(right.version, left.version) || right.id.localeCompare(left.id));
      const sources = new Set(ordered.map((item) => item.source));
      const source: UnifiedPluginVersionGroup['source'] = sources.size === 1
        ? (sources.has('BUILTIN') ? 'BUILTIN' : 'USER')
        : 'MIXED';
      const active = ordered
        .filter((item) => item.status === 'ENABLED' && item.references.total > 0)
        .sort((left, right) => right.references.total - left.references.total || compareSemanticVersions(right.version, left.version))[0];
      return {
        pluginId,
        source,
        ...(active ? { activeVersionId: active.id } : {}),
        versions: ordered,
      };
    }).sort((left, right) => left.pluginId.localeCompare(right.pluginId));
  }

  async getVersionManagementDetail(tenantId: string, pluginVersionId: string): Promise<UnifiedPluginVersionManagementDetail> {
    const version = await this.getAccessibleVersion(tenantId, pluginVersionId);
    const summary = await this.toVersionSummary(tenantId, version);
    return {
      ...summary,
      tenantId: version.tenantId,
      trust: version.trust,
      support: version.support,
      manifest: version.manifest,
      validationReport: version.validationReport,
      visibleToTenant: true,
    };
  }

  async getVersion(id: string): Promise<UnifiedPluginVersionRecord> {
    const record = await this.repository.findVersion(id);
    if (!record) throw new AppError('RESOURCE_NOT_FOUND', '统一插件版本不存在', { id });
    assertSupportedPluginManifest(record.manifest);
    return record;
  }

  async getVersionForTenant(tenantId: string, pluginVersionId: string): Promise<UnifiedPluginVersionRecord> {
    return this.getAccessibleVersion(tenantId, pluginVersionId);
  }

  /** 运行期唯一入口：配置只给出 pluginId，精确版本在创建计划时物化。 */
  async getCurrentEnabledVersion(
    tenantId: string,
    pluginId: string,
    options: { includeResources?: boolean } = {},
  ): Promise<UnifiedPluginVersionRecord> {
    if (this.repository.listAccessibleVersionsByPluginId) {
      const candidates = await this.repository.listAccessibleVersionsByPluginId(tenantId, pluginId, {
        status: 'ENABLED',
        includeResources: false,
      });
      const current = currentApplicationExecutionResolver.resolvePluginVersion(tenantId, pluginId, candidates);
      if (!current) throw new AppError('CAPABILITY_MISSING', '插件没有当前启用版本', { tenantId, pluginId });
      if (options.includeResources === false) return current;
      if (this.repository.loadVersionResources) return this.repository.loadVersionResources(current);
      return (await this.repository.findVersion(current.id)) ?? current;
    }
    const current = currentApplicationExecutionResolver.resolvePluginVersion(tenantId, pluginId, await this.repository.listAccessibleVersions(tenantId));
    if (!current) throw new AppError('CAPABILITY_MISSING', '插件没有当前启用版本', { tenantId, pluginId });
    return current;
  }

  async getUiResources(id: string, locale: string): Promise<{
    pluginVersionId: string;
    forms: ReturnType<PluginPackageResourcesService['validate']>['forms'];
    presentations: ReturnType<PluginPackageResourcesService['validate']>['presentations'];
    locale: { requested: string; resolved: string; defaultLocale: string; coverage: Record<string, number>; messages: Record<string, string> } | undefined;
  }> {
    const record = await this.getVersion(id);
    return this.buildUiResources(record, locale);
  }

  async getVersionWithUiResourcesForTenant(tenantId: string, pluginVersionId: string, locale: string): Promise<{
    version: UnifiedPluginVersionRecord;
    ui: {
      pluginVersionId: string;
      forms: ReturnType<PluginPackageResourcesService['validate']>['forms'];
      presentations: ReturnType<PluginPackageResourcesService['validate']>['presentations'];
      locale: { requested: string; resolved: string; defaultLocale: string; coverage: Record<string, number>; messages: Record<string, string> } | undefined;
    };
  }> {
    const version = await this.getAccessibleVersion(tenantId, pluginVersionId);
    return { version, ui: this.buildUiResources(version, locale) };
  }

  /** 从已通过租户鉴权的版本记录读取包内 Logo，并返回固定摘要用于缓存校验。 */
  getLogoResource(record: UnifiedPluginVersionRecord, variant: keyof UnifiedPluginLogoResources): {
    content: string;
    resourcePath: string;
    etag: string;
  } {
    const resourcePath = record.manifest.resources.logos?.[variant];
    if (!resourcePath) {
      throw new AppError('RESOURCE_NOT_FOUND', '插件版本未声明该 Logo 资源', { pluginVersionId: record.id, variant });
    }
    const content = record.resources[resourcePath];
    validateLogoResourceContent(resourcePath, content, variant);
    const actualHash = sha256(content);
    const declaredHash = record.resourceSha256[resourcePath];
    if (declaredHash !== undefined && declaredHash !== actualHash) {
      throw new AppError('RESOURCE_VERSION_CONFLICT', '插件 Logo 资源摘要校验失败', {
        pluginVersionId: record.id,
        resourcePath,
        expected: declaredHash,
        actual: actualHash,
      });
    }
    return {
      content,
      resourcePath,
      etag: declaredHash ?? actualHash,
    };
  }

  private buildUiResources(record: UnifiedPluginVersionRecord, locale: string): {
    pluginVersionId: string;
    forms: ReturnType<PluginPackageResourcesService['validate']>['forms'];
    presentations: ReturnType<PluginPackageResourcesService['validate']>['presentations'];
    locale: { requested: string; resolved: string; defaultLocale: string; coverage: Record<string, number>; messages: Record<string, string> } | undefined;
  } {
    const validated = this.packageResources.validate(record.manifest, record.resources);
    const bundle = validated.locales;
    const resolvedLocale = bundle?.messages[locale] ? locale : bundle?.defaultLocale;
    return {
      pluginVersionId: record.id,
      forms: validated.forms,
      presentations: validated.presentations,
      locale: bundle && resolvedLocale ? {
        requested: locale,
        resolved: resolvedLocale,
        defaultLocale: bundle.defaultLocale,
        coverage: bundle.coverage,
        messages: Object.fromEntries(Object.keys(bundle.messages[bundle.defaultLocale] ?? {}).map((key) => [
          key,
          new PluginLocaleService().resolve(bundle, locale, key) ?? key,
        ])),
      } : undefined,
    };
  }

  async approvePermissions(id: string, permissions: string[]): Promise<UnifiedPluginVersionRecord> {
    const record = await this.getVersion(id);
    if (record.source === 'USER') {
      // 兼容旧客户端调用；用户插件没有权限审批状态，仍由管理员单独点击启用。
      return this.repository.saveVersion({
        ...normalizeUserPluginLifecycle(record),
        updatedAt: new Date().toISOString(),
      });
    }
    const declared = new Set(requiredApprovalPermissions(record.manifest));
    const unknown = permissions.filter((permission) => !declared.has(permission));
    if (unknown.length > 0) throw new AppError('PLUGIN_PERMISSION_DENIED', '审批权限超过插件声明范围', { unknown });
    return this.repository.saveVersion({
      ...record,
      approvedPermissions: [...new Set(permissions)],
      permissionApprovalStatus: 'APPROVED',
      status: 'DISABLED',
      updatedAt: new Date().toISOString(),
    });
  }

  async enableVersion(id: string): Promise<UnifiedPluginVersionRecord> {
    const record = await this.getVersion(id);
    // 再次检查持久化版本，覆盖降级、数据库恢复或绕过导入接口写入的未来版本。
    assertPluginGcacCompatibility(record.pluginId, record.manifest.minGcacVersion);
    if (record.status === 'RETIRED' || record.status === 'QUARANTINED') {
      throw new AppError('RESOURCE_VERSION_CONFLICT', '历史或隔离插件版本不能重新启用；请发布新包替换当前版本', { id, status: record.status });
    }
    const approved = new Set(record.approvedPermissions);
    const missing = record.source === 'USER'
      ? []
      : requiredApprovalPermissions(record.manifest).filter((permission) => !approved.has(permission));
    if (missing.length > 0) throw new AppError('PLUGIN_PERMISSION_DENIED', '插件权限尚未完成审批', { missing });
    // 启用前按目标状态预检；目录运行时仍只允许读取已启用版本。
    // 不能直接传入 DISABLED 记录，否则带配方的插件永远无法完成 DISABLED -> ENABLED 转换。
    new ApplicationOnboardingRecipeLoader().loadOptional({ ...record, status: 'ENABLED' });
    const updatedAt = new Date().toISOString();
    const next = {
      ...(record.source === 'USER' ? normalizeUserPluginLifecycle(record) : record),
      status: 'ENABLED',
      updatedAt,
    } satisfies UnifiedPluginVersionRecord;
    if (this.repository.activateVersion) return this.repository.activateVersion(next, updatedAt);

    // 测试仓储和轻量适配器可能尚未提供事务接口，仍保持唯一当前版本的业务语义。
    const siblings = (await this.repository.listVersions(record.tenantId))
      .filter((item) => item.id !== record.id && item.pluginId === record.pluginId && item.status === 'ENABLED');
    for (const sibling of siblings) {
      await this.repository.saveVersion({ ...sibling, status: 'RETIRED', updatedAt });
    }
    return this.repository.saveVersion(next);
  }

  async disableVersion(id: string): Promise<UnifiedPluginVersionRecord> {
    const record = await this.getVersion(id);
    return this.repository.saveVersion({ ...record, status: 'DISABLED', updatedAt: new Date().toISOString() });
  }

  async retireVersion(id: string): Promise<UnifiedPluginVersionRecord> {
    const record = await this.getVersion(id);
    if (record.status === 'ENABLED') throw new AppError('RESOURCE_VERSION_CONFLICT', '启用中的插件版本不能直接退休', { id });
    return this.repository.saveVersion({ ...record, status: 'RETIRED', updatedAt: new Date().toISOString() });
  }

  async getUpgradeDiff(fromVersionId: string, toVersionId: string): Promise<UnifiedPluginUpgradeDiff> {
    const [from, to] = await Promise.all([this.getVersion(fromVersionId), this.getVersion(toVersionId)]);
    if (from.pluginId !== to.pluginId) throw new AppError('VALIDATION_FAILED', '只能比较同一插件的版本');
    return buildUpgradeDiff(from, to, fromVersionId, toVersionId);
  }

  async listCatalog(
    tenantId: string,
    locale = 'zh-CN',
    filters: { runtime?: UnifiedPluginManifestV1['runtime']; productCategory?: ProductCategory } = {},
  ): Promise<UnifiedPluginCatalogItem[]> {
    const versions = (await this.repository.listAccessibleVersions(tenantId))
      .filter((record) => record.status !== 'RETIRED' && record.status !== 'QUARANTINED')
      .filter((record) => !filters.runtime || record.runtime === filters.runtime)
      .filter((record) => !filters.productCategory || record.manifest.productCategory === filters.productCategory);
    const versionsByPlugin = new Map<string, UnifiedPluginVersionRecord[]>();
    for (const record of versions) {
      versionsByPlugin.set(record.pluginId, [...(versionsByPlugin.get(record.pluginId) ?? []), record]);
    }
    const items: UnifiedPluginCatalogItem[] = [];
    for (const [pluginId, pluginVersions] of [...versionsByPlugin.entries()].sort(([left], [right]) => left.localeCompare(right))) {
      const ordered = pluginVersions.sort((left, right) => Number(right.status === 'ENABLED') - Number(left.status === 'ENABLED')
        || compareSemanticVersions(right.version, left.version)
        || right.updatedAt.localeCompare(left.updatedAt));
      const item = ordered.map((record) => this.toCatalogItem(record, locale)).find((candidate) => candidate !== undefined);
      if (item) items.push(item);
      else if (ordered.length > 0) {
        structuredLogger.warn('插件目录跳过了全部不可用版本', {
          module: 'plugin-catalog',
          resourceType: 'pluginId',
          resourceId: pluginId,
          details: {
            pluginId,
            candidateVersionIds: ordered.map((record) => record.id),
          },
        });
      }
    }
    return items;
  }

  async listAccessibleVersions(tenantId: string): Promise<UnifiedPluginVersionRecord[]> {
    const versions = await this.repository.listAccessibleVersions(tenantId);
    const byIdentity = new Map<string, UnifiedPluginVersionRecord>();
    for (const version of versions) {
      // 运行期每个插件只暴露一个当前投影；没有 ENABLED 版本时保留最新待启用记录，
      // 供管理员完成审批/启用。RETIRED/QUARANTINED 仍可通过精确 ID 读取历史快照。
      if (version.status === 'RETIRED' || version.status === 'QUARANTINED') continue;
      const key = version.pluginId;
      const current = byIdentity.get(key);
      if (!current || shouldPreferAccessibleVersion(version, current) || (current.status !== 'ENABLED' && version.status === 'ENABLED')) {
        byIdentity.set(key, version);
      }
    }
    return [...byIdentity.values()].filter((version) => isSupportedPluginRuntime(version.runtime));
  }

  private async getAccessibleVersion(tenantId: string, pluginVersionId: string): Promise<UnifiedPluginVersionRecord> {
    const version = await this.getVersion(pluginVersionId);
    if (!isUnifiedPluginVersionAccessibleToTenant(version, tenantId)) {
      throw new AppError('RESOURCE_NOT_FOUND', '统一插件版本不存在或当前租户不可见', { pluginVersionId });
    }
    return version;
  }

  private async toVersionSummary(tenantId: string, version: UnifiedPluginVersionRecord): Promise<UnifiedPluginVersionSummary> {
    const workflowVersions = this.workflowBindings
      ? (await this.workflowBindings.list(version.id)).map(toWorkflowVersionSummary)
      : [];
    const references = await this.repository.countReferences(tenantId, version.id);
    return {
      id: version.id,
      pluginId: version.pluginId,
      version: version.version,
      source: version.source,
      runtime: version.runtime,
      scope: version.scope,
      status: version.status,
      packageSha256: version.packageSha256,
      manifestSha256: version.manifestSha256,
      resourceSha256: version.resourceSha256,
      workflowVersions,
      references,
      switchable: version.status === 'ENABLED',
    };
  }

  private toCatalogItem(record: UnifiedPluginVersionRecord, locale: string): UnifiedPluginCatalogItem | undefined {
    try {
      // 目录只展示当前宿主能够安装和启用的版本；历史数据库中残留的未来版本不能重新进入市场。
      assertPluginGcacCompatibility(record.pluginId, record.manifest.minGcacVersion);
      const validatedResources = this.packageResources.validate(record.manifest, record.resources);
      const messages = validatedResources.locales;
      const displayName = messages ? new PluginLocaleService().resolve(messages, locale, record.manifest.displayNameKey) : undefined;
      const description = messages && record.manifest.descriptionKey
        ? new PluginLocaleService().resolve(messages, locale, record.manifest.descriptionKey)
        : undefined;
      const executionSummary = summarizeExecutionResources(record);
      return {
        id: record.id,
        catalogType: 'UNIFIED_PLUGIN' as const,
        pluginId: record.pluginId,
        pluginVersionId: record.id,
        version: record.version,
        name: record.pluginId,
        displayNameKey: record.manifest.displayNameKey,
        descriptionKey: record.manifest.descriptionKey,
        productCategory: record.manifest.productCategory,
        displayName,
        description,
        ...(record.manifest.resources.logos?.horizontal ? { logoUrl: pluginLogoResourceUrl(record.id, 'horizontal') } : {}),
        ...(record.manifest.resources.logos?.square ? { logoSquareUrl: pluginLogoResourceUrl(record.id, 'square') } : {}),
        tags: [
          ...(record.manifest.compatibility?.productFamilies ?? []),
          ...(record.manifest.compatibility?.frameworkTypes ?? []),
          ...(record.manifest.compatibility?.targetTypes ?? []),
        ],
        platforms: record.manifest.compatibility?.managementMethods ?? [],
        stepCount: executionSummary.stepCount,
        rollbackCount: executionSummary.rollbackCount,
        configuration: executionSummary.configuration,
        source: record.source,
        runtime: record.runtime,
        scope: record.scope,
        trust: record.trust,
        support: record.support,
        packageSha256: record.packageSha256,
        manifestSha256: record.manifestSha256,
        resourceSha256: record.resourceSha256,
        status: record.status,
        capabilities: record.manifest.capabilities,
        compatibility: record.manifest.compatibility,
        detailRef: { pluginVersionId: record.id },
      };
    } catch (error) {
      structuredLogger.warn('插件目录跳过不可用版本', {
        module: 'plugin-catalog',
        resourceType: 'pluginVersion',
        resourceId: record.id,
        details: {
          pluginId: record.pluginId,
          version: record.version,
          error: error instanceof Error ? error.message : String(error),
        },
      });
      return undefined;
    }
  }
}

function shouldPreferAccessibleVersion(
  candidate: UnifiedPluginVersionRecord,
  current: UnifiedPluginVersionRecord,
): boolean {
  if (candidate.status !== current.status) {
    if (candidate.status === 'ENABLED') return true;
    if (current.status === 'ENABLED') return false;
  }
  const candidateRetired = candidate.status === 'RETIRED' || candidate.status === 'QUARANTINED';
  const currentRetired = current.status === 'RETIRED' || current.status === 'QUARANTINED';
  if (candidateRetired !== currentRetired) return !candidateRetired;
  if (candidate.source !== current.source) return candidate.source === 'BUILTIN';
  return compareSemanticVersions(candidate.version, current.version) > 0
    || (candidate.version === current.version && candidate.updatedAt > current.updatedAt);
}

export function pluginLogoResourceUrl(pluginVersionId: string, variant: keyof UnifiedPluginLogoResources): string {
  return `/api/v1/plugin-versions/${encodeURIComponent(pluginVersionId)}/resources/logos/${variant}`;
}

function toWorkflowVersionSummary(binding: {
  capabilityKey: string;
  workflowKey: string;
  workflowResourcePath: string;
  workflowTemplateId: string;
  workflowVersionId: string;
  workflowContentSha256: string;
}): UnifiedPluginWorkflowVersionSummary {
  return {
    capabilityKey: binding.capabilityKey,
    workflowKey: binding.workflowKey,
    workflowResourcePath: binding.workflowResourcePath,
    workflowTemplateId: binding.workflowTemplateId,
    workflowVersionId: binding.workflowVersionId,
    workflowContentSha256: binding.workflowContentSha256,
  };
}

export function unifiedPluginVersionOwnerType(record: UnifiedPluginVersionRecord): 'SYSTEM' | 'TENANT' {
  return record.ownerType ?? (record.source === 'BUILTIN' ? 'SYSTEM' : 'TENANT');
}

export function isUnifiedPluginVersionAccessibleToTenant(record: UnifiedPluginVersionRecord, tenantId: string): boolean {
  return unifiedPluginVersionOwnerType(record) === 'SYSTEM' || record.tenantId === tenantId;
}

function summarizeExecutionResources(record: UnifiedPluginVersionRecord): {
  stepCount: number;
  rollbackCount: number;
  configuration?: UnifiedPluginCatalogItem['configuration'];
} {
  const resourcePaths = record.runtime === 'WORKFLOW_DSL'
    ? Object.values(record.manifest.resources.workflows ?? {})
    : [];
  let stepCount = 0;
  let rollbackCount = 0;
  let configuration: UnifiedPluginCatalogItem['configuration'];
  for (const path of [...new Set(resourcePaths)]) {
    const content = record.resources[path];
    if (!content) continue;
    try {
      const parsed = JSON.parse(content) as Record<string, unknown>;
      const steps = Array.isArray(parsed.steps) ? parsed.steps : [];
      stepCount += steps.length;
      rollbackCount += steps.filter((step) => readStringField(step, 'stage') === 'rollback').length;
    } catch {
      continue;
    }
  }
  return { stepCount, rollbackCount, configuration };
}

const supportedPluginRuntimeValues = ['AGENT_PLAN', 'WORKFLOW_DSL'] as const;
const supportedExecutionResourceKeys = new Set([
  'logos',
  'runtimeEntrypoint',
  'agentPlans',
  'workflows',
  'inputContracts',
  'agentScripts',
  'actionContracts',
  'credentialContracts',
  'forms',
  'presentations',
  'locales',
  'onboarding',
  'discoveryMappings',
  'agentDiscoveryMappings',
]);

function isSupportedPluginRuntime(value: UnifiedPluginManifestV1['runtime']): value is typeof supportedPluginRuntimeValues[number] {
  return supportedPluginRuntimeValues.includes(value as typeof supportedPluginRuntimeValues[number]);
}

function assertSupportedPluginManifest(manifest: UnifiedPluginManifestV1): void {
  if (!isSupportedPluginRuntime(manifest.runtime)) {
    throw new AppError('VALIDATION_FAILED', '当前宿主只接受 Agent Plan 或 Workflow DSL 插件');
  }
  const removedResourceKeys = Object.entries(manifest.resources)
    .filter(([key, value]) => !supportedExecutionResourceKeys.has(key) && hasDeclaredResource(value))
    .map(([key]) => key)
    .sort();
  if (removedResourceKeys.length > 0) {
    throw new AppError('VALIDATION_FAILED', '插件包含已删除的宿主执行资源', { resourceKeys: removedResourceKeys });
  }
}

function hasDeclaredResource(value: unknown): boolean {
  if (typeof value === 'string') return value.trim().length > 0;
  return Boolean(value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length > 0);
}

function requiredApprovalPermissions(manifest: UnifiedPluginManifestV1): string[] {
  return [...new Set(manifest.permissions)];
}

function uniquePermissions(permissions: string[]): string[] {
  return [...new Set(permissions)];
}

function normalizeUserPluginLifecycle(record: UnifiedPluginVersionRecord): UnifiedPluginVersionRecord {
  const status = record.status === 'PENDING_APPROVAL' ? 'DISABLED' : record.status;
  const approvedPermissions = uniquePermissions(record.manifest.permissions);
  if (
    status === record.status
    && record.permissionApprovalStatus === 'NOT_REQUIRED'
    && stableJson(record.approvedPermissions) === stableJson(approvedPermissions)
  ) return record;
  return {
    ...record,
    status,
    permissionApprovalStatus: 'NOT_REQUIRED',
    approvedPermissions,
    updatedAt: new Date().toISOString(),
  };
}

function readStringField(value: unknown, key: string): string | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) && typeof (value as Record<string, unknown>)[key] === 'string'
    ? String((value as Record<string, unknown>)[key])
    : undefined;
}

export function compareSemanticVersions(left: string, right: string): number {
  const [leftCoreText, leftPreRelease = ''] = left.split('+', 1)[0]!.split('-', 2);
  const [rightCoreText, rightPreRelease = ''] = right.split('+', 1)[0]!.split('-', 2);
  const leftCore = leftCoreText!.split('.').map(Number);
  const rightCore = rightCoreText!.split('.').map(Number);
  for (let index = 0; index < 3; index += 1) {
    const difference = (Number.isFinite(leftCore[index]) ? leftCore[index]! : 0)
      - (Number.isFinite(rightCore[index]) ? rightCore[index]! : 0);
    if (difference !== 0) return difference;
  }
  if (!leftPreRelease && !rightPreRelease) return 0;
  if (!leftPreRelease) return 1;
  if (!rightPreRelease) return -1;
  const leftParts = leftPreRelease.split('.');
  const rightParts = rightPreRelease.split('.');
  for (let index = 0; index < Math.max(leftParts.length, rightParts.length); index += 1) {
    const leftPart = leftParts[index];
    const rightPart = rightParts[index];
    if (leftPart === undefined) return -1;
    if (rightPart === undefined) return 1;
    if (leftPart === rightPart) continue;
    const leftNumber = /^\d+$/.test(leftPart) ? Number(leftPart) : undefined;
    const rightNumber = /^\d+$/.test(rightPart) ? Number(rightPart) : undefined;
    if (leftNumber !== undefined && rightNumber !== undefined) return leftNumber - rightNumber;
    if (leftNumber !== undefined) return -1;
    if (rightNumber !== undefined) return 1;
    return leftPart < rightPart ? -1 : 1;
  }
  return 0;
}

function diffKeys(before: string[], after: string[]): { added: string[]; removed: string[] } {
  const previous = new Set(before);
  const next = new Set(after);
  return {
    added: [...next].filter((item) => !previous.has(item)).sort(),
    removed: [...previous].filter((item) => !next.has(item)).sort(),
  };
}

function buildUpgradeDiff(
  from: UnifiedPluginVersionRecord,
  to: UnifiedPluginVersionRecord,
  fromVersionId = from.id,
  toVersionId = to.id,
): UnifiedPluginUpgradeDiff {
  const capabilityDiff = diffKeys(from.manifest.capabilities.map((item) => item.key), to.manifest.capabilities.map((item) => item.key));
  const permissionDiff = diffKeys(from.manifest.permissions, to.manifest.permissions);
  const before = new Map(from.manifest.capabilities.map((item) => [item.key, item]));
  const after = new Map(to.manifest.capabilities.map((item) => [item.key, item]));
  const capabilityCompatibilityChanges = [...new Set([...before.keys(), ...after.keys()])].sort().map((capabilityKey) => {
    const previous = before.get(capabilityKey);
    const next = after.get(capabilityKey);
    if (!previous || !next) return { capabilityKey, changed: true, breaking: Boolean(previous), reason: previous ? '能力被移除' : '新增能力' };
    const changed = stableJson(previous.compatibility) !== stableJson(next.compatibility);
    return {
      capabilityKey,
      changed,
      breaking: changed && isCapabilityCompatibilityBreaking(previous.compatibility, next.compatibility),
      ...(changed ? { reason: '能力兼容约束发生变化' } : {}),
    };
  });
  const bindingRecheckRequired = capabilityCompatibilityChanges.some((item) => item.breaking);
  return {
    pluginId: from.pluginId,
    fromVersionId,
    toVersionId,
    addedCapabilities: capabilityDiff.added,
    removedCapabilities: capabilityDiff.removed,
    addedPermissions: permissionDiff.added,
    removedPermissions: permissionDiff.removed,
    runtimeChanged: from.runtime !== to.runtime,
    scopeChanged: from.scope !== to.scope,
    compatibilityChanged: stableJson(from.manifest.compatibility) !== stableJson(to.manifest.compatibility),
    capabilityCompatibilityChanges,
    bindingRecheckRequired,
    requiresApproval: permissionDiff.added.length > 0 || from.runtime !== to.runtime || from.scope !== to.scope || bindingRecheckRequired,
  };
}

function isCapabilityCompatibilityBreaking(
  previous: UnifiedPluginCapabilityDescriptor['compatibility'],
  next: UnifiedPluginCapabilityDescriptor['compatibility'],
): boolean {
  if (!next) return false;
  if (!previous) return true;
  const previousMin = previous.host?.minVersion;
  const nextMin = next.host?.minVersion;
  if (nextMin && (!previousMin || compareSemVer(nextMin, previousMin) > 0)) return true;
  const previousFeatures = new Set(previous.host?.requiredFeatures ?? []);
  if ((next.host?.requiredFeatures ?? []).some((feature) => !previousFeatures.has(feature))) return true;
  const previousExecution = new Map((previous.execution ?? []).map((item) => [item.location, item.minRuntimeVersion]));
  for (const item of next.execution ?? []) {
    const old = previousExecution.get(item.location);
    if (item.minRuntimeVersion && (!old || compareSemVer(item.minRuntimeVersion, old) > 0)) return true;
  }
  if (stableJson(previous.targets) !== stableJson(next.targets) && (next.targets?.length ?? 0) > 0) return true;
  return false;
}

function sha256(value: string): string {
  return `sha256:${createHash('sha256').update(value).digest('hex')}`;
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.entries(value as Record<string, unknown>).sort(([left], [right]) => left.localeCompare(right)).map(
      ([key, item]) => `${JSON.stringify(key)}:${stableJson(item)}`,
    ).join(',')}}`;
  }
  return JSON.stringify(value);
}
