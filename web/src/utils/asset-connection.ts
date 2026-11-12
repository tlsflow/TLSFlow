import type { ApiPageResult, ApiRecord } from '@/api/modules/common'

export interface AssetConnectionGatewayOption {
  readonly id: string
  readonly label: string
  readonly status: string
  readonly online: boolean
}

/**
 * 统一判断当前详情是否允许修改连接方式。
 * 设备详情历史合同使用 EDIT_CONNECTION，统一资产详情使用 EDIT；两者都
 * 表示同一个“连接设置”权限，不能让页面因为接口投影不同而退化成只读。
 */
export function canEditAssetConnection(actions: unknown): boolean {
  if (!Array.isArray(actions)) return false
  return actions.some((action) => {
    const normalized = String(action).trim().toUpperCase()
    return normalized === 'EDIT' || normalized === 'EDIT_CONNECTION'
  })
}

/** 分页读取全部 Gateway，避免连接选择器在数量超过单页上限时漏掉候选。 */
export async function fetchAllAssetConnectionGateways(
  fetchPage: (page: number, pageSize: number) => Promise<ApiPageResult>,
  pageSize = 200,
): Promise<ApiRecord[]> {
  const items: ApiRecord[] = []
  let page = 1
  while (page <= 100) {
    const result = await fetchPage(page, pageSize)
    const batch = result.data?.items ?? []
    if (!batch.length) break
    items.push(...batch)
    const total = Number(result.data?.total)
    if (Number.isFinite(total)) {
      if (items.length >= total) break
    } else if (batch.length < pageSize) {
      break
    }
    page += 1
  }
  return items
}

/** 从统一资产详情、切换响应或 ServiceAsset metadata 中读取当前 Gateway。 */
export function readAssetConnectionGatewayId(value: unknown): string {
  const record = asRecord(value)
  const connection = asRecord(record.connection)
  const metadata = asRecord(record.metadata)
  const extensionSummary = asRecord(record.extensionSummary)
  const extensionSummaryDescriptor = asRecord(extensionSummary.descriptor)
  const extension = asRecord(record.extension)
  const extensionDescriptor = asRecord(extension.descriptor)
  return readNonEmptyString(record.gatewayId)
    ?? readNonEmptyString(connection.gatewayId)
    ?? readNonEmptyString(metadata.gatewayId)
    ?? readNonEmptyString(extensionSummaryDescriptor.gatewayId)
    ?? readNonEmptyString(extensionDescriptor.gatewayId)
    ?? ''
}

/** 只允许选择在线 Gateway，但保留当前离线项，确保界面不会伪装成直连。 */
export function buildAssetConnectionGatewayOptions(
  items: readonly ApiRecord[],
  currentGatewayId: string,
  unavailableLabel: string,
): AssetConnectionGatewayOption[] {
  const normalized = items.flatMap((item): AssetConnectionGatewayOption[] => {
    const id = readNonEmptyString(item.id)
    if (!id) return []
    const status = readNonEmptyString(item.status)?.toLowerCase() ?? 'unknown'
    const online = status === 'online'
    const name = readNonEmptyString(item.hostname)
      ?? readNonEmptyString(item.displayName)
      ?? readNonEmptyString(item.name)
      ?? id
    return [{
      id,
      label: !online && id === currentGatewayId ? `${name} · ${unavailableLabel}` : name,
      status,
      online,
    }]
  })
  const options = normalized.filter((item) => item.online || item.id === currentGatewayId)
  const unique = new Map<string, AssetConnectionGatewayOption>()
  for (const option of options) {
    if (!unique.has(option.id)) unique.set(option.id, option)
  }
  return [...unique.values()]
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {}
}

function readNonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}
