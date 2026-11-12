import { createHash, randomBytes } from 'node:crypto';
import { isIP } from 'node:net';
import type { DatabasePort } from '../../database/database-port.js';
import { AppError } from '../../common/errors/app-error.js';

export interface AgentProxyClient { tokenHash: string; targets: Array<{ host: string; port: number }> }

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
 const targets=upstreams.map(value=>{ const url=new URL(value); if(!['http:','https:'].includes(url.protocol)) throw new AppError('VALIDATION_FAILED','控制面地址必须使用 HTTP(S)'); return {host:url.hostname,port:Number(url.port || (url.protocol==='https:'?443:80))}; });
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
