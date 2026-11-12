import { isIP } from 'node:net';
import { AppError } from '../../common/errors/app-error.js';
import type { NetworkRoute, NetworkRouteResolver, OutboundHttpRelayRoute } from '../../common/http/network-route.js';
import type { GatewaysRepository } from '../gateways/repository/gateways.repository.js';
import { gatewayPolicySnapshot } from './gateway-policy.service.js';
import { GATEWAY_RELAY_DEFAULT_PORT, loadOrCreateGatewayRelayIdentity } from './gateway-relay.js';

/**
 * 把业务层的 Gateway/target 标识解析为一次性的 Relay 授权。
 *
 * 解析过程重新读取资产登记、Gateway 状态和 Zone 策略，避免调用方伪造目标地址
 * 或复用已经切换掉的旧连接。Relay 客户端只会接收这里产生的窄白名单。
 */
export class GatewayRelayRouteResolver implements NetworkRouteResolver {
  constructor(
    private readonly gateways: GatewaysRepository,
    /** 测试可注入临时目录；生产留空时使用统一控制面身份目录。 */
    private readonly identityDir?: string,
  ) {}

  async resolve(tenantId: string | undefined, route: NetworkRoute): Promise<OutboundHttpRelayRoute> {
    if (!tenantId?.trim()) throw new AppError('TENANT_SCOPE_DENIED', 'Gateway Relay 缺少租户上下文');
    if (route.mode !== 'GATEWAY' || !route.gatewayId?.trim() || !route.targetId?.trim()) {
      throw new AppError('VALIDATION_FAILED', 'Gateway Relay 路由标识不完整');
    }

    const gateway = await this.gateways.getGateway(tenantId, route.gatewayId);
    if (!gateway || gateway.status !== 'online') {
      throw new AppError('EXECUTION_TARGET_UNAVAILABLE', '所选 Gateway 不存在或未在线', { gatewayId: route.gatewayId });
    }
    if (!gateway.adapters.includes('relay.tcp') || !gateway.capabilities.includes('gateway.relay.tcp')) {
      throw new AppError('CAPABILITY_MISSING', '所选 Gateway 未声明 relay.tcp 能力', { gatewayId: route.gatewayId });
    }

    const endpoint = await this.gateways.findTargetEndpoint(tenantId, route.targetId);
    if (!endpoint || !endpoint.host || !Number.isInteger(endpoint.port)) {
      throw new AppError('EXECUTION_TARGET_UNAVAILABLE', '资产没有可用的网络端点', { targetId: route.targetId });
    }

    // gatewayPolicySnapshot 同时校验目标绑定、Zone、目标白名单和端口白名单。
    // 只把当前目标放进返回的 Relay 白名单，避免一次授权覆盖同网关的其他资产。
    const snapshot = await gatewayPolicySnapshot(this.gateways, tenantId, route.gatewayId);
    const normalizedHost = endpoint.host.trim().toLowerCase().replace(/\.$/u, '');
    const rule = snapshot.rules.find((item) => item.sources.includes(route.targetId)
      && item.host === normalizedHost && item.port === endpoint.port);
    if (!rule) {
      throw new AppError('AUTH_FORBIDDEN', '资产未被当前 Gateway 的 Zone 策略授权', {
        gatewayId: route.gatewayId,
        targetId: route.targetId,
        reason: 'TARGET_NOT_ALLOWED',
      });
    }

    // Relay 连接只能使用登记的数值 IP；禁止把 hostname 当作控制面出口的隐式 DNS 回退。
    const gatewayHost = gateway.ipAddress?.trim();
    if (!gatewayHost || isIP(gatewayHost) === 0) {
      throw new AppError('EXECUTION_TARGET_UNAVAILABLE', 'Gateway 缺少可用的登记 IP 地址', { gatewayId: route.gatewayId });
    }
    const authorizationExpiresAt = new Date(Date.now() + 30_000).toISOString();
    return {
      gatewayHost,
      gatewayPort: GATEWAY_RELAY_DEFAULT_PORT,
      targetHost: normalizedHost,
      targetPort: endpoint.port,
      allowedTargets: [normalizedHost],
      allowedPorts: [endpoint.port],
      authorizationExpiresAt,
      identity: await loadOrCreateGatewayRelayIdentity(this.identityDir),
    };
  }
}
