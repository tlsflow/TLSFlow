import { apiClient, createIdempotencyKey } from '@/api/client'
import type { ApiBody, ApiPage, ApiPageResult, ApiRecord, ApiRecordResult, BusinessListQuery } from './common'
import { buildListPath, toClientPath } from './common'

const DEVICES_PATH = '/api/v1/devices'

export interface DeviceActionAuthorization {
  approved?: boolean
  approvalId?: string
}

export function listManagedDevices(query: BusinessListQuery = {}): Promise<ApiPageResult> {
  return apiClient.get<ApiPage>(buildListPath(DEVICES_PATH, query))
}

export function getDeviceAsset(deviceAssetId: string): Promise<ApiRecordResult> {
  return apiClient.get<ApiRecord>(`${toClientPath('/api/v1/device-assets/detail')}?deviceAssetId=${encodeURIComponent(deviceAssetId)}`)
}

export function updateDeviceAsset(deviceAssetId: string, payload: ApiBody): Promise<ApiRecordResult> {
  return apiClient.request<ApiRecord>(toClientPath('/api/v1/device-assets'), {
    method: 'PATCH',
    body: { ...payload, deviceAssetId },
    idempotencyKey: createIdempotencyKey('device_asset_update'),
  })
}

export function getManagedDevice(deviceId: string, locale?: string, includes?: readonly string[], frameworkId?: string): Promise<ApiRecordResult> {
  const params = new URLSearchParams()
  if (locale) params.set('locale', locale)
  if (includes !== undefined) params.set('include', includes.join(','))
  if (frameworkId) params.set('frameworkId', frameworkId)
  const query = params.size ? `?${params}` : ''
  return apiClient.get<ApiRecord>(`${toClientPath(DEVICES_PATH)}/${encodeURIComponent(deviceId)}${query}`)
}

export function listDeviceOnboardingPlatforms() {
  return apiClient.get<readonly Record<string, unknown>[]>(`${toClientPath(DEVICES_PATH)}/onboarding-platforms`)
}

export function onboardManagedDevice(payload: ApiBody): Promise<ApiRecordResult> {
  return apiClient.post<ApiRecord>(`${toClientPath(DEVICES_PATH)}/onboarding`, payload, {
    idempotencyKey: createIdempotencyKey('device_onboarding'),
  })
}

export function executeManagedDeviceCapability(deviceId: string, capabilityKey: string, authorization?: DeviceActionAuthorization): Promise<ApiRecordResult> {
  return apiClient.post<ApiRecord>(`${toClientPath(DEVICES_PATH)}/${encodeURIComponent(deviceId)}/actions`, {
    capabilityKey,
    ...(authorization ? { authorization } : {}),
  }, {
    idempotencyKey: createIdempotencyKey('device_capability'),
    ...(capabilityKey === 'device.discover' ? { timeoutMs: 90_000 } : {}),
  })
}

export function deleteManagedDeviceAsset(deviceAssetId: string): Promise<ApiRecordResult> {
  return apiClient.post<ApiRecord>(toClientPath('/api/v1/device-assets/delete'), { deviceAssetId }, {
    idempotencyKey: createIdempotencyKey('device_asset_delete'),
  })
}

export function refreshManagedDeviceDiscovery(deviceId: string, authorization?: DeviceActionAuthorization): Promise<ApiRecordResult> {
  return apiClient.post<ApiRecord>(toClientPath(`/api/v1/devices/${encodeURIComponent(deviceId)}/actions`), {
    capabilityKey: 'device.discover',
    ...(authorization ? { authorization } : {}),
  }, {
    idempotencyKey: createIdempotencyKey('managed_device_discovery'),
    timeoutMs: 90_000,
  })
}

export function switchManagedDeviceConnection(deviceId: string, gatewayId?: string): Promise<ApiRecordResult> {
  return apiClient.post<ApiRecord>(`${toClientPath(DEVICES_PATH)}/${encodeURIComponent(deviceId)}/connection`, {
    ...(gatewayId ? { gatewayId } : {}),
  }, {
    idempotencyKey: createIdempotencyKey('managed_device_connection'),
    timeoutMs: 120_000,
  })
}
