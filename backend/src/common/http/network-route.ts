import type { GatewayRelayIdentity } from '../../modules/gateway-agents/gateway-relay.js';

/**
 * 业务执行链携带的逻辑网络路由。
 *
 * 这里只允许携带资源标识，不允许把网关地址、私钥或目标地址从上层直接注入；
 * 这些敏感事实必须由控制面在发送请求前重新解析。
 */
export interface NetworkRoute {
  mode: 'GATEWAY';
  gatewayId: string;
  targetId: string;
}

/** 控制面解析后交给 Relay 客户端的窄授权参数。 */
export interface OutboundHttpRelayRoute {
  gatewayHost: string;
  gatewayPort: number;
  targetHost: string;
  targetPort: number;
  allowedTargets: readonly string[];
  allowedPorts: readonly number[];
  authorizationExpiresAt: string;
  identity: GatewayRelayIdentity;
}

export interface NetworkRouteResolver {
  resolve(tenantId: string | undefined, route: NetworkRoute): Promise<OutboundHttpRelayRoute>;
}
