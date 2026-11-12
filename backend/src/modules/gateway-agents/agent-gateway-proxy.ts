import { createHash, randomBytes } from 'node:crypto';
import { isIP } from 'node:net';
import type { DatabasePort } from '../../database/database-port.js';
import { AppError } from '../../common/errors/app-error.js';

export interface AgentProxyTarget {
 host: string;
 port: number;
 /** 只标记运行期可替换的 Agent 管理端点，兼容历史控制面目标记录。 */
 kind?: 'agent_management';
}

export interface AgentProxyClient { tokenHash: string; targets: AgentProxyTarget[] }

/** 使用数值段比较 Gateway 版本，避免 0.1.10 被字符串比较误判为低于 0.1.3。 */
export function isGatewayVersionSupported(version: string, minimum = '0.1.3'): boolean {
 const parse = (value: string): number[] | undefined => {
  const match = /^\s*(\d+)\.(\d+)\.(\d+)(?:[-+][0-9A-Za-z.-]+)?\s*$/.exec(value);
  return match ? match.slice(1).map(Number) : undefined;
 };
 const actual = parse(version);
 const required = parse(minimum);
 if (!actual || !required) return false;
 for (let index = 0; index < Math.max(actual.length, required.length); index += 1) {
  const left = actual[index] ?? 0;
  const right = required[index] ?? 0;
  if (left !== right) return left > right;
 }
 return true;
}

/** 代理地址只允许使用注册时上报的 IP，禁止回退到主机名或 DNS 名称。 */
export function resolveGatewayProxyHost(ipAddress?: string, managementEndpoint?: string): string | undefined {
 const ip = ipAddress?.trim();
 if (ip && isIP(ip) > 0) return ip;
 const endpoint = managementEndpoint?.trim();
 if (!endpoint) return undefined;
 try {
  const url = new URL(endpoint);
  if (!['http:', 'https:'].includes(url.protocol) || !url.hostname || isIP(url.hostname) === 0) return undefined;
  return url.hostname;
 } catch {
  return undefined;
 }
}

/** 把 HTTP(S) 地址归一为 Gateway 代理实际匹配的 host/port，丢弃路径和凭据。 */
function parseProxyTarget(value: string, kind?: AgentProxyTarget['kind']): AgentProxyTarget {
 let url: URL;
 try {
  url = new URL(value);
 } catch {
  throw new AppError('VALIDATION_FAILED', 'Gateway 代理上游地址无效');
 }
 if (!['http:', 'https:'].includes(url.protocol) || !url.hostname) {
  throw new AppError('VALIDATION_FAILED', 'Gateway 代理上游地址必须使用 HTTP(S)');
 }
 const host = url.hostname.replace(/^\[|\]$/gu, '').trim().toLowerCase();
 const port = Number(url.port || (url.protocol === 'https:' ? 443 : 80));
 if (!host || !Number.isInteger(port) || port < 1 || port > 65535) {
  throw new AppError('VALIDATION_FAILED', 'Gateway 代理上游地址的端口无效');
 }
 return { host, port, ...(kind ? { kind } : {}) };
}

function storedProxyTargets(value: unknown): AgentProxyTarget[] {
 if (!Array.isArray(value)) return [];
 return value.flatMap((item) => {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return [];
  const record = item as Record<string, unknown>;
  const host = typeof record.host === 'string'
   ? record.host.replace(/^\[|\]$/gu, '').trim().toLowerCase()
   : '';
  const port = Number(record.port);
  if (!host || !Number.isInteger(port) || port < 1 || port > 65535) return [];
  return [{
   host,
   port,
   ...(record.kind === 'agent_management' ? { kind: 'agent_management' as const } : {}),
  }];
 });
}

function mergeProxyTargets(targets: AgentProxyTarget[]): AgentProxyTarget[] {
 const merged = new Map<string, AgentProxyTarget>();
 for (const target of targets) {
  const key = `${target.host}:${target.port}`;
  if (!merged.has(key)) merged.set(key, target);
 }
 return [...merged.values()];
}

/** 引导身份仅能访问安装时固定的控制面地址，注册后由资产生命周期维持或撤销。 */
export async function createAgentGatewayProxy(db: DatabasePort, tenantId: string, gatewayId: string, agentKey: string, expiresAt: string, upstreams: string[]) {
 const result = await db.query<{ ip?: string; management_endpoint?: string; version: string }>(`select agent.payload #>> '{descriptor,ipAddress}' as ip,
       agent.payload #>> '{descriptor,managementEndpoint}' as management_endpoint,
       gateway.version
   from pg_gateways gateway join pg_documents agent on agent.namespace='agents:registrations'
     and agent.document_id=gateway.agent_id and agent.payload->>'tenantId'=gateway.tenant_id
   where gateway.tenant_id=$1 and gateway.id=$2 and gateway.status='online'`, [tenantId,gatewayId]);
 const gateway=result.rows[0];
 const proxyHost = resolveGatewayProxyHost(gateway?.ip, gateway?.management_endpoint);
 if (!proxyHost || !gateway?.version || !isGatewayVersionSupported(gateway.version)) throw new AppError('VALIDATION_FAILED','需要已升级并在线的 Gateway 才能配置 Agent 双向代理');
 const token=randomBytes(32).toString('hex');
 const targets=mergeProxyTargets(upstreams.map(value => parseProxyTarget(value)));
 await db.query(`insert into pg_agent_gateway_routes(tenant_id,agent_key,gateway_id,token_hash,upstream_targets,install_expires_at)
   values($1,$2,$3,$4,$5::jsonb,$6)
   on conflict (tenant_id,agent_key) do update set
     gateway_id=excluded.gateway_id,
     token_hash=excluded.token_hash,
     upstream_targets=excluded.upstream_targets,
     install_expires_at=excluded.install_expires_at`,[tenantId,agentKey,gatewayId,createHash('sha256').update(token).digest('hex'),JSON.stringify(targets),expiresAt]);
 const proxy=new URL(`http://${proxyHost.includes(':')?'['+proxyHost+']':proxyHost}:18935`);proxy.username='agent';proxy.password=token;
 return proxy.toString();
}

/** 删除 Agent 的 Gateway 代理路由；不存在时保持幂等。 */
export async function deleteAgentGatewayProxy(db: DatabasePort, tenantId: string, agentKey: string): Promise<void> {
 await db.query(
  `delete from pg_agent_gateway_routes where tenant_id=$1 and agent_key=$2`,
  [tenantId, agentKey],
 );
}

/**
 * 将已经完成预检的临时路由提升为正式 Agent Key。
 * 事务内先删除旧正式路由，再改写临时键，避免唯一索引冲突和半条路由。
 */
export async function promoteAgentGatewayProxy(db: DatabasePort, tenantId: string, candidateAgentKey: string, agentKey: string): Promise<void> {
 const candidate = candidateAgentKey.trim();
 const target = agentKey.trim();
 if (!candidate || !target) throw new AppError('VALIDATION_FAILED', 'Gateway 代理路由标识不能为空');
 if (candidate === target) return;
 await db.transaction(async (tx) => {
  const result = await tx.query<{ agent_key: string }>(
   `select agent_key
      from pg_agent_gateway_routes
     where tenant_id=$1 and agent_key=$2
     for update`,
   [tenantId, candidate],
  );
  if (!result.rows[0]) {
   throw new AppError('EXECUTION_TARGET_UNAVAILABLE', '候选 Gateway 代理路由不存在', {
    tenantId,
    candidateAgentKey: candidate,
   });
  }
  await tx.query(
   `delete from pg_agent_gateway_routes where tenant_id=$1 and agent_key=$2`,
   [tenantId, target],
  );
  await tx.query(
   `update pg_agent_gateway_routes set agent_key=$3 where tenant_id=$1 and agent_key=$2`,
   [tenantId, candidate, target],
  );
 });
}

/**
 * 注册或心跳上报新的管理端点时，只替换该 Agent 的旧管理目标。
 * 控制面目标保持不变，避免重新安装；历史数组中没有 kind 的记录按控制面目标兼容保留。
 */
export async function updateAgentGatewayProxyTarget(db: DatabasePort, tenantId: string, agentKey: string, managementEndpoint: string): Promise<void> {
 const target = parseProxyTarget(managementEndpoint, 'agent_management');
 await db.transaction(async (tx) => {
  const result = await tx.query<{ upstream_targets: unknown }>(
   `select upstream_targets
      from pg_agent_gateway_routes
     where tenant_id=$1 and agent_key=$2
     for update`,
   [tenantId, agentKey],
  );
  const row = result.rows[0];
  if (!row) return;
  const current = storedProxyTargets(row.upstream_targets);
  const next = mergeProxyTargets([
   ...current.filter((item) => item.kind !== 'agent_management'),
   target,
  ]);
  if (JSON.stringify(current) === JSON.stringify(next)) return;
  await tx.query(
   `update pg_agent_gateway_routes
       set upstream_targets=$3::jsonb
     where tenant_id=$1 and agent_key=$2`,
   [tenantId, agentKey, JSON.stringify(next)],
  );
 });
}

export async function listAgentProxyClients(db: DatabasePort, tenantId: string, gatewayId: string): Promise<AgentProxyClient[]> {
 let result;
 try { result=await db.query<{token_hash:string;upstream_targets:AgentProxyClient['targets']}>(`select route.token_hash,route.upstream_targets
  from pg_agent_gateway_routes route
  left join pg_documents agent on agent.namespace='agents:registrations' and agent.payload->>'tenantId'=route.tenant_id
    and coalesce(agent.payload->>'agentKey', agent.payload #>> '{descriptor,agentKey}')=route.agent_key
  where route.tenant_id=$1 and route.gateway_id=$2 and (
    (agent.document_id is null and route.install_expires_at>now()) or
    (agent.document_id is not null and agent.payload->>'status' not in ('DISABLED','REVOKED','DELETED')))
  order by route.agent_key`,[tenantId,gatewayId]);
 } catch (error) { if (String(error).includes('does not exist')) return []; throw error; }
 return result.rows.map(row=>({tokenHash:row.token_hash,targets:row.upstream_targets}));
}
