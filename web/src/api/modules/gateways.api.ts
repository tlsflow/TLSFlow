import { apiClient } from '@/api/client'
import { listRecords, postAction, type ApiBody, type ApiRecord, type BusinessListQuery } from './common'

const GATEWAYS_PATH = '/api/v1/gateways'

export interface GatewayRoutePayload extends ApiBody {
  readonly zoneId: string
  readonly targetId: string
  readonly protocols: readonly string[]
  readonly requiredCapabilities?: readonly string[]
  readonly destructive?: boolean
}

export interface GatewayProbePayload extends ApiBody {
  readonly gatewayId?: string
  readonly targetId: string
  readonly protocol: string
  readonly port: number
}

export interface GatewayStatusPayload extends ApiBody {
  readonly gatewayId: string
  readonly action?: 'disable' | 'revoke' | 'status' | 'heartbeat' | 'register'
  readonly status?: 'online' | 'offline' | 'disabled' | 'revoked' | 'upgrading'
  readonly agentId?: string
  readonly zoneIds?: readonly string[]
  readonly adapters?: readonly string[]
  readonly capabilities?: readonly string[]
  readonly currentLoad?: number
  readonly maxConcurrentTasks?: number
  readonly successRate?: number
}

export function listGateways(query?: BusinessListQuery) {
  return listRecords(GATEWAYS_PATH, query)
}

export function routeGateway(payload: GatewayRoutePayload) {
  return postAction(`${GATEWAYS_PATH}/route`, payload, 'gateway_route')
}

export function probeGateway(payload: GatewayProbePayload) {
  return postAction(`${GATEWAYS_PATH}/probe`, payload, 'gateway_probe')
}

export function updateGatewayStatus(payload: GatewayStatusPayload) {
  return postAction(`${GATEWAYS_PATH}/status`, payload, 'gateway_status')
}

export function getGatewayPolicy(gatewayId: string) {
  return apiClient.get<Record<string, unknown>>(`/v1/gateways/policy?gatewayId=${encodeURIComponent(gatewayId)}`)
}

export function getGatewayDetail(gatewayId: string) {
  return apiClient.get<Record<string, unknown>>(`/v1/gateways/detail?id=${encodeURIComponent(gatewayId)}`)
}

export function listGatewayTargetHistory(gatewayId: string, limit = 20) {
  return apiClient.get<{ gatewayId: string; items: readonly ApiRecord[] }>(`/v1/gateways/target-history?gatewayId=${encodeURIComponent(gatewayId)}&limit=${limit}`)
}

export function bindGatewayTarget(gatewayId: string, targetId: string, enabled: boolean) {
  return postAction(`${GATEWAYS_PATH}/bind-target`, { gatewayId, targetId, enabled }, 'gateway_binding')
}

export function listGatewayTargets(keyword = '') {
  return listRecords('/api/v1/service-assets', { pageSize: 100, keyword })
}

export function createGatewayInstallSession(platform: 'linux_go' | 'windows_go', zone: string, agentKey?: string) {
  return postAction('/api/v1/agents/install-sessions', { platform, zone, role: 'gateway', ...(agentKey ? { agentKey } : {}) }, 'gateway_install')
}

export function deleteGateway(agentId: string) {
  return postAction('/api/v1/agents/delete', { agentId }, 'gateway_delete')
}
