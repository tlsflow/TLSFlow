import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import test from 'node:test';

import type { DatabasePort, QueryResult } from '../../database/database-port.js';
import { runMigrations } from '../../database/migration-runner.js';
import { PgliteDatabase } from '../../database/pglite-database.js';
import { PgAssetsRepository } from '../assets/repository/assets.repository.js';
import { AgentsApplicationService } from '../agents/application/agents.application-service.js';
import { PgAgentsRepository } from '../agents/repository/agents.repository.js';
import { PgDeviceAssetsRepository } from '../device-assets/repository/device-assets.repository.js';
import { PgDevicesRepository } from './repository/devices.repository.js';
import { mapAgentHealth, mapNetworkDeviceHealth } from './repository/devices.repository.js';
import { DevicePlatformRegistry } from './domain/device-platform.registry.js';
import { DevicesApplicationService } from './application/devices.application-service.js';
import { UnifiedPluginsApplicationService } from '../plugins/application/unified-plugins.application-service.js';
import { PluginBindingsApplicationService } from '../plugins/application/plugin-bindings.application-service.js';
import type { PluginWorkflowPublisherService } from '../plugins/application/plugin-workflow-publisher.service.js';
import { StandardDeviceDiscoveryProjector } from '../plugins/discovery/standard-device-discovery.projector.js';
import { PluginBindingsRepository } from '../plugins/repository/plugin-bindings.repository.js';
import { PgUnifiedPluginsRepository } from '../plugins/repository/unified-plugins.repository.js';
import type { WorkflowTemplatesApplicationService } from '../workflow-templates/application/workflow-templates.application-service.js';
import type { WorkflowRunResult } from '../workflow-templates/dto/workflow-templates.dto.js';
import { AppError } from '../../common/errors/app-error.js';
import { CredentialsRepository } from '../credentials/repository/credentials.repository.js';
import { listAssetGatewayRoutes } from '../gateway-agents/asset-gateway-routes.js';

test('Agent 注册自动创建设备主记录并兼容 Windows Server 2008 R2', async () => {
  const database = new PgliteDatabase();
  await runMigrations(database, 'src/database/migrations');
  const agents = new AgentsApplicationService(new PgAgentsRepository(database));

  const registered = await agents.register('tenant_windows_2008_r2', {
    agentKey: 'windows-2008-r2-agent',
    machineId: 'windows-2008-r2-machine',
    hostname: 'legacy-win2008r2',
    version: '1.0.0',
    osType: 'windows',
    osVersion: 'Windows Server 2008 R2',
    arch: 'amd64',
    ipAddress: '10.33.2.8',
  }, 'request_windows_2008_r2');

  const result = await new PgDevicesRepository(database).list('tenant_windows_2008_r2', {
    page: 1,
    pageSize: 20,
    filter: {},
    sort: { field: 'displayName', direction: 'asc' },
  });

  assert.equal(result.total, 1);
  assert.equal(result.items[0]?.displayName, 'legacy-win2008r2');
  assert.equal(result.items[0]?.productFamily, 'Windows Server');
  assert.equal(result.items[0]?.managementMethod, 'AGENT');
  assert.equal(result.items[0]?.managementAddress, '10.33.2.8');
  assert.equal(result.items[0]?.softwareVersion, 'Windows Server 2008 R2');
  assert.equal(result.items[0]?.extensionType, 'AGENT');
  await agents.reportCapabilities('tenant_windows_2008_r2', {
    agentId: registered.id,
    compatibilityLevel: 'L1',
    capabilities: [{
      capabilityKey: 'windows.iis.detail',
      value: {
        Installed: true,
        VersionString: 'Version 7.5',
        Sites: [{
          Name: 'Default Web Site',
          State: 'Started',
          AppPool: 'DefaultAppPool',
          PhysicalPath: 'C:\\inetpub\\wwwroot',
          Bindings: [{ Protocol: 'http', IPAddress: '*', Port: 80, HostHeader: '', BindingInformation: '*:80:' }],
        }],
      },
      confidence: 0.95,
    }],
  }, 'request_windows_2008_r2_capabilities');
  const unifiedDetail = await new DevicesApplicationService(new PgDevicesRepository(database), undefined, agents).get(
    'tenant_windows_2008_r2',
    registered.id,
  );
  assert.equal(unifiedDetail.extension.type, 'AGENT');
  assert.equal(unifiedDetail.overview.deviceType, 'AGENT');
  assert.ok(unifiedDetail.informationSections.some((section) => section.key === 'agent'));
  assert.ok(unifiedDetail.informationSections.some((section) => section.fields.some((field) => field.key === 'agentVersion' && field.value === '1.0.0')));
  assert.deepEqual(unifiedDetail.sites, []);

  await agents.heartbeat('tenant_windows_2008_r2', {
    agentId: registered.id,
    version: '1.0.0',
    status: 'ONLINE',
  }, 'request_windows_2008_r2_heartbeat');
  const refreshed = await new PgDevicesRepository(database).list('tenant_windows_2008_r2', {
    page: 1,
    pageSize: 20,
    filter: {},
    sort: { field: 'displayName', direction: 'asc' },
  });
  assert.equal(refreshed.items[0]?.managementAddress, '10.33.2.8');

  await agents.register('tenant_windows_2008_r2', {
    agentKey: 'windows-2008-r2-agent-reinstalled',
    machineId: 'windows-2008-r2-machine',
    hostname: 'legacy-win2008r2',
    version: '1.0.1',
    osType: 'windows',
    osVersion: 'Windows Server 2008 R2',
    arch: 'amd64',
    ipAddress: '10.33.2.18',
  }, 'request_windows_2008_r2_reinstalled');

  const hosts = await database.query<{ agent_id: string; asset_fingerprint: string; os_version: string; status: string; primary_ip: string }>(
    'select agent_id, asset_fingerprint, os_version, status, primary_ip from pg_hosts where tenant_id = $1 and deleted_at is null',
    ['tenant_windows_2008_r2'],
  );
  assert.equal(hosts.rows.length, 1);
  assert.equal(hosts.rows[0]?.agent_id, registered.id);
  assert.equal(hosts.rows[0]?.asset_fingerprint, 'windows-2008-r2-machine');
  assert.equal(hosts.rows[0]?.os_version, 'Windows Server 2008 R2');
  assert.equal(hosts.rows[0]?.status, 'INACTIVE');
  assert.equal(hosts.rows[0]?.primary_ip, '10.33.2.18');
});

test('Agent 资产列表从安装会话或代理路由恢复 Gateway 中转标识', async () => {
  const database = new PgliteDatabase();
  await runMigrations(database, 'src/database/migrations');
  const repository = new PgAgentsRepository(database);
  const agents = new AgentsApplicationService(repository);
  const tenantId = 'tenant_agent_gateway_projection';

  await repository.createInstallSession({
    id: 'aginst-session-gateway',
    tenantId,
    platform: 'linux_go_systemd',
    bootstrapTokenHash: 'bootstrap-hash',
    bootstrapTokenPreview: 'bootstrap-preview',
    enrollmentToken: 'enroll-session-token',
    agentKey: 'agent-session-gateway',
    controlPlaneUrl: 'http://control-plane.test',
    zone: 'default',
    role: 'full_agent',
    startAfterInstall: true,
    createdAt: '2026-09-11T00:00:00.000Z',
    expiresAt: '2027-09-11T00:00:00.000Z',
    serviceName: 'gcac-linux-agent',
    displayName: 'GCAC Linux Agent',
    installRoot: '/opt/gcac/linux-agent',
    configDir: '/etc/gcac/linux-agent',
    dataDir: '/var/lib/gcac/linux-agent',
    logDir: '/var/log/gcac/linux-agent',
    gatewayId: 'gw-from-install-session',
  });

  await agents.register(tenantId, {
    agentKey: 'agent-session-gateway',
    machineId: 'machine-session-gateway',
    hostname: 'session-gateway-host',
    version: '0.1.3',
    osType: 'linux',
    arch: 'amd64',
    ipAddress: '10.33.4.10',
  }, 'request_session_gateway');

  await agents.register(tenantId, {
    agentKey: 'agent-route-gateway',
    machineId: 'machine-route-gateway',
    hostname: 'route-gateway-host',
    version: '0.1.3',
    osType: 'linux',
    arch: 'amd64',
    ipAddress: '10.33.4.11',
  }, 'request_route_gateway');
  await database.query(
    `insert into pg_agent_gateway_routes (tenant_id, agent_key, gateway_id, token_hash, upstream_targets, install_expires_at)
     values ($1, $2, $3, $4, $5::jsonb, $6::timestamptz)`,
    [tenantId, 'agent-route-gateway', 'gw-from-route', 'route-token-hash', '[]', '2027-09-11T00:00:00.000Z'],
  );
  // 历史数据可能以空字符串表示“直连”；该值不能遮蔽 Agent 的有效 Gateway 关系。
  await database.query(`update pg_device_assets set gateway_id = '' where tenant_id = $1`, [tenantId]);

  const result = await new PgDevicesRepository(database).list(tenantId, {
    page: 1,
    pageSize: 20,
    filter: {},
    sort: { field: 'displayName', direction: 'asc' },
  });
  const byName = new Map(result.items.map((item) => [item.displayName, item]));
  assert.equal(byName.get('session-gateway-host')?.gatewayId, 'gw-from-install-session');
  assert.equal(byName.get('route-gateway-host')?.gatewayId, 'gw-from-route');
});

test('Agent 当前连接方式优先于设备资产中的历史 Gateway', async () => {
  const database = new PgliteDatabase();
  await runMigrations(database, 'src/database/migrations');
  const agents = new AgentsApplicationService(new PgAgentsRepository(database));
  const tenantId = 'tenant_agent_current_gateway_precedence';

  const agent = await agents.register(tenantId, {
    agentKey: 'agent-current-gateway',
    machineId: 'machine-current-gateway',
    hostname: 'current-gateway-host',
    version: '0.1.39',
    osType: 'linux',
    gatewayId: 'gw-current',
  }, 'request_current_gateway');
  await database.query(
    `update pg_device_assets
        set gateway_id = $2
      where tenant_id = $1 and host_id = (select id from pg_hosts where tenant_id = $1 and agent_id = $3)`,
    [tenantId, 'gw-stale', agent.id],
  );

  const repository = new PgDevicesRepository(database);
  const list = await repository.list(tenantId, {
    page: 1,
    pageSize: 20,
    filter: {},
    sort: { field: 'displayName', direction: 'asc' },
  });
  assert.equal(list.items[0]?.gatewayId, 'gw-current');

  const detail = await repository.get(tenantId, list.items[0]!.id);
  assert.equal(detail?.gatewayId, 'gw-current');

  // 旧版本可能在同一 Agent Host 下留下设备资产 Gateway；Agent 切回直连后，
  // 该字段不能再污染 Agent 详情或 Relay 路由投影。
  const host = await database.query<{ id: string }>(
    `select id from pg_hosts where tenant_id = $1 and agent_id = $2`,
    [tenantId, agent.id],
  );
  const hostId = host.rows[0]!.id;
  const serviceAssetId = 'stale-agent-device-asset';
  const now = new Date().toISOString();
  await database.query(
    `insert into pg_service_assets (
       id, tenant_id, address, address_type, port, protocol, display_name, discovery_source,
       host_id, status, tags, metadata, asset_kind, created_at, updated_at, version
     ) values ($1, $2, '10.255.0.127', 'IPV4', 443, 'HTTPS', '历史设备资产', 'MANUAL',
       $3, 'UNKNOWN', '[]'::jsonb, '{}'::jsonb, 'DEVICE', $4, $4, 1)`,
    [serviceAssetId, tenantId, hostId, now],
  );
  await database.query(
    `insert into pg_device_assets (
       service_asset_id, tenant_id, host_id, device_family, management_port,
       auth_mode, tls_verify, gateway_id, support_tier, capability_profile,
       created_at, updated_at, version
     ) values ($1, $2, $3, 'legacy.device', 443, 'AUTO', true, 'gw-stale',
       'READ_ONLY', '{}'::jsonb, $4, $4, 1)`,
    [serviceAssetId, tenantId, hostId, now],
  );
  const directDescriptor = { ...agent.descriptor, gatewayId: undefined, gatewayProxyUrl: undefined };
  await new PgAgentsRepository(database).updateRegistration(agent.id, { descriptor: directDescriptor });

  const directList = await repository.list(tenantId, {
    page: 1,
    pageSize: 20,
    filter: {},
    sort: { field: 'displayName', direction: 'asc' },
  });
  const directAgent = directList.items.find((item) => item.id === agent.id);
  assert.equal(directAgent?.gatewayId, undefined);
  const directDetail = await repository.get(tenantId, agent.id);
  assert.equal(directDetail?.gatewayId, undefined);
  assert.deepEqual(await listAssetGatewayRoutes(database, tenantId), []);
});

test('Agent 重装按 enrollmentToken 复用稳定身份并迁移或清理 Gateway 路由', async () => {
  const database = new PgliteDatabase();
  await runMigrations(database, 'src/database/migrations');
  const repository = new PgAgentsRepository(database);
  const agents = new AgentsApplicationService(repository);
  const tenantId = 'tenant_agent_gateway_reinstall';
  const stableAgent = await agents.register(tenantId, {
    agentKey: 'stable-jackson-home',
    machineId: 'machine-jackson-home',
    hostname: 'jackson-home',
    version: '0.1.2',
    osType: 'windows',
    osVersion: 'Windows Server',
    arch: 'amd64',
    ipAddress: '10.255.0.85',
  }, 'request_reinstall_initial');

  const gatewayEnrollment = await agents.createEnrollmentToken(tenantId, {
    allowedRoles: ['full_agent'],
    allowedZones: ['default'],
    maxUses: 1,
    createdBy: 'test',
  }, 'request_reinstall_gateway_token');
  await repository.createInstallSession({
    id: 'aginst-reinstall-gateway',
    tenantId,
    platform: 'windows_go_service',
    bootstrapTokenHash: 'bootstrap-reinstall-gateway',
    bootstrapTokenPreview: 'bootstrap-reinstall-gateway',
    enrollmentToken: gatewayEnrollment.token,
    agentKey: 'temporary-reinstall-gateway',
    controlPlaneUrl: 'http://control-plane.test',
    zone: 'default',
    role: 'full_agent',
    startAfterInstall: true,
    createdAt: '2026-09-11T01:00:00.000Z',
    expiresAt: '2027-09-11T01:00:00.000Z',
    serviceName: 'gcac-agent',
    displayName: 'GCAC Windows Go Full Agent',
    installRoot: 'C:\\Program Files\\GCAC\\Agent',
    configDir: 'C:\\ProgramData\\GCAC\\Agent',
    dataDir: 'C:\\ProgramData\\GCAC\\Agent\\data',
    logDir: 'C:\\ProgramData\\GCAC\\Agent\\logs',
    gatewayId: 'gw-reinstall',
  });
  await database.query(
    `insert into pg_agent_gateway_routes (tenant_id, agent_key, gateway_id, token_hash, upstream_targets, install_expires_at)
     values ($1, $2, $3, $4, $5::jsonb, $6::timestamptz)`,
    [tenantId, 'temporary-reinstall-gateway', 'gw-reinstall', 'reinstall-route-token', '[]', '2027-09-11T01:00:00.000Z'],
  );

  const gatewayReinstalled = await agents.register(tenantId, {
    agentKey: stableAgent.agentKey,
    machineId: 'machine-jackson-home',
    hostname: 'jackson-home',
    version: '0.1.3',
    osType: 'windows',
    osVersion: 'Windows Server',
    arch: 'amd64',
    ipAddress: '10.255.0.85',
    enrollmentToken: gatewayEnrollment.token,
  }, 'request_reinstall_gateway_register');
  assert.equal(gatewayReinstalled.id, stableAgent.id);
  assert.equal(gatewayReinstalled.agentKey, stableAgent.agentKey);
  assert.equal(gatewayReinstalled.descriptor.gatewayId, 'gw-reinstall');

  // 安装器随后启动服务会再次注册；重复注册不得把已迁移的稳定路由删除。
  const gatewayRestarted = await agents.register(tenantId, {
    agentKey: stableAgent.agentKey,
    machineId: 'machine-jackson-home',
    hostname: 'jackson-home',
    version: '0.1.3',
    osType: 'windows',
    osVersion: 'Windows Server',
    arch: 'amd64',
    ipAddress: '10.255.0.85',
    enrollmentToken: gatewayEnrollment.token,
  }, 'request_reinstall_gateway_restart');
  assert.equal(gatewayRestarted.id, stableAgent.id);
  assert.equal(gatewayRestarted.descriptor.gatewayId, 'gw-reinstall');

  const routeAfterGateway = await database.query<{ agent_key: string; gateway_id: string }>(
    `select agent_key, gateway_id from pg_agent_gateway_routes where tenant_id = $1`,
    [tenantId],
  );
  assert.deepEqual(routeAfterGateway.rows, [{ agent_key: stableAgent.agentKey, gateway_id: 'gw-reinstall' }]);

  const directEnrollment = await agents.createEnrollmentToken(tenantId, {
    allowedRoles: ['full_agent'],
    allowedZones: ['default'],
    maxUses: 1,
    createdBy: 'test',
  }, 'request_reinstall_direct_token');
  await repository.createInstallSession({
    id: 'aginst-reinstall-direct',
    tenantId,
    platform: 'windows_go_service',
    bootstrapTokenHash: 'bootstrap-reinstall-direct',
    bootstrapTokenPreview: 'bootstrap-reinstall-direct',
    enrollmentToken: directEnrollment.token,
    agentKey: 'temporary-reinstall-direct',
    controlPlaneUrl: 'http://control-plane.test',
    zone: 'default',
    role: 'full_agent',
    startAfterInstall: true,
    createdAt: '2026-09-11T02:00:00.000Z',
    expiresAt: '2027-09-11T02:00:00.000Z',
    serviceName: 'gcac-agent',
    displayName: 'GCAC Windows Go Full Agent',
    installRoot: 'C:\\Program Files\\GCAC\\Agent',
    configDir: 'C:\\ProgramData\\GCAC\\Agent',
    dataDir: 'C:\\ProgramData\\GCAC\\Agent\\data',
    logDir: 'C:\\ProgramData\\GCAC\\Agent\\logs',
  });
  const directReinstalled = await agents.register(tenantId, {
    agentKey: stableAgent.agentKey,
    machineId: 'machine-jackson-home',
    hostname: 'jackson-home',
    version: '0.1.4',
    osType: 'windows',
    osVersion: 'Windows Server',
    arch: 'amd64',
    ipAddress: '10.255.0.86',
    enrollmentToken: directEnrollment.token,
  }, 'request_reinstall_direct_register');
  assert.equal(directReinstalled.id, stableAgent.id);
  assert.equal(directReinstalled.descriptor.gatewayId, undefined);

  const routeAfterDirect = await database.query<{ count: number }>(
    `select count(*)::int as count from pg_agent_gateway_routes where tenant_id = $1`,
    [tenantId],
  );
  assert.equal(routeAfterDirect.rows[0]?.count, 0);
  const devices = await new PgDevicesRepository(database).list(tenantId, {
    page: 1,
    pageSize: 20,
    filter: {},
    sort: { field: 'displayName', direction: 'asc' },
  });
  assert.equal(devices.items[0]?.gatewayId, undefined);
});

test('Windows AD CS Agent 与 Full Agent 同机注册时不接管 Host 且可修复历史污染', async () => {
  const database = new PgliteDatabase();
  await runMigrations(database, 'src/database/migrations');
  const agents = new AgentsApplicationService(new PgAgentsRepository(database));
  const tenantId = 'tenant_windows_adcs_host_boundary';

  const fullAgent = await agents.register(tenantId, {
    agentKey: 'windows-full-jackson-mgt',
    machineId: 'windows-full-jackson-machine',
    hostname: 'jackson-mgt',
    version: '0.1.2',
    osType: 'WINDOWS',
    osVersion: 'Windows Server 2022',
    arch: 'amd64',
    ipAddress: '10.255.0.78',
    role: 'full_agent',
  }, 'request_windows_full_jackson_register');

  const adcsAgent = await agents.register(tenantId, {
    agentKey: 'windows-adcs-jackson-mgt',
    machineId: 'windows-full-jackson-machine',
    hostname: 'jackson-mgt',
    version: '0.1.1',
    osType: 'WINDOWS_ADCS',
    osVersion: 'Windows Server 2022',
    arch: 'amd64',
    ipAddress: '10.255.0.78',
    role: 'adcs_agent',
    caName: 'JACKSON-CA',
  }, 'request_windows_adcs_jackson_register');

  assert.notEqual(adcsAgent.id, fullAgent.id);
  assert.equal((await agents.getAgentDetail(tenantId, fullAgent.id)).agent.role, 'full_agent');
  assert.equal((await agents.getAgentDetail(tenantId, adcsAgent.id)).agent.role, 'adcs_agent');

  const hostsAfterRegistration = await database.query<{ id: string; agent_id: string; os_type: string; os_version: string }>(
    `select id, agent_id, os_type, os_version
       from pg_hosts
      where tenant_id = $1
        and deleted_at is null`,
    [tenantId],
  );
  assert.equal(hostsAfterRegistration.rows.length, 1);
  assert.equal(hostsAfterRegistration.rows[0]?.agent_id, fullAgent.id);
  assert.equal(hostsAfterRegistration.rows[0]?.os_type, 'WINDOWS');
  assert.equal(hostsAfterRegistration.rows[0]?.os_version, 'Windows Server 2022');

  const devicesAfterRegistration = await new PgDevicesRepository(database).list(tenantId, {
    page: 1,
    pageSize: 20,
    filter: {},
    sort: { field: 'displayName', direction: 'asc' },
  });
  assert.equal(devicesAfterRegistration.total, 1);
  assert.equal(devicesAfterRegistration.items[0]?.displayName, 'jackson-mgt');
  assert.equal(devicesAfterRegistration.items[0]?.productFamily, 'Windows Server');
  assert.equal(devicesAfterRegistration.items[0]?.managementMethod, 'AGENT');
  assert.equal(devicesAfterRegistration.items[0]?.managementAddress, '10.255.0.78');

  // 模拟旧版本曾经把同一 Host 改成 AD CS Agent 的结果，验证心跳路径不会再触碰 Host。
  await database.query(
    `update pg_hosts
        set agent_id = $2,
            os_type = 'WINDOWS_ADCS',
            os_name = 'WINDOWS_ADCS',
            os_version = '0.1.1',
            updated_at = now(),
            version = version + 1
      where tenant_id = $1
        and agent_id = $3
        and deleted_at is null`,
    [tenantId, adcsAgent.id, fullAgent.id],
  );
  const pollutedHostBeforeHeartbeat = await database.query<{ agent_id: string; os_type: string; os_version: string; version: number }>(
    `select agent_id, os_type, os_version, version
       from pg_hosts
      where tenant_id = $1
        and deleted_at is null`,
    [tenantId],
  );
  await agents.heartbeat(tenantId, {
    agentId: adcsAgent.id,
    version: '0.1.1',
    status: 'ONLINE',
  }, 'request_windows_adcs_jackson_heartbeat');

  const pollutedHostAfterHeartbeat = await database.query<{ agent_id: string; os_type: string; os_version: string; version: number }>(
    `select agent_id, os_type, os_version, version
       from pg_hosts
      where tenant_id = $1
        and deleted_at is null`,
    [tenantId],
  );
  assert.deepEqual(pollutedHostAfterHeartbeat.rows, pollutedHostBeforeHeartbeat.rows);

  const repairMigration = await readFile(
    resolve('src/database/migrations/20260826110000_repair_adcs_agent_host_associations.sql'),
    'utf8',
  );
  await database.exec(repairMigration);

  const repairedHost = await database.query<{ agent_id: string; os_type: string; os_version: string; status: string }>(
    `select agent_id, os_type, os_version, status
       from pg_hosts
      where tenant_id = $1
        and deleted_at is null`,
    [tenantId],
  );
  assert.equal(repairedHost.rows.length, 1);
  assert.equal(repairedHost.rows[0]?.agent_id, fullAgent.id);
  assert.equal(repairedHost.rows[0]?.os_type, 'WINDOWS');
  assert.equal(repairedHost.rows[0]?.os_version, 'Windows Server 2022');
  assert.equal(repairedHost.rows[0]?.status, 'INACTIVE');

  await agents.deleteAgent(tenantId, { agentId: adcsAgent.id, actorId: 'test' });
  const hostsAfterAdcsDeletion = await database.query<{ agent_id: string; deleted_at: string | null }>(
    `select agent_id, deleted_at
       from pg_hosts
      where tenant_id = $1`,
    [tenantId],
  );
  assert.equal(hostsAfterAdcsDeletion.rows.length, 1);
  assert.equal(hostsAfterAdcsDeletion.rows[0]?.agent_id, fullAgent.id);
  assert.equal(hostsAfterAdcsDeletion.rows[0]?.deleted_at, null);
});

test('Linux Agent 接受带连字符的能力键且设备详情不再从能力快照猜测站点', async () => {
  const database = new PgliteDatabase();
  await runMigrations(database, 'src/database/migrations');
  const agents = new AgentsApplicationService(new PgAgentsRepository(database));
  const registered = await agents.register('tenant_linux_capabilities', {
    agentKey: 'linux-agent',
    machineId: 'linux-machine',
    hostname: 'linux-host',
    version: '0.1.0-dev',
    osType: 'linux',
    osVersion: 'Ubuntu 22.04',
    arch: 'amd64',
    ipAddress: '10.33.2.9',
  }, 'request_linux_register');

  await agents.reportCapabilities('tenant_linux_capabilities', {
    agentId: registered.id,
    compatibilityLevel: 'L1',
    capabilities: [
      { capabilityKey: 'linux.filesystem.posix-atomic.v1', value: true, confidence: 0.95 },
      {
        capabilityKey: 'linux.nginx.detail',
        value: {
          Installed: true,
          Version: '1.24.0',
          Sites: [{
            Name: 'portal.example.com',
            SitePath: '/var/www/portal',
            ServerNames: ['portal.example.com'],
            Bindings: [{
              Address: '0.0.0.0',
              Port: 443,
              Protocol: 'https',
              Certificate: {
                Subject: 'CN=portal.example.com',
                Issuer: 'CN=Test CA',
                FingerprintSHA256: 'a'.repeat(64),
              },
            }],
          }, {
            Name: 'portal.example.com',
            SitePath: '/var/www/portal',
            ServerNames: ['portal.example.com'],
            Bindings: [{ Address: '0.0.0.0', Port: 80, Protocol: 'http' }],
          }],
        },
        confidence: 0.92,
      },
      {
        capabilityKey: 'linux.apache.detail',
        value: {
          Installed: true,
          Sites: [{
            Name: 'apache.example.com',
            SitePath: '/var/www/apache',
            Listen: [{
              Address: '0.0.0.0',
              Port: 8443,
              Protocol: 'https',
              Certificate: {
                Subject: 'CN=apache.example.com',
                FingerprintSHA256: 'b'.repeat(64),
              },
            }],
          }],
        },
        confidence: 0.9,
      },
      {
        capabilityKey: 'linux.tomcat.detail',
        value: {
          Installed: true,
          ConfigPath: '/opt/tomcat/conf/server.xml',
          Connectors: [{
            Address: '*',
            Port: 8445,
            Protocol: 'HTTP/1.1',
            TLS: true,
            Certificate: {
              Subject: 'CN=tomcat.example.com',
              FingerprintSHA256: 'c'.repeat(64),
            },
          }],
        },
        confidence: 0.88,
      },
    ],
  }, 'request_linux_capabilities');

  const detail = await new DevicesApplicationService(new PgDevicesRepository(database), undefined, agents).get(
    'tenant_linux_capabilities',
    registered.id,
  );
  assert.deepEqual(detail.sites, []);
});

test('Spec033 统一设备列表聚合 Agent 和 Citrix ADC 且不产生 N+1', async () => {
  const migratedDatabase = new PgliteDatabase();
  await runMigrations(migratedDatabase, 'src/database/migrations');
  const database = new CountingDatabase(migratedDatabase);
  const assets = new PgAssetsRepository(database);
  const devices = new PgDeviceAssetsRepository(database);
  const tenantId = 'tenant_spec033_devices';
  const agentId = 'agent_spec033_devices';
  const heartbeatAt = new Date().toISOString();

  const host = await assets.createHost(tenantId, {
    hostname: 'spec033-win',
    displayName: 'Spec033 Windows',
    primaryIp: '10.33.2.10',
    ipAddresses: ['10.33.2.10'],
    osType: 'WINDOWS',
    osName: 'Windows Server',
    agentId,
    managementMode: 'AGENT',
    status: 'ACTIVE',
  });
  await database.query(
    `insert into pg_documents (namespace, document_id, payload, updated_at) values ($1, $2, $3::jsonb, now())`,
    ['agents:registrations', agentId, JSON.stringify({
      id: agentId,
      tenantId,
      status: 'ONLINE',
      updatedAt: '2026-07-22T08:00:00.000Z',
      descriptor: {
        osType: 'WINDOWS',
        version: '1.2.3',
        capabilities: ['certificate.deploy'],
      },
    })],
  );
  await database.query(
    `insert into pg_documents (namespace, document_id, payload, updated_at) values ($1, $2, $3::jsonb, now())`,
    ['agents:heartbeats', `heartbeat:${agentId}`, JSON.stringify({
      id: `heartbeat:${agentId}`,
      tenantId,
      agentId,
      receivedAt: heartbeatAt,
    })],
  );
  await database.query(
    `insert into pg_documents (namespace, document_id, payload, updated_at) values ($1, $2, $3::jsonb, now())`,
    ['agents:snapshots', 'snapshot_spec033_devices', JSON.stringify({
      id: 'snapshot_spec033_devices',
      tenantId,
      agentId,
      reportedAt: '2026-07-22T08:00:00.000Z',
      capabilities: [{
        capabilityKey: 'windows.os.detail',
        value: { ProductName: 'Windows Server 2022', DisplayVersion: '21H2' },
        confidence: 1,
      }],
    })],
  );
  await assets.createServiceAsset(tenantId, {
    address: 'app.spec033.example',
    addressType: 'DNS',
    port: 443,
    protocol: 'HTTPS',
    hostId: host.id,
    displayName: 'Spec033 应用',
  });
  const adc = await devices.create(tenantId, {
    displayName: 'Spec033 ADC',
    managementAddress: '10.33.2.49',
    managementPort: 443,
    deviceFamily: 'NETSCALER_ADC',
    credentialId: 'secret_spec033_devices',
    authMode: 'SESSION',
    tlsVerify: false,
  });
  await database.query(
    `insert into unified_plugin_versions (
       id, tenant_id, plugin_id, plugin_version, source, runtime, scope, trust, support,
       manifest, package_sha256, manifest_sha256, resource_sha256, status,
       permission_approval_status, approved_permissions, validation_report,
       created_at, updated_at, owner_type, owner_id
     ) values (
       'system-plugin-version', 'SYSTEM', 'fixture.system-plugin', '7.4.2', 'BUILTIN', 'WORKFLOW_DSL',
       'BOTH', 'OFFICIAL_SIGNED', 'OFFICIAL', '{}'::jsonb, 'sha256:package', 'sha256:manifest',
       '{}'::jsonb, 'ENABLED', 'NOT_REQUIRED', '[]'::jsonb, '{}'::jsonb,
       now(), now(), 'SYSTEM', null
     )`,
  );
  await database.query(
    'update pg_device_assets set plugin_version_id=$1 where service_asset_id=$2',
    ['system-plugin-version', adc.id],
  );

  database.resetQueryCount();
  const result = await new PgDevicesRepository(database).list(tenantId, {
    page: 1,
    pageSize: 20,
    filter: {},
    sort: { field: 'displayName', direction: 'asc' },
  });

  assert.equal(database.queryCount, 1);
  assert.equal(result.total, 2);
  assert.deepEqual(result.items.map((item) => item.extensionType), ['NETWORK_APPLIANCE', 'AGENT']);
  assert.equal(result.items.find((item) => item.id === host.id)?.applicationAssetCount, 1);
  assert.equal(result.items.find((item) => item.id === host.id)?.health, 'HEALTHY');
  assert.equal(result.items.find((item) => item.id === host.id)?.softwareVersion, 'Windows Server 2022 21H2');
  assert.equal(result.items.find((item) => item.id === host.id)?.lastContactAt, heartbeatAt);
  assert.equal(result.items.find((item) => item.id === adc.hostId)?.managementMethod, 'PLUGIN');
  assert.equal(result.items.find((item) => item.id === adc.hostId)?.controlVersion, '7.4.2');
});

test('设备列表显示 pluginId 当前启用版本且保留历史绑定', async () => {
  const database = new PgliteDatabase();
  await runMigrations(database, 'src/database/migrations');
  const tenantId = 'tenant_device_plugin_current_version';
  const devices = new PgDeviceAssetsRepository(database);
  const device = await devices.create(tenantId, {
    displayName: 'Versioned Device',
    managementAddress: '10.33.2.80',
    managementPort: 443,
    deviceFamily: 'fixture.versioned-device',
    credentialId: 'secret_versioned_device',
    authMode: 'BASIC',
    tlsVerify: false,
  });
  await database.query(`insert into unified_plugin_versions
    (id,tenant_id,plugin_id,plugin_version,source,runtime,scope,trust,support,manifest,package_sha256,manifest_sha256,resource_sha256,status,permission_approval_status,approved_permissions,validation_report,created_at,updated_at)
    values
      ('plugin-version-old',$1,'fixture.versioned-device','1.0.1','USER','WORKFLOW_DSL','MANAGED','UNSIGNED','SELF_MANAGED','{}','sha256:old','sha256:old','{}','DISABLED','NOT_REQUIRED','[]','{}',now(),now()),
      ('plugin-version-current',$1,'fixture.versioned-device','1.0.2','USER','WORKFLOW_DSL','MANAGED','UNSIGNED','SELF_MANAGED','{}','sha256:current','sha256:current','{}','ENABLED','NOT_REQUIRED','[]','{}',now(),now()),
      ('plugin-version-builtin','SYSTEM','fixture.versioned-device','1.0.3','BUILTIN','WORKFLOW_DSL','MANAGED','OFFICIAL_SIGNED','OFFICIAL','{}','sha256:builtin','sha256:builtin','{}','ENABLED','NOT_REQUIRED','[]','{}',now(),now())`, [tenantId]);
  await database.query(
    'update pg_device_assets set plugin_version_id=$1 where tenant_id=$2 and service_asset_id=$3',
    ['plugin-version-old', tenantId, device.id],
  );

  const result = await new PgDevicesRepository(database).list(tenantId, {
    page: 1,
    pageSize: 20,
    filter: {},
  });

  assert.equal(result.items[0]?.controlVersion, '1.0.3');
  const binding = await database.query<{ plugin_version_id: string }>(
    'select plugin_version_id from pg_device_assets where tenant_id=$1 and service_asset_id=$2',
    [tenantId, device.id],
  );
  assert.equal(binding.rows[0]?.plugin_version_id, 'plugin-version-old');
});

test('统一设备列表直接返回 Agent 升级摘要而不读取详情', async () => {
  const database = new PgliteDatabase();
  await runMigrations(database, 'src/database/migrations');
  const tenantId = 'tenant_device_upgrade_summary';
  const agents = new AgentsApplicationService(new PgAgentsRepository(database));
  const registered = await agents.register(tenantId, {
    agentKey: 'upgrade-summary-agent',
    machineId: 'upgrade-summary-machine',
    hostname: 'upgrade-summary-host',
    version: '1.0.0',
    osType: 'windows',
    osVersion: 'Windows Server 2022',
    arch: 'amd64',
    ipAddress: '10.33.2.61',
  }, 'request_upgrade_summary_register');
  await agents.publishVersion(tenantId, {
    version: '1.2.0',
    platform: 'WINDOWS',
    arch: 'amd64',
    productLine: 'windows-go-full',
    signatureKeyId: 'test-key',
    artifactSize: 1,
    downloadUrl: 'https://example.invalid/upgrade-summary',
    checksumSha256: 'a'.repeat(64),
    signature: 'unsigned',
    createdBy: 'test',
  });

  const result = await new PgDevicesRepository(database).list(tenantId, {
    page: 1,
    pageSize: 20,
    filter: {},
  });
  const item = result.items.find((candidate) => candidate.agentId === registered.id);
  assert.equal(item?.agentRole, 'full_agent');
  assert.equal(item?.upgradeAvailable, true);
  assert.equal(item?.targetVersion, '1.2.0');
});

test('统一设备列表以最新匹配 Release 判断升级，当前版本优先于旧版本', async () => {
  const database = new PgliteDatabase();
  await runMigrations(database, 'src/database/migrations');
  const tenantId = 'tenant_device_upgrade_current_release';
  const agents = new AgentsApplicationService(new PgAgentsRepository(database));
  const registered = await agents.register(tenantId, {
    agentKey: 'upgrade-current-agent',
    machineId: 'upgrade-current-machine',
    hostname: 'upgrade-current-host',
    version: '1.2.0',
    osType: 'windows',
    osVersion: 'Windows Server 2022',
    arch: 'amd64',
    ipAddress: '10.33.2.62',
  }, 'request_upgrade_current_register');
  for (const version of ['1.1.0', '1.2.0']) {
    await agents.publishVersion(tenantId, {
      version,
      platform: 'WINDOWS',
      arch: 'amd64',
      productLine: 'windows-go-full',
      signatureKeyId: 'test-key',
      artifactSize: 1,
      downloadUrl: `https://example.invalid/${version}`,
      checksumSha256: 'b'.repeat(64),
      signature: 'unsigned',
      createdBy: 'test',
    });
  }

  const result = await new PgDevicesRepository(database).list(tenantId, {
    page: 1,
    pageSize: 20,
    filter: {},
  });
  const item = result.items.find((candidate) => candidate.agentId === registered.id);
  assert.equal(item?.upgradeAvailable, false);
  assert.equal(item?.targetVersion, undefined);
});

test('统一设备列表应用数量只统计当前发现的站点', async () => {
  const database = new PgliteDatabase();
  await runMigrations(database, 'src/database/migrations');
  const tenantId = 'tenant_device_application_count';
  const host = await new PgAssetsRepository(database).createHost(tenantId, {
    hostname: 'happy',
    displayName: 'happy',
    primaryIp: '10.33.2.38',
    osType: 'LINUX',
    agentId: 'agent-happy',
    managementMode: 'AGENT',
    status: 'ACTIVE',
  });
  const projector = new StandardDeviceDiscoveryProjector(database);
  const context = {
    tenantId,
    hostId: host.id,
    discoveryProviderKey: 'agent:agent-happy',
    discoverySource: 'AGENT' as const,
  };
  const discovery = (siteKeys: string[]) => ({
    apiVersion: 'gcac.device-discovery/v2',
    device: { stableKey: 'agent-host:agent-happy', displayName: 'happy', productFamily: 'AGENT_HOST' },
    capabilities: [],
    frameworks: [{ stableKey: 'framework:nginx', frameworkType: 'web.nginx', displayName: 'NGINX' }],
    sites: siteKeys.map((stableKey) => ({
      stableKey,
      frameworkStableKey: 'framework:nginx',
      siteType: 'web.virtual-host',
      displayName: stableKey,
      addresses: ['127.0.0.1'],
      port: 443,
      protocol: 'HTTPS',
    })),
    managedTargets: [],
    certificates: [],
    certificateBindings: [],
    warnings: [],
  });
  const historicalSiteKeys = Array.from({ length: 38 }, (_, index) => `site:${index + 1}`);

  await projector.project(context, discovery(historicalSiteKeys));
  const firstList = await new PgDevicesRepository(database).list(tenantId, {
    page: 1,
    pageSize: 20,
    filter: {},
  });
  assert.equal(firstList.items[0]?.applicationAssetCount, 38);

  await projector.project(context, discovery(historicalSiteKeys.slice(0, 7)));
  const activeAndStale = await database.query<{ status: string; count: string }>(
    `select status, count(*)::text as count
     from pg_site_assets
     where tenant_id=$1 and device_id=$2
     group by status
     order by status`,
    [tenantId, host.id],
  );
  assert.deepEqual(activeAndStale.rows, [{ status: 'ACTIVE', count: '7' }, { status: 'STALE', count: '31' }]);
  const refreshedList = await new PgDevicesRepository(database).list(tenantId, {
    page: 1,
    pageSize: 20,
    filter: {},
  });
  assert.equal(refreshedList.items[0]?.applicationAssetCount, 7);
});

test('Spec033 统一设备列表支持筛选、分页和 Host 权限范围', async () => {
  const database = new PgliteDatabase();
  await runMigrations(database, 'src/database/migrations');
  const devices = new PgDeviceAssetsRepository(database);
  const tenantId = 'tenant_spec033_devices_filter';
  const first = await devices.create(tenantId, {
    displayName: 'ADC A', managementAddress: '10.33.3.1', managementPort: 443, deviceFamily: 'NETSCALER_ADC', credentialId: 'secret_a', authMode: 'AUTO', tlsVerify: true,
  });
  await devices.create(tenantId, {
    displayName: 'ADC B', managementAddress: '10.33.3.2', managementPort: 443, deviceFamily: 'NETSCALER_ADC', credentialId: 'secret_b', authMode: 'AUTO', tlsVerify: true,
  });

  const result = await new PgDevicesRepository(database).list(tenantId, {
    page: 1,
    pageSize: 1,
    filter: { category: 'NETWORK_APPLIANCE' },
    authorizedHostIds: [first.hostId],
  });

  assert.equal(result.total, 1);
  assert.equal(result.items[0]?.id, first.hostId);
});

test('Spec033 统一设备列表不展示服务资产已删除的 ADC 残留 Host', async () => {
  const database = new PgliteDatabase();
  await runMigrations(database, 'src/database/migrations');
  const tenantId = 'tenant_deleted_adc_projection';
  const device = await new PgDeviceAssetsRepository(database).create(tenantId, {
    displayName: 'ADC 残留投影',
    managementAddress: '10.33.3.49',
    managementPort: 443,
    deviceFamily: 'NETSCALER_ADC',
    credentialId: 'secret_deleted_adc',
    authMode: 'AUTO',
    tlsVerify: true,
  });
  await database.query(
    `update pg_service_assets set status='DELETED', deleted_at=now() where tenant_id=$1 and id=$2`,
    [tenantId, device.id],
  );
  const result = await new PgDevicesRepository(database).list(tenantId, {
    page: 1,
    pageSize: 20,
    filter: {},
  });

  assert.equal(result.total, 0);
});

test('Spec033 统一健康状态覆盖五种公共状态且保留详情动作边界', async () => {
  const now = new Date('2026-07-25T08:00:00.000Z');
  assert.equal(mapAgentHealth('online', now.toISOString(), now), 'HEALTHY');
  assert.equal(mapAgentHealth('ONLINE', now.toISOString(), now), 'HEALTHY');
  assert.equal(mapAgentHealth('upgrading'), 'DEGRADED');
  assert.equal(mapAgentHealth('offline'), 'UNREACHABLE');
  assert.equal(mapAgentHealth('disabled'), 'DISABLED');
  assert.equal(mapAgentHealth('missing'), 'UNKNOWN');
  assert.equal(mapNetworkDeviceHealth('ACTIVE', 'NITRO_TIMEOUT', 'FULL', undefined), 'UNREACHABLE');

  const database = new PgliteDatabase();
  await runMigrations(database, 'src/database/migrations');
  const device = await new PgDeviceAssetsRepository(database).create('tenant_spec033_device_detail', {
    displayName: 'ADC Detail', managementAddress: '10.33.4.49', managementPort: 443,
    deviceFamily: 'NETSCALER_ADC', credentialId: 'secret_detail', authMode: 'AUTO', tlsVerify: true,
  });
  const detail = await new PgDevicesRepository(database).get('tenant_spec033_device_detail', device.hostId);

  assert.equal(detail?.extensionType, 'NETWORK_APPLIANCE');
  assert.ok(!detail?.allowedActions.includes('device.connection.test'));
  assert.ok(!detail?.allowedActions.includes('UPGRADE_AGENT'));
  assert.equal(detail?.publicSummary.managementMode, 'AGENTLESS');
});

test('Spec033 设备详情只读取统一发现框架、站点、证书和绑定资源', async () => {
  const database = new PgliteDatabase();
  await runMigrations(database, 'src/database/migrations');
  const tenantId = 'tenant_unified_detail_resources';
  const device = await new PgDeviceAssetsRepository(database).create(tenantId, {
    displayName: 'ADC Resources', managementAddress: '10.33.4.50', managementPort: 443,
    deviceFamily: 'NETSCALER_ADC', credentialId: 'secret_resources', authMode: 'AUTO', tlsVerify: false,
  });
  await database.query(
    `insert into pg_certificate_assets (
      id, name, primary_domain, source_type, status, created_by
    ) values ('asset_detail', 'Managed Detail', 'detail.example', 'IMPORTED', 'ACTIVE', 'user_admin')`,
  );
  await database.query(
    `insert into pg_certificate_versions (
      id, certificate_asset_id, version_no, common_name, issuer, subject, serial_number,
      not_before, not_after, fingerprint_sha256, public_key_algorithm, signature_algorithm,
      leaf_storage_ref, chain_status, deployable, source_type, status, created_by
    ) values (
      'version_detail', 'asset_detail', 1, 'detail.example', '{"commonName":"issuer"}'::jsonb,
      '{"commonName":"detail.example"}'::jsonb, '01', '2026-01-01T00:00:00.000Z',
      '2027-01-01T00:00:00.000Z', repeat('a', 64), 'RSA', 'SHA256-RSA',
      'storage://detail', 'COMPLETE', true, 'IMPORTED', 'ACTIVE', 'user_admin'
    )`,
  );
  await new StandardDeviceDiscoveryProjector(database).project({
    tenantId,
    hostId: device.hostId,
    deviceAssetId: device.id,
    discoveryProviderKey: 'plugin-version:citrix-fixture',
    discoverySource: 'AGENT',
  }, {
    apiVersion: 'gcac.device-discovery/v2',
    device: {
      stableKey: 'citrix-adc:10.33.4.50',
      displayName: 'ADC Resources',
      productFamily: 'citrix.netscaler-adc',
      softwareVersion: '13.1',
      managementAddress: '10.33.4.50',
    },
    capabilities: [{ key: 'device.discover', available: true }],
    frameworks: [
      { stableKey: 'framework:lbserver', frameworkType: 'citrix.lb-server', displayName: 'LBServer' },
      { stableKey: 'framework:vpnserver', frameworkType: 'citrix.vpn-server', displayName: 'VPNServer' },
    ],
    sites: [
      {
        stableKey: 'LB:lb-detail', frameworkStableKey: 'framework:lbserver', siteType: 'network.virtual-server',
        displayName: 'lb-detail', addresses: ['10.33.4.60'], port: 443, protocol: 'HTTPS', metadata: { virtualServerType: 'LB' },
      },
      {
        stableKey: 'VPN:vpn-detail', frameworkStableKey: 'framework:vpnserver', siteType: 'network.virtual-server',
        displayName: 'vpn-detail', addresses: ['10.33.4.61'], port: 443, protocol: 'HTTPS', metadata: { virtualServerType: 'VPN' },
      },
    ],
    managedTargets: [
      {
        stableKey: 'TARGET:LB:lb-detail', frameworkStableKey: 'framework:lbserver', siteStableKey: 'LB:lb-detail',
        targetType: 'tls.binding', targetKey: 'LB:lb-detail', supportedCapabilities: ['certificate.deploy'], executionLocations: ['CONTROL_PLANE'],
      },
      {
        stableKey: 'TARGET:VPN:vpn-detail', frameworkStableKey: 'framework:vpnserver', siteStableKey: 'VPN:vpn-detail',
        targetType: 'tls.binding', targetKey: 'VPN:vpn-detail', supportedCapabilities: ['certificate.deploy'], executionLocations: ['CONTROL_PLANE'],
      },
    ],
    certificates: [{
      stableKey: 'CERT:cert-detail', sha256Fingerprint: 'a'.repeat(64), name: 'cert-detail',
      subject: 'CN=detail.example', issuer: 'CN=issuer', notBefore: '2026-01-01T00:00:00.000Z', notAfter: '2027-01-01T00:00:00.000Z',
      metadata: { certkey: 'cert-detail' },
    }, {
      stableKey: 'CERT:cert-detail-b', sha256Fingerprint: 'b'.repeat(64), name: 'cert-detail-b',
      subject: 'CN=detail.example', issuer: 'CN=issuer', notBefore: '2026-01-01T00:00:00.000Z', notAfter: '2027-01-01T00:00:00.000Z',
      metadata: { certkey: 'cert-detail-b' },
    }],
    certificateBindings: [
      {
        stableKey: 'BINDING:LB:lb-detail:cert-detail', managedTargetStableKey: 'TARGET:LB:lb-detail',
        certificateStableKey: 'CERT:cert-detail', bindingName: 'lb-detail',
      },
      {
        stableKey: 'BINDING:VPN:vpn-detail:cert-detail', managedTargetStableKey: 'TARGET:VPN:vpn-detail',
        certificateStableKey: 'CERT:cert-detail-b', bindingName: 'vpn-detail',
      },
    ],
    warnings: [],
  });
  await database.query(
    `insert into pg_documents (namespace, document_id, payload)
     values ('security.audit_logs', 'audit_detail', $1::jsonb)`,
    [JSON.stringify({
      eventType: 'device_asset.connection_tested',
      action: 'device_asset.test_connection',
      resourceType: 'device_asset',
      resourceId: device.id,
      result: 'success',
      riskLevel: 'high',
      actorId: 'user_admin',
      createdAt: '2026-07-23T03:00:00.000Z',
    })],
  );

  const overview = await new PgDevicesRepository(database).get(tenantId, device.hostId, { includes: new Set() });
  assert.deepEqual(overview?.frameworks, []);
  assert.deepEqual(overview?.sites, []);
  assert.deepEqual(overview?.certificates, []);
  assert.deepEqual(overview?.logs, []);
  assert.deepEqual(overview?.resourceCounts, { frameworks: 2, sites: 2, certificates: 2, logs: 1 });

  const certificates = await new PgDevicesRepository(database).get(tenantId, device.hostId, { includes: new Set(['certificates', 'sites']) });
  assert.deepEqual(certificates?.frameworks, []);
  assert.deepEqual(certificates?.logs, []);
  assert.equal(certificates?.sites.length, 2);
  assert.equal(certificates?.certificates.length, 2);

  const scopedSites = await new PgDevicesRepository(database).get(tenantId, device.hostId, {
    includes: new Set(['sites']),
    siteFrameworkId: certificates?.sites.find((site) => site.name === 'lb-detail')?.frameworkInstanceId,
  });
  assert.deepEqual(scopedSites?.sites.map((site) => site.name), ['lb-detail']);
  assert.deepEqual(scopedSites?.sites.map((site) => site.frameworkInstanceId), [certificates?.sites.find((site) => site.name === 'lb-detail')?.frameworkInstanceId]);

  const detail = await new PgDevicesRepository(database).get(tenantId, device.hostId);
  const extension = detail?.extensionSummary ?? {};
  assert.equal('virtualServers' in extension, false);
  assert.equal('certificateResources' in extension, false);
  assert.equal('certificateBindings' in extension, false);
  assert.equal('deviceLogs' in extension, false);
  assert.deepEqual(detail?.frameworks.map((framework) => framework.displayName), ['LBServer', 'VPNServer']);
  assert.deepEqual(detail?.sites.map((site) => site.frameworkType), ['citrix.lb-server', 'citrix.vpn-server']);
  assert.equal(detail?.overview.deviceType, 'NETSCALER_ADC');
  assert.equal(detail?.certificates.length, 2);
  assert.equal(detail?.certificates[0]?.fingerprintSha256, 'A'.repeat(64));
  assert.equal(detail?.certificates[1]?.fingerprintSha256, 'B'.repeat(64));
  assert.equal(detail?.certificates[0]?.issuer, 'CN=issuer');
  assert.equal(detail?.sites.find((site) => site.metadata.virtualServerType === 'LB')?.bindings.length, 1);
  assert.equal(detail?.sites.find((site) => site.metadata.virtualServerType === 'VPN')?.bindings.length, 1);
  assert.equal(detail?.logs[0]?.eventType, 'device_asset.connection_tested');
});
test('Spec033 平台 Registry 按 Agent 分组提供 Windows 与 Linux 发行版入口，并兼容旧请求键', () => {
  const registry = new DevicePlatformRegistry();
  const platforms = registry.list();
  assert.equal(platforms.length, 7);
  assert.deepEqual(platforms.filter((item) => item.supportStatus === 'SUPPORTED').map((item) => item.key), [
    'windows-server-2008-r2', 'windows-server-2012-r2', 'windows-server-2016-plus', 'linux-red-hat', 'linux-debian-ubuntu', 'linux-kylin', 'linux-uos',
  ]);
  assert.ok(platforms.every((item) => item.onboardingKind === 'AGENT_INSTALL'));
  assert.ok(platforms.every((item) => item.group === 'AGENT'));
  assert.deepEqual(platforms.filter((item) => item.key.startsWith('linux-')).map((item) => item.handlerKey), ['LINUX_GO', 'LINUX_GO', 'LINUX_GO', 'LINUX_GO']);
  assert.deepEqual(platforms.filter((item) => item.key.startsWith('linux-')).map((item) => item.supportDescriptionKey), [
    'devices.platforms.linuxRedHatDescription', 'devices.platforms.linuxDebianUbuntuDescription',
    'devices.platforms.linuxKylinDescription', 'devices.platforms.linuxUosDescription',
  ]);
  assert.deepEqual(platforms.filter((item) => item.key.startsWith('linux-')).map((item) => item.platformFamily), [
    'red-hat', 'debian-ubuntu', 'kylin', 'uos',
  ]);
  assert.equal(registry.requireSupported('windows').key, 'windows-server-2016-plus');
  assert.equal(registry.requireSupported('windows-compatibility').key, 'windows-server-2012-r2');
  assert.equal(registry.requireSupported('linux').key, 'linux-red-hat');
});

test('Spec033 统一添加生成 Agent 一键安装会话', async () => {
  let linuxPlatformFamily: string | undefined;
  const agents = {
    createAgentInstallSession: async (_tenantId: string, input: { platform: string; platformFamily?: string }, _requestId: string, baseUrl: string) => {
      linuxPlatformFamily = input.platformFamily;
      if (input.platform === 'windows_compatibility') {
        return ({
          sessionId: 'aginst_devices_compat_test',
          platform: 'windows_compatibility_service',
          expiresAt: '2099-01-01T00:00:00.000Z',
          bootstrapUrl: `${baseUrl}/agent-install/c?t=12345678`,
          installCommand: `iex (new-object net.webclient).DownloadString('${baseUrl}/agent-install/c?t=12345678')`,
          bootstrapTokenPreview: '12345678',
          serviceName: 'GCACWindowsCompatibilityAgent',
          displayName: 'GCAC Windows Compatibility Agent',
          installRoot: 'C:\\Program Files\\GCAC\\WindowsCompatibilityAgent',
          configDir: 'C:\\ProgramData\\GCAC\\WindowsCompatibilityAgent\\config',
          dataDir: 'C:\\ProgramData\\GCAC\\WindowsCompatibilityAgent\\data',
          logDir: 'C:\\ProgramData\\GCAC\\WindowsCompatibilityAgent\\logs',
          agentKey: 'windows-compat-agent',
          zone: 'default',
          enrollmentTokenPreview: 'enroll_redacted',
        });
      }
      return ({
        sessionId: 'aginst_devices_test',
        platform: input.platform === 'windows_go' ? 'windows_go_service' : 'linux_go_systemd',
        expiresAt: '2099-01-01T00:00:00.000Z',
        bootstrapUrl: `${baseUrl}/agent-install.ps1?token=12345678`,
        installCommand: `irm '${baseUrl}/agent-install.ps1?token=12345678' | iex`,
        bootstrapTokenPreview: '12345678',
        serviceName: 'GCACAgent',
        displayName: 'GCAC Agent',
        installRoot: 'C:\\Program Files\\GCAC',
        configDir: 'C:\\ProgramData\\GCAC\\config',
        dataDir: 'C:\\ProgramData\\GCAC\\data',
        logDir: 'C:\\ProgramData\\GCAC\\logs',
        agentKey: 'windows-go-agent',
        zone: 'default',
        enrollmentTokenPreview: 'enroll_redacted',
      });
    },
  } as unknown as AgentsApplicationService;
  const service = new DevicesApplicationService(new PgDevicesRepository(new PgliteDatabase()), undefined, agents);
  const windows = await service.onboard('tenant-onboarding', {
    platformKey: 'windows',
  }, 'user-onboarding', 'request-onboarding', 'https://gcac.example.test');
  if (windows.onboardingKind !== 'AGENT_INSTALL') assert.fail('应返回 Agent 安装会话');
  assert.match(windows.installSession.installCommand, /irm '.*agent-install\.ps1\?token=12345678' \| iex/);
  assert.equal(windows.installSession.expiresAt, '2099-01-01T00:00:00.000Z');
  assert.equal('enrollmentToken' in windows, false);
  assert.equal('installMaterials' in windows, false);
  assert.equal('installCommand' in windows, false);

  const expectedCompatCommand = "iex (new-object net.webclient).DownloadString('https://gcac.example.test/agent-install/c?t=12345678')";
  const windows2012 = await service.onboard('tenant-onboarding', {
    platformKey: 'windows-server-2012-r2',
  }, 'user-onboarding', 'request-onboarding-2012', 'https://gcac.example.test');
  if (windows2012.onboardingKind !== 'AGENT_INSTALL') assert.fail('应返回 Agent 安装会话');
  assert.equal(windows2012.installSession.installCommand, expectedCompatCommand);

  const windows2008 = await service.onboard('tenant-onboarding', {
    platformKey: 'windows-server-2008-r2',
  }, 'user-onboarding', 'request-onboarding-2008', 'https://gcac.example.test');
  if (windows2008.onboardingKind !== 'AGENT_INSTALL') assert.fail('应返回 Agent 安装会话');
  assert.equal(windows2008.installSession.installCommand, expectedCompatCommand);
  assert.doesNotMatch(windows2008.installSession.installCommand, /ExecutionPolicy|HttpWebRequest/i);

  const linuxKylin = await service.onboard('tenant-onboarding', {
    platformKey: 'linux-kylin',
  }, 'user-onboarding', 'request-onboarding-kylin', 'https://gcac.example.test');
  if (linuxKylin.onboardingKind !== 'AGENT_INSTALL') assert.fail('应返回 Linux Agent 安装会话');
  assert.equal(linuxPlatformFamily, 'kylin');
});

test('Spec033 统一插件设备接入原子创建设备绑定和能力分配', async () => {
  const database = new PgliteDatabase();
  await runMigrations(database, 'src/database/migrations');
  const tenantId = 'tenant_plugin_onboarding';
  const plugins = new UnifiedPluginsApplicationService(new PgUnifiedPluginsRepository(database));
  const pluginRoot = resolve('src/modules/plugins/builtin-plugins/citrix-adc');
  const manifest = JSON.parse(await readFile(resolve(pluginRoot, 'manifest.json'), 'utf8')) as {
    resources: Record<string, string | Record<string, string>>;
    capabilities?: unknown[];
  };
  const workflowResources = manifest.resources.workflows as Record<string, string> | undefined;
  const resourcePaths = flattenResourcePaths(manifest.resources);
  const resources = Object.fromEntries(await Promise.all(resourcePaths.map(async (path) => [path, await readFile(resolve(pluginRoot, path), 'utf8')])));
  const imported = await plugins.importVersion(tenantId, { manifest, resources }, 'BUILTIN');
  await plugins.approvePermissions(imported.id, (manifest as unknown as { permissions: string[] }).permissions);
  await plugins.enableVersion(imported.id);
  await createUsernamePasswordCredential(database, tenantId, 'cred_adc', 'sec_adc');
  const discovery = JSON.parse(await readFile(resolve('../compatibility/fixtures/device-plugins/mock-adc.discovery.json'), 'utf8')) as Record<string, unknown>;
  const executedCapabilities: string[] = [];
  const pluginWorkflows = {
    require: async (pluginVersionId: string, capabilityKey: string) => ({
      pluginVersionId,
      capabilityKey,
      workflowResourcePath: `workflows/${capabilityKey}.json`,
      workflowTemplateId: `template_${capabilityKey}`,
      workflowVersionId: capabilityKey,
      workflowContentSha256: `sha256:${capabilityKey}`,
      createdAt: new Date().toISOString(),
    }),
  } as PluginWorkflowPublisherService;
  const workflows = {
    getVersion: async (versionId: string) => workflowVersionFixture(versionId, workflowResources?.[versionId], resources),
    execute: async ({ templateVersionId }: { templateVersionId: string }): Promise<WorkflowRunResult> => {
      executedCapabilities.push(templateVersionId);
      return {
        id: `run_${templateVersionId}`,
        mode: 'real_test',
        executionBranch: 'deploy',
        plannedOnly: false,
        status: 'success',
        renderedSteps: [],
        stepResults: templateVersionId === 'device.discover' ? [{
          name: 'normalizeDiscovery',
          type: 'transform',
          status: 'success',
          attempts: 1,
          plan: {},
          extracted: { discovery },
          assertions: [],
          logs: [],
        }] : [],
        rollbackResults: [],
      logs: [],
    };
  },
  } as unknown as WorkflowTemplatesApplicationService;
  const bindingService = new PluginBindingsApplicationService(new PluginBindingsRepository(database));
  const service = new DevicesApplicationService(
    new PgDevicesRepository(database),
    undefined,
    undefined,
    database,
    plugins,
    undefined,
    bindingService,
    pluginWorkflows,
    workflows,
    undefined,
    new StandardDeviceDiscoveryProjector(database),
    undefined,
  );
  const result = await service.onboard(tenantId, {
    platformKey: 'plugin', pluginVersionId: imported.id, formValues: {
      displayName: 'ADC', address: '10.33.5.49', port: 443, authMode: 'NITRO_HEADER',
      credential: 'cred_adc', tlsVerify: true,
    },
  }, 'user_adc', 'request_adc');

  assert.equal(result.onboardingKind, 'PLUGIN_MANAGED');
  if (result.onboardingKind !== 'PLUGIN_MANAGED') assert.fail('应返回插件接入结果');
  assert.equal(result.device.deviceFamily, 'citrix.netscaler-adc');
  assert.equal(result.binding.managedContext?.hostId, result.device.hostId);
  assert.deepEqual(result.binding.inputBindings.credentials.credential, { credentialId: 'cred_adc' });
  assert.deepEqual(result.binding.inputBindings.variables, {});
  assert.deepEqual(result.binding.inputBindings.connections.management, {
    host: '10.33.5.49', port: 443, tls: { verifyPeer: true },
  });
  assert.equal(result.assignments.length, manifest.capabilities?.length ?? 0);
  assert.deepEqual(executedCapabilities, ['device.connection.test', 'device.identity.detect', 'device.discover']);
  assert.ok('projection' in result.discovery);
  assert.equal(result.discovery.projection?.certificateBindings, 1);
  assert.ok(!JSON.stringify(result).includes('"password":"'));
  await database.query(
    `update unified_plugin_versions
     set tenant_id='SYSTEM', owner_type='SYSTEM', owner_id=null
     where id=$1`,
    [imported.id],
  );
  const detail = await service.get(tenantId, result.device.hostId, 'zh-CN');
  assert.equal(detail.extension.type, 'PLUGIN');
  assert.equal(detail.pluginUi?.pluginId, 'device.citrix.netscaler-adc');
  assert.equal(detail.pluginUi?.source, 'BUILTIN');
  assert.deepEqual(detail.pluginUi?.capabilities, result.assignments.map((item) => item.capabilityKey).sort());
  const actions = (detail.pluginUi?.presentation?.actions ?? []) as Array<{ capabilityKey: string }>;
  assert.ok(actions.every((action) => detail.pluginUi?.capabilities.includes(action.capabilityKey)));
  const snapshots = await database.query<{ count: string }>(
    'select count(*)::text as count from plugin_discovery_snapshots where tenant_id=$1 and device_asset_id=$2',
    [tenantId, result.device.id],
  );
  assert.equal(snapshots.rows[0]?.count, '1');
  const certificateBindings = await database.query<{ count: string }>(
    'select count(*)::text as count from pg_certificate_bindings where tenant_id=$1',
    [tenantId],
  );
  assert.equal(certificateBindings.rows[0]?.count, '1');
  const serviceAsset = await database.query<{ status: string; metadata: Record<string, unknown> }>(
    'select status, metadata from pg_service_assets where tenant_id=$1 and id=$2',
    [tenantId, result.device.id],
  );
  assert.equal(serviceAsset.rows[0]?.status, 'ACTIVE');
  assert.equal(serviceAsset.rows[0]?.metadata.onboardingState, 'ACTIVE');

  await bindingService.updateBinding(tenantId, result.binding.id, {
    expectedVersion: result.binding.version,
    inputBindings: {
      apiVersion: 'gcac.input-bindings/v1',
      variables: { address: '10.33.5.49', managementPort: 443, tlsVerify: true },
      connections: {
        'connection.address': '10.33.5.49',
        'connection.port': 443,
        'tls.verifyPeer': true,
      } as never,
      credentials: { credential: { credentialId: 'cred_adc' } },
      artifacts: {},
    },
  });
  executedCapabilities.length = 0;
  await assert.rejects(
    () => service.executeCapability(tenantId, result.device.hostId, 'device.discover'),
    (error: unknown) => error instanceof AppError && error.errorCode === 'VALIDATION_FAILED',
  );
  assert.deepEqual(executedCapabilities, []);
  const rejectedBinding = await bindingService.getTenantBinding(tenantId, result.binding.id);
  assert.deepEqual(rejectedBinding.inputBindings.variables, {
    address: '10.33.5.49', managementPort: 443, tlsVerify: true,
  });
  assert.equal(rejectedBinding.inputBindings.connections.management, undefined);
});

test('Spec033 插件设备接入失败保留设备并写入可恢复状态', async () => {
  const database = new PgliteDatabase();
  await runMigrations(database, 'src/database/migrations');
  const tenantId = 'tenant_plugin_onboarding_failed';
  const plugins = new UnifiedPluginsApplicationService(new PgUnifiedPluginsRepository(database));
  const pluginRoot = resolve('src/modules/plugins/builtin-plugins/citrix-adc');
  const manifest = JSON.parse(await readFile(resolve(pluginRoot, 'manifest.json'), 'utf8')) as {
    resources: Record<string, string | Record<string, string>>;
    permissions: string[];
  };
  const workflowResources = manifest.resources.workflows as Record<string, string> | undefined;
  const resourcePaths = flattenResourcePaths(manifest.resources);
  const resources = Object.fromEntries(await Promise.all(resourcePaths.map(async (path) => [path, await readFile(resolve(pluginRoot, path), 'utf8')])));
  const imported = await plugins.importVersion(tenantId, { manifest, resources }, 'BUILTIN');
  await plugins.approvePermissions(imported.id, manifest.permissions);
  await plugins.enableVersion(imported.id);
  await createUsernamePasswordCredential(database, tenantId, 'cred_adc_failed', 'sec_adc_failed');
  const pluginWorkflows = {
    require: async (pluginVersionId: string, capabilityKey: string) => ({
      pluginVersionId,
      capabilityKey,
      workflowResourcePath: `workflows/${capabilityKey}.json`,
      workflowTemplateId: `template_${capabilityKey}`,
      workflowVersionId: capabilityKey,
      workflowContentSha256: `sha256:${capabilityKey}`,
      createdAt: new Date().toISOString(),
    }),
  } as PluginWorkflowPublisherService;
  const workflows = {
    getVersion: async (versionId: string) => workflowVersionFixture(versionId, workflowResources?.[versionId], resources),
    execute: async (): Promise<WorkflowRunResult> => {
      throw new AppError('PLUGIN_CAPABILITY_EXECUTION_FAILED', '模拟连接失败');
    },
  } as unknown as WorkflowTemplatesApplicationService;
  const service = new DevicesApplicationService(
    new PgDevicesRepository(database),
    undefined,
    undefined,
    database,
    plugins,
    undefined,
    new PluginBindingsApplicationService(new PluginBindingsRepository(database)),
    pluginWorkflows,
    workflows,
    undefined,
    new StandardDeviceDiscoveryProjector(database),
  );

  await assert.rejects(
    service.onboard(tenantId, {
      platformKey: 'plugin', pluginVersionId: imported.id, formValues: {
        displayName: 'ADC Failed', address: '10.33.5.50', port: 443, authMode: 'NITRO_HEADER',
        credential: 'cred_adc_failed', tlsVerify: true,
      },
    }, 'user_adc', 'request_adc_failed'),
    (error: unknown) => error instanceof AppError && error.errorCode === 'PLUGIN_CAPABILITY_EXECUTION_FAILED',
  );

  const deviceRows = await database.query<{ service_asset_id: string; last_error_code: string }>(
    'select service_asset_id, last_error_code from pg_device_assets where tenant_id=$1',
    [tenantId],
  );
  assert.equal(deviceRows.rows.length, 1);
  assert.equal(deviceRows.rows[0]?.last_error_code, 'PLUGIN_CAPABILITY_EXECUTION_FAILED');
  const serviceAsset = await database.query<{ status: string; metadata: Record<string, unknown> }>(
    'select status, metadata from pg_service_assets where tenant_id=$1 and id=$2',
    [tenantId, deviceRows.rows[0]?.service_asset_id],
  );
  assert.equal(serviceAsset.rows[0]?.status, 'UNKNOWN');
  assert.equal(serviceAsset.rows[0]?.metadata.onboardingState, 'FAILED');
  assert.equal(serviceAsset.rows[0]?.metadata.onboardingErrorCode, 'PLUGIN_CAPABILITY_EXECUTION_FAILED');
});

test('Spec033 设备资产软删除后不再出现在统一设备列表', async () => {
  const database = new PgliteDatabase();
  await runMigrations(database, 'src/database/migrations');
  const assets = new PgDeviceAssetsRepository(database);
  const device = await assets.create('tenant_delete_device', {
    displayName: 'ADC Delete', managementAddress: '10.33.5.51', managementPort: 443,
    deviceFamily: 'NETSCALER_ADC', credentialId: 'secret_delete', authMode: 'AUTO', tlsVerify: true,
  });

  await assets.softDelete('tenant_delete_device', device.id);
  const listed = await new PgDevicesRepository(database).list('tenant_delete_device', {
    page: 1, pageSize: 20, filter: {}, sort: { field: 'displayName', direction: 'asc' },
  });
  assert.equal(listed.total, 0);
});

async function createUsernamePasswordCredential(
  database: DatabasePort,
  tenantId: string,
  credentialId: string,
  secretId: string,
): Promise<void> {
  const now = new Date().toISOString();
  await new CredentialsRepository(database).save({
    id: credentialId,
    tenantId,
    name: credentialId,
    kind: 'USERNAME_PASSWORD',
    scopeType: 'global',
    username: 'nsroot',
    secretSlots: { password: `secret://password/${secretId}#current` },
    metadata: {},
    status: 'active',
    version: 1,
    createdBy: 'user_adc',
    createdAt: now,
    updatedAt: now,
  });
}

function workflowVersionFixture(versionId: string, path: string | undefined, resources: Record<string, string>) {
  if (!path) throw new Error(`测试插件 Manifest 未声明 Workflow：${versionId}`);
  const source = resources[path];
  if (!source) throw new Error(`测试插件缺少 Workflow 资源：${path}`);
  return {
    id: versionId,
    templateId: `template_${versionId}`,
    version: 1,
    dslVersion: 'v1',
    status: 'published',
    contentHash: `sha256:${versionId}`,
    content: JSON.parse(source),
  };
}

function flattenResourcePaths(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  if (!value || typeof value !== 'object' || Array.isArray(value)) return [];
  return Object.values(value).flatMap(flattenResourcePaths);
}

class CountingDatabase implements DatabasePort {
  queryCount = 0;

  constructor(private readonly database: DatabasePort) {}

  exec(sql: string): Promise<void> {
    return this.database.exec(sql);
  }

  query<TRow extends Record<string, unknown> = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<QueryResult<TRow>> {
    this.queryCount += 1;
    return this.database.query<TRow>(sql, params);
  }

  transaction<T>(work: (tx: DatabasePort) => Promise<T>): Promise<T> {
    return this.database.transaction((tx) => work(new CountingDatabase(tx)));
  }

  resetQueryCount(): void {
    this.queryCount = 0;
  }
}
