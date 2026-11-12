import type { DatabasePort } from '../../database/database-port.js';

export interface AssetGatewayRoute {
  targetId: string;
  assetId: string;
  gatewayId: string;
  name: string;
  host: string;
  port: number;
  kind: 'asset' | 'application';
}

/** 连接选择归属于资产，应用只有继承结果，不读取历史应用或网关绑定覆盖。 */
export async function listAssetGatewayRoutes(db: DatabasePort, tenantId: string): Promise<AssetGatewayRoute[]> {
  let result: { rows: Array<AssetGatewayRoute & Record<string, unknown>> };
  try {
    result = await db.query<AssetGatewayRoute & Record<string, unknown>>(`
    with owners as (
       select device.service_asset_id as asset_id, device.host_id,
              case when host.agent_id is not null
                then coalesce(nullif(agent.payload #>> '{descriptor,gatewayId}', ''), gateway_route.gateway_id, nullif(install_session_route.gateway_id, ''))
                else coalesce(nullif(device.gateway_id, ''), nullif(asset.metadata->>'gatewayId', ''))
              end as gateway_id,
              asset.display_name as name, asset.address as host, coalesce(device.management_port, asset.port) as port
         from pg_device_assets device
         join pg_service_assets asset on asset.tenant_id=device.tenant_id and asset.id=device.service_asset_id
         left join pg_hosts host on host.tenant_id=device.tenant_id and host.id=device.host_id
         left join pg_documents agent on agent.namespace='agents:registrations'
           and agent.document_id=host.agent_id and agent.payload->>'tenantId'=device.tenant_id
         left join lateral (
           select route.gateway_id
             from pg_agent_gateway_routes route
            where route.tenant_id=device.tenant_id
              and route.agent_key in (nullif(agent.payload->>'agentKey', ''), nullif(agent.payload #>> '{descriptor,agentKey}', ''))
            order by route.created_at desc
            limit 1
         ) gateway_route on true
         left join lateral (
           select nullif(session.payload->>'gatewayId', '') as gateway_id
             from pg_documents session
            where session.namespace='agents:installSessions'
              and session.payload->>'tenantId'=device.tenant_id
              and session.payload->>'agentKey' in (nullif(agent.payload->>'agentKey', ''), nullif(agent.payload #>> '{descriptor,agentKey}', ''))
            order by session.payload->>'createdAt' desc
            limit 1
         ) install_session_route on true
        where device.tenant_id=$1 and asset.deleted_at is null and asset.status not in ('DISABLED','DELETED')
          and nullif(case when host.agent_id is not null
            then coalesce(nullif(agent.payload #>> '{descriptor,gatewayId}', ''), gateway_route.gateway_id, nullif(install_session_route.gateway_id, ''))
            else coalesce(nullif(device.gateway_id, ''), nullif(asset.metadata->>'gatewayId', ''))
          end,'') is not null
     union all
       select agent.document_id as asset_id, host.id as host_id,
              nullif(agent.payload #>> '{descriptor,gatewayId}', '') as gateway_id,
              coalesce(host.display_name, host.hostname, agent.payload #>> '{descriptor,hostname}', agent.document_id) as name,
              coalesce(nullif(agent.payload #>> '{descriptor,ipAddress}', ''), host.primary_ip) as host,
              nullif(regexp_replace(agent.payload #>> '{descriptor,managementEndpoint}', '^.*:([0-9]+)/?$', '\\1'), '')::integer as port
         from pg_documents agent
         join pg_hosts host on host.tenant_id=$1 and host.agent_id=agent.document_id
        where agent.namespace='agents:registrations'
          and agent.payload->>'tenantId'=$1
          and host.deleted_at is null and host.status not in ('DISABLED','DELETED')
          and nullif(agent.payload #>> '{descriptor,gatewayId}', '') is not null
          and nullif(agent.payload #>> '{descriptor,managementEndpoint}', '') is not null
          and nullif(regexp_replace(agent.payload #>> '{descriptor,managementEndpoint}', '^.*:([0-9]+)/?$', '\\1'), '')::integer between 1 and 65535
     union all
       select asset.id as asset_id, null::text as host_id, asset.metadata->>'gatewayId' as gateway_id,
              asset.display_name as name, asset.address as host, asset.port as port
         from pg_service_assets asset
        where asset.tenant_id=$1 and asset.deleted_at is null and asset.status not in ('DISABLED','DELETED')
          and nullif(asset.metadata->>'gatewayId','') is not null
          and not exists (select 1 from pg_device_assets device where device.tenant_id=asset.tenant_id and device.service_asset_id=asset.id)
     union all
       select asset.id as asset_id, null::text as host_id, asset.metadata->>'gatewayId' as gateway_id,
              asset.display_name as name,
              case
                -- IPv6 必须保留完整地址，只去掉方括号和可选端口。
                when endpoint.authority ~ '^\\[[^\\]]+\\](:[0-9]+)?$'
                then substring(endpoint.authority from '^\\[([^\\]]+)\\]')
                else regexp_replace(endpoint.authority, ':[0-9]+$', '')
              end as host,
              case
                when endpoint.authority ~ '^\\[[^\\]]+\\]:[0-9]+$'
                then substring(endpoint.authority from ':([0-9]+)$')::integer
                when endpoint.authority ~ '^[^:]+:[0-9]+$'
                then substring(endpoint.authority from ':([0-9]+)$')::integer
                else 443
              end as port
         from pg_cloud_account_assets asset
         cross join lateral (
           select regexp_replace(
                    regexp_replace(
                      regexp_replace(
                        coalesce(nullif(asset.scope->>'endpoint', ''), nullif(asset.metadata->>'endpoint', '')),
                        '^[a-zA-Z][a-zA-Z0-9+.-]*://',
                        ''
                      ),
                      '^//',
                      ''
                    ),
                    '[/#?].*$',
                    ''
                  ) as authority
         ) endpoint
        where asset.tenant_id=$1 and asset.deleted_at is null and asset.status not in ('DISABLED','DELETED')
          and nullif(asset.metadata->>'gatewayId','') is not null
          and nullif(coalesce(nullif(asset.scope->>'endpoint', ''), nullif(asset.metadata->>'endpoint', '')), '') is not null
    ), targets as (
         select distinct target.id, target.tenant_id, owner.*
         from pg_managed_targets target
         join owners owner on target.device_asset_id=owner.asset_id
           or target.service_asset_id=owner.asset_id
           or target.asset_id=owner.asset_id
           or (target.device_asset_id is null and target.service_asset_id is null and target.device_id=owner.host_id)
       where target.tenant_id=$1 and target.deleted_at is null and target.status not in ('DISABLED','DELETED')
    )
    select asset_id as "targetId", asset_id as "assetId", gateway_id as "gatewayId", name, host, port, 'asset' as kind from owners
    union
    select id, asset_id, gateway_id, name, host, port, 'asset' from targets
    union
    select app.id, target.asset_id, target.gateway_id, app.display_name, target.host, target.port, 'application'
      from pg_application_asset_targets relation
      join targets target on target.id=relation.managed_target_id and target.tenant_id=relation.tenant_id
      join pg_service_assets app on app.id=relation.application_asset_id and app.tenant_id=relation.tenant_id
     where relation.tenant_id=$1 and relation.status='ACTIVE' and relation.deleted_at is null
       and app.deleted_at is null and app.status not in ('DISABLED','DELETED')
    order by "targetId"`, [tenantId]);
  } catch (error) {
    if (String(error).includes('does not exist')) return [];
    throw error;
  }
  return result.rows.map(row => ({ ...row, port: Number(row.port) }));
}
