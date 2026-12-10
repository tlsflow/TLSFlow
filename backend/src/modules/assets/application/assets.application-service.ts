import type { PageQuery } from '../../../common/pagination/pagination.js';
import { AppError } from '../../../common/errors/app-error.js';
import type { BindingsRepository } from '../../bindings/repository/bindings.repository.js';
import type { CertificateBindingDto, CreateCertificateBindingDto, UpdateCertificateBindingDto } from '../../bindings/dto/bindings.dto.js';
import type { CertificatesRepository } from '../../certificates/repository/certificates.repository.js';
import type { CertificateAssetEntity, CertificateDistinguishedName, CertificateVersionEntity } from '../../certificates/schema/certificates.schema.js';
import type { CertificateObservationDto } from '../../monitors/dto/monitors.dto.js';
import type { MonitorsRepository } from '../../monitors/repository/monitors.repository.js';
import { AssetsDomainService } from '../domain/assets.domain-service.js';
import type {
  AssetConflictDto,
  BindingDriftPersistenceDto,
  BindingDriftPersistenceResultDto,
  CreateDiscoverySnapshotDto,
  CreateHostDto,
  CreateManagedTargetDto,
  CreateServiceAssetDto,
  DiscoveryIngestResultDto,
  DiscoveryMergePreviewDto,
  IngestDiscoveryDto,
  NormalizedDiscoveredBindingDto,
  NormalizedDiscoveredHostDto,
  NormalizedDiscoveredServiceAssetDto,
  NormalizedDiscoveredSiteAssetDto,
  NormalizedDiscoveredServiceDto,
  PreviewDiscoveryMergeDto,
  RefreshAssetsFromAgentDto,
  RefreshAssetsFromAgentResultDto,
  ResolveAssetConflictDto,
  ResolvedAssetConflictDto,
  CreateManagedTargetSnapshotDto,
  UpdateManagedTargetDto,
  UpdateSiteAssetDto,
  UpdateServiceAssetDto,
  CreateSiteAssetDto,
  CreateServiceEndpointDto,
  CreateFrameworkInstanceDto,
  UpdateHostDto,
  UpdateServiceEndpointDto,
  UpdateFrameworkInstanceDto,
  ServiceAssetDto,
  ServiceAssetDetailDto,
  DeploymentStrategyDto,
  CurrentCertificateDto,
} from '../dto/assets.dto.js';
import { PgAssetsRepository, type AssetsRepository } from '../repository/assets.repository.js';
import { AgentsApplicationService } from '../../agents/application/agents.application-service.js';
import type { WorkflowTemplatesApplicationService } from '../../workflow-templates/application/workflow-templates.application-service.js';
import type { PluginBindingsApplicationService } from '../../plugins/application/plugin-bindings.application-service.js';
import {
  getDeploymentStrategyPluginBindingId,
  normalizeDeploymentStrategy,
  resolveDeploymentStrategy,
  validateDeploymentStrategyPluginBinding,
} from './deployment-strategy.service.js';
import type { ManagedTargetContextResolver } from './managed-target-context.resolver.js';
import type { PluginAgentLinkageService } from '../../plugins/application/plugin-agent-linkage.service.js';
import type { CloudResourceProjectionService } from '../../providers/discovery/cloud-resource-projection.js';
import type { ApplicationExecutionCompatibilityService } from './application-execution-compatibility.service.js';
import { structuredLogger } from '../../../common/logging/structured-logger.js';
import type { GatewaysRepository } from '../../gateways/repository/gateways.repository.js';

/** 应用主域名变更后的证书供应策略同步端口。 */
export interface ApplicationCertificateDomainChangePort {
  onApplicationDomainChanged(
    tenantId: string,
    applicationAssetId: string,
    primaryDomain: string,
    actorId?: string,
  ): Promise<unknown>;
}

export interface ApplicationAssetQuotaPort {
  requireApplicationAssetQuota(nextCount: number): Promise<void>;
}

/** 云服务资产读取所需的最小插件版本解析能力。 */
export interface AssetPluginVersionResolver {
  getVersionForTenant(tenantId: string, pluginVersionId: string): Promise<{
    id: string;
    pluginId: string;
    version: string;
    runtime: string;
    manifest: {
      capabilities?: Array<{ key: string }>;
      compatibility?: {
        productFamilies?: string[];
      };
    };
  }>;
  getCurrentEnabledVersion?(
    tenantId: string,
    pluginId: string,
    options?: { includeResources?: boolean },
  ): Promise<{
    id: string;
    pluginId: string;
    version: string;
    runtime: string;
    status: string;
    manifest: {
      capabilities?: Array<{ key: string }>;
      compatibility?: {
        productFamilies?: string[];
      };
    };
  }>;
}

/** 云服务资产重扫所需的最小发现能力，避免资产模块依赖 Provider 控制器实现。 */
export interface CloudServiceDiscoveryPort {
  executeServiceAsset(
    tenantId: string,
    serviceAssetId: string,
    operation: 'connection-test' | 'discover',
  ): Promise<unknown>;
}

export class AssetsApplicationService {
  private executionCompatibility?: Pick<ApplicationExecutionCompatibilityService, 'recheckApplication' | 'recheckManagedTarget' | 'recheckHost' | 'recheckFrameworkInstance' | 'recheckSiteAsset'>;
  private cloudDiscovery?: CloudServiceDiscoveryPort;

  constructor(
    private readonly repository: AssetsRepository = new PgAssetsRepository(),
    private readonly domain = new AssetsDomainService(),
    private bindingsRepository?: BindingsRepository,
    private agentsService?: AgentsApplicationService,
    private workflowTemplates?: WorkflowTemplatesApplicationService,
    private pluginBindings?: PluginBindingsApplicationService,
    private managedTargetContextResolver?: ManagedTargetContextResolver,
    private licensingService?: ApplicationAssetQuotaPort,
    private certificatesRepository?: CertificatesRepository,
    private monitorsRepository?: MonitorsRepository,
    private linkageService?: PluginAgentLinkageService,
    private applicationCertificateDomainChange?: ApplicationCertificateDomainChangePort,
    private cloudResourceProjection?: CloudResourceProjectionService,
    private pluginVersionResolver?: AssetPluginVersionResolver,
    private gateways?: GatewaysRepository,
  ) {}

  setPluginAgentLinkageService(service: PluginAgentLinkageService): void {
    this.linkageService = service;
  }

  setApplicationCertificateDomainChangePort(port?: ApplicationCertificateDomainChangePort): void {
    this.applicationCertificateDomainChange = port;
  }

  setApplicationExecutionCompatibilityService(service?: Pick<ApplicationExecutionCompatibilityService, 'recheckApplication' | 'recheckManagedTarget' | 'recheckHost' | 'recheckFrameworkInstance' | 'recheckSiteAsset'>): void {
    this.executionCompatibility = service;
  }

  async getApplicationAssetLinkageStatus(tenantId: string, applicationAssetId: string) {
    if (!this.linkageService) throw new AppError('SYSTEM_INTERNAL_ERROR', '插件与 Agent 联动服务未接入');
    return this.linkageService.getStatus(tenantId, applicationAssetId);
  }

  async repairApplicationAssetLinkage(tenantId: string, applicationAssetId: string) {
    if (!this.linkageService) throw new AppError('SYSTEM_INTERNAL_ERROR', '插件与 Agent 联动服务未接入');
    return this.linkageService.repair(tenantId, applicationAssetId);
  }

  setBindingsRepository(bindingsRepository: BindingsRepository): void {
    this.bindingsRepository = bindingsRepository;
  }

  setCertificatesRepository(certificatesRepository: CertificatesRepository): void {
    this.certificatesRepository = certificatesRepository;
  }

  setMonitorsRepository(monitorsRepository: MonitorsRepository): void {
    this.monitorsRepository = monitorsRepository;
  }

  setAgentsService(agentsService: AgentsApplicationService): void {
    this.agentsService = agentsService;
  }

  setWorkflowTemplatesService(workflowTemplates: WorkflowTemplatesApplicationService): void {
    this.workflowTemplates = workflowTemplates;
  }

  setPluginBindingsService(pluginBindings: PluginBindingsApplicationService): void {
    this.pluginBindings = pluginBindings;
  }

  setManagedTargetContextResolver(resolver: ManagedTargetContextResolver): void {
    this.managedTargetContextResolver = resolver;
  }

  setLicensingService(licensingService: ApplicationAssetQuotaPort): void {
    this.licensingService = licensingService;
  }

  setCloudResourceProjectionService(projection: CloudResourceProjectionService): void {
    this.cloudResourceProjection = projection;
  }

  setPluginVersionResolver(resolver: AssetPluginVersionResolver): void {
    this.pluginVersionResolver = resolver;
  }

  setCloudServiceDiscoveryService(service: CloudServiceDiscoveryPort): void {
    this.cloudDiscovery = service;
  }

  setGatewaysRepository(repository?: GatewaysRepository): void {
    this.gateways = repository;
  }

  /** 统一资产详情的云服务重扫入口，始终由当前启用插件版本执行。 */
  async rescanApplicationAsset(tenantId: string, serviceAssetId: string, _actorId?: string): Promise<unknown> {
    const asset = await this.repository.getServiceAsset(tenantId, serviceAssetId);
    if (!asset) throw new AppError('RESOURCE_NOT_FOUND', 'ServiceAsset 不存在', { serviceAssetId });
    if (asset.assetKind !== 'CLOUD_SERVICE') {
      throw new AppError('CAPABILITY_MISSING', '当前资产不是可通过云插件重扫的云服务资产', { serviceAssetId });
    }
    if (!this.cloudDiscovery) throw new AppError('SYSTEM_INTERNAL_ERROR', '云服务发现服务未接入');
    return this.cloudDiscovery.executeServiceAsset(tenantId, serviceAssetId, 'discover');
  }

  /**
   * 切换云服务资产的连接 Gateway，并用当前 Provider 插件执行一次连接预检。
   * 资产 metadata 是完整替换语义，因此始终基于旧值合并，失败时原样恢复。
   */
  async switchConnection(tenantId: string, serviceAssetId: string, gatewayId?: string): Promise<Record<string, unknown>> {
    const current = await this.repository.getServiceAsset(tenantId, serviceAssetId);
    if (!current) throw new AppError('RESOURCE_NOT_FOUND', 'ServiceAsset 不存在', { serviceAssetId });
    if (current.assetKind !== 'CLOUD_SERVICE') {
      throw new AppError('VALIDATION_FAILED', '只有云服务资产支持切换连接方式', { serviceAssetId, assetKind: current.assetKind });
    }
    const normalizedGatewayId = gatewayId?.trim() || undefined;
    await this.assertGatewayAvailable(tenantId, normalizedGatewayId);
    const metadata = { ...(current.metadata ?? {}) };
    const previousGatewayId = readGatewayId(metadata);
    if (normalizedGatewayId) metadata.gatewayId = normalizedGatewayId;
    else delete metadata.gatewayId;
    if (previousGatewayId === normalizedGatewayId) {
      return { success: true, serviceAssetId, gatewayId: normalizedGatewayId, previousGatewayId, status: 'unchanged' };
    }
    await this.updateServiceAsset(tenantId, serviceAssetId, { metadata });
    try {
      if (!this.cloudDiscovery) throw new AppError('SYSTEM_INTERNAL_ERROR', '云服务发现服务未接入');
      await this.cloudDiscovery.executeServiceAsset(tenantId, serviceAssetId, 'connection-test');
    } catch (cause) {
      try {
        const restoredMetadata = { ...(current.metadata ?? {}) };
        await this.updateServiceAsset(tenantId, serviceAssetId, { metadata: restoredMetadata });
      } catch (rollbackError) {
        structuredLogger.error('云服务连接切换失败且回滚失败', {
          serviceAssetId,
          previousGatewayId,
          requestedGatewayId: normalizedGatewayId,
          rollbackError: rollbackError instanceof Error ? rollbackError.message : String(rollbackError),
        }, { tenantId, module: 'assets', resourceType: 'service_asset', resourceId: serviceAssetId });
      }
      if (cause instanceof AppError) {
        const details = cause.details && typeof cause.details === 'object' && !Array.isArray(cause.details)
          ? cause.details as Record<string, unknown>
          : {};
        throw new AppError(cause.errorCode, '云服务连接切换预检失败，已恢复到上一个正常连接', {
          ...details,
          serviceAssetId,
          previousGatewayId,
          requestedGatewayId: normalizedGatewayId,
          restored: true,
        });
      }
      throw new AppError('EXECUTION_TARGET_UNAVAILABLE', '云服务连接切换预检失败，已恢复到上一个正常连接', {
        serviceAssetId,
        previousGatewayId,
        requestedGatewayId: normalizedGatewayId,
        restored: true,
        cause: cause instanceof Error ? cause.message : String(cause),
      });
    }
    return { success: true, serviceAssetId, gatewayId: normalizedGatewayId, previousGatewayId, status: 'applied' };
  }

  private async assertGatewayAvailable(tenantId: string, gatewayId?: string): Promise<void> {
    if (!gatewayId || !this.gateways?.getGateway) return;
    const gateway = await this.gateways.getGateway(tenantId, gatewayId);
    if (!gateway || gateway.status !== 'online') {
      throw new AppError('VALIDATION_FAILED', '所选 Gateway 不存在或未在线', { gatewayId });
    }
  }

  async createHost(tenantId: string, input: CreateHostDto) {
    return this.repository.createHost(tenantId, this.domain.normalizeHost(input));
  }

  async updateHost(tenantId: string, hostId: string, input: UpdateHostDto) {
    const updated = await this.repository.updateHost(tenantId, hostId, this.domain.normalizeHostPatch(input));
    this.scheduleCompatibilityRecheck('host', tenantId, hostId);
    return updated;
  }

  async deleteHost(tenantId: string, hostId: string) {
    const deleted = await this.repository.deleteHost(tenantId, hostId);
    this.scheduleCompatibilityRecheck('host', tenantId, hostId);
    return deleted;
  }

  async listHosts(tenantId: string, query: PageQuery) {
    return this.repository.listHosts(tenantId, query);
  }

  async createFrameworkInstance(tenantId: string, input: CreateFrameworkInstanceDto) {
    return this.repository.createFrameworkInstance(tenantId, this.domain.normalizeServiceInstance(input));
  }

  async updateFrameworkInstance(tenantId: string, serviceInstanceId: string, input: UpdateFrameworkInstanceDto) {
    const updated = await this.repository.updateFrameworkInstance(tenantId, serviceInstanceId, this.domain.normalizeServiceInstancePatch(input));
    this.scheduleCompatibilityRecheck('framework', tenantId, serviceInstanceId);
    return updated;
  }

  async deleteFrameworkInstance(tenantId: string, serviceInstanceId: string) {
    const deleted = await this.repository.deleteFrameworkInstance(tenantId, serviceInstanceId);
    this.scheduleCompatibilityRecheck('framework', tenantId, serviceInstanceId);
    return deleted;
  }

  async listFrameworkInstances(tenantId: string, query: PageQuery) {
    return this.repository.listFrameworkInstances(tenantId, query);
  }

  async createServiceAsset(tenantId: string, input: CreateServiceAssetDto): Promise<import('../dto/assets.dto.js').ServiceAssetDto> {
    await this.ensureServiceAssetQuotaAvailable(tenantId);
    const resolvedInput = await this.resolveSiteAssetCreationInput(tenantId, input);
    const normalized = this.domain.normalizeServiceAsset(resolvedInput);
    if (normalized.deploymentStrategy) {
      const strategy = await this.applyPluginBindingCompatibility(tenantId, normalizeDeploymentStrategy(normalized.deploymentStrategy, {
        asset: { id: '', metadata: normalized.metadata },
        targetBinding: normalized.targetBinding,
      }));
      await this.validateDeploymentStrategyReferences(tenantId, strategy);
      normalized.deploymentStrategy = strategy;
    }
    const created = await this.repository.createServiceAsset(tenantId, normalized);
    if (!created) throw new AppError('SYSTEM_INTERNAL_ERROR', '创建 ServiceAsset 后未返回结果');
    return this.hydrateServiceAssetStrategy(tenantId, created);
  }

  private async resolveSiteAssetCreationInput(tenantId: string, input: CreateServiceAssetDto): Promise<CreateServiceAssetDto> {
    if (!input.siteAssetId || input.targetBinding) return input;
    throw new AppError('VALIDATION_FAILED', '应用资产必须显式选择 ManagedTarget，禁止从 Site 自动推导部署目标', {
      code: 'MANAGED_TARGET_REQUIRED',
      siteAssetId: input.siteAssetId,
    });
  }

  async updateServiceAsset(tenantId: string, serviceAssetId: string, input: UpdateServiceAssetDto, actorId?: string): Promise<import('../dto/assets.dto.js').ServiceAssetDto> {
    const normalized = this.domain.normalizeServiceAssetPatch(input);
    const current = await this.repository.getServiceAsset(tenantId, serviceAssetId);
    if (!current) throw new AppError('RESOURCE_NOT_FOUND', 'ServiceAsset 不存在', { serviceAssetId });
    const synchronized = this.domain.synchronizeAddressDerivedFields(current, normalized);
    if (synchronized.deploymentStrategy) {
      const targetBinding = await this.repository.getApplicationAssetTargetByApplicationAssetId(tenantId, serviceAssetId);
      const strategy = await this.applyPluginBindingCompatibility(tenantId, normalizeDeploymentStrategy(synchronized.deploymentStrategy, {
        asset: current,
        targetBinding,
      }));
      await this.validateDeploymentStrategyReferences(tenantId, strategy);
      synchronized.deploymentStrategy = strategy;
    }
    const updated = await this.repository.updateServiceAsset(tenantId, serviceAssetId, synchronized);
    if (!updated) throw new AppError('SYSTEM_INTERNAL_ERROR', '更新 ServiceAsset 后未返回结果');
    this.scheduleCompatibilityRecheck('application', tenantId, serviceAssetId);
    const previousDomain = normalizeApplicationDomain(current.sniName || current.address);
    const nextDomain = normalizeApplicationDomain(updated.sniName || updated.address);
    if (previousDomain !== nextDomain && this.applicationCertificateDomainChange) {
      // 端口内部会先确认 asset_kind=APPLICATION；普通 ServiceAsset 更新不会误建策略。
      await this.applicationCertificateDomainChange.onApplicationDomainChanged(
        tenantId,
        serviceAssetId,
        nextDomain,
        actorId,
      );
    }
    return this.hydrateServiceAssetStrategy(tenantId, updated);
  }

  async deleteServiceAsset(tenantId: string, serviceAssetId: string) {
    // 中文说明：监控目标独立存储，应用资产软删除时同步移除监控页目标，避免留下孤立资产。
    await this.monitorsRepository?.deleteMonitorTargetsByServiceAssetId(tenantId, serviceAssetId);
    return this.repository.deleteServiceAsset(tenantId, serviceAssetId);
  }

  async listServiceAssets(tenantId: string, query: PageQuery) {
    const result = await this.repository.listServiceAssets(tenantId, query);
    const pluginLookupCache = new Map<string, Promise<Awaited<ReturnType<AssetPluginVersionResolver['getVersionForTenant']>> | undefined>>();
    const hydrated = await Promise.all(result.items.map(async (item) => {
      const strategyHydrated = await this.hydrateServiceAssetStrategy(tenantId, item);
      return strategyHydrated.assetKind === 'CLOUD_SERVICE'
        ? this.hydrateCloudServiceAsset(tenantId, strategyHydrated, pluginLookupCache)
        : strategyHydrated;
    }));
    return { ...result, items: await this.hydrateCurrentCertificateProjection(tenantId, hydrated) };
  }

  /** 中文说明：插件执行和标准资产页面共用的单资产读取门面。 */
  async getServiceAsset(tenantId: string, serviceAssetId: string): Promise<ServiceAssetDto | undefined> {
    const asset = await this.repository.getServiceAsset(tenantId, serviceAssetId);
    return asset ? this.hydrateServiceAssetStrategy(tenantId, asset) : undefined;
  }

  /** 中文说明：编辑首屏使用轻量读取，诊断信息由详情页单独加载。 */
  async getServiceAssetEditDetail(tenantId: string, serviceAssetId: string) {
    return this.repository.getServiceAssetEditDetail(tenantId, serviceAssetId);
  }

  /** 部署弹窗只需要资产、目标和证书绑定上下文，禁止复用重型详情投影。 */
  async getServiceAssetDeploymentDetail(tenantId: string, serviceAssetId: string) {
    return this.repository.getServiceAssetDeploymentDetail(tenantId, serviceAssetId);
  }

  async getServiceAssetDetail(tenantId: string, serviceAssetId: string) {
    const detail = await this.repository.getServiceAssetDetail(tenantId, serviceAssetId);
    if (!detail) return detail;
    const hydrated = await this.hydrateServiceAssetStrategy(tenantId, detail);
    const cloudHydrated = hydrated.assetKind === 'CLOUD_SERVICE'
      ? await this.hydrateCloudServiceAsset(tenantId, hydrated)
      : hydrated;
    const [withCertificate] = await this.hydrateCurrentCertificateProjection(tenantId, [cloudHydrated]);
    const contextual = await this.hydrateServiceAssetTargetContext(tenantId, withCertificate ?? cloudHydrated);
    const projected = contextual.assetKind === 'CLOUD_SERVICE'
      ? await this.hydrateCloudServiceDetail(tenantId, contextual)
      : contextual;
    if (!this.linkageService) return projected;
    try {
      return { ...projected, linkageStatus: await this.linkageService.getStatus(tenantId, serviceAssetId) };
    } catch (error) {
      // 联动诊断是详情增强信息，不能阻断既有资产详情读取。
      return { ...projected, linkageStatus: { status: 'UNKNOWN', severity: 'WARNING', repairable: false, issues: [{ code: 'LINKAGE_CHECK_FAILED', message: error instanceof Error ? error.message : String(error) }] } };
    }
  }

  /** 中文说明：列表和详情共用云服务资产投影，避免字段来源分叉。 */
  private async hydrateCloudServiceAsset<T extends ServiceAssetDto>(
    tenantId: string,
    asset: T,
    pluginLookupCache?: Map<string, Promise<Awaited<ReturnType<AssetPluginVersionResolver['getVersionForTenant']>> | undefined>>,
  ): Promise<T> {
    const metadata = asRecord(asset.metadata);
    let pluginVersionId = stringFromRecord(metadata, ['pluginVersionId', 'plugin_version_id']) ?? asset.pluginVersionId;
    let plugin: Awaited<ReturnType<AssetPluginVersionResolver['getVersionForTenant']>> | undefined;
    const pluginId = stringFromRecord(metadata, ['pluginId', 'provider']) ?? asset.pluginId;
    const getCachedPlugin = async (
      key: string,
      loader: () => Promise<Awaited<ReturnType<AssetPluginVersionResolver['getVersionForTenant']>> | undefined>,
    ): Promise<Awaited<ReturnType<AssetPluginVersionResolver['getVersionForTenant']>> | undefined> => {
      if (!pluginLookupCache) return loader();
      let pending = pluginLookupCache.get(key);
      if (!pending) {
        pending = loader();
        pluginLookupCache.set(key, pending);
      }
      return pending;
    };
    if (pluginId && this.pluginVersionResolver?.getCurrentEnabledVersion) {
      plugin = await getCachedPlugin(`plugin:${pluginId}`, async () => {
        try {
          return await this.pluginVersionResolver!.getCurrentEnabledVersion!(tenantId, pluginId, { includeResources: false });
        } catch {
          // 当前版本不可用时回退历史版本，保证旧资产仍可读。
          return undefined;
        }
      });
      if (plugin) pluginVersionId = plugin.id;
    }
    if (!plugin && pluginVersionId && this.pluginVersionResolver) {
      plugin = await getCachedPlugin(`version:${pluginVersionId}`, async () => {
        try {
          return await this.pluginVersionResolver!.getVersionForTenant(tenantId, pluginVersionId!);
        } catch {
          // 历史插件版本可能已经不可访问，资产仍应可读并保留原始标识。
          return undefined;
        }
      });
    }
    const projection = this.cloudResourceProjection
      ? await this.cloudResourceProjection.listForAsset(tenantId, asset.id, 'SERVICE_ASSET')
      : undefined;
    const productFamily = plugin?.manifest.compatibility?.productFamilies?.find((item) => typeof item === 'string' && item.trim())
      ?? stringFromRecord(metadata, ['productFamily'])
      ?? plugin?.pluginId
      ?? 'cloud.service';
    const apiVersion = readNestedString(metadata, ['request', 'apiVersion'])
      ?? stringFromRecord(metadata, ['apiVersion']);
    // 云服务通常没有可展示的厂商软件版本；此时用实际请求 API 版本作为稳定回退值。
    const softwareVersion = stringFromRecord(metadata, ['softwareVersion', 'providerVersion', 'sdkVersion']) ?? apiVersion;
    const siteCount = projection?.sites.length;
    return {
      ...asset,
      productFamily,
      controlVersion: plugin?.version ?? stringFromRecord(metadata, ['controlVersion']),
      ...(softwareVersion ? { softwareVersion } : {}),
      ...(pluginVersionId ? { pluginVersionId } : {}),
      ...(plugin ? { pluginRuntime: plugin.runtime, pluginId: plugin.pluginId } : {}),
      ...(apiVersion ? { apiVersion } : {}),
      ...(siteCount !== undefined ? { siteCount, applicationAssetCount: siteCount } : {}),
    } as T;
  }

  /** 中文说明：云服务详情复用标准设备详情合同，只读取已持久化的 Framework/Site/ManagedTarget 和既有绑定。 */
  private async hydrateCloudServiceDetail(tenantId: string, asset: ServiceAssetDetailDto): Promise<ServiceAssetDetailDto> {
    const projection = this.cloudResourceProjection
      ? await this.cloudResourceProjection.listForAsset(tenantId, asset.id, 'SERVICE_ASSET')
      : { frameworks: [], sites: [], managedTargets: [] };
    const [bindingPage, versionPage, certificateAssetPage] = await Promise.all([
      this.bindingsRepository?.listCertificateBindings(tenantId, { page: 1, pageSize: 5000, filter: {} }),
      this.certificatesRepository?.listVersions({ page: 1, pageSize: 5000, filter: {} }, tenantId),
      this.certificatesRepository?.listAssets({ page: 1, pageSize: 5000, filter: {} }, tenantId),
    ]);
    const bindings = bindingPage?.items ?? [];
    const cloudProductFamily = asset.productFamily
      ?? stringFromRecord(asset.metadata, ['productFamily'])
      ?? asset.pluginId
      ?? stringFromRecord(asset.metadata, ['pluginId'])
      ?? 'cloud.service';
    const cloudProvider = asset.pluginId ?? stringFromRecord(asset.metadata, ['provider', 'pluginId']);
    const versions = new Map((versionPage?.items ?? []).map((version) => [version.id, version]));
    const certificateAssets = new Map((certificateAssetPage?.items ?? []).map((asset) => [asset.id, asset]));
    const frameworkById = new Map(projection.frameworks.map((framework) => [String(framework.id), framework]));
    const targetBySiteId = new Map<string, Record<string, unknown>>();
    for (const target of projection.managedTargets) {
      const siteId = typeof target.siteId === 'string' ? target.siteId : '';
      if (siteId) targetBySiteId.set(siteId, target);
    }
    const sites = projection.sites.map((site) => {
      const siteId = String(site.id);
      const target = targetBySiteId.get(siteId);
      const framework = frameworkById.get(String(site.frameworkInstanceId ?? ''));
      const metadata = asRecord(site.metadata);
      const siteCertificate = readCloudCertificateMetadata(metadata);
      const matchedVersion = siteCertificate
        ? matchCloudCertificateVersion(siteCertificate, [...versions.values()], [...certificateAssets.values()])
        : undefined;
      const persistedBindings = bindings
        .filter((binding) => binding.siteAssetId === siteId
          || binding.serviceAssetId === asset.id
          || binding.domainName?.trim().toLowerCase() === String(site.siteName ?? '').trim().toLowerCase()
          || binding.domain?.trim().toLowerCase() === String(site.siteName ?? '').trim().toLowerCase()
          || Boolean(target?.id && binding.managedTargetId === target.id))
        .map((binding) => {
          if (binding.certificateVersionId || binding.targetCertificateVersionId) return binding;
          const bindingCertificate = readCloudCertificateMetadata(asRecord(binding.metadata));
          const bindingVersion = (bindingCertificate
            ? matchCloudCertificateVersion(bindingCertificate, [...versions.values()], [...certificateAssets.values()])
            : undefined) ?? matchedVersion;
          if (!bindingVersion) return binding;
          return { ...binding, certificateVersionId: bindingVersion.id, targetCertificateVersionId: bindingVersion.id };
        });
      // 中文说明：历史投影可能只有 Site 元数据而没有绑定行；只要插件明确返回证书事实，详情仍应恢复标准绑定视图。
      const siteBindings = (persistedBindings.length > 0
        ? persistedBindings
        : siteCertificate
          ? [cloudCertificateBinding({ id: siteId, siteKey: String(site.siteKey ?? siteId), siteName: String(site.siteName ?? siteId) }, target ?? {}, siteCertificate, matchedVersion)]
          : [])
        .map((binding) => standardSiteBinding(binding, versions, certificateAssets));
      return {
        id: siteId,
        siteAssetId: siteId,
        frameworkInstanceId: typeof site.frameworkInstanceId === 'string' ? site.frameworkInstanceId : undefined,
        managedTargetId: typeof target?.id === 'string' ? target.id : undefined,
        kind: String(site.siteType ?? 'cloud.resource'),
        frameworkType: String(framework?.frameworkType ?? 'cloud.resource'),
        name: String(site.siteName ?? site.siteKey ?? siteId),
        status: String(site.status ?? 'UNKNOWN'),
        endpoint: {
          address: stringFromRecord(metadata, ['domainName', 'address', 'cname']),
          hostName: stringFromRecord(metadata, ['domainName', 'hostName']),
          protocol: asset.protocol,
          port: asset.port,
        },
        bindings: siteBindings,
        metadata,
      };
    });
    const certificates = uniqueCertificates(sites.flatMap((site) => site.bindings.map((binding) => binding.certificate as Record<string, unknown> | undefined).filter(Boolean)));
    const status = String(asset.status ?? 'UNKNOWN');
    return {
      ...asset,
      category: 'CLOUD',
      productFamily: cloudProductFamily,
      managementMethod: 'PLUGIN',
      managementAddress: asset.address,
      livenessStatus: status === 'ACTIVE' ? 'ONLINE' : 'UNKNOWN',
      health: status === 'ACTIVE' ? 'HEALTHY' : 'UNKNOWN',
      overview: {
        deviceId: asset.id,
        displayName: asset.displayName ?? asset.address,
        deviceType: 'CLOUD',
        productFamily: cloudProductFamily,
        managementMode: 'CONTROL_PLANE',
        status: status === 'ACTIVE' ? 'ONLINE' : 'UNKNOWN',
        updatedAt: asset.updatedAt,
      },
      informationSections: [{ key: 'common', fields: [
        { key: 'managementAddress', value: asset.address, valueType: 'TEXT', copyable: true },
        { key: 'managementPort', value: asset.port, valueType: 'NUMBER' },
        { key: 'protocol', value: asset.protocol, valueType: 'TEXT' },
        { key: 'lastDiscoveredAt', value: asset.lastDiscoveredAt ?? null, valueType: 'DATETIME' },
      ] }, {
        key: 'cloudService', fields: [
          { key: 'provider', value: stringFromRecord(asset.metadata, ['provider']) ?? asset.pluginId ?? null, valueType: 'TEXT' },
          { key: 'productFamily', value: cloudProductFamily, valueType: 'TEXT' },
          { key: 'pluginId', value: cloudProvider ?? null, valueType: 'TEXT' },
          { key: 'pluginVersion', value: asset.controlVersion ?? stringFromRecord(asset.metadata, ['controlVersion']) ?? null, valueType: 'TEXT' },
          { key: 'pluginRuntime', value: asset.pluginRuntime ?? null, valueType: 'TEXT' },
          { key: 'apiVersion', value: asset.apiVersion ?? null, valueType: 'TEXT' },
          { key: 'softwareVersion', value: asset.softwareVersion ?? null, valueType: 'TEXT' },
          { key: 'discoveryStatus', value: status, valueType: 'STATUS' },
          { key: 'siteCount', value: sites.length, valueType: 'NUMBER' },
          { key: 'region', value: stringFromRecord(asset.metadata, ['scopeName', 'region', 'cdnRegionName', 'cdnRegion']) ?? null, valueType: 'TEXT' },
        ],
      }],
      frameworks: projection.frameworks.map((framework) => ({
        id: framework.id,
        stableKey: framework.frameworkKey,
        frameworkType: framework.frameworkType,
        displayName: framework.displayName,
        version: framework.frameworkVersion,
        status: framework.status,
        metadata: framework.rawFacts ?? {},
      })),
      sites,
      certificates,
      logs: [],
      resourceCounts: { frameworks: projection.frameworks.length, sites: sites.length, certificates: certificates.length, logs: 0 },
      // 云服务详情沿用统一详情动作合同，重扫由控制面插件发现流程执行。
      allowedActions: ['cloud.service.discover', 'cloud.service.connection-test'],
      capabilities: ['cloud.service.connection-test', 'cloud.service.discover'],
      extension: { type: 'GENERIC', rawType: 'SERVICE_ASSET' },
      extensionSummary: { serviceAssetId: asset.id, provider: cloudProvider },
    } as ServiceAssetDetailDto;
  }

  async updateServiceAssetDeploymentStrategy(tenantId: string, serviceAssetId: string, strategy: DeploymentStrategyDto, actorId?: string): Promise<ServiceAssetDto> {
    const asset = await this.repository.getServiceAsset(tenantId, serviceAssetId);
    if (!asset) throw new AppError('RESOURCE_NOT_FOUND', 'ServiceAsset 不存在', { serviceAssetId });
    const targetBinding = await this.repository.getApplicationAssetTargetByApplicationAssetId(tenantId, serviceAssetId);
    const normalized = await this.applyPluginBindingCompatibility(
      tenantId,
      normalizeDeploymentStrategy(strategy, { asset, targetBinding, actorId }),
    );
    await this.validateDeploymentStrategyReferences(tenantId, normalized);
    const updated = await this.repository.updateServiceAsset(tenantId, serviceAssetId, {
      metadata: { ...asset.metadata, deploymentStrategy: normalized },
      deploymentStrategy: normalized,
    });
    this.scheduleCompatibilityRecheck('application', tenantId, serviceAssetId);
    return this.hydrateServiceAssetStrategy(tenantId, updated);
  }

  async createSiteAsset(tenantId: string, input: CreateSiteAssetDto) {
    return this.repository.createSiteAsset(tenantId, this.domain.normalizeSiteAsset(input));
  }

  async updateSiteAsset(tenantId: string, siteAssetId: string, input: UpdateSiteAssetDto) {
    const updated = await this.repository.updateSiteAsset(tenantId, siteAssetId, this.domain.normalizeSiteAssetPatch(input));
    this.scheduleCompatibilityRecheck('site', tenantId, siteAssetId);
    return updated;
  }

  async deleteSiteAsset(tenantId: string, siteAssetId: string) {
    const deleted = await this.repository.deleteSiteAsset(tenantId, siteAssetId);
    this.scheduleCompatibilityRecheck('site', tenantId, siteAssetId);
    return deleted;
  }

  async listSiteAssets(tenantId: string, query: PageQuery) {
    return this.repository.listSiteAssets(tenantId, query);
  }

  async createServiceEndpoint(tenantId: string, input: CreateServiceEndpointDto) {
    return this.repository.createServiceEndpoint(tenantId, this.domain.normalizeServiceEndpoint(input));
  }

  async updateServiceEndpoint(tenantId: string, serviceEndpointId: string, input: UpdateServiceEndpointDto) {
    return this.repository.updateServiceEndpoint(tenantId, serviceEndpointId, this.domain.normalizeServiceEndpointPatch(input));
  }

  async deleteServiceEndpoint(tenantId: string, serviceEndpointId: string) {
    return this.repository.deleteServiceEndpoint(tenantId, serviceEndpointId);
  }

  async listServiceEndpoints(tenantId: string, query: PageQuery) {
    return this.repository.listServiceEndpoints(tenantId, query);
  }

  async createManagedTarget(tenantId: string, input: CreateManagedTargetDto) {
    return this.repository.createManagedTarget(tenantId, this.domain.normalizeManagedTarget(input));
  }

  async updateManagedTarget(tenantId: string, managedTargetId: string, input: UpdateManagedTargetDto) {
    const updated = await this.repository.updateManagedTarget(tenantId, managedTargetId, this.domain.normalizeManagedTargetPatch(input));
    await this.executionCompatibility?.recheckManagedTarget(tenantId, managedTargetId);
    return updated;
  }

  async deleteManagedTarget(tenantId: string, managedTargetId: string) {
    const deleted = await this.repository.deleteManagedTarget(tenantId, managedTargetId);
    await this.executionCompatibility?.recheckManagedTarget(tenantId, managedTargetId);
    return deleted;
  }

  async listManagedTargets(tenantId: string, query: PageQuery) {
    return this.repository.listManagedTargets(tenantId, query);
  }

  async createManagedTargetSnapshot(tenantId: string, input: CreateManagedTargetSnapshotDto) {
    return this.repository.createManagedTargetSnapshot(tenantId, input);
  }

  async listManagedTargetSnapshots(tenantId: string, query: PageQuery) {
    return this.repository.listManagedTargetSnapshots(tenantId, query);
  }

  async upsertDiscoverySnapshot(tenantId: string, input: CreateDiscoverySnapshotDto) {
    return this.repository.upsertDiscoverySnapshot(tenantId, this.domain.normalizeDiscoverySnapshot(input));
  }

  async previewDiscoveryMerge(tenantId: string, input: PreviewDiscoveryMergeDto): Promise<DiscoveryMergePreviewDto> {
    const snapshot = await this.upsertDiscoverySnapshot(tenantId, input);
    const payload = snapshot.normalizedPayload;
    const hosts = Array.isArray(payload.hosts) ? payload.hosts : [];
    const serviceAssets = Array.isArray(payload.serviceAssets) ? payload.serviceAssets : [];
    const actions: DiscoveryMergePreviewDto['actions'] = [];
    const conflicts: DiscoveryMergePreviewDto['conflicts'] = [];
    const existingHosts = (await this.listHosts(tenantId, { page: 1, pageSize: 500, filter: {}, sort: undefined })).items;
    const existingServiceAssets = (await this.listServiceAssets(tenantId, { page: 1, pageSize: 500, filter: {}, sort: undefined })).items;
    for (const raw of hosts) {
      if (!raw || typeof raw !== 'object') continue;
      const discovered = raw as Record<string, unknown>;
      const hostname = String(discovered.hostname ?? '').trim().toLowerCase();
      if (!hostname) {
        actions.push({ kind: 'host', action: 'conflict', identityKey: 'host:missing-hostname', reason: '发现 Host 缺少 hostname，拒绝合并' });
        conflicts.push({ kind: 'host', identityKey: 'host:missing-hostname', field: 'hostname', currentValue: undefined, discoveredValue: discovered.hostname, reason: 'hostname 是 Host 身份键，不能缺失' });
        continue;
      }
      const identityKey = `host:${hostname}`;
      const current = existingHosts.find((host) => host.hostname === hostname);
      if (!current) {
        actions.push({ kind: 'host', action: 'create', identityKey, reason: '未找到现有 Host，可创建新资源' });
        continue;
      }
      if (current.displayName && discovered.displayName && current.displayName !== discovered.displayName) {
        actions.push({ kind: 'host', action: 'conflict', identityKey, existingId: current.id, reason: '人工展示名与发现值冲突，不能自动覆盖' });
        conflicts.push({ kind: 'host', identityKey, field: 'displayName', currentValue: current.displayName, discoveredValue: discovered.displayName, reason: 'displayName 可能是人工维护字段' });
        continue;
      }
      actions.push({ kind: 'host', action: 'update', identityKey, existingId: current.id, reason: '身份键匹配，可更新自动发现字段' });
    }
    for (const raw of serviceAssets) {
      if (!raw || typeof raw !== 'object') continue;
      const discovered = raw as Record<string, unknown>;
      const address = normalizeOptionalString(String(discovered.address ?? ''))?.toLowerCase();
      const protocol = normalizeOptionalString(String(discovered.protocol ?? ''))?.toUpperCase();
      const port = Number(discovered.port);
      if (!address || !protocol || !Number.isInteger(port) || port < 1 || port > 65535) {
        actions.push({ kind: 'service_asset', action: 'conflict', identityKey: 'service-asset:invalid', reason: 'invalid service asset identity' });
        continue;
      }
      const identityKey = serviceAssetIdentityKey({ address, port, protocol: protocol as NormalizedDiscoveredServiceAssetDto['protocol'] });
      const current = existingServiceAssets.find((asset) => asset.address === address && asset.port === port && asset.protocol === protocol);
      if (!current) {
        actions.push({ kind: 'service_asset', action: 'create', identityKey, reason: 'service asset can be created' });
        continue;
      }
      if (current.displayName && discovered.displayName && current.displayName !== discovered.displayName) {
        actions.push({ kind: 'service_asset', action: 'conflict', identityKey, existingId: current.id, reason: 'manual displayName conflicts with discovered value' });
        conflicts.push({ kind: 'service_asset', identityKey, field: 'displayName', currentValue: current.displayName, discoveredValue: discovered.displayName, reason: 'displayName is treated as a manual field' } as any);
        continue;
      }
      actions.push({ kind: 'service_asset', action: 'update', identityKey, existingId: current.id, reason: 'service asset can be updated from discovery' });
    }
    return { snapshot, actions, conflicts, businessTableMutated: false };
  }

  async ingestDiscovery(tenantId: string, input: IngestDiscoveryDto): Promise<DiscoveryIngestResultDto> {
    const snapshot = await this.upsertDiscoverySnapshot(tenantId, input);
    const apply = input.apply === true;
    const payload = normalizeDiscoveryPayload(snapshot.normalizedPayload);
    const result: DiscoveryIngestResultDto = {
      snapshot,
      actions: [],
      conflicts: [],
      businessTableMutated: false,
    };
    const hostIds = new Map<string, string>();
    const serviceIds = new Map<string, string>();
    const serviceAssetIds = new Map<string, string>();
    const siteAssetIds = new Map<string, string>();
    const managedTargetIds = new Map<string, string>();

    for (const host of payload.hosts) {
      const identityKey = hostIdentityKey(host);
      if (!identityKey) {
        result.actions.push({ kind: 'host', action: 'conflict', identityKey: 'host:missing-hostname', reason: '发现 Host 缺少 hostname，拒绝合并' });
        continue;
      }
      const hostname = normalizeOptionalString(host.hostname)?.toLowerCase();
      if (!hostname) {
        result.actions.push({ kind: 'host', action: 'conflict', identityKey: 'host:missing-hostname', reason: '发现 Host 缺少 hostname，拒绝合并' });
        continue;
      }
      const current = await this.repository.findHostByHostname(tenantId, hostname);
      if (!current) {
        if (!apply) {
          result.actions.push({ kind: 'host', action: 'create', identityKey, reason: '未找到现有 Host，可创建新资源' });
          continue;
        }
        const created = await this.createHost(tenantId, hostToCreateDto(host, snapshot.source));
        hostIds.set(identityKey, created.id);
        result.businessTableMutated = true;
        result.actions.push({ kind: 'host', action: 'create', identityKey, resourceId: created.id, reason: '未找到现有 Host，已创建新资源' });
        continue;
      }
      hostIds.set(identityKey, current.id);
      const conflicts = collectManualConflicts('host', current.id, snapshot.id, toRecord(current), toRecord(host), ['displayName']);
      result.conflicts.push(...await this.persistConflicts(tenantId, apply, conflicts));
      const patch = pickChangedAutoFields(toRecord(current), toRecord(host), ['primaryIp', 'ipAddresses', 'osType', 'osName', 'osVersion', 'arch', 'environment', 'zoneId', 'compatibilityLevel', 'managementMode', 'status', 'tags']);
      if (Object.keys(patch).length === 0) {
        result.actions.push({ kind: 'host', action: conflicts.length > 0 ? 'conflict' : 'skip', identityKey, existingId: current.id, resourceId: current.id, reason: conflicts.length > 0 ? '人工字段冲突，保留当前值' : '发现值与当前资源一致' });
        continue;
      }
      if (apply) {
        await this.updateHost(tenantId, current.id, patch as UpdateHostDto);
        result.businessTableMutated = true;
      }
      result.actions.push({ kind: 'host', action: conflicts.length > 0 ? 'conflict' : 'update', identityKey, existingId: current.id, resourceId: current.id, reason: '身份键匹配，自动字段可更新' });
    }

    for (const service of payload.services) {
      const hostId = await resolveHostId(service.hostname ?? service.hostRef, hostIds, tenantId, this.repository);
      if (!hostId) {
        result.actions.push({ kind: 'service', action: 'conflict', identityKey: serviceIdentityKey(service, 'missing-host'), reason: '发现 Service 缺少可匹配 Host，拒绝合并' });
        continue;
      }
      const identityKey = serviceIdentityKey(service, hostId);
      const current = await this.repository.findFrameworkInstanceByIdentity(tenantId, frameworkIdentity(service, hostId, snapshot.source));
      if (!current) {
        if (!apply) {
        result.actions.push({ kind: 'service_asset', action: 'conflict', identityKey, reason: 'service instance not found for service asset creation' });
          continue;
        }
        const created = await this.createFrameworkInstance(tenantId, serviceToCreateDto(service, hostId, snapshot.source));
        serviceIds.set(identityKey, created.id);
        result.businessTableMutated = true;
        result.actions.push({ kind: 'service', action: 'create', identityKey, resourceId: created.id, reason: '未找到现有 ServiceInstance，已创建新资源' });
        continue;
      }
      serviceIds.set(identityKey, current.id);
      const conflicts = collectManualConflicts('service', current.id, snapshot.id, toRecord(current), toRecord(service), ['displayName']);
      result.conflicts.push(...await this.persistConflicts(tenantId, apply, conflicts));
      const patch = pickChangedAutoFields(toRecord(current), { ...toRecord(service), lastDiscoveredAt: service.lastDiscoveredAt ?? snapshot.createdAt, discoverySource: service.discoverySource ?? snapshot.source }, ['versionText', 'installPath', 'configPath', 'runtimeUser', 'discoverySource', 'lastDiscoveredAt', 'status', 'rawFacts']);
      if (Object.keys(patch).length > 0 && apply) {
        await this.updateFrameworkInstance(tenantId, current.id, patch as UpdateFrameworkInstanceDto);
        result.businessTableMutated = true;
      }
      result.actions.push({ kind: 'service', action: conflicts.length > 0 ? 'conflict' : (Object.keys(patch).length > 0 ? 'update' : 'skip'), identityKey, existingId: current.id, resourceId: current.id, reason: conflicts.length > 0 ? '人工字段冲突，保留当前值' : '身份键匹配，可按自动字段合并' });
    }

    for (const serviceAsset of payload.serviceAssets) {
      const resolvedServiceId = await resolveServiceId(serviceAsset, serviceIds, tenantId, this.repository);
      if (!resolvedServiceId) {
        result.actions.push({ kind: 'service_asset', action: 'conflict', identityKey: serviceAssetIdentityKey(serviceAsset, 'missing-service'), reason: 'service asset is missing a resolvable service instance' });
        continue;
      }
      const identityKey = serviceAssetIdentityKey(serviceAsset);
      const current = await this.repository.findServiceAssetByIdentity(tenantId, {
        address: serviceAsset.address.toLowerCase(),
        port: serviceAsset.port,
        protocol: serviceAsset.protocol,
      });
      const serviceInstance = await this.repository.getFrameworkInstance(tenantId, resolvedServiceId);
      if (!serviceInstance) {
        result.actions.push({ kind: 'service_asset', action: 'conflict', identityKey, reason: 'service instance not found for service asset creation' });
        continue;
      }
      // 旧的通用发现快照是设备发现协议，只处理 Device 所有的 Framework；云资源由 Provider 投影直接写入。
      if (!serviceInstance.deviceId) {
        result.actions.push({ kind: 'service_asset', action: 'conflict', identityKey, reason: 'cloud-owned framework must be projected by provider' });
        continue;
      }
      if (!current) {
        if (!apply) {
          result.actions.push({ kind: 'service_asset', action: 'create', identityKey, reason: 'service asset can be created' });
          continue;
        }
        const created = await this.createServiceAsset(tenantId, serviceAssetToCreateDto(serviceAsset, resolvedServiceId, serviceInstance.deviceId, snapshot.source));
        serviceAssetIds.set(identityKey, created.id);
        result.businessTableMutated = true;
        result.actions.push({ kind: 'service_asset', action: 'create', identityKey, resourceId: created.id, reason: 'service asset created from discovery' });
        continue;
      }
      serviceAssetIds.set(identityKey, current.id);
      const conflicts = collectManualConflicts('service_asset', current.id, snapshot.id, toRecord(current), toRecord(serviceAsset), ['displayName']);
      result.conflicts.push(...await this.persistConflicts(tenantId, apply, conflicts));
      const patch = pickChangedAutoFields(toRecord(current), { ...toRecord(serviceAsset), serviceInstanceId: resolvedServiceId, hostId: serviceInstance.deviceId, discoverySource: serviceAsset.discoverySource ?? snapshot.source, lastDiscoveredAt: serviceAsset.lastDiscoveredAt ?? snapshot.createdAt }, ['addressType', 'sniName', 'serviceInstanceId', 'hostId', 'environment', 'discoverySource', 'lastDiscoveredAt', 'status', 'tags', 'metadata']);
      if (Object.keys(patch).length > 0 && apply) {
        await this.updateServiceAsset(tenantId, current.id, patch as UpdateServiceAssetDto);
        result.businessTableMutated = true;
      }
      result.actions.push({ kind: 'service_asset', action: conflicts.length > 0 ? 'conflict' : (Object.keys(patch).length > 0 ? 'update' : 'skip'), identityKey, existingId: current.id, resourceId: current.id, reason: conflicts.length > 0 ? 'manual fields conflict with discovered values' : 'service asset merged from discovery' });
    }

    for (const siteAsset of payload.siteAssets) {
      const resolvedServiceId = await resolveServiceId(siteAsset, serviceIds, tenantId, this.repository);
      if (!resolvedServiceId) {
        result.actions.push({ kind: 'site_asset', action: 'conflict', identityKey: siteAssetIdentityKey(siteAsset, 'missing-service'), reason: 'site asset is missing a resolvable service instance' });
        continue;
      }
      const serviceInstance = await this.repository.getFrameworkInstance(tenantId, resolvedServiceId);
      if (!serviceInstance) {
        result.actions.push({ kind: 'site_asset', action: 'conflict', identityKey: siteAssetIdentityKey(siteAsset), reason: 'service instance not found for site asset creation' });
        continue;
      }
      if (!serviceInstance.deviceId) {
        result.actions.push({ kind: 'site_asset', action: 'conflict', identityKey: siteAssetIdentityKey(siteAsset), reason: 'cloud-owned framework must be projected by provider' });
        continue;
      }
      const resolvedServiceAssetId = await resolveDiscoveredSiteServiceAssetId(siteAsset, serviceAssetIds, tenantId, this.repository);
      const identityKey = siteAssetIdentityKey(siteAsset);
      const current = await this.repository.findSiteAssetByIdentity(tenantId, {
        frameworkInstanceId: resolvedServiceId,
        siteKey: siteAsset.siteKey ?? identityKey,
      });
      if (!current) {
        if (!apply) {
          result.actions.push({ kind: 'site_asset', action: 'create', identityKey, reason: 'site asset can be created' });
          continue;
        }
        const created = await this.createSiteAsset(tenantId, siteAssetToCreateDto(siteAsset, resolvedServiceId, serviceInstance.deviceId, serviceInstance.discoveryProviderKey, snapshot.source, resolvedServiceAssetId));
        siteAssetIds.set(identityKey, created.id);
        if (siteAsset.siteAssetRef) siteAssetIds.set(siteAsset.siteAssetRef, created.id);
        result.businessTableMutated = true;
        result.actions.push({ kind: 'site_asset', action: 'create', identityKey, resourceId: created.id, reason: 'site asset created from discovery' });
        continue;
      }
      siteAssetIds.set(identityKey, current.id);
      if (siteAsset.siteAssetRef) siteAssetIds.set(siteAsset.siteAssetRef, current.id);
      const conflicts = collectManualConflicts('binding', current.id, snapshot.id, toRecord(current), toRecord(siteAsset), []);
      result.conflicts.push(...await this.persistConflicts(tenantId, apply, conflicts));
      const patch = pickChangedAutoFields(
        toRecord(current),
        {
          ...toRecord(siteAsset),
          ...(resolvedServiceAssetId ? { serviceAssetId: resolvedServiceAssetId } : {}),
          frameworkInstanceId: resolvedServiceId,
          deviceId: serviceInstance.deviceId,
          discoveryProviderKey: serviceInstance.discoveryProviderKey,
          siteKey: siteAsset.siteKey ?? identityKey,
          discoverySource: siteAsset.discoverySource ?? snapshot.source,
          lastDiscoveredAt: siteAsset.lastDiscoveredAt ?? snapshot.createdAt,
        },
        ['bindingInformation', 'hostHeader', 'listenIp', 'port', 'protocol', 'configPath', 'runtimeStatus', 'discoverySource', 'lastDiscoveredAt', 'status', 'metadata'],
      );
      if (Object.keys(patch).length > 0 && apply) {
        await this.updateSiteAsset(tenantId, current.id, patch as UpdateSiteAssetDto);
        result.businessTableMutated = true;
      }
      result.actions.push({ kind: 'site_asset', action: Object.keys(patch).length > 0 ? 'update' : 'skip', identityKey, existingId: current.id, resourceId: current.id, reason: 'site asset merged from discovery' });
    }

    for (const siteAsset of payload.siteAssets) {
      result.actions.push({
        kind: 'managed_target',
        action: 'conflict',
        identityKey: managedTargetIdentityKey(siteAsset, undefined, 'discovery-v2-required'),
        reason: 'Discovery V1 不包含显式 ManagedTarget，禁止从 Site 自动推导目标',
      });
    }
    for (const binding of payload.bindings) {
      const resolvedServiceId = await resolveServiceId(binding, serviceIds, tenantId, this.repository);
      if (!resolvedServiceId) {
        result.actions.push({ kind: 'binding', action: 'conflict', identityKey: bindingIdentityKey(binding, 'missing-service'), reason: '发现 Binding 缺少可匹配 ServiceInstance，拒绝合并' });
        continue;
      }
      const resolvedServiceAssetId = await resolveServiceAssetId(binding, serviceAssetIds, tenantId, this.repository);
      const resolvedSiteAssetId = await resolveBindingSiteAssetId(binding, siteAssetIds, tenantId, this.repository);
      const resolvedManagedTargetId = resolveBindingManagedTargetId(binding, resolvedSiteAssetId, managedTargetIds);
      const createInput = bindingToCreateDto(binding, resolvedServiceId, resolvedServiceAssetId, resolvedSiteAssetId, resolvedManagedTargetId);
      const identityKey = bindingIdentityKey(binding, resolvedServiceId);
      const current = await this.requireBindingsRepository().findCertificateBindingByIdentity(tenantId, createInput);
      if (!current) {
        if (!apply) {
          result.actions.push({ kind: 'binding', action: 'create', identityKey, reason: '未找到现有 CertificateBinding，可创建新资源' });
          continue;
        }
        const created = await this.requireBindingsRepository().createCertificateBinding(tenantId, createInput);
        result.businessTableMutated = true;
        result.actions.push({ kind: 'binding', action: 'create', identityKey, resourceId: created.id, reason: '未找到现有 CertificateBinding，已创建新资源' });
        continue;
      }
      const conflicts = collectManualConflicts('binding', current.id, snapshot.id, toRecord(current), toRecord(createInput), ['reloadCommand']);
      const currentReloadHint = readNested(current.metadata, ['reloadHint']);
      const discoveredReloadHint = readNested(createInput.metadata, ['reloadHint']);
      if (currentReloadHint !== undefined && discoveredReloadHint !== undefined && !sameValue(currentReloadHint, discoveredReloadHint)) {
        conflicts.push({ resourceType: 'binding', resourceId: current.id, field: 'metadata.reloadHint', currentValue: currentReloadHint, discoveredValue: discoveredReloadHint, sourceSnapshotId: snapshot.id });
      }
      result.conflicts.push(...await this.persistConflicts(tenantId, apply, conflicts));
      const patch = pickChangedAutoFields(toRecord(current), toRecord(createInput), ['siteAssetId', 'managedTargetId', 'certificateVersionId', 'observedFingerprintSha256', 'desiredFingerprintSha256', 'certPath', 'keyPath', 'chainPath', 'keystorePath', 'keystoreType', 'storeLocation', 'storeName', 'storeThumbprint', 'verifyMethod', 'lastVerifiedAt', 'lastDeployedAt', 'status', 'metadata']);
      if (Object.keys(patch).length > 0 && apply) {
        await this.requireBindingsRepository().updateCertificateBinding(tenantId, current.id, patch as UpdateCertificateBindingDto);
        result.businessTableMutated = true;
      }
      result.actions.push({ kind: 'binding', action: conflicts.length > 0 ? 'conflict' : (Object.keys(patch).length > 0 ? 'update' : 'skip'), identityKey, existingId: current.id, resourceId: current.id, reason: conflicts.length > 0 ? '人工字段冲突，保留当前值' : '身份键匹配，可按自动字段合并' });
    }

    return result;
  }

  async refreshAssetsFromAgent(tenantId: string, input: RefreshAssetsFromAgentDto, requestedBy = 'assets.refresh-from-agent'): Promise<RefreshAssetsFromAgentResultDto> {
    if (!this.agentsService) {
      throw new AppError('SYSTEM_INTERNAL_ERROR', 'AssetsApplicationService 未注入 AgentsApplicationService');
    }
    const result = await this.agentsService.refreshStandardDiscovery(
      tenantId,
      input.agentId,
      requestedBy,
      input.requestId ?? `assets-refresh:${input.agentId}:${Date.now()}`,
    );
    return {
      mode: result.mode,
      requestId: result.requestId,
      capabilitySnapshotId: result.capabilitySnapshotId,
      detail: result.detail,
    };
  }

  async listAssetConflicts(tenantId: string, query: PageQuery) {
    return this.repository.listAssetConflicts(tenantId, query);
  }

  async resolveAssetConflict(tenantId: string, input: ResolveAssetConflictDto): Promise<ResolvedAssetConflictDto> {
    const current = await this.repository.getAssetConflict(tenantId, input.id);
    if (!current) {
      throw new AppError('RESOURCE_NOT_FOUND', 'AssetConflict 不存在', { conflictId: input.id });
    }
    if (current.status !== 'open') {
      throw new AppError('VALIDATION_FAILED', 'AssetConflict 已处理，不能重复解决', { conflictId: input.id, status: current.status });
    }
    let resource: ResolvedAssetConflictDto['resource'];
    if (input.resolution === 'use_discovered' || input.resolution === 'custom') {
      const value = input.resolution === 'custom' ? input.customValue : current.discoveredValue;
      resource = await this.applyConflictValue(tenantId, current, value);
    } else if (input.resolution !== 'keep_current') {
      throw new AppError('VALIDATION_FAILED', 'resolution 不合法', { resolution: input.resolution });
    }
    const conflict = await this.repository.resolveAssetConflict(tenantId, input);
    return { conflict, resource };
  }

  async persistBindingDrift(tenantId: string, input: BindingDriftPersistenceDto): Promise<BindingDriftPersistenceResultDto> {
    const repository = this.requireBindingsRepository();
    const current = await repository.getCertificateBinding(tenantId, input.bindingId);
    if (!current) {
      throw new AppError('RESOURCE_NOT_FOUND', 'CertificateBinding 不存在', { bindingId: input.bindingId });
    }
    const checkedAt = input.checkedAt ?? new Date().toISOString();
    const patch: UpdateCertificateBindingDto = {
      localConfigFingerprint: normalizeFingerprintOrUndefined(input.localConfigFingerprint, 'localConfigFingerprint'),
      localConfigPath: normalizeOptionalString(input.localConfigPath),
      remoteEndpointFingerprint: normalizeFingerprintOrUndefined(input.remoteEndpointFingerprint, 'remoteEndpointFingerprint'),
      remoteStatus: input.remoteStatus ?? 'unknown',
      tlsVersion: normalizeOptionalString(input.tlsVersion),
      chainSummary: input.chainSummary,
      checkedAt,
      lastVerifiedAt: checkedAt,
    };
    if (patch.remoteStatus === 'unreachable') {
      delete patch.localConfigFingerprint;
      delete patch.localConfigPath;
    }
    const local = patch.localConfigFingerprint ?? current.localConfigFingerprint ?? readStringMetadata(current, 'localConfigFingerprint');
    const remote = patch.remoteEndpointFingerprint ?? current.remoteEndpointFingerprint ?? readStringMetadata(current, 'remoteEndpointFingerprint');
    const desired = current.desiredFingerprintSha256;
    const drift = this.bindingsDriftState(local, remote, desired, patch.remoteStatus);
    patch.driftStatus = drift;
    patch.status = drift === 'mismatch' ? 'DRIFTED' : current.status;
    const binding = await repository.updateCertificateBinding(tenantId, input.bindingId, patch);
    return { binding, driftStatus: drift };
  }

  async listDiscoverySnapshots(tenantId: string, query: PageQuery) {
    return this.repository.listDiscoverySnapshots(tenantId, query);
  }

  getRepository(): AssetsRepository {
    return this.repository;
  }

  private async ensureServiceAssetQuotaAvailable(tenantId: string): Promise<void> {
    if (!this.licensingService) return;
    const current = await this.repository.listServiceAssets(tenantId, {
      page: 1,
      pageSize: 1,
      filter: {},
      sort: undefined,
    });
    await this.licensingService.requireApplicationAssetQuota(current.total + 1);
  }

  private async persistConflicts(tenantId: string, apply: boolean, conflicts: Array<Omit<AssetConflictDto, 'id' | 'tenantId' | 'status' | 'createdAt' | 'updatedAt' | 'version'>>): Promise<AssetConflictDto[]> {
    if (!apply) return [];
    return Promise.all(conflicts.map((conflict) => this.repository.createAssetConflict(tenantId, conflict)));
  }

  private requireBindingsRepository(): BindingsRepository {
    if (!this.bindingsRepository) {
      throw new AppError('SYSTEM_INTERNAL_ERROR', 'BindingsRepository 未注入，无法处理发现绑定');
    }
    return this.bindingsRepository;
  }

  private async applyConflictValue(tenantId: string, conflict: AssetConflictDto, value: unknown): Promise<ResolvedAssetConflictDto['resource']> {
    if (conflict.resourceType === 'host') {
      return this.updateHost(tenantId, conflict.resourceId, { [conflict.field]: value } as UpdateHostDto);
    }
    if (conflict.resourceType === 'service') {
      return this.updateFrameworkInstance(tenantId, conflict.resourceId, { [conflict.field]: value } as UpdateFrameworkInstanceDto);
    }
    if (conflict.resourceType === 'service_asset') {
      return this.updateServiceAsset(tenantId, conflict.resourceId, { [conflict.field]: value } as UpdateServiceAssetDto);
    }
    if (conflict.resourceType === 'binding') {
      const patch = conflict.field === 'metadata.reloadHint' ? { metadata: { reloadHint: value } } : { [conflict.field]: value };
      return this.requireBindingsRepository().updateCertificateBinding(tenantId, conflict.resourceId, patch as UpdateCertificateBindingDto);
    }
    throw new AppError('VALIDATION_FAILED', 'resourceType 不合法', { resourceType: conflict.resourceType });
  }

  private bindingsDriftState(local: string | undefined, remote: string | undefined, desired: string | undefined, remoteStatus: string | undefined) {
    if (remoteStatus === 'unreachable') return 'unreachable' as const;
    if (!desired) return 'unknown' as const;
    if (!local && !remote) return 'incomplete' as const;
    const observed = remote ?? local;
    return observed === desired ? 'synced' as const : 'mismatch' as const;
  }

  private async ensureAgentHostAnchor(tenantId: string, agentId: string | undefined, serviceInstanceId?: string): Promise<string | undefined> {
    if (!agentId || !this.agentsService) return undefined;

    const detail = await this.agentsService.getAgentDetail(tenantId, agentId);
    const hostname = detail.agent.descriptor.hostname?.trim().toLowerCase();
    const primaryIp = detail.agent.descriptor.ipAddress?.trim();
    if (!hostname && !primaryIp) return undefined;

    let host = hostname ? await this.repository.findHostByHostname(tenantId, hostname) : undefined;
    if (!host) {
      host = await this.createHost(tenantId, {
        hostname,
        primaryIp,
        ipAddresses: primaryIp ? [primaryIp] : [],
        osType: String(detail.agent.descriptor.osType ?? 'UNKNOWN').toUpperCase() as CreateHostDto['osType'],
        osVersion: detail.agent.descriptor.osVersion,
        arch: detail.agent.descriptor.arch,
        agentId,
        discoverySource: 'AGENT',
        compatibilityLevel: 'L1',
        managementMode: 'AGENT',
        status: 'ACTIVE',
      });
    }

    if (serviceInstanceId) {
      const service = await this.repository.getFrameworkInstance(tenantId, serviceInstanceId);
      if (service && service.deviceId !== host.id) {
        await this.updateFrameworkInstance(tenantId, service.id, { deviceId: host.id });
      }
    }
    return host.id;
  }

  /** 中文说明：写入已提交后异步刷新兼容性，保存响应不等待诊断扫描。 */
  private scheduleCompatibilityRecheck(kind: 'application' | 'host' | 'framework' | 'site', tenantId: string, resourceId: string): void {
    if (!this.executionCompatibility) return;
    const action = kind === 'application'
      ? () => this.executionCompatibility!.recheckApplication(tenantId, resourceId)
      : kind === 'host'
        ? () => this.executionCompatibility!.recheckHost(tenantId, resourceId)
        : kind === 'framework'
          ? () => this.executionCompatibility!.recheckFrameworkInstance(tenantId, resourceId)
          : () => this.executionCompatibility!.recheckSiteAsset(tenantId, resourceId);
    void action().catch((error: unknown) => {
      structuredLogger.warn('应用执行兼容性异步重检失败', {
        kind,
        tenantId,
        resourceId,
        error: error instanceof Error ? error.message : String(error),
      }, { module: 'assets' });
    });
  }

  private async hydrateServiceAssetStrategy<T extends ServiceAssetDto>(tenantId: string, asset: T): Promise<T> {
    const targetBinding = asset.targetBinding ?? await this.repository.getApplicationAssetTargetByApplicationAssetId(tenantId, asset.id);
    const strategy = resolveDeploymentStrategy({ asset, targetBinding });
    return {
      ...asset,
      deploymentStrategy: strategy ? await this.applyPluginBindingCompatibility(tenantId, strategy) : undefined,
    };
  }

  private async hydrateServiceAssetTargetContext(tenantId: string, asset: ServiceAssetDetailDto): Promise<ServiceAssetDetailDto> {
    const targetBinding = asset.targetBinding;
    if (!targetBinding) return asset;
    const managedTargetId = targetBinding.managedTargetId;
    if (!this.managedTargetContextResolver) {
      throw new AppError('SYSTEM_INTERNAL_ERROR', 'ManagedTargetContextResolver 未接入，无法返回应用资产部署上下文', {
        code: 'MANAGED_TARGET_CONTEXT_RESOLVER_MISSING',
        serviceAssetId: asset.id,
        managedTargetId,
      });
    }
    const context = await this.managedTargetContextResolver.resolveTopology(tenantId, managedTargetId);
    return {
      ...asset,
      targetBindingDetail: {
        ...(asset.targetBindingDetail ?? targetBinding),
        host: context.host,
        frameworkInstance: context.serviceInstance,
        siteAsset: context.siteAsset,
        managedTarget: context.managedTarget,
        certificateBindings: asset.targetBindingDetail?.certificateBindings ?? [],
      },
    };
  }

  private async hydrateCurrentCertificateProjection<T extends ServiceAssetDto>(tenantId: string, assets: T[]): Promise<T[]> {
    if (assets.length === 0) return assets;

    const [bindingPage, observations, versionPage, certificateAssetPage] = await Promise.all([
      this.bindingsRepository?.listCertificateBindings(tenantId, { page: 1, pageSize: 5000, filter: {} }),
      this.monitorsRepository?.listCertificateObservations({ tenantId, pageSize: 5000 }),
      this.certificatesRepository?.listVersions({ page: 1, pageSize: 5000, filter: {} }, tenantId),
      this.certificatesRepository?.listAssets({ page: 1, pageSize: 5000, filter: {} }, tenantId),
    ]);
    const bindings = bindingPage?.items ?? [];
    const versionById = new Map((versionPage?.items ?? []).map((version) => [version.id, version]));
    const certificateAssetById = new Map((certificateAssetPage?.items ?? []).map((asset) => [asset.id, asset]));
    // 应用状态比较的是证书资产中最新可用的活动版本，而不是 CertificateAsset.currentVersionId。
    // currentVersionId 表示已提升/已生效版本，在新版本 staged 或历史数据未提升时不能代表可更新目标。
    const latestVersionByAssetId = new Map<string, CertificateVersionEntity>();
    for (const version of versionPage?.items ?? []) {
      if (version.status !== 'active') continue;
      const current = latestVersionByAssetId.get(version.certificateAssetId);
      if (!current || isLaterCertificateVersion(version, current)) {
        latestVersionByAssetId.set(version.certificateAssetId, version);
      }
    }
    const versionByFingerprint = new Map<string, CertificateVersionEntity>();
    for (const version of versionPage?.items ?? []) {
      const fingerprint = normalizeCertificateFingerprint(version.fingerprintSha256);
      if (fingerprint && !versionByFingerprint.has(fingerprint)) versionByFingerprint.set(fingerprint, version);
    }
    const observationByAssetId = new Map<string, CertificateObservationDto>();
    for (const observation of observations ?? []) {
      if (!observationByAssetId.has(observation.serviceAssetId)) observationByAssetId.set(observation.serviceAssetId, observation);
    }

    return assets.map((asset) => ({
      ...asset,
      currentCertificate: resolveCurrentCertificateProjection(
        asset,
        bindings.filter((binding) => binding.serviceAssetId === asset.id || (
          Boolean(binding.managedTargetId)
          && binding.managedTargetId === asset.targetBinding?.managedTargetId
        )),
        observationByAssetId.get(asset.id),
        versionById,
        versionByFingerprint,
        certificateAssetById,
        latestVersionByAssetId,
      ),
    }));
  }

  private async applyPluginBindingCompatibility(tenantId: string, strategy: DeploymentStrategyDto): Promise<DeploymentStrategyDto> {
    const pluginBindingId = getDeploymentStrategyPluginBindingId(strategy);
    if (!pluginBindingId) return strategy;
    if (!this.pluginBindings) {
      throw new AppError('SYSTEM_INTERNAL_ERROR', 'PluginBinding 服务未接入，不能校验统一部署策略', {
        code: 'PLUGIN_BINDING_VALIDATOR_MISSING',
        pluginBindingId,
      });
    }
    const binding = await this.pluginBindings.getBinding(pluginBindingId);
    if (!binding || binding.tenantId !== tenantId) {
      throw new AppError('RESOURCE_NOT_FOUND', '部署策略引用的 PluginBinding 不存在', { pluginBindingId });
    }
    return validateDeploymentStrategyPluginBinding(strategy, binding);
  }

  private async validateDeploymentStrategyReferences(tenantId: string, strategy: DeploymentStrategyDto): Promise<void> {
    if (strategy.type === 'WORKFLOW') {
      const workflow = strategy.workflow;
      if (!workflow) throw new AppError('VALIDATION_FAILED', 'WORKFLOW 策略缺少 workflow 配置', { code: 'DEPLOYMENT_STRATEGY_INVALID' });
      if (workflow.workflowExecutionBindingId) return;
      if (workflow.pluginBindingId) return;
      if (!this.workflowTemplates) {
        throw new AppError('SYSTEM_INTERNAL_ERROR', '工作流版本服务未接入，不能保存 WORKFLOW 部署策略', { code: 'WORKFLOW_VERSION_VALIDATOR_MISSING' });
      }
      if (!workflow.workflowId) throw new AppError('VALIDATION_FAILED', 'WORKFLOW 策略缺少 workflowId', { code: 'WORKFLOW_ID_REQUIRED' });
      if (workflow.workflowVersionSelection !== 'CURRENT') {
        throw new AppError('VALIDATION_FAILED', 'WORKFLOW 策略必须使用 CURRENT 当前版本策略', {
          code: 'WORKFLOW_VERSION_SELECTION_INVALID',
          workflowId: workflow.workflowId,
        });
      }
      const currentVersion = await this.workflowTemplates.getRuntimePublishedVersion(workflow.workflowId);
      if (!currentVersion) {
        throw new AppError('VALIDATION_FAILED', 'WORKFLOW 策略没有当前已发布版本', {
          code: 'WORKFLOW_CURRENT_VERSION_REQUIRED',
          workflowId: workflow.workflowId,
        });
      }
      if (currentVersion.status !== 'published') {
        throw new AppError('VALIDATION_FAILED', 'WORKFLOW 策略只能引用已发布的工作流版本', {
          code: 'WORKFLOW_VERSION_NOT_PUBLISHED',
          workflowId: currentVersion.templateId,
          workflowVersionId: currentVersion.id,
          status: currentVersion.status,
        });
      }
      if (workflow.rollbackWorkflowVersionId) {
        const rollbackVersion = await this.workflowTemplates.getVersion(workflow.rollbackWorkflowVersionId);
        if (rollbackVersion.status !== 'published') {
          throw new AppError('VALIDATION_FAILED', 'WORKFLOW 回滚策略只能引用已发布的工作流版本', {
            code: 'WORKFLOW_VERSION_NOT_PUBLISHED',
            workflowId: rollbackVersion.templateId,
            workflowVersionId: workflow.rollbackWorkflowVersionId,
            status: rollbackVersion.status,
          });
        }
      }
    }
  }
	}

function standardSiteBinding(
  binding: CertificateBindingDto,
  versions: ReadonlyMap<string, CertificateVersionEntity> = new Map(),
  certificateAssets: ReadonlyMap<string, CertificateAssetEntity> = new Map(),
): Record<string, unknown> {
  const metadata = asRecord(binding.metadata);
  const configured = asRecord(metadata.configuredCertificate);
  const certificateVersionId = binding.certificateVersionId ?? binding.targetCertificateVersionId;
  const version = certificateVersionId ? versions.get(certificateVersionId) : undefined;
  const certificateAsset = version ? certificateAssets.get(version.certificateAssetId) : undefined;
  const cloudFacts = readCloudCertificateMetadata(metadata);
  const observedFingerprint = binding.observedFingerprintSha256
    ?? binding.unmanagedCertificateFingerprint
    ?? stringFromRecord(metadata, ['fingerprintSha256', 'unmanagedCertificateFingerprint'])
    ?? cloudFacts?.fingerprintSha256;
  const certificate = certificateVersionId || observedFingerprint || binding.desiredFingerprintSha256 || cloudFacts?.providerCertificateId || cloudFacts?.providerCertificateName
    ? {
        id: certificateVersionId ?? binding.id,
        certificateAssetId: version?.certificateAssetId,
        certificateVersionId,
        name: version?.commonName || certificateAsset?.name || stringFromRecord(configured, ['name', 'commonName'])
          || cloudFacts?.providerCertificateName
          || binding.domainName || binding.domain,
        subject: version ? distinguishedNameText(version.subject) : stringFromRecord(configured, ['subject', 'Subject']) || cloudFacts?.subject,
        issuer: version ? distinguishedNameText(version.issuer) : stringFromRecord(configured, ['issuer', 'Issuer']) || cloudFacts?.issuer,
        notBefore: version?.notBefore || stringFromRecord(configured, ['notBefore', 'NotBefore']) || cloudFacts?.notBefore,
        notAfter: version?.notAfter || stringFromRecord(configured, ['notAfter', 'NotAfter']) || cloudFacts?.notAfter,
        fingerprintSha256: version?.fingerprintSha256 || binding.desiredFingerprintSha256 || observedFingerprint,
        status: version ? version.status : binding.status === 'DISCOVERED' && !certificateVersionId ? 'UNMANAGED' : binding.status,
      }
    : undefined;
  return {
    id: binding.id,
    bindingKey: binding.bindingKey,
    bindingType: binding.bindingType,
    hostName: binding.domainName ?? binding.domain,
    status: binding.status,
    certificate,
    deploymentTarget: {
      managedTargetId: binding.managedTargetId,
      targetType: stringFromRecord(metadata, ['targetType']),
      targetKey: stringFromRecord(metadata, ['targetKey']),
    },
    // 中文说明：保留脱敏后的发现元数据，供统一详情适配器兼容历史云绑定事实。
    metadata,
    replacement: binding.managedTargetId
      ? { allowed: true, managedTargetId: binding.managedTargetId }
      : { allowed: false, reasonCode: 'MANAGED_TARGET_UNAVAILABLE' },
  };
}

type CloudCertificateMetadata = {
  providerCertificateId?: string;
  providerCertificateName?: string;
  fingerprintSha256?: string;
  subject?: string;
  issuer?: string;
  notBefore?: string;
  notAfter?: string;
  domainName?: string;
};

function readCloudCertificateMetadata(metadata: Record<string, unknown>): CloudCertificateMetadata | undefined {
  const nested = asRecord(metadata.certificate ?? metadata.remoteCertificate);
  const pick = (...keys: string[]) => keys
    .map((key) => nested[key] ?? metadata[key])
    .find((value): value is string => typeof value === 'string' && value.trim().length > 0)
    ?.trim();
  const domainName = pick('domainName', 'DomainName', 'domain', 'address') || pick('certDomainName');
  const certificateSubjectName = pick('subject', 'Subject') || pick('certDomainName') || domainName;
  const certificate = {
    providerCertificateId: pick('providerCertificateId', 'certId', 'CertId', 'certificateId', 'CertificateId'),
    providerCertificateName: pick('providerCertificateName', 'certificateName', 'CertName', 'CertificateName', 'certName'),
    fingerprintSha256: pick('fingerprintSha256', 'FingerprintSha256', 'sha256Fingerprint', 'Fingerprint'),
    subject: certificateSubjectName ? (certificateSubjectName.startsWith('CN=') ? certificateSubjectName : `CN=${certificateSubjectName}`) : undefined,
    issuer: pick('issuer', 'Issuer', 'certOrg'),
    notBefore: pick('notBefore', 'NotBefore', 'certStartTime'),
    notAfter: pick('notAfter', 'NotAfter', 'certExpireTime'),
    domainName,
  } satisfies CloudCertificateMetadata;
  return Object.values(certificate).some(Boolean) ? certificate : undefined;
}

function matchCloudCertificateVersion(
  certificate: CloudCertificateMetadata,
  versions: readonly CertificateVersionEntity[],
  assets: readonly CertificateAssetEntity[],
): CertificateVersionEntity | undefined {
  const fingerprint = normalizeCertificateFingerprint(certificate.fingerprintSha256);
  if (fingerprint) {
    const exact = versions.find((version) => normalizeCertificateFingerprint(version.fingerprintSha256) === fingerprint);
    if (exact) return exact;
  }
  const domain = certificate.domainName?.trim().toLowerCase();
  if (!domain) return undefined;
  const assetById = new Map(assets.map((asset) => [asset.id, asset]));
  const candidates = versions.filter((version) => {
    if (version.status !== 'active') return false;
    const asset = assetById.get(version.certificateAssetId);
    return [version.commonName, asset?.primaryDomain, ...version.sans, ...(asset?.sans ?? [])]
      .some((value) => typeof value === 'string' && value.trim().toLowerCase() === domain);
  });
  if (candidates.length === 1) return candidates[0];

  const subject = certificate.subject?.match(/(?:^|,)\s*CN=([^,]+)/i)?.[1]?.trim() || certificate.subject?.trim();
  const notBefore = certificate.notBefore ? Date.parse(certificate.notBefore) : Number.NaN;
  const notAfter = certificate.notAfter ? Date.parse(certificate.notAfter) : Number.NaN;
  if (!subject || Number.isNaN(notBefore) || Number.isNaN(notAfter)) return undefined;
  const identityCandidates = versions.filter((version) => version.status === 'active'
    && version.commonName?.trim().toLowerCase() === subject.toLowerCase()
    && Date.parse(version.notBefore) === notBefore
    && Date.parse(version.notAfter) === notAfter);
  return identityCandidates.length === 1 ? identityCandidates[0] : undefined;
}

function cloudCertificateBinding(
  site: { id: string; siteKey: string; siteName: string },
  target: Record<string, unknown>,
  certificate: CloudCertificateMetadata,
  version?: CertificateVersionEntity,
): CertificateBindingDto {
  const metadata = {
    ...(certificate.providerCertificateId ? { providerCertificateId: certificate.providerCertificateId } : {}),
    ...(certificate.providerCertificateName ? { providerCertificateName: certificate.providerCertificateName } : {}),
    ...(certificate.fingerprintSha256 ? { fingerprintSha256: certificate.fingerprintSha256 } : {}),
    ...(certificate.subject ? { subject: certificate.subject } : {}),
    ...(certificate.issuer ? { issuer: certificate.issuer } : {}),
    ...(certificate.notBefore ? { notBefore: certificate.notBefore } : {}),
    ...(certificate.notAfter ? { notAfter: certificate.notAfter } : {}),
    targetType: target.targetType,
    targetKey: target.targetKey,
  };
  return {
    id: `cloud-binding:${site.id}`,
    tenantId: '',
    serviceInstanceId: String(target.frameworkInstanceId ?? site.id),
    siteAssetId: site.id,
    managedTargetId: typeof target.id === 'string' ? target.id : undefined,
    domainName: certificate.domainName ?? site.siteName,
    domain: certificate.domainName ?? site.siteName,
    bindingKey: String(target.bindingKey ?? target.targetKey ?? site.siteKey),
    bindingType: 'CUSTOM',
    certificateVersionId: version?.id,
    targetCertificateVersionId: version?.id,
    observedFingerprintSha256: certificate.fingerprintSha256,
    verifyMethod: 'CUSTOM',
    discoverySource: 'PROVIDER',
    status: 'DISCOVERED',
    metadata,
    createdAt: '',
    updatedAt: '',
    version: 1,
  };
}

function distinguishedNameText(value: CertificateDistinguishedName | undefined): string | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const commonName = value.commonName;
  if (typeof commonName === 'string' && commonName.trim()) return `CN=${commonName.trim()}`;
  return Object.entries(value).filter(([, item]) => typeof item === 'string' && item.trim()).map(([key, item]) => `${key}=${String(item).trim()}`).join(', ') || undefined;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function readGatewayId(metadata: Record<string, unknown>): string | undefined {
  const value = metadata.gatewayId;
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function uniqueCertificates(values: Array<Record<string, unknown> | undefined>): Array<Record<string, unknown>> {
  const seen = new Set<string>();
  return values.filter((certificate): certificate is Record<string, unknown> => {
    if (!certificate) return false;
    const key = String(certificate.id ?? certificate.certificateVersionId ?? certificate.fingerprintSha256 ?? '');
    if (!key || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function stringFromRecord(record: Record<string, unknown> | undefined, keys: readonly string[]): string | undefined {
  if (!record) return undefined;
  for (const key of keys) {
    const value = record[key];
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return undefined;
}

function readNestedString(record: Record<string, unknown>, path: readonly string[]): string | undefined {
  let current: unknown = record;
  for (const key of path) {
    if (!current || typeof current !== 'object' || Array.isArray(current)) return undefined;
    current = (current as Record<string, unknown>)[key];
  }
  return typeof current === 'string' && current.trim() ? current.trim() : undefined;
}

function resolveCurrentCertificateProjection(
  asset: ServiceAssetDto,
  bindings: CertificateBindingDto[],
  observation: CertificateObservationDto | undefined,
  versionById: ReadonlyMap<string, CertificateVersionEntity>,
  versionByFingerprint: ReadonlyMap<string, CertificateVersionEntity>,
  certificateAssetById: ReadonlyMap<string, CertificateAssetEntity>,
  latestVersionByAssetId: ReadonlyMap<string, CertificateVersionEntity>,
): CurrentCertificateDto | undefined {
  const metadataCertificate = readRecordAtPath(asset.metadata, 'currentCertificate');
  const metadataFingerprint = readCertificateFingerprint(asset.metadata, [
    'currentCertificate.fingerprintSha256',
    'currentFingerprintSha256',
  ]);
  const metadataVersionId = readStringAtPath(asset.metadata, [
    'currentCertificate.versionId',
    'currentCertificate.certificateVersionId',
    'currentCertificateVersionId',
  ]);
  const metadataCertificateValue = projectCertificateEvidence({
    version: metadataVersionId ? versionById.get(metadataVersionId) : metadataFingerprint ? versionByFingerprint.get(metadataFingerprint) : undefined,
    fallback: metadataCertificate ?? {
      commonName: readStringAtPath(asset.metadata, ['currentCertificateCommonName']),
      notBefore: readStringAtPath(asset.metadata, ['currentCertificateNotBefore']),
      notAfter: readStringAtPath(asset.metadata, ['currentCertificateNotAfter']),
    },
    fingerprint: metadataFingerprint,
    source: readStringAtPath(asset.metadata, ['currentCertificate.source']) ?? 'asset_metadata',
    observedAt: readStringAtPath(asset.metadata, ['currentCertificate.observedAt', 'currentCertificateObservedAt']),
    verified: readBooleanAtPath(asset.metadata, ['currentCertificate.verified', 'currentCertificateVerified']),
  });
  if (metadataCertificateValue) return markCertificateUpdateAvailability(metadataCertificateValue, certificateAssetById, latestVersionByAssetId);

  if (observation) {
    const fingerprint = normalizeCertificateFingerprint(observation.fingerprintSha256);
    const observationValue = projectCertificateEvidence({
      version: fingerprint ? versionByFingerprint.get(fingerprint) : undefined,
      fallback: observation,
      fingerprint,
      source: observation.source,
      observedAt: observation.observedAt,
      verified: observation.verified,
    });
    if (observationValue) return markCertificateUpdateAvailability(observationValue, certificateAssetById, latestVersionByAssetId);
  }

  for (const binding of bindings) {
    const observedFingerprint = readBindingFingerprint(binding);
    const observedVersion = observedFingerprint ? versionByFingerprint.get(observedFingerprint) : undefined;
    const observedValue = projectCertificateEvidence({
      version: observedVersion,
      fingerprint: observedFingerprint,
      source: 'binding_observation',
      observedAt: binding.lastVerifiedAt ?? binding.checkedAt,
    });
    if (observedValue) return markCertificateUpdateAvailability(observedValue, certificateAssetById, latestVersionByAssetId);

    // Agent 发现的本机证书可能尚未导入证书资产版本；此时以绑定 metadata 中的
    // configuredCertificate 作为事实投影，不能因为没有 certificateVersionId 就丢弃它。
    const configuredCertificate = readRecordAtPath(binding.metadata, 'configuredCertificate');
    if (configuredCertificate) {
      const configuredFingerprint = readCertificateFingerprint(configuredCertificate, ['fingerprintSha256']);
      const configuredVersion = configuredFingerprint ? versionByFingerprint.get(configuredFingerprint) : undefined;
      const configuredValue = projectCertificateEvidence({
        version: configuredVersion,
        fallback: configuredCertificate,
        fingerprint: configuredFingerprint,
        source: readStringAtPath(configuredCertificate, ['source']) ?? 'binding_metadata',
        observedAt: binding.lastVerifiedAt ?? binding.checkedAt,
        verified: readBooleanAtPath(configuredCertificate, ['verified']),
      });
      if (configuredValue) return markCertificateUpdateAvailability(configuredValue, certificateAssetById, latestVersionByAssetId);
    }

    const versionId = resolveBindingCurrentCertificateVersionId(binding);
    const versionValue = projectCertificateEvidence({
      version: versionId ? versionById.get(versionId) : undefined,
      source: 'binding_version',
      observedAt: binding.lastVerifiedAt ?? binding.lastDeployedAt ?? binding.checkedAt,
    });
    if (versionValue) return markCertificateUpdateAvailability(versionValue, certificateAssetById, latestVersionByAssetId);
  }

  return undefined;
}

/** 应用域名比较只用于变更检测，统一大小写并去掉 DNS 末尾根点。 */
function normalizeApplicationDomain(value: string | undefined): string {
  return (value ?? '').trim().toLowerCase().replace(/\.$/, '');
}

function markCertificateUpdateAvailability(
  certificate: CurrentCertificateDto,
  certificateAssetById: ReadonlyMap<string, CertificateAssetEntity>,
  latestVersionByAssetId: ReadonlyMap<string, CertificateVersionEntity>,
): CurrentCertificateDto {
  if (!certificate.versionId || !certificate.certificateAssetId) return certificate;
  const certificateAsset = certificateAssetById.get(certificate.certificateAssetId);
  const latestVersionId = latestVersionByAssetId.get(certificate.certificateAssetId)?.id
    ?? certificateAsset?.currentVersionId;
  if (!latestVersionId) return { ...certificate, updateAvailable: false };
  return {
    ...certificate,
    updateAvailable: certificate.versionId !== latestVersionId,
  };
}

function isLaterCertificateVersion(candidate: CertificateVersionEntity, current: CertificateVersionEntity): boolean {
  if (candidate.versionNo !== current.versionNo) return candidate.versionNo > current.versionNo;
  return candidate.createdAt > current.createdAt;
}

function projectCertificateEvidence(input: {
  version?: CertificateVersionEntity;
  fallback?: Record<string, unknown> | CertificateObservationDto;
  fingerprint?: string;
  source: string;
  observedAt?: string;
  verified?: boolean;
}): CurrentCertificateDto | undefined {
  const fallback = input.fallback;
  const subject = readCertificateSubject(fallback) ?? input.version?.subject;
  const fallbackCommonName = readStringAtPath(fallback, [
    'commonName',
    'subject.commonName',
    'name',
  ]);
  const fingerprint = input.fingerprint
    ?? normalizeCertificateFingerprint(input.version?.fingerprintSha256)
    ?? readCertificateFingerprint(fallback, ['fingerprintSha256']);
  const notBefore = readStringAtPath(fallback, ['notBefore']) ?? input.version?.notBefore;
  const notAfter = readStringAtPath(fallback, ['notAfter']) ?? input.version?.notAfter;
  const versionId = input.version?.id;

  if (!versionId && !fingerprint && !fallbackCommonName && !notBefore && !notAfter && !subject) return undefined;

  return {
    ...(versionId ? { versionId } : {}),
    ...(input.version?.certificateAssetId ? { certificateAssetId: input.version.certificateAssetId } : {}),
    ...(fallbackCommonName ?? input.version?.commonName ?? subject?.commonName ? { commonName: fallbackCommonName ?? input.version?.commonName ?? subject?.commonName } : {}),
    ...(subject ? { subject } : {}),
    ...(fingerprint ? { fingerprintSha256: fingerprint } : {}),
    ...(notBefore ? { notBefore } : {}),
    ...(notAfter ? { notAfter } : {}),
    ...(input.version?.status ? { status: input.version.status } : {}),
    ...(input.verified !== undefined ? { verified: input.verified } : {}),
    ...(input.observedAt ? { observedAt: input.observedAt } : {}),
    source: input.source,
  };
}

function resolveBindingCurrentCertificateVersionId(binding: CertificateBindingDto): string | undefined {
  return [
    binding.localCertificateVersionId,
    binding.certificateVersionId,
    binding.targetCertificateVersionId,
  ].find((id): id is string => Boolean(id));
}

function readBindingFingerprint(binding: CertificateBindingDto): string | undefined {
  return normalizeCertificateFingerprint(
    binding.observedFingerprintSha256
      ?? binding.remoteEndpointFingerprint
      ?? binding.unmanagedCertificateFingerprint,
  );
}

function readCertificateFingerprint(value: unknown, paths: readonly string[]): string | undefined {
  const raw = readStringAtPath(value, paths);
  return normalizeCertificateFingerprint(raw);
}

function normalizeCertificateFingerprint(value: string | undefined): string | undefined {
  const normalized = value?.replace(/[^a-f0-9]/giu, '').toUpperCase();
  return normalized || undefined;
}

function readRecordAtPath(value: unknown, path: string): Record<string, unknown> | undefined {
  const candidate = readPath(value, path);
  return candidate && typeof candidate === 'object' && !Array.isArray(candidate)
    ? candidate as Record<string, unknown>
    : undefined;
}

function readStringAtPath(value: unknown, paths: readonly string[]): string | undefined {
  for (const path of paths) {
    const candidate = readPath(value, path);
    if (typeof candidate === 'string' && candidate.trim()) return candidate.trim();
  }
  return undefined;
}

function readBooleanAtPath(value: unknown, paths: readonly string[]): boolean | undefined {
  for (const path of paths) {
    const candidate = readPath(value, path);
    if (typeof candidate === 'boolean') return candidate;
  }
  return undefined;
}

function readCertificateSubject(value: unknown): CertificateDistinguishedName | undefined {
  const candidate = readPath(value, 'subject');
  if (typeof candidate === 'string' && candidate.trim()) {
    const raw = candidate.trim();
    const commonName = raw.match(/(?:^|[\n,]\s*)CN=([^,\n]+)/i)?.[1]?.trim();
    return {
      raw,
      ...(commonName ? { commonName } : {}),
    };
  }
  if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) return undefined;
  const subject = candidate as Record<string, unknown>;
  const raw = typeof subject.raw === 'string' && subject.raw.trim() ? subject.raw.trim() : undefined;
  const commonName = typeof subject.commonName === 'string' && subject.commonName.trim() ? subject.commonName.trim() : undefined;
  if (!raw && !commonName) return undefined;
  return {
    ...(raw ? { raw } : { raw: commonName! }),
    ...(commonName ? { commonName } : {}),
  };
}

function readPath(value: unknown, path: string): unknown {
  return path.split('.').reduce<unknown>((current, segment) => {
    if (!current || typeof current !== 'object' || Array.isArray(current)) return undefined;
    return (current as Record<string, unknown>)[segment];
  }, value);
}

function normalizeDiscoveryPayload(payload: Record<string, unknown>): { hosts: NormalizedDiscoveredHostDto[]; services: NormalizedDiscoveredServiceDto[]; serviceAssets: NormalizedDiscoveredServiceAssetDto[]; siteAssets: NormalizedDiscoveredSiteAssetDto[]; bindings: NormalizedDiscoveredBindingDto[] } {
  const bindings = arrayOfObjects(payload.bindings ?? payload.certificateBindings) as unknown as NormalizedDiscoveredBindingDto[];
  const explicitServiceAssets = arrayOfObjects(payload.serviceAssets) as unknown as NormalizedDiscoveredServiceAssetDto[];
  const explicitSiteAssets = arrayOfObjects(payload.siteAssets) as unknown as NormalizedDiscoveredSiteAssetDto[];
  return {
    hosts: arrayOfObjects(payload.hosts) as unknown as NormalizedDiscoveredHostDto[],
    services: arrayOfObjects(payload.services ?? payload.serviceInstances) as unknown as NormalizedDiscoveredServiceDto[],
    serviceAssets: explicitServiceAssets.length > 0 ? explicitServiceAssets : projectDiscoveredServiceAssetsFromBindings(bindings),
    siteAssets: explicitSiteAssets,
    bindings,
  };
}

function arrayOfObjects(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value) ? value.filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object' && !Array.isArray(item))) : [];
}

function hostIdentityKey(host: NormalizedDiscoveredHostDto): string | undefined {
  const hostname = normalizeOptionalString(host.hostname)?.toLowerCase();
  return hostname ? `host:${hostname}` : undefined;
}

function serviceIdentityKey(service: Pick<NormalizedDiscoveredServiceDto, 'frameworkType' | 'frameworkKey' | 'configPath'>, hostId: string): string {
  return `service:${hostId}:${service.frameworkType}:${normalizeOptionalString(service.frameworkKey) ?? normalizeOptionalString(service.configPath) ?? 'default'}`.toLowerCase();
}

function serviceAssetIdentityKey(
  serviceAsset: Pick<NormalizedDiscoveredServiceAssetDto, 'address' | 'port' | 'protocol'>,
  fallback = 'invalid',
): string {
  const address = normalizeOptionalString(serviceAsset.address)?.toLowerCase();
  const protocol = normalizeOptionalString(serviceAsset.protocol)?.toUpperCase();
  const port = serviceAsset.port;
  if (!address || !protocol || !Number.isInteger(port) || port < 1 || port > 65535) {
    return `service-asset:${fallback}`;
  }
  return `service-asset:${address}:${port}:${protocol}`.toLowerCase();
}

function siteAssetIdentityKey(siteAsset: Pick<NormalizedDiscoveredSiteAssetDto, 'siteName' | 'siteKey' | 'bindingInformation' | 'hostHeader' | 'port'>, fallback = 'invalid'): string {
  const siteKey = normalizeOptionalString(siteAsset.siteKey)?.toLowerCase();
  if (siteKey) return `site-asset:${siteKey}`;
  const siteName = normalizeOptionalString(siteAsset.siteName)?.toLowerCase();
  if (!siteName) return `site-asset:${fallback}`;
  const bindingInformation = normalizeOptionalString(siteAsset.bindingInformation)?.toLowerCase();
  const hostHeader = normalizeOptionalString(siteAsset.hostHeader)?.toLowerCase();
  return `site-asset:${siteName}:${bindingInformation ?? hostHeader ?? siteAsset.port ?? '_'}`.toLowerCase();
}

function managedTargetIdentityKey(siteAsset: Pick<NormalizedDiscoveredSiteAssetDto, 'siteName' | 'siteKey' | 'bindingInformation' | 'hostHeader' | 'port'>, agentId: string | undefined, fallback = 'invalid'): string {
  return `managed-target:${agentId ?? '_'}:${managedTargetTargetKey(siteAsset, agentId, fallback)}`.toLowerCase();
}

function managedTargetTargetKey(siteAsset: Pick<NormalizedDiscoveredSiteAssetDto, 'siteName' | 'siteKey' | 'bindingInformation' | 'hostHeader' | 'port'>, agentId: string | undefined, fallback = 'invalid'): string {
  const siteKey = normalizeOptionalString(siteAsset.siteKey)?.toLowerCase();
  if (siteKey) return [agentId ?? '_', 'site-binding', siteKey].join(':').toLowerCase();
  const siteName = normalizeOptionalString(siteAsset.siteName)?.toLowerCase();
  if (!siteName) return [agentId ?? '_', 'site-binding', fallback].join(':').toLowerCase();
  const bindingInformation = normalizeOptionalString(siteAsset.bindingInformation)?.toLowerCase();
  const hostHeader = normalizeOptionalString(siteAsset.hostHeader)?.toLowerCase();
  return [agentId ?? '_', 'site-binding', siteName, bindingInformation ?? hostHeader ?? String(siteAsset.port ?? '_')].join(':').toLowerCase();
}

function bindingIdentityKey(binding: NormalizedDiscoveredBindingDto, serviceId: string): string {
  const address = normalizeOptionalString(binding.domainName ?? binding.domain)?.toLowerCase();
  const port = binding.port;
  const protocol = normalizeOptionalString(binding.protocol)?.toUpperCase();
  const serviceAssetIdentity = address && port && protocol
    ? `${address}:${port}:${protocol}`
    : normalizeOptionalString(binding.serviceAssetRef) ?? serviceId;
  const bindingLocation = normalizeOptionalString(binding.bindingKey)
    ?? normalizeOptionalString(binding.certPath)
    ?? normalizeOptionalString(binding.keystorePath)
    ?? normalizeOptionalString(binding.storeThumbprint)
    ?? normalizeOptionalString(binding.domainName ?? binding.domain)
    ?? 'endpoint';
  return `binding:${serviceAssetIdentity}:${binding.bindingType ?? 'FILE_PATH'}:${bindingLocation}`.toLowerCase();
}

function hostToCreateDto(host: NormalizedDiscoveredHostDto, source: CreateDiscoverySnapshotDto['source']): CreateHostDto {
  return {
    ...host,
    hostname: host.hostname,
    status: host.status ?? 'ACTIVE',
    managementMode: host.managementMode ?? (source === 'AGENT' ? 'AGENT' : source === 'GATEWAY' ? 'GATEWAY' : source === 'SSH' ? 'AGENTLESS' : 'MONITOR_ONLY'),
  };
}

function serviceToCreateDto(service: NormalizedDiscoveredServiceDto, hostId: string, source: CreateDiscoverySnapshotDto['source']): CreateFrameworkInstanceDto {
  const identity = frameworkIdentity(service, hostId, source);
  return {
    ...identity,
    displayName: service.displayName ?? service.frameworkKey ?? service.frameworkType.toLowerCase(),
    frameworkVersion: service.versionText,
    discoverySource: service.discoverySource ?? source,
    lastDiscoveredAt: service.lastDiscoveredAt,
    status: service.status ?? 'ACTIVE',
    rawFacts: service.rawFacts ?? {},
  };
}

function serviceAssetToCreateDto(serviceAsset: NormalizedDiscoveredServiceAssetDto, serviceInstanceId: string, hostId: string | undefined, source: CreateDiscoverySnapshotDto['source']): CreateServiceAssetDto {
  return {
    address: serviceAsset.address,
    addressType: serviceAsset.addressType,
    port: serviceAsset.port,
    protocol: serviceAsset.protocol,
    sniName: serviceAsset.sniName,
    displayName: serviceAsset.displayName,
    serviceInstanceId,
    hostId,
    environment: serviceAsset.environment,
    discoverySource: serviceAsset.discoverySource ?? source,
    lastDiscoveredAt: serviceAsset.lastDiscoveredAt,
    status: serviceAsset.status ?? 'ACTIVE',
    tags: serviceAsset.tags ?? [],
    metadata: serviceAsset.metadata ?? {},
  };
}

function siteAssetToCreateDto(
  siteAsset: NormalizedDiscoveredSiteAssetDto,
  frameworkInstanceId: string,
  deviceId: string | undefined,
  discoveryProviderKey: string,
  source: CreateDiscoverySnapshotDto['source'],
  serviceAssetId?: string,
): CreateSiteAssetDto {
  const identityKey = siteAssetIdentityKey(siteAsset);
  return {
    frameworkInstanceId,
    deviceId,
    serviceAssetId,
    discoveryProviderKey,
    siteType: siteAsset.siteType ?? 'CUSTOM',
    siteName: siteAsset.siteName,
    siteKey: siteAsset.siteKey ?? identityKey,
    bindingInformation: siteAsset.bindingInformation,
    hostHeader: siteAsset.hostHeader,
    listenIp: siteAsset.listenIp,
    port: siteAsset.port,
    protocol: siteAsset.protocol,
    configPath: siteAsset.configPath,
    runtimeStatus: siteAsset.runtimeStatus,
    discoverySource: siteAsset.discoverySource ?? source,
    lastDiscoveredAt: siteAsset.lastDiscoveredAt,
    status: siteAsset.status ?? 'ACTIVE',
    metadata: siteAsset.metadata ?? {},
  };
}

function projectDiscoveredServiceAssetsFromBindings(bindings: NormalizedDiscoveredBindingDto[]): NormalizedDiscoveredServiceAssetDto[] {
  const seen = new Set<string>();
  const projected: NormalizedDiscoveredServiceAssetDto[] = [];
  for (const binding of bindings) {
    const address = normalizeOptionalString(binding.domainName ?? binding.domain)?.toLowerCase();
    const protocol = normalizeOptionalString(binding.protocol)?.toUpperCase() as NormalizedDiscoveredServiceAssetDto['protocol'] | undefined;
    if (!address || !binding.port || !protocol) continue;
    const identityKey = serviceAssetIdentityKey({ address, port: binding.port, protocol });
    if (seen.has(identityKey)) continue;
    seen.add(identityKey);
    projected.push({
      serviceRef: binding.serviceRef,
      hostname: binding.hostname,
      frameworkType: binding.frameworkType,
      frameworkKey: binding.frameworkKey,
      address,
      addressType: undefined,
      port: binding.port,
      protocol,
      sniName: address,
      displayName: address,
      discoverySource: binding.discoverySource as NormalizedDiscoveredServiceAssetDto['discoverySource'],
      lastDiscoveredAt: binding.lastVerifiedAt,
      status: 'ACTIVE',
      tags: [],
      metadata: {
        projectedFrom: 'binding',
        serviceAssetRef: binding.serviceAssetRef,
        bindingKey: binding.bindingKey,
      },
    });
  }
  return projected;
}

function bindingToCreateDto(binding: NormalizedDiscoveredBindingDto, serviceInstanceId: string, serviceAssetId?: string, siteAssetId?: string, managedTargetId?: string): CreateCertificateBindingDto {
  return {
    serviceAssetId,
    siteAssetId,
    managedTargetId,
    serviceInstanceId,
    domainName: binding.domainName ?? binding.domain,
    domain: binding.domain ?? binding.domainName,
    port: binding.port,
    protocol: binding.protocol,
    bindingKey: binding.bindingKey,
    bindingType: binding.bindingType ?? 'FILE_PATH',
    certificateVersionId: binding.certificateVersionId ?? binding.targetCertificateVersionId,
    targetCertificateVersionId: binding.targetCertificateVersionId ?? binding.certificateVersionId,
    localCertificateVersionId: binding.localCertificateVersionId,
    observedFingerprintSha256: binding.observedFingerprintSha256,
    desiredFingerprintSha256: binding.desiredFingerprintSha256 ?? binding.targetFingerprintSha256,
    targetFingerprintSha256: binding.targetFingerprintSha256 ?? binding.desiredFingerprintSha256,
    unmanagedCertificateFingerprint: binding.unmanagedCertificateFingerprint,
    certPath: binding.certPath,
    keyPath: binding.keyPath,
    chainPath: binding.chainPath,
    keystorePath: binding.keystorePath,
    keystoreType: binding.keystoreType,
    storeLocation: binding.storeLocation,
    storeName: binding.storeName,
    storeThumbprint: binding.storeThumbprint,
    reloadCommand: binding.reloadCommand,
    reloadHint: binding.reloadHint,
    discoverySource: binding.discoverySource,
    verifyMethod: binding.verifyMethod ?? 'TLS_CONNECT',
    lastVerifiedAt: binding.lastVerifiedAt,
    lastDeployedAt: binding.lastDeployedAt,
    status: binding.status,
    metadata: binding.metadata ?? {},
  };
}

async function resolveHostId(hostRef: string | undefined, hostIds: Map<string, string>, tenantId: string, repository: AssetsRepository): Promise<string | undefined> {
  const normalized = normalizeOptionalString(hostRef)?.toLowerCase();
  if (!normalized) return undefined;
  if (await repository.getHost(tenantId, normalized)) return normalized;
  return hostIds.get(`host:${normalized}`) ?? (await repository.findHostByHostname(tenantId, normalized))?.id;
}

async function resolveServiceId(
  input: Pick<NormalizedDiscoveredBindingDto, 'serviceRef' | 'hostname' | 'frameworkType' | 'frameworkKey' | 'discoveryProviderKey'> | Pick<NormalizedDiscoveredServiceAssetDto, 'serviceRef' | 'hostname' | 'frameworkType' | 'frameworkKey' | 'discoveryProviderKey'> | Pick<NormalizedDiscoveredSiteAssetDto, 'serviceRef' | 'hostname' | 'frameworkType' | 'frameworkKey' | 'discoveryProviderKey'>,
  serviceIds: Map<string, string>,
  tenantId: string,
  repository: AssetsRepository,
): Promise<string | undefined> {
  const direct = normalizeOptionalString(input.serviceRef);
  if (direct && await repository.getFrameworkInstance(tenantId, direct)) return direct;
  const hostId = await resolveHostId(input.hostname, new Map(), tenantId, repository);
  if (!hostId || !input.frameworkType || !input.discoveryProviderKey) return undefined;
  const key = serviceIdentityKey({ frameworkType: input.frameworkType, frameworkKey: input.frameworkKey }, hostId);
  return serviceIds.get(key) ?? (await repository.findFrameworkInstanceByIdentity(tenantId, frameworkIdentity({ frameworkType: input.frameworkType, frameworkKey: input.frameworkKey, discoveryProviderKey: input.discoveryProviderKey }, hostId, 'MANUAL')))?.id;
}

function frameworkIdentity(service: Pick<NormalizedDiscoveredServiceDto, 'frameworkType' | 'frameworkKey' | 'configPath' | 'discoveryProviderKey'>, deviceId: string, _source: CreateDiscoverySnapshotDto['source']): Pick<CreateFrameworkInstanceDto, 'deviceId' | 'frameworkType' | 'frameworkKey' | 'discoveryProviderKey'> {
  const frameworkType = String(service.frameworkType).trim().toLowerCase();
  if (!/^[a-z0-9]+([.-][a-z0-9]+)+$/.test(frameworkType)) {
    throw new AppError('VALIDATION_FAILED', 'frameworkType 必须使用开放命名空间', { frameworkType });
  }
  return {
    deviceId,
    frameworkType,
    frameworkKey: normalizeOptionalString(service.frameworkKey) ?? normalizeOptionalString(service.configPath) ?? `${frameworkType}:default`,
    discoveryProviderKey: normalizeOptionalString(service.discoveryProviderKey)!,
  };
}

async function resolveServiceAssetId(
  binding: NormalizedDiscoveredBindingDto,
  serviceAssetIds: Map<string, string>,
  tenantId: string,
  repository: AssetsRepository,
): Promise<string | undefined> {
  const direct = normalizeOptionalString(binding.serviceAssetRef);
  if (direct && await repository.getServiceAsset(tenantId, direct)) return direct;
  const address = normalizeOptionalString(binding.domainName ?? binding.domain)?.toLowerCase();
  if (!address || !binding.port || !binding.protocol) return undefined;
  const identityKey = serviceAssetIdentityKey({ address, port: binding.port, protocol: binding.protocol as NormalizedDiscoveredServiceAssetDto['protocol'] });
  return serviceAssetIds.get(identityKey) ?? (await repository.findServiceAssetByIdentity(tenantId, { address, port: binding.port, protocol: binding.protocol }))?.id;
}

async function resolveDiscoveredSiteServiceAssetId(
  siteAsset: NormalizedDiscoveredSiteAssetDto,
  serviceAssetIds: Map<string, string>,
  tenantId: string,
  repository: AssetsRepository,
): Promise<string | undefined> {
  const direct = normalizeOptionalString(siteAsset.serviceAssetRef);
  if (direct && await repository.getServiceAsset(tenantId, direct)) return direct;
  return direct ? serviceAssetIds.get(direct) : undefined;
}

function resolveDiscoveredSiteAssetId(
  siteAsset: NormalizedDiscoveredSiteAssetDto,
  siteAssetIds: Map<string, string>,
): string | undefined {
  const direct = normalizeOptionalString(siteAsset.siteAssetRef);
  if (direct && siteAssetIds.has(direct)) return siteAssetIds.get(direct);
  return siteAssetIds.get(siteAssetIdentityKey(siteAsset));
}

async function resolveBindingSiteAssetId(
  binding: NormalizedDiscoveredBindingDto,
  siteAssetIds: Map<string, string>,
  tenantId: string,
  repository: AssetsRepository,
): Promise<string | undefined> {
  const direct = normalizeOptionalString(binding.siteAssetRef);
  if (direct && await repository.getSiteAsset(tenantId, direct)) return direct;
  if (direct && siteAssetIds.has(direct)) return siteAssetIds.get(direct);
  const domain = normalizeOptionalString(binding.domainName ?? binding.domain)?.toLowerCase();
  if (!domain) return undefined;
  const identityKey = siteAssetIdentityKey({
    siteName: domain,
    hostHeader: domain,
    port: binding.port,
    bindingInformation: binding.port && binding.protocol ? `*:${binding.port}:${domain}` : undefined,
  });
  return siteAssetIds.get(identityKey);
}

function resolveBindingManagedTargetId(
  binding: NormalizedDiscoveredBindingDto,
  siteAssetId: string | undefined,
  managedTargetIds: Map<string, string>,
): string | undefined {
  const siteAssetRef = normalizeOptionalString(binding.siteAssetRef);
  if (siteAssetRef && managedTargetIds.has(`site-asset-ref:${siteAssetRef}`)) return managedTargetIds.get(`site-asset-ref:${siteAssetRef}`);
  if (siteAssetId && managedTargetIds.has(`site-asset-id:${siteAssetId}`)) return managedTargetIds.get(`site-asset-id:${siteAssetId}`);
  return undefined;
}

function collectManualConflicts(resourceType: 'host' | 'service' | 'service_asset' | 'binding', resourceId: string, sourceSnapshotId: string, current: Record<string, unknown>, discovered: Record<string, unknown>, fields: string[]) {
  return fields.flatMap((field) => {
    if (current[field] === undefined || discovered[field] === undefined || sameValue(current[field], discovered[field])) return [];
    return [{ resourceType, resourceId, field, currentValue: current[field], discoveredValue: discovered[field], sourceSnapshotId }];
  });
}

function pickChangedAutoFields(current: Record<string, unknown>, discovered: Record<string, unknown>, fields: string[]): Record<string, unknown> {
  const patch: Record<string, unknown> = {};
  for (const field of fields) {
    if (discovered[field] === undefined) continue;
    if (!sameValue(current[field], discovered[field])) patch[field] = discovered[field];
  }
  return patch;
}

function sameValue(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

function readNested(value: unknown, path: string[]): unknown {
  let current = value;
  for (const key of path) {
    if (!current || typeof current !== 'object' || Array.isArray(current)) return undefined;
    current = (current as Record<string, unknown>)[key];
  }
  return current;
}

function normalizeOptionalString(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

function normalizeFingerprintOrUndefined(value: string | undefined, field: string): string | undefined {
  const normalized = normalizeOptionalString(value)?.toLowerCase();
  if (normalized !== undefined && !/^[0-9a-f]{64}$/.test(normalized)) {
    throw new AppError('VALIDATION_FAILED', `${field} 必须是 64 位 sha256 hex`, { field });
  }
  return normalized;
}

function readStringMetadata(binding: CertificateBindingDto, field: string): string | undefined {
  const value = binding.metadata[field];
  return typeof value === 'string' ? value : undefined;
}

function toRecord(value: object): Record<string, unknown> {
  return value as Record<string, unknown>;
}
