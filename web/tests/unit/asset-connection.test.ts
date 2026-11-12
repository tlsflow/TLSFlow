import { describe, expect, it } from 'vitest'
import {
  buildAssetConnectionGatewayOptions,
  canEditAssetConnection,
  fetchAllAssetConnectionGateways,
  readAssetConnectionGatewayId,
} from '../../src/utils/asset-connection'
import type { ApiPageResult } from '../../src/api/modules/common'

function makePage(items: Array<Record<string, unknown>>, total: number): ApiPageResult {
  return { requestId: 'test', timestamp: '2026-01-01T00:00:00Z', data: { items, page: 1, pageSize: 200, total } }
}

describe('资产连接方式候选工具', () => {
  it('同时接受统一资产和设备详情的编辑权限动作', () => {
    expect(canEditAssetConnection(['VIEW', 'EDIT'])).toBe(true)
    expect(canEditAssetConnection(['VIEW', 'EDIT_CONNECTION'])).toBe(true)
    expect(canEditAssetConnection(['VIEW'])).toBe(false)
    expect(canEditAssetConnection(undefined)).toBe(false)
  })

  it('保留直连、在线 Gateway 和当前离线 Gateway，并去重', () => {
    const options = buildAssetConnectionGatewayOptions([
      { id: 'gw-online', hostname: '网关 A', status: 'online' },
      { id: 'gw-offline', hostname: '网关 B', status: 'offline' },
      { id: 'gw-online', hostname: '重复网关', status: 'online' },
    ], 'gw-offline', '不可用')

    expect(options).toHaveLength(2)
    expect(options).toEqual([
      { id: 'gw-online', label: '网关 A', status: 'online', online: true },
      { id: 'gw-offline', label: '网关 B · 不可用', status: 'offline', online: false },
    ])
  })

  it('过滤非当前离线 Gateway，但不丢失当前值', () => {
    const options = buildAssetConnectionGatewayOptions([
      { id: 'gw-offline', displayName: '旧网关', status: 'disabled' },
      { id: 'gw-other', displayName: '其他网关', status: 'revoked' },
    ], 'gw-current', '不可用')

    expect(options).toEqual([])
  })

  it('从 connection、metadata 和顶层兼容字段读取 Gateway', () => {
    expect(readAssetConnectionGatewayId({ gatewayId: 'top-level' })).toBe('top-level')
    expect(readAssetConnectionGatewayId({ connection: { gatewayId: 'connection-level' } })).toBe('connection-level')
    expect(readAssetConnectionGatewayId({ metadata: { gatewayId: 'metadata-level' } })).toBe('metadata-level')
    expect(readAssetConnectionGatewayId({ extensionSummary: { descriptor: { gatewayId: 'summary-descriptor-level' } } })).toBe('summary-descriptor-level')
    expect(readAssetConnectionGatewayId({ extension: { descriptor: { gatewayId: 'extension-descriptor-level' } } })).toBe('extension-descriptor-level')
    expect(readAssetConnectionGatewayId({ metadata: { gatewayId: '  ' } })).toBe('')
  })

  it('分页读取全部 Gateway，兼容空响应和短页响应', async () => {
    const calls: Array<[number, number]> = []
    const items = await fetchAllAssetConnectionGateways(async (page, pageSize) => {
      calls.push([page, pageSize])
      if (page === 1) return makePage([{ id: 'gw-1' }], 2)
      return makePage([{ id: 'gw-2' }], 2)
    })

    expect(items.map(item => item.id)).toEqual(['gw-1', 'gw-2'])
    expect(calls).toEqual([[1, 200], [2, 200]])

    await expect(fetchAllAssetConnectionGateways(async () => makePage([], 0))).resolves.toEqual([])
  })

  it('分页请求异常时保持错误由调用方处理', async () => {
    await expect(fetchAllAssetConnectionGateways(async () => {
      throw new Error('gateway request failed')
    })).rejects.toThrow('gateway request failed')
  })
})
