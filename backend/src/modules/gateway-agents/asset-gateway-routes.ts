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
      select device.service_asset_id as asset_id, device.host_id, coalesce(device.gateway_id, asset.metadata->>'gatewayId') as gateway_id,
             asset.display_name as name, asset.address as host, coalesce(device.management_port, asset.port) as port
        from pg_device_assets device
        join pg_service_assets asset on asset.tenant_id=device.tenant_id and asset.id=device.service_asset_id
       where device.tenant_id=$1 and asset.deleted_at is null and asset.status not in ('DISABLED','DELETED')
         and nullif(coalesce(device.gateway_id, asset.metadata->>'gatewayId'),'') is not null
    union all
      select asset.id as asset_id, null::text as host_id, asset.metadata->>'gatewayId' as gateway_id,
             asset.display_name as name, asset.address as host, asset.port as port
        from pg_service_assets asset
       where asset.tenant_id=$1 and asset.deleted_at is null and asset.status not in ('DISABLED','DELETED')
         and nullif(asset.metadata->>'gatewayId','') is not null
    ), targets as (
      select target.id, target.tenant_id, owner.*
        from pg_managed_targets target
        join owners owner on target.device_asset_id=owner.asset_id
          or (target.device_asset_id is null and target.device_id=owner.host_id)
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
