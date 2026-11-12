import { createConnection } from 'node:net';
import { randomUUID } from 'node:crypto';
import type { NetworkRouteResolver } from '../../../common/http/network-route.js';
import type { DatabasePort } from '../../../database/database-port.js';
import { openGatewayRelayTunnel } from '../../gateway-agents/gateway-relay.js';
import { LivenessDomainService } from '../domain/liveness.domain-service.js';
import { LivenessRepository } from '../repository/liveness.repository.js';
import type { LivenessProjection, LivenessResourceType, LivenessSignalType } from '../schema/liveness.schema.js';

interface ProbeTargetRow extends Record<string, unknown> {
  tenant_id: string;
  resource_type: LivenessResourceType;
  resource_id: string;
  endpoint_host: string | null;
  endpoint_port: number | null;
  gateway_id: string | null;
}

interface ProbeTarget {
  tenantId: string;
  resourceType: LivenessResourceType;
  resourceId: string;
  host?: string;
  port?: number;
  gatewayId?: string;
}

export class LivenessApplicationService {
  private readonly repository: LivenessRepository;
  private readonly domain = new LivenessDomainService();
  private readonly schedulerOwnerId = `liveness-${process.pid}-${randomUUID()}`;

  constructor(
    private readonly db: DatabasePort,
    private readonly networkRouteResolver?: NetworkRouteResolver,
  ) {
    this.repository = new LivenessRepository(db);
  }

  async recordHeartbeat(tenantId: string, agentId: string, observedAt = new Date().toISOString()): Promise<void> {
    await this.repository.record({
      tenantId,
      resourceType: 'AGENT',
      resourceId: agentId,
      signalType: 'HEARTBEAT',
      source: 'AGENT',
      success: true,
      observedAt,
      observationId: `heartbeat:${agentId}:${observedAt}`,
    });
  }

  async recordHeartbeatTimeout(input: { tenantId: string; agentId: string; observedAt: string; reasonDetail?: string }): Promise<void> {
    await this.repository.record({
      tenantId: input.tenantId,
      resourceType: 'AGENT',
      resourceId: input.agentId,
      signalType: 'HEARTBEAT',
      source: 'CONTROL_PLANE',
      success: false,
      observedAt: input.observedAt,
      reasonCode: 'HEARTBEAT_MISSED',
      reasonDetail: input.reasonDetail,
      observationId: `heartbeat-timeout:${input.agentId}:${input.observedAt}`,
      requiredConsecutiveFailures: 2,
    });
  }

  async project(tenantId: string, resourceType: LivenessResourceType, resourceId: string, requiredSignals: LivenessSignalType[]): Promise<LivenessProjection> {
    return this.domain.project(await this.repository.list(tenantId, resourceType, resourceId), requiredSignals);
  }

  /**
   * 立即探测单个 Agent 的 TCP 管理端口。
   * 定时探测只能收敛最终状态，手动重新发现必须在入队前拿到当前结果。
   */
  async probeAgentManagementEndpoint(input: { tenantId: string; agentId: string; timeoutMs?: number; now?: Date }): Promise<{
    success: boolean;
    reasonCode?: string;
    reasonDetail?: string;
    host?: string;
    port?: number;
    projection: LivenessProjection;
  }> {
    const now = input.now ?? new Date();
    const target = (await this.listProbeTargets()).find((item) =>
      item.tenantId === input.tenantId && item.resourceType === 'AGENT' && item.resourceId === input.agentId);
    // Gateway 模式的目标端点由 Relay Resolver 按资产 ID 重新解析，控制面不需要
    // 先拿到可直连的 host/port；只有直连模式才要求本地投影包含完整端点。
    if (!target || (!target.gatewayId && (!target.host || !target.port))) {
      const reasonCode = 'MANAGEMENT_ENDPOINT_MISSING';
      if (target) await this.recordProbe(target, false, now, reasonCode, 'Agent 未提供可连接的 TCP 管理端点');
      return {
        success: false,
        reasonCode,
        reasonDetail: 'Agent 未提供可连接的 TCP 管理端点',
        host: target?.host,
        port: target?.port,
        projection: await this.project(input.tenantId, 'AGENT', input.agentId, ['HEARTBEAT', 'MANAGEMENT_TCP']),
      };
    }
    const result = await this.probeTarget(target, positiveInteger(input.timeoutMs, 3_000));
    await this.recordProbe(target, result.success, now, result.reasonCode, result.reasonDetail);
    return {
      ...result,
      host: target.host,
      port: target.port,
      projection: await this.project(input.tenantId, 'AGENT', input.agentId, ['HEARTBEAT', 'MANAGEMENT_TCP']),
    };
  }

  async evaluateManagementProbes(options: { timeoutMs?: number; concurrency?: number; now?: Date } = {}) {
    const now = options.now ?? new Date();
    const timeoutMs = positiveInteger(options.timeoutMs, 3_000);
    const concurrency = positiveInteger(options.concurrency, 20);
    if (!await this.acquireSchedulerLease(now)) {
      return { evaluated: 0, succeeded: 0, failed: 0, skippedGateway: 0, skipped: true, evaluatedAt: now.toISOString() };
    }
    const targets = await this.listProbeTargets();
    let cursor = 0;
    let succeeded = 0;
    let failed = 0;
    let skippedGateway = 0;
    const workers = Array.from({ length: Math.min(concurrency, Math.max(targets.length, 1)) }, async () => {
      while (cursor < targets.length) {
        const target = targets[cursor++];
        if (!target) continue;
        // Gateway 目标可以没有控制面直连端点，Relay Resolver 会从当前资产路由解析。
        if (!target.gatewayId && (!target.host || !target.port)) {
          await this.recordProbe(target, false, now, 'MANAGEMENT_ENDPOINT_MISSING');
          failed += 1;
          continue;
        }
        // Gateway 只提供受控的 TCP Relay；通过 Relay 验证目标端口，不能让控制面
        // 直接连接 Agent 的私网地址，也不能退回已经废弃的 GatewayTask 探测。
        const result = await this.probeTarget(target, timeoutMs);
        await this.recordProbe(target, result.success, now, result.reasonCode, result.reasonDetail);
        if (result.success) succeeded += 1;
        else failed += 1;
      }
    });
    await Promise.all(workers);
    return { evaluated: targets.length, succeeded, failed, skippedGateway, evaluatedAt: now.toISOString() };
  }

  private async acquireSchedulerLease(now: Date): Promise<boolean> {
    const leasedUntil = new Date(now.getTime() + 9_000).toISOString();
    const result = await this.db.query<{ owner_id: string }>(
      `insert into pg_device_liveness_scheduler_leases (lease_key, owner_id, leased_until, updated_at)
       values ('management-probe', $1, $2, $3)
       on conflict (lease_key) do update set
         owner_id=excluded.owner_id,
         leased_until=excluded.leased_until,
         updated_at=excluded.updated_at
       where pg_device_liveness_scheduler_leases.leased_until <= $3
          or pg_device_liveness_scheduler_leases.owner_id = $1
       returning owner_id`,
      [this.schedulerOwnerId, leasedUntil, now.toISOString()],
    );
    return result.rows[0]?.owner_id === this.schedulerOwnerId;
  }

  private async listProbeTargets(): Promise<ProbeTarget[]> {
    const result = await this.db.query<ProbeTargetRow>(
      `with agent_targets as (
         select payload->>'tenantId' tenant_id,
                'AGENT'::text resource_type,
                document_id resource_id,
                coalesce(
                  nullif(payload->'descriptor'->>'managementEndpoint', ''),
                  case
                    when nullif(payload->'descriptor'->>'ipAddress', '') is not null then
                      'http://' || (payload->'descriptor'->>'ipAddress') || ':' ||
                      case upper(coalesce(payload->'descriptor'->>'osType', ''))
                        when 'WINDOWS' then '18930'
                        when 'WINDOWS_COMPATIBILITY' then '18932'
                        else '18931'
                      end
                    when nullif(payload->'descriptor'->>'hostname', '') is not null then
                      'http://' || (payload->'descriptor'->>'hostname') || ':' ||
                      case upper(coalesce(payload->'descriptor'->>'osType', ''))
                        when 'WINDOWS' then '18930'
                        when 'WINDOWS_COMPATIBILITY' then '18932'
                        else '18931'
                      end
                    else null
                  end
                ) endpoint_host,
                null::integer endpoint_port,
                coalesce(
                  nullif(payload->'descriptor'->>'gatewayId', ''),
                  gateway_route.gateway_id,
                  nullif(install_session_route.gateway_id, '')
                ) gateway_id
           from pg_documents
           left join lateral (
             select route.gateway_id
               from pg_agent_gateway_routes route
              where route.tenant_id = payload->>'tenantId'
                and route.agent_key in (
                  nullif(payload->>'agentKey', ''),
                  nullif(payload #>> '{descriptor,agentKey}', '')
                )
              order by route.created_at desc
              limit 1
           ) gateway_route on true
           left join lateral (
             select nullif(session.payload->>'gatewayId', '') as gateway_id
               from pg_documents session
              where session.namespace = 'agents:installSessions'
                and session.payload->>'tenantId' = payload->>'tenantId'
                and session.payload->>'agentKey' in (
                  nullif(payload->>'agentKey', ''),
                  nullif(payload #>> '{descriptor,agentKey}', '')
                )
              order by session.payload->>'createdAt' desc
              limit 1
           ) install_session_route on true
          where namespace='agents:registrations'
            and payload->>'status' not in ('DISABLED', 'REVOKED')
       ), device_targets as (
         select host.tenant_id,
                'DEVICE'::text resource_type,
                host.id resource_id,
                service.address endpoint_host,
                device.management_port endpoint_port,
                device.gateway_id
           from pg_hosts host
           join pg_device_assets device on device.tenant_id=host.tenant_id and device.host_id=host.id
           join pg_service_assets service on service.tenant_id=device.tenant_id and service.id=device.service_asset_id and service.deleted_at is null
          where host.deleted_at is null and host.agent_id is null
            and coalesce(device.metadata->>'livenessMode', 'MANAGEMENT_TCP') <> 'DISCOVERY'
            and lower(coalesce(device.device_family, '')) not like 'cloud.%'
       )
       select * from agent_targets
       union all
       select * from device_targets`,
    );
    return result.rows.map((row) => {
      if (row.resource_type === 'AGENT') {
        const endpoint = parseAgentEndpoint(row.endpoint_host);
        return {
          tenantId: row.tenant_id,
          resourceType: row.resource_type,
          resourceId: row.resource_id,
          host: endpoint.host,
          port: endpoint.port,
          gatewayId: row.gateway_id ?? undefined,
        };
      }
      return {
        tenantId: row.tenant_id,
        resourceType: row.resource_type,
        resourceId: row.resource_id,
        host: row.endpoint_host ?? undefined,
        port: row.endpoint_port === null ? undefined : Number(row.endpoint_port),
        gatewayId: row.gateway_id ?? undefined,
      };
    });
  }

  private async recordProbe(target: ProbeTarget, success: boolean, observedAt: Date, reasonCode?: string, reasonDetail?: string): Promise<void> {
    await this.repository.record({
      tenantId: target.tenantId,
      resourceType: target.resourceType,
      resourceId: target.resourceId,
      signalType: 'MANAGEMENT_TCP',
      source: target.gatewayId ? 'GATEWAY' : 'CONTROL_PLANE',
      success,
      observedAt: observedAt.toISOString(),
      endpointHost: target.host,
      endpointPort: target.port,
      reasonCode,
      reasonDetail,
      observationId: `tcp:${target.resourceType}:${target.resourceId}:${observedAt.toISOString()}`,
      requiredConsecutiveFailures: 2,
    });
  }

  /**
   * 根据资产当前连接方式选择探测路径。
   * Gateway 模式只能走受控 Relay，禁止隐式回退到控制面直连，否则会把
   * 控制面无法访问目标私网端口错误地记录成 Agent 离线。
   */
  private async probeTarget(target: ProbeTarget, timeoutMs: number): Promise<ProbeResult> {
    if (!target.gatewayId) {
      if (!target.host || !target.port) return { success: false, reasonCode: 'MANAGEMENT_ENDPOINT_MISSING' };
      return probeTcp(target.host, target.port, timeoutMs);
    }
    if (!this.networkRouteResolver) {
      return {
        success: false,
        reasonCode: 'GATEWAY_RELAY_UNAVAILABLE',
        reasonDetail: '控制面未配置 Gateway Relay 路由解析器',
      };
    }
    try {
      const route = await this.networkRouteResolver.resolve(target.tenantId, {
        mode: 'GATEWAY',
        gatewayId: target.gatewayId,
        targetId: target.resourceId,
      });
      const tunnel = await openGatewayRelayTunnel({
        ...route,
        connectTimeoutMs: timeoutMs,
        handshakeTimeoutMs: timeoutMs,
      });
      // 握手成功代表 Gateway 已经从其所在网络建立了目标 TCP 连接；
      // liveness 只需验证连接建立，不应向 Agent 管理端口写入业务数据。
      tunnel.socket.destroy();
      return { success: true };
    } catch (error) {
      return {
        success: false,
        reasonCode: 'GATEWAY_RELAY_FAILED',
        reasonDetail: error instanceof Error ? error.message : String(error),
      };
    }
  }
}

interface ProbeResult {
  success: boolean;
  reasonCode?: string;
  reasonDetail?: string;
}

function parseAgentEndpoint(value: string | null): { host?: string; port?: number } {
  if (!value) return {};
  const candidate = value.includes('://') ? value : `http://${value}`;
  try {
    const url = new URL(candidate);
    const port = Number(url.port);
    return { host: normalizeListenHost(url.hostname), port: Number.isInteger(port) && port > 0 ? port : undefined };
  } catch {
    return {};
  }
}

function normalizeListenHost(host: string): string | undefined {
  if (!host || host === '0.0.0.0' || host === '::' || host === '[::]') return undefined;
  return host;
}

function positiveInteger(value: number | undefined, fallback: number): number {
  return value && Number.isFinite(value) && value > 0 ? Math.ceil(value) : fallback;
}

export function probeTcp(host: string, port: number, timeoutMs: number): Promise<{ success: boolean; reasonCode?: string; reasonDetail?: string }> {
  return new Promise((resolve) => {
    const socket = createConnection({ host, port });
    let settled = false;
    const finish = (result: { success: boolean; reasonCode?: string; reasonDetail?: string }) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(result);
    };
    socket.setTimeout(timeoutMs, () => finish({ success: false, reasonCode: 'TCP_CONNECT_TIMEOUT' }));
    socket.once('connect', () => finish({ success: true }));
    socket.once('error', (error: NodeJS.ErrnoException) => finish({
      success: false,
      reasonCode: tcpReasonCode(error.code),
      reasonDetail: error.message,
    }));
  });
}

function tcpReasonCode(code?: string): string {
  if (code === 'ECONNREFUSED') return 'TCP_CONNECTION_REFUSED';
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return 'TCP_DNS_FAILED';
  if (code === 'ENETUNREACH' || code === 'EHOSTUNREACH') return 'TCP_NO_ROUTE';
  return 'TCP_CONNECT_FAILED';
}
