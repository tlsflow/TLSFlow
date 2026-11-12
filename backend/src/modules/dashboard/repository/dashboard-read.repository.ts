import type { PageAuthorizationFilter } from '../../../common/pagination/pagination.js';
import type { DatabasePort } from '../../../database/database-port.js';
import type { AuditLogEntity } from '../../../persistence/entities/audit-log.entity.js';
import type { AgentRegistration } from '../../agents/schema/agents.schema.js';
import type { CertificateBindingDto } from '../../bindings/dto/bindings.dto.js';
import type { CertificateAssetEntity, CertificateVersionEntity } from '../../certificates/schema/certificates.schema.js';
import { mapAgentHealth, mapNetworkDeviceHealth } from '../../devices/domain/managed-device-projection.js';
import type { ManagedDeviceSummaryDto } from '../../devices/dto/devices.dto.js';
import type { GatewayDto, GatewayReachabilityDto, GatewayZoneDto } from '../../gateways/dto/gateways.dto.js';
import { isObservationStale, readPositiveSeconds } from '../../../shared/observation-freshness.js';

export interface DashboardReadAuthorizations {
  readonly applicationAssets: PageAuthorizationFilter;
  readonly certificateAssets: PageAuthorizationFilter;
  readonly certificateVersions: PageAuthorizationFilter;
  readonly bindings: PageAuthorizationFilter;
  readonly agents: PageAuthorizationFilter;
  readonly gateways: PageAuthorizationFilter;
  readonly managedDevices: PageAuthorizationFilter;
}

export interface DashboardReadModel {
  readonly applicationCount: number;
  readonly validCertificateCount: number;
  readonly expiringCertificateCount: number;
  readonly activeAgentCount: number;
  readonly activeGatewayCount: number;
  readonly managedBindingCount: number;
  readonly applicationAssets: DashboardApplicationAsset[];
  readonly certificateAssets: CertificateAssetEntity[];
  readonly certificateVersions: CertificateVersionEntity[];
  readonly bindings: CertificateBindingDto[];
  readonly bindingCountsByVersionId: ReadonlyMap<string, number>;
  readonly agents: AgentRegistration[];
  readonly gateways: GatewayDto[];
  readonly gatewayZones: GatewayZoneDto[];
  readonly gatewayReachability: GatewayReachabilityDto[];
  readonly managedDevices: DashboardManagedDevicePage;
  readonly auditCandidates: AuditLogEntity[];
}

export interface DashboardManagedDevicePage {
  readonly total: number;
  readonly items: ManagedDeviceSummaryDto[];
}

export interface DashboardApplicationAsset {
  readonly id: string;
  readonly displayName?: string;
  readonly address: string;
  readonly port: number;
  readonly protocol: string;
  readonly platform?: string;
  readonly status: string;
  readonly updatedAt: string;
  readonly lastDiscoveredAt?: string;
  readonly currentCertificate?: { notAfter?: string };
}

const STATUS_LIMIT = 80;
const CERTIFICATE_STATUS_LIMIT = 12;
// 仪表盘最终只展示 8 条审计。候选窗口需要给对象授权过滤留出余量，
// 但绝不能读取租户的全部审计历史，否则响应时间会随着历史数据无限增长。
export const DASHBOARD_AUDIT_CANDIDATE_LIMIT = 256;
const DASHBOARD_AGENT_IDENTITY_SQL = `coalesce(
  case
    when nullif(trim(payload #>> '{descriptor,machineId}'), '') is not null
    then lower(coalesce(nullif(trim(payload->>'role'), ''), 'full_agent'))
      || ':machine:' || trim(payload #>> '{descriptor,machineId}')
  end,
  case
    when nullif(trim(payload #>> '{descriptor,hostname}'), '') is not null
    then lower(coalesce(nullif(trim(payload->>'role'), ''), 'full_agent'))
      || ':' || lower(trim(payload #>> '{descriptor,hostname}'))
  end,
  nullif(trim(payload->>'agentKey'), ''),
  document_id
)`;

/**
 * 仪表盘是读模型，不应借用页面列表接口：列表接口会补全详情投影并把全量数据搬到
 * Node 进程。这里将计数、排序和上限都放到数据库，仍使用调用方已经解析的对象授权。
 */
export class DashboardReadRepository {
  constructor(private readonly db: DatabasePort) {}

  async load(input: {
    tenantId: string;
    nowIso: string;
    authorizations: DashboardReadAuthorizations;
    includeAudits: boolean;
  }): Promise<DashboardReadModel> {
    const [
      applicationSummary,
      certificateSummary,
      bindingSummary,
      agentSummary,
      gatewaySummary,
      applicationAssets,
      certificateRows,
      bindings,
      bindingCountsByVersionId,
      agents,
      gateways,
      managedDevices,
      auditCandidates,
    ] = await Promise.all([
      this.loadApplicationSummary(input.tenantId, input.authorizations.applicationAssets),
      this.loadCertificateSummary(input.tenantId, input.nowIso, input.authorizations.certificateVersions),
      this.loadBindingSummary(input.tenantId, input.authorizations.bindings),
      this.loadAgentSummary(input.tenantId, input.authorizations.agents),
      this.loadGatewaySummary(input.tenantId, input.authorizations.gateways),
      this.loadApplicationAssets(input.tenantId, input.authorizations.applicationAssets),
      this.loadCertificateRows(input.tenantId, input.authorizations.certificateAssets, input.authorizations.certificateVersions),
      this.loadBindings(input.tenantId, input.authorizations.bindings),
      this.loadBindingCounts(input.tenantId, input.authorizations.bindings),
      this.loadAgents(input.tenantId, input.authorizations.agents),
      this.loadGateways(input.tenantId, input.authorizations.gateways),
      this.loadManagedDevices(input.tenantId, input.nowIso, input.authorizations.managedDevices),
      input.includeAudits ? this.loadAuditCandidates(input.tenantId) : Promise.resolve([]),
    ]);
    const [gatewayZones, gatewayReachability] = await Promise.all([
      this.loadGatewayZones(input.tenantId, gateways.map((gateway) => gateway.id)),
      this.loadGatewayReachability(input.tenantId, gateways.map((gateway) => gateway.id)),
    ]);

    return {
      applicationCount: applicationSummary.count,
      validCertificateCount: certificateSummary.validCount,
      expiringCertificateCount: certificateSummary.expiringCount,
      managedBindingCount: bindingSummary.count,
      activeAgentCount: agentSummary.count,
      activeGatewayCount: gatewaySummary.count,
      applicationAssets,
      certificateAssets: certificateRows.map((row) => row.asset),
      certificateVersions: certificateRows.flatMap((row) => row.version ? [row.version] : []),
      bindings,
      bindingCountsByVersionId,
      agents,
      gateways,
      gatewayZones,
      gatewayReachability,
      managedDevices,
      auditCandidates,
    };
  }

  private async loadApplicationSummary(tenantId: string, authorization: PageAuthorizationFilter): Promise<{ count: number }> {
    const query = new SqlQuery();
    const tenant = query.param(tenantId);
    const authorizationSql = query.authorization(authorization, 'asset', {
      tenantId: 'asset.tenant_id',
      environment: 'asset.environment',
      tags: 'asset.tags',
    });
    const result = await this.db.query<{ count: string }>(`
      select count(*)::text as count
        from pg_service_assets asset
       where asset.tenant_id = ${tenant}
         and asset.deleted_at is null
         and asset.asset_kind <> 'DEVICE'
         ${authorizationSql}
    `, query.params);
    return { count: numberValue(result.rows[0]?.count) };
  }

  private async loadCertificateSummary(tenantId: string, nowIso: string, authorization: PageAuthorizationFilter): Promise<{ validCount: number; expiringCount: number }> {
    const query = new SqlQuery();
    const tenant = query.param(tenantId);
    const now = query.param(nowIso);
    const warningEnd = query.param(new Date(Date.parse(nowIso) + 15 * 86_400_000).toISOString());
    const authorizationSql = query.authorization(authorization, 'version', { tenantId: 'version.tenant_id' });
    const result = await this.db.query<{ valid_count: string; expiring_count: string }>(`
      select
        count(*) filter (where version.not_after > ${now}::timestamptz)::text as valid_count,
        count(distinct coalesce(nullif(lower(trim(asset.primary_domain)), ''), nullif(lower(trim(version.common_name)), ''))) filter (where version.not_after > ${now}::timestamptz and version.not_after <= ${warningEnd}::timestamptz)::text as expiring_count
        from pg_certificate_versions version
        left join pg_certificate_assets asset
          on asset.id = version.certificate_asset_id
         and asset.tenant_id = version.tenant_id
       where version.tenant_id = ${tenant}
         and version.status = 'active'
         ${authorizationSql}
    `, query.params);
    return {
      validCount: numberValue(result.rows[0]?.valid_count),
      expiringCount: numberValue(result.rows[0]?.expiring_count),
    };
  }

  private async loadBindingSummary(tenantId: string, authorization: PageAuthorizationFilter): Promise<{ count: number }> {
    const query = new SqlQuery();
    const tenant = query.param(tenantId);
    const authorizationSql = query.authorization(authorization, 'binding', { tenantId: 'binding.tenant_id' });
    const result = await this.db.query<{ count: string }>(`
      select count(*)::text as count
        from pg_certificate_bindings binding
       where binding.tenant_id = ${tenant}
         and binding.deleted_at is null
         and binding.status = 'MANAGED'
         ${authorizationSql}
    `, query.params);
    return { count: numberValue(result.rows[0]?.count) };
  }

  private async loadAgentSummary(tenantId: string, authorization: PageAuthorizationFilter): Promise<{ count: number }> {
    const query = new SqlQuery();
    const tenant = query.param(tenantId);
    const authorizationSql = query.authorization(authorization, 'agent', {
      tenantId: "agent.payload->>'tenantId'",
      zoneId: "agent.payload->>'zone'",
      id: 'agent.document_id',
    });
    const result = await this.db.query<{ count: string }>(`
      with visible_agents as (
        select agent.document_id, agent.payload, agent.updated_at
          from pg_documents agent
         where agent.namespace = 'agents:registrations'
           and agent.payload->>'tenantId' = ${tenant}
           ${authorizationSql}
      ), current_agents as (
        select payload,
               row_number() over (
                 partition by ${DASHBOARD_AGENT_IDENTITY_SQL}
                 order by coalesce(nullif(payload->>'updatedAt', ''), '') desc,
                          updated_at desc,
                          document_id desc
               ) as dashboard_row_no
          from visible_agents
      )
      select count(*)::text as count
        from current_agents
       where dashboard_row_no = 1
         and payload->>'status' = 'ONLINE'
    `, query.params);
    return { count: numberValue(result.rows[0]?.count) };
  }

  private async loadGatewaySummary(tenantId: string, authorization: PageAuthorizationFilter): Promise<{ count: number }> {
    const query = new SqlQuery();
    const tenant = query.param(tenantId);
    const authorizationSql = query.authorization(authorization, 'gateway', { tenantId: 'gateway.tenant_id' });
    const result = await this.db.query<{ count: string }>(`
      select count(*)::text as count
        from pg_gateways gateway
       where gateway.tenant_id = ${tenant}
         and gateway.status = 'online'
         ${authorizationSql}
    `, query.params);
    return { count: numberValue(result.rows[0]?.count) };
  }

  private async loadApplicationAssets(tenantId: string, authorization: PageAuthorizationFilter): Promise<DashboardApplicationAsset[]> {
    const query = new SqlQuery();
    const tenant = query.param(tenantId);
    const limit = query.param(STATUS_LIMIT);
    const authorizationSql = query.authorization(authorization, 'asset', {
      tenantId: 'asset.tenant_id',
      environment: 'asset.environment',
      tags: 'asset.tags',
    });
    const result = await this.db.query<ApplicationAssetRow>(`
      select
        asset.id, asset.display_name, asset.address, asset.port, asset.protocol, asset.platform,
        asset.status, asset.updated_at, asset.last_discovered_at,
        (
          select version.not_after
            from pg_certificate_bindings binding
            join pg_certificate_versions version
              on version.tenant_id = binding.tenant_id
             and version.id = coalesce(binding.local_certificate_version_id, binding.certificate_version_id, binding.target_certificate_version_id)
           where binding.tenant_id = asset.tenant_id
             and binding.service_asset_id = asset.id
             and binding.deleted_at is null
             and version.status = 'active'
           order by coalesce(binding.last_verified_at, binding.last_deployed_at, binding.checked_at, binding.updated_at) desc nulls last
           limit 1
        ) as current_not_after
        from pg_service_assets asset
       where asset.tenant_id = ${tenant}
         and asset.deleted_at is null
         and asset.asset_kind <> 'DEVICE'
         ${authorizationSql}
       order by
         case asset.status
           when 'UNREACHABLE' then 0
           when 'STALE' then 1
           when 'INACTIVE' then 1
           when 'DISABLED' then 2
           when 'RETIRED' then 2
           when 'DELETED' then 2
           when 'ACTIVE' then 4
           else 3
         end,
         coalesce(asset.last_discovered_at, asset.updated_at) desc
       limit ${limit}
    `, query.params);
    return result.rows.map(toApplicationAsset);
  }

  private async loadCertificateRows(
    tenantId: string,
    assetAuthorization: PageAuthorizationFilter,
    versionAuthorization: PageAuthorizationFilter,
  ): Promise<Array<{ asset: CertificateAssetEntity; version?: CertificateVersionEntity }>> {
    const query = new SqlQuery();
    const tenant = query.param(tenantId);
    const assetAuthorizationSql = query.authorization(assetAuthorization, 'asset', { tenantId: 'asset.tenant_id', tags: 'asset.tags' });
    const versionAuthorizationSql = query.authorization(versionAuthorization, 'version', { tenantId: 'version.tenant_id' });
    const limit = query.param(CERTIFICATE_STATUS_LIMIT);
    const result = await this.db.query<CertificateStatusRow>(`
      with visible_versions as (
        select version.*,
               row_number() over (
                 partition by version.certificate_asset_id
                 order by version.not_after desc, version.version_no desc, version.created_at desc
               ) as dashboard_row_no
          from pg_certificate_versions version
         where version.tenant_id = ${tenant}
           and version.status = 'active'
           ${versionAuthorizationSql}
      )
      select
        asset.id as asset_id, asset.tenant_id as asset_tenant_id, asset.name as asset_name,
        asset.primary_domain, asset.sans as asset_sans, asset.source_type as asset_source_type,
        asset.current_version_id, asset.status as asset_status, asset.tags as asset_tags,
        asset.created_by as asset_created_by, asset.created_at as asset_created_at, asset.updated_at as asset_updated_at,
        version.id as version_id, version.tenant_id as version_tenant_id,
        version.certificate_asset_id, version.version_no, version.common_name, version.sans as version_sans,
        version.issuer, version.subject, version.serial_number, version.not_before, version.not_after,
        version.fingerprint_sha256, version.public_key_fingerprint_sha256, version.public_key_algorithm,
        version.signature_algorithm, version.leaf_storage_ref, version.private_key_secret_ref,
        version.issuing_ca_id, version.certificate_request_id, version.certificate_profile_version_id,
        version.key_reference_id, version.key_custody_mode, version.chain_certificate_refs, version.chain_order,
        version.chain_diagnostics, version.chain_status, version.deployable, version.source_type as version_source_type,
        version.status as version_status, version.activation_state, version.created_by as version_created_by,
        version.created_at as version_created_at
        from pg_certificate_assets asset
        left join visible_versions version
          on version.certificate_asset_id = asset.id
         and version.dashboard_row_no = 1
       where asset.tenant_id = ${tenant}
         and asset.status = 'active'
         ${assetAuthorizationSql}
       order by
         case
           when version.id is null then 3
           when version.not_after < now() then 0
           when version.not_after <= now() + interval '3 days' then 1
           when version.not_after <= now() + interval '15 days' then 2
           else 4
         end,
         version.not_after asc nulls last,
         asset.updated_at desc
       limit ${limit}
    `, query.params);
    return result.rows.map(toCertificateStatusRow);
  }

  private async loadBindings(tenantId: string, authorization: PageAuthorizationFilter): Promise<CertificateBindingDto[]> {
    const query = new SqlQuery();
    const tenant = query.param(tenantId);
    const limit = query.param(CERTIFICATE_STATUS_LIMIT);
    const authorizationSql = query.authorization(authorization, 'binding', { tenantId: 'binding.tenant_id' });
    const result = await this.db.query<BindingRow>(`
      select binding.id, binding.tenant_id, binding.certificate_version_id
        from pg_certificate_bindings binding
       where binding.tenant_id = ${tenant}
         and binding.deleted_at is null
         ${authorizationSql}
       order by binding.updated_at desc
       limit ${limit}
    `, query.params);
    return result.rows.map((row) => ({
      id: row.id,
      tenantId: row.tenant_id,
      certificateVersionId: row.certificate_version_id ?? undefined,
    } as CertificateBindingDto));
  }

  private async loadBindingCounts(tenantId: string, authorization: PageAuthorizationFilter): Promise<ReadonlyMap<string, number>> {
    const query = new SqlQuery();
    const tenant = query.param(tenantId);
    const authorizationSql = query.authorization(authorization, 'binding', { tenantId: 'binding.tenant_id' });
    const result = await this.db.query<{ certificate_version_id: string; count: string }>(`
      select binding.certificate_version_id, count(*)::text as count
        from pg_certificate_bindings binding
       where binding.tenant_id = ${tenant}
         and binding.deleted_at is null
         and binding.certificate_version_id is not null
         ${authorizationSql}
       group by binding.certificate_version_id
    `, query.params);
    return new Map(result.rows.map((row) => [row.certificate_version_id, numberValue(row.count)]));
  }

  private async loadAgents(tenantId: string, authorization: PageAuthorizationFilter): Promise<AgentRegistration[]> {
    const query = new SqlQuery();
    const tenant = query.param(tenantId);
    const limit = query.param(STATUS_LIMIT);
    const authorizationSql = query.authorization(authorization, 'agent', {
      tenantId: "agent.payload->>'tenantId'",
      zoneId: "agent.payload->>'zone'",
      id: 'agent.document_id',
    });
    const result = await this.db.query<DocumentRow>(`
      with visible_agents as (
        select agent.document_id, agent.payload, agent.updated_at
          from pg_documents agent
         where agent.namespace = 'agents:registrations'
           and agent.payload->>'tenantId' = ${tenant}
           ${authorizationSql}
      ), current_agents as (
        select document_id, payload, updated_at,
               row_number() over (
                 partition by ${DASHBOARD_AGENT_IDENTITY_SQL}
                 order by coalesce(nullif(payload->>'updatedAt', ''), '') desc,
                          updated_at desc,
                          document_id desc
               ) as dashboard_row_no
          from visible_agents
      )
      select document_id, payload
        from current_agents agent
       where agent.dashboard_row_no = 1
       order by
         case agent.payload->>'status'
           when 'OFFLINE' then 0
           when 'DISABLED' then 2
           when 'REVOKED' then 2
           when 'ONLINE' then 4
           else 3
         end,
         coalesce(agent.payload->>'updatedAt', '') desc
       limit ${limit}
    `, query.params);
    return result.rows.map((row) => toAgent(row.document_id, row.payload));
  }

  private async loadGateways(tenantId: string, authorization: PageAuthorizationFilter): Promise<GatewayDto[]> {
    const query = new SqlQuery();
    const tenant = query.param(tenantId);
    const limit = query.param(STATUS_LIMIT);
    const authorizationSql = query.authorization(authorization, 'gateway', { tenantId: 'gateway.tenant_id' });
    const result = await this.db.query<GatewayRow>(`
      select gateway.id, gateway.tenant_id, gateway.agent_id, gateway.zone_ids, gateway.status,
             gateway.last_heartbeat_at, gateway.updated_at
        from pg_gateways gateway
       where gateway.tenant_id = ${tenant}
         ${authorizationSql}
       order by
         case gateway.status
           when 'offline' then 0
           when 'disabled' then 2
           when 'revoked' then 2
           when 'online' then 4
           else 3
         end,
         coalesce(gateway.last_heartbeat_at, gateway.updated_at) desc
       limit ${limit}
    `, query.params);
    return result.rows.map(toGateway);
  }

  private async loadGatewayZones(tenantId: string, gatewayIds: readonly string[]): Promise<GatewayZoneDto[]> {
    if (gatewayIds.length === 0) return [];
    const result = await this.db.query<GatewayZoneRow>(`
      select distinct zone.id, zone.tenant_id, zone.name
        from pg_gateway_zones zone
        join pg_gateways gateway
          on gateway.tenant_id = zone.tenant_id
         and exists (
           select 1
             from jsonb_array_elements_text(gateway.zone_ids) as gateway_zone(id)
            where gateway_zone.id = zone.id
         )
       where zone.tenant_id = $1
         and gateway.id = any($2::text[])
    `, [tenantId, gatewayIds]);
    return result.rows.map((row) => ({ id: row.id, tenantId: row.tenant_id, name: row.name } as GatewayZoneDto));
  }

  private async loadGatewayReachability(tenantId: string, gatewayIds: readonly string[]): Promise<GatewayReachabilityDto[]> {
    if (gatewayIds.length === 0) return [];
    const result = await this.db.query<GatewayReachabilityRow>(`
      select distinct on (reachability.gateway_id)
             reachability.gateway_id, reachability.latency_ms, reachability.checked_at
        from pg_gateway_reachability reachability
       where reachability.tenant_id = $1
         and reachability.gateway_id = any($2::text[])
       order by reachability.gateway_id, reachability.checked_at desc
    `, [tenantId, gatewayIds]);
    return result.rows.map((row) => ({
      gatewayId: row.gateway_id,
      latencyMs: row.latency_ms ?? undefined,
      checkedAt: isoText(row.checked_at),
    } as GatewayReachabilityDto));
  }

  /**
   * 仪表盘只需要设备状态块的摘要字段，不能调用设备列表页的完整投影。
   * 后者会扫描版本、升级、能力快照和站点计数，记录增长后会拖慢仪表盘首屏。
   */
  private async loadManagedDevices(
    tenantId: string,
    nowIso: string,
    authorization: PageAuthorizationFilter,
  ): Promise<DashboardManagedDevicePage> {
    const query = new SqlQuery();
    const tenant = query.param(tenantId);
    const limit = query.param(STATUS_LIMIT);
    const authorizationSql = query.authorization(authorization, 'host', {
      tenantId: 'host.tenant_id',
      id: 'host.id',
      environment: 'host.environment',
      zoneId: 'host.zone_id',
      tags: 'host.tags',
    });
    const result = await this.db.query<DashboardManagedDeviceRow>(`
      with visible_hosts as (
        select host.id, host.tenant_id, host.display_name, host.hostname, host.primary_ip,
               host.os_type, host.os_name, host.os_version, host.management_mode,
               host.status as host_status, host.last_discovered_at, host.agent_id
          from pg_hosts host
         where host.tenant_id = ${tenant}
           and host.deleted_at is null
           and (
             host.agent_id is not null
             or exists (
               select 1
                 from pg_device_assets device
                where device.tenant_id = host.tenant_id
                  and device.host_id = host.id
             )
           )
           ${authorizationSql}
      ), projected as (
        select host.*,
               agent.payload as agent_payload,
               heartbeat.received_at as agent_last_heartbeat_at,
               device.device_family, device.product_name, device.product_family,
               device.software_version as device_software_version,
               device.software_build as device_software_build,
               device.support_tier, device.last_discovered_at as device_last_discovered_at,
               device.last_error_code, device.metadata as device_metadata,
               service.address as device_address,
               plugin.plugin_version as device_control_version,
               liveness.status as liveness_signal_status,
               liveness.last_observed_at as liveness_signal_last_observed_at
          from visible_hosts host
          left join pg_documents agent
            on agent.namespace = 'agents:registrations'
           and agent.document_id = host.agent_id
           and agent.payload->>'tenantId' = host.tenant_id
          left join lateral (
            select heartbeat.payload->>'receivedAt' as received_at
              from pg_documents heartbeat
             where heartbeat.namespace = 'agents:heartbeats'
               and heartbeat.payload->>'tenantId' = host.tenant_id
               and heartbeat.payload->>'agentId' = host.agent_id
             order by heartbeat.payload->>'receivedAt' desc
             limit 1
          ) heartbeat on host.agent_id is not null
          left join lateral (
            select device.*
              from pg_device_assets device
             where device.tenant_id = host.tenant_id
               and device.host_id = host.id
             order by device.updated_at desc, device.service_asset_id desc
             limit 1
          ) device on true
          left join pg_service_assets service
            on service.tenant_id = device.tenant_id
           and service.id = device.service_asset_id
           and service.deleted_at is null
          left join unified_plugin_versions plugin on plugin.id = device.plugin_version_id
          left join pg_device_liveness_signals liveness
            on liveness.tenant_id = host.tenant_id
           and liveness.resource_type = case when host.agent_id is not null then 'AGENT' else 'DEVICE' end
           and liveness.resource_id = coalesce(host.agent_id, host.id)
           and liveness.signal_type = case when host.agent_id is not null then 'HEARTBEAT' else 'MANAGEMENT_TCP' end
      ), ranked as (
        select projected.*,
               count(*) over()::int as total_count,
               case
                 when agent_id is not null and liveness_signal_status = 'FAILED' then 0
                 when agent_id is null and (liveness_signal_status = 'FAILED' or last_error_code is not null) then 0
                 when upper(host_status) in ('OFFLINE', 'UNREACHABLE', 'ERROR') then 0
                 when upper(host_status) in ('UPGRADING', 'DEGRADED', 'STALE') then 1
                 when liveness_signal_status is null or liveness_signal_status = 'UNKNOWN' then 2
                 else 4
               end as dashboard_health_rank
          from projected
      )
      select *
        from ranked
       order by dashboard_health_rank,
                coalesce(agent_last_heartbeat_at, device_last_discovered_at::text, last_discovered_at::text) desc nulls last,
                id
       limit ${limit}
    `, query.params);
    return {
      total: numberValue(result.rows[0]?.total_count),
      items: result.rows.map((row) => toDashboardManagedDevice(row, nowIso)),
    };
  }

  private async loadAuditCandidates(tenantId: string): Promise<AuditLogEntity[]> {
    const result = await this.db.query<DocumentRow>(`
      select audit.document_id, audit.payload
        from pg_documents audit
       where audit.namespace = 'security.audit_logs'
         and audit.payload->>'tenantId' = $1
         and audit.payload->>'eventType' <> 'secret.used'
         and not (
           audit.payload->>'eventType' = 'permission.denied'
           and audit.payload->'detail'->>'reason' in ('no allow policy', 'no object grant')
         )
       order by audit.updated_at desc
       limit $2
    `, [tenantId, DASHBOARD_AUDIT_CANDIDATE_LIMIT]);
    return result.rows.map((row) => ({ ...asRecord(row.payload), id: row.document_id }) as AuditLogEntity);
  }
}

class SqlQuery {
  readonly params: unknown[] = [];

  param(value: unknown): string {
    this.params.push(value);
    return `$${this.params.length}`;
  }

  authorization(
    authorization: PageAuthorizationFilter,
    alias: string,
    fields: { tenantId: string; id?: string; environment?: string; zoneId?: string; tags?: string },
  ): string {
    if (authorization.unrestricted) return '';
    const allowed = [
      this.idCondition(alias, authorization.objectIds, fields.id),
      ...authorization.dynamicConditions?.map((condition) => this.dynamicCondition(condition, fields)) ?? [],
    ].filter((value): value is string => Boolean(value));
    if (authorization.empty || allowed.length === 0) return 'and false';

    if (authorization.deniedDynamicConditions?.some((condition) => hasUnsupportedDynamicCondition(condition, fields))) {
      return 'and false';
    }
    const denied = [
      this.idCondition(alias, authorization.deniedObjectIds, fields.id),
      ...authorization.deniedDynamicConditions?.map((condition) => this.dynamicCondition(condition, fields)) ?? [],
    ].filter((value): value is string => Boolean(value));
    const allowedSql = `and (${allowed.join(' or ')})`;
    return denied.length ? `${allowedSql} and not (${denied.join(' or ')})` : allowedSql;
  }

  private idCondition(alias: string, ids: readonly string[] | undefined, idField?: string): string | undefined {
    if (!ids?.length) return undefined;
    return `${idField ?? `${alias}.id`} = any(${this.param(ids)}::text[])`;
  }

  private dynamicCondition(condition: Record<string, unknown>, fields: { tenantId: string; environment?: string; zoneId?: string; tags?: string }): string {
    const clauses = Object.entries(condition)
      .map(([key, expected]) => this.dynamicClause(key, expected, fields))
      .filter((value): value is string => Boolean(value));
    const unsupported = Object.entries(condition).some(([key, expected]) => {
      if (expected === undefined || expected === null || expected === '*') return false;
      return !dynamicField(key, fields);
    });
    if (unsupported) return 'false';
    return clauses.length ? `(${clauses.join(' and ')})` : 'true';
  }

  private dynamicClause(key: string, expected: unknown, fields: { tenantId: string; environment?: string; zoneId?: string; tags?: string }): string | undefined {
    if (expected === undefined || expected === null || expected === '*') return undefined;
    const field = dynamicField(key, fields);
    if (!field) return undefined;
    const values = Array.isArray(expected) ? expected : [expected];
    const textValues = values.map(String);
    if (field.kind === 'tags') {
      return `exists (select 1 from jsonb_array_elements_text(coalesce(${field.sql}, '[]'::jsonb)) as dashboard_tag where dashboard_tag = any(${this.param(textValues)}::text[]))`;
    }
    return `${field.sql} = any(${this.param(textValues)}::text[])`;
  }
}

function dynamicField(
  key: string,
  fields: { tenantId: string; environment?: string; zoneId?: string; tags?: string },
): { sql: string; kind: 'scalar' | 'tags' } | undefined {
  if (key === 'tenantId') return { sql: fields.tenantId, kind: 'scalar' };
  if (key === 'environment' && fields.environment) return { sql: fields.environment, kind: 'scalar' };
  if (key === 'zoneId' && fields.zoneId) return { sql: fields.zoneId, kind: 'scalar' };
  if ((key === 'tag' || key === 'assetTag') && fields.tags) return { sql: fields.tags, kind: 'tags' };
  return undefined;
}

function hasUnsupportedDynamicCondition(
  condition: Record<string, unknown>,
  fields: { tenantId: string; environment?: string; zoneId?: string; tags?: string },
): boolean {
  return Object.entries(condition).some(([key, expected]) => (
    expected !== undefined
    && expected !== null
    && expected !== '*'
    && !dynamicField(key, fields)
  ));
}

type ApplicationAssetRow = {
  id: string;
  display_name?: string | null;
  address: string;
  port: number;
  protocol: string;
  platform?: string | null;
  status: string;
  updated_at: string | Date;
  last_discovered_at?: string | Date | null;
  current_not_after?: string | Date | null;
};

type CertificateStatusRow = Record<string, unknown>;
type BindingRow = { id: string; tenant_id: string; certificate_version_id?: string | null };
type DocumentRow = { document_id: string; payload: unknown };
type GatewayRow = { id: string; tenant_id: string; agent_id: string; zone_ids: unknown; status: string; last_heartbeat_at?: string | Date | null; updated_at: string | Date };
type GatewayZoneRow = { id: string; tenant_id: string; name: string };
type GatewayReachabilityRow = { gateway_id: string; latency_ms?: number | null; checked_at: string | Date };
type DashboardManagedDeviceRow = {
  id: string;
  display_name?: string | null;
  hostname?: string | null;
  primary_ip?: string | null;
  os_type: string;
  os_name?: string | null;
  os_version?: string | null;
  management_mode: string;
  host_status: string;
  last_discovered_at?: string | Date | null;
  agent_id?: string | null;
  agent_payload?: unknown;
  agent_last_heartbeat_at?: string | Date | null;
  device_family?: string | null;
  product_name?: string | null;
  product_family?: string | null;
  device_software_version?: string | null;
  device_software_build?: string | null;
  support_tier?: string | null;
  device_last_discovered_at?: string | Date | null;
  last_error_code?: string | null;
  device_metadata?: unknown;
  device_address?: string | null;
  device_control_version?: string | null;
  liveness_signal_status?: string | null;
  liveness_signal_last_observed_at?: string | Date | null;
  total_count?: string | number | null;
};

function toApplicationAsset(row: ApplicationAssetRow): DashboardApplicationAsset {
  return {
    id: row.id,
    displayName: row.display_name ?? undefined,
    address: row.address,
    port: Number(row.port),
    protocol: row.protocol,
    platform: row.platform ?? undefined,
    status: row.status,
    updatedAt: isoText(row.updated_at),
    lastDiscoveredAt: row.last_discovered_at ? isoText(row.last_discovered_at) : undefined,
    currentCertificate: row.current_not_after ? { notAfter: isoText(row.current_not_after) } : undefined,
  };
}

function toCertificateStatusRow(row: CertificateStatusRow): { asset: CertificateAssetEntity; version?: CertificateVersionEntity } {
  const asset = {
    id: stringValue(row.asset_id),
    tenantId: stringValue(row.asset_tenant_id),
    name: stringValue(row.asset_name),
    primaryDomain: stringValue(row.primary_domain),
    sans: stringArray(row.asset_sans),
    sourceType: stringValue(row.asset_source_type),
    currentVersionId: optionalString(row.current_version_id),
    status: stringValue(row.asset_status),
    tags: stringArray(row.asset_tags),
    createdBy: stringValue(row.asset_created_by),
    createdAt: isoText(row.asset_created_at),
    updatedAt: isoText(row.asset_updated_at),
  } as CertificateAssetEntity;
  if (!row.version_id) return { asset };
  return {
    asset,
    version: {
      id: stringValue(row.version_id),
      tenantId: stringValue(row.version_tenant_id),
      certificateAssetId: stringValue(row.certificate_asset_id),
      versionNo: numberValue(row.version_no),
      commonName: optionalString(row.common_name),
      sans: stringArray(row.version_sans),
      issuer: asRecord(row.issuer) as unknown as CertificateVersionEntity['issuer'],
      subject: asRecord(row.subject) as unknown as CertificateVersionEntity['subject'],
      serialNumber: stringValue(row.serial_number),
      notBefore: isoText(row.not_before),
      notAfter: isoText(row.not_after),
      fingerprintSha256: stringValue(row.fingerprint_sha256),
      publicKeyFingerprintSha256: optionalString(row.public_key_fingerprint_sha256),
      publicKeyAlgorithm: stringValue(row.public_key_algorithm),
      signatureAlgorithm: stringValue(row.signature_algorithm),
      leafStorageRef: stringValue(row.leaf_storage_ref),
      privateKeySecretRef: optionalString(row.private_key_secret_ref),
      issuingCaId: optionalString(row.issuing_ca_id),
      certificateRequestId: optionalString(row.certificate_request_id),
      certificateProfileVersionId: optionalString(row.certificate_profile_version_id),
      keyReferenceId: optionalString(row.key_reference_id),
      keyCustodyMode: optionalString(row.key_custody_mode) as CertificateVersionEntity['keyCustodyMode'],
      chainCertificateRefs: stringArray(row.chain_certificate_refs),
      chainOrder: stringArray(row.chain_order),
      chainDiagnostics: stringArray(row.chain_diagnostics),
      chainStatus: stringValue(row.chain_status) as CertificateVersionEntity['chainStatus'],
      deployable: Boolean(row.deployable),
      sourceType: stringValue(row.version_source_type) as CertificateVersionEntity['sourceType'],
      activationState: optionalString(row.activation_state) as CertificateVersionEntity['activationState'],
      status: stringValue(row.version_status) as CertificateVersionEntity['status'],
      createdBy: stringValue(row.version_created_by),
      createdAt: isoText(row.version_created_at),
    },
  };
}

function toAgent(id: string, payload: unknown): AgentRegistration {
  return { ...asRecord(payload), id } as AgentRegistration;
}

function toGateway(row: GatewayRow): GatewayDto {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    agentId: row.agent_id,
    zoneIds: stringArray(row.zone_ids),
    status: row.status as GatewayDto['status'],
    lastHeartbeatAt: row.last_heartbeat_at ? isoText(row.last_heartbeat_at) : undefined,
    updatedAt: isoText(row.updated_at),
  } as GatewayDto;
}

function toDashboardManagedDevice(row: DashboardManagedDeviceRow, nowIso: string): ManagedDeviceSummaryDto {
  const agentPayload = asRecord(row.agent_payload);
  const descriptor = asRecord(agentPayload.descriptor);
  const isAgent = Boolean(row.agent_id);
  const isCloudService = String(asRecord(row.device_metadata).deviceCategory ?? '').toUpperCase() === 'CLOUD'
    || String(asRecord(row.device_metadata).livenessMode ?? '').toUpperCase() === 'DISCOVERY'
    || row.device_family?.toLowerCase().startsWith('cloud.') === true;
  const sourceStatus = isAgent
    ? optionalString(agentPayload.status) ?? row.host_status
    : row.last_error_code
      ? 'ERROR'
      : row.device_last_discovered_at
        ? 'DISCOVERED'
        : row.host_status;
  const lastContactAt = isAgent
    ? optionalIsoText(row.agent_last_heartbeat_at) ?? optionalString(asRecord(agentPayload.gateway).lastHeartbeatAt)
    : optionalIsoText(row.device_last_discovered_at) ?? optionalIsoText(row.last_discovered_at);
  const livenessStatus = isCloudService
    ? undefined
    : dashboardLivenessStatus(row.liveness_signal_status, row.liveness_signal_last_observed_at, isAgent, new Date(nowIso));
  const baseHealth = isAgent
    ? mapAgentHealth(sourceStatus, lastContactAt, new Date(nowIso))
    : mapNetworkDeviceHealth(
      sourceStatus,
      optionalString(row.last_error_code),
      optionalString(row.support_tier),
      optionalIsoText(row.device_last_discovered_at),
      new Date(nowIso),
    );
  const health = livenessStatus === 'OFFLINE'
    ? 'UNREACHABLE'
    : livenessStatus === 'UNKNOWN' && row.liveness_signal_status && baseHealth === 'HEALTHY'
      ? 'UNKNOWN'
      : baseHealth;
  const osType = (optionalString(descriptor.osType) ?? row.os_type).toUpperCase();

  return {
    id: row.id,
    displayName: optionalString(row.display_name) ?? optionalString(row.hostname) ?? optionalString(row.primary_ip) ?? row.id,
    category: isAgent ? 'SERVER' : isCloudService ? 'CLOUD' : 'NETWORK_APPLIANCE',
    productFamily: isAgent
      ? osType === 'WINDOWS'
        ? 'Windows Server'
        : osType === 'LINUX'
          ? 'Linux Server'
          : optionalString(row.os_name) ?? osType
      : optionalString(row.product_family) ?? optionalString(row.product_name) ?? optionalString(row.device_family) ?? 'Unknown',
    managementMethod: isAgent ? row.management_mode : 'PLUGIN',
    managementAddress: isAgent
      ? optionalString(row.primary_ip) ?? optionalString(row.hostname)
      : optionalString(row.device_address) ?? optionalString(row.primary_ip) ?? optionalString(row.hostname),
    livenessStatus,
    healthStatus: health,
    health,
    sourceStatus,
    softwareVersion: isAgent
      ? optionalString(descriptor.osVersion) ?? optionalString(row.os_version) ?? optionalString(row.os_name)
      : joinVersion(row.device_software_version, row.device_software_build),
    controlVersion: isAgent ? optionalString(descriptor.version) : optionalString(row.device_control_version),
    lastContactAt,
    applicationAssetCount: 0,
    capabilities: [],
    extensionType: isAgent ? 'AGENT' : 'NETWORK_APPLIANCE',
    agentId: isAgent ? row.agent_id ?? undefined : undefined,
    agentRole: isAgent ? optionalString(agentPayload.role) : undefined,
  };
}

function dashboardLivenessStatus(
  status: string | null | undefined,
  lastObservedAt: string | Date | null | undefined,
  isAgent: boolean,
  now: Date,
): ManagedDeviceSummaryDto['livenessStatus'] {
  if (status === 'FAILED') return 'OFFLINE';
  if (!status || status === 'UNKNOWN') return 'UNKNOWN';
  const observedAt = lastObservedAt instanceof Date ? lastObservedAt.toISOString() : lastObservedAt ?? undefined;
  const staleAfterSeconds = isAgent
    ? readPositiveSeconds('AGENT_OFFLINE_TIMEOUT_SECONDS', 60)
    : readPositiveSeconds('DEVICE_HEALTH_STALE_SECONDS', 60);
  if (!observedAt || isObservationStale(observedAt, staleAfterSeconds, now)) return 'UNKNOWN';
  return 'ONLINE';
}

function joinVersion(version: string | null | undefined, build: string | null | undefined): string | undefined {
  return [optionalString(version), optionalString(build)].filter((value): value is string => Boolean(value)).join(' ') || undefined;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.map(String) : [];
}

function stringValue(value: unknown): string {
  return typeof value === 'string' ? value : String(value ?? '');
}

function optionalString(value: unknown): string | undefined {
  const result = stringValue(value);
  return result || undefined;
}

function optionalIsoText(value: unknown): string | undefined {
  return value ? isoText(value) : undefined;
}

function numberValue(value: unknown): number {
  const result = Number(value);
  return Number.isFinite(result) ? result : 0;
}

function isoText(value: unknown): string {
  if (value instanceof Date) return value.toISOString();
  return stringValue(value);
}
