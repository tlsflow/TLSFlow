import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { createMemoryHistory, createRouter } from 'vue-router'
import GatewaysView from '@/views/gateways/GatewaysView.vue'
import { usePermissionStore } from '@/stores/permission.store'

const apiMocks = vi.hoisted(() => ({
  getGatewayPolicy: vi.fn(),
  listGatewayTargetHistory: vi.fn(),
  bindGatewayTarget: vi.fn(),
  listGatewayTargets: vi.fn(),
  listGateways: vi.fn(),
  probeGateway: vi.fn(),
  createGatewayInstallSession: vi.fn(),
  listAgents: vi.fn()
}))

vi.mock('@/api/modules/gateways.api', () => ({
  createGatewayInstallSession: apiMocks.createGatewayInstallSession,
  getGatewayPolicy: apiMocks.getGatewayPolicy,
  listGatewayTargetHistory: apiMocks.listGatewayTargetHistory,
  bindGatewayTarget: apiMocks.bindGatewayTarget,
  listGatewayTargets: apiMocks.listGatewayTargets,
  listGateways: apiMocks.listGateways,
  probeGateway: apiMocks.probeGateway
}))

vi.mock('@/api/modules/assets.api', () => ({
  createGatewayInstallSession: apiMocks.createGatewayInstallSession,
  listAgents: apiMocks.listAgents
}))

function okPage(items: readonly Record<string, unknown>[]) {
  return {
    data: { items, page: 1, pageSize: 20, total: items.length },
    requestId: 'req_gateways',
    timestamp: '2026-06-09T00:00:00.000Z'
  }
}

function createRouterForGateway() {
  return createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/gateways', component: { template: '<div />' } },
      { path: '/applications', component: { template: '<div />' } },
      { path: '/executions', component: { template: '<div />' } }
    ]
  })
}

describe('GatewaysView', () => {
  afterEach(() => {
    document.body.innerHTML = ''
  })

  beforeEach(() => {
    apiMocks.getGatewayPolicy.mockResolvedValue({ data: { status: 'pending', bindings: [], rules: [] } })
    apiMocks.listGatewayTargetHistory.mockResolvedValue({ data: { gatewayId: 'gw-1', items: [] } })
    apiMocks.bindGatewayTarget.mockResolvedValue({ data: {} })
    apiMocks.listGatewayTargets.mockResolvedValue(okPage([{ id: 'asset-1', name: '目标应用' }]))
    setActivePinia(createPinia())
    usePermissionStore().setPermissions(['gateway.read', 'gateway.write'])
    apiMocks.listGateways.mockResolvedValue(okPage([
      {
        id: 'gw-1',
        name: 'dmz-gateway',
        hostname: 'TLSFlow',
        ipAddress: '10.255.0.90',
        version: '0.1.2',
        zoneNames: ['DataCenter'],
        status: 'ONLINE',
        risk: 'MEDIUM',
        zoneName: 'DMZ',
        adapters: ['relay.tcp'],
        reachableTargets: ['10.0.1.0/24', 'app-zone'],
        proxyProtocols: ['ssh', 'winrm', 'curl'],
        routeRules: [{ name: 'dmz-ssh', match: '10.0.1.0/24', target: 'ssh' }],
        taskStatistics: { total: 100, running: 3, failed: 7 },
        currentLoad: 3,
        successRate: '99.5%',
        updatedAt: '2026-06-09T08:00:00.000Z'
      }
    ]))
    apiMocks.probeGateway.mockResolvedValue({ data: {}, requestId: 'req_probe', timestamp: '2026-06-09T00:00:00.000Z' })
    apiMocks.createGatewayInstallSession.mockResolvedValue({ data: {
      installCommand: 'curl -fsSL https://example.test/bootstrap?token=one-time | sudo bash',
      zone: 'default', expiresAt: '2026-09-11T08:00:00Z'
    } })
    apiMocks.listAgents.mockResolvedValue(okPage([{ id: 'agent-1', agentKey: 'linux-agent-1' }]))
  })

  it('新增 Gateway Agent 生成可复制安装命令，不展示内部任务材料', async () => {
    const router = createRouterForGateway()
    const wrapper = mount(GatewaysView, {
      global: {
        plugins: [router]
      }
    })
    await flushPromises()

    expect(wrapper.find('section.gc-page.gateway-page').exists()).toBe(true)
    for (const value of ['主机名', 'IP 地址', 'Agent 版本', 'TLSFlow', '10.255.0.90', '0.1.2', 'DataCenter']) {
      expect(wrapper.text()).toContain(value)
    }
    await wrapper.findAll('button').find((button) => button.text() === '新增 Gateway Agent')?.trigger('click')
    await flushPromises()
    ;(document.body.querySelector('.gateway-command-modal__primary') as HTMLButtonElement).click()
    await flushPromises()

    expect(apiMocks.createGatewayInstallSession).toHaveBeenCalledWith('linux_go', 'default')
    expect(document.body.textContent).toContain('curl -fsSL https://example.test/bootstrap?token=one-time | sudo bash')
    expect(document.body.textContent).not.toContain('artifact://')
    expect(document.body.textContent).not.toContain('enrollmentToken')
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
    ;[...document.body.querySelectorAll('button')].find(button => button.textContent?.includes('复制安装命令'))!.click()
    await flushPromises()
    expect(writeText).toHaveBeenCalledWith('curl -fsSL https://example.test/bootstrap?token=one-time | sudo bash')
    wrapper.unmount()

  })

  it('Gateway 详情展示标准转发能力', async () => {
    const router = createRouterForGateway()
    const wrapper = mount(GatewaysView, {
      global: {
        plugins: [router]
      }
    })
    await flushPromises()

    await wrapper.findAll('button').find((button) => button.text() === '详情')?.trigger('click')
    await flushPromises()

    expect(document.body.textContent).toContain('自动访问授权')
    expect(document.body.textContent).toContain('待同步')
    expect(apiMocks.getGatewayPolicy).toHaveBeenCalledWith('gw-1')
    expect(apiMocks.listGatewayTargetHistory).toHaveBeenCalledWith('gw-1', 20)
    expect(document.body.textContent).toContain('TLSFlow')
    expect(document.body.textContent).toContain('DataCenter')
    wrapper.unmount()
  })

  it('Gateway 详情展示授权目标和最近中转会话', async () => {
    apiMocks.getGatewayPolicy.mockResolvedValue({ data: {
      status: 'applied',
      bindings: [{ targetId: 'asset-1', name: '生产应用', kind: 'asset', host: 'app.internal', port: 443 }],
      rules: [{ host: 'app.internal', port: 443, sources: ['asset-1'] }],
    } })
    apiMocks.listGatewayTargetHistory.mockResolvedValue({ data: { gatewayId: 'gw-1', items: [{
      id: 'history-1', delegatedTargetId: 'asset-1', adapter: 'relay.tcp', action: 'connect', result: 'success', summary: 'TCP relay completed', createdAt: '2026-06-09T08:00:00.000Z'
    }] } })
    const router = createRouterForGateway()
    const wrapper = mount(GatewaysView, { global: { plugins: [router] } })
    await flushPromises()
    await wrapper.findAll('button').find((button) => button.text() === '详情')?.trigger('click')
    await flushPromises()

    expect(document.body.textContent).toContain('生产应用')
    expect(document.body.textContent).toContain('app.internal:443')
    expect(document.body.textContent).toContain('最近中转会话')
    expect(document.body.textContent).toContain('TCP relay completed')
    expect(document.body.textContent).toContain('成功')
    expect(document.body.textContent).not.toContain('2026-06-09T08:00:00.000Z')
    wrapper.unmount()
  })

  it('从仪表盘进入时将在线状态带入网关列表请求', async () => {
    const router = createRouterForGateway()
    await router.push('/gateways?status=online')
    await router.isReady()

    mount(GatewaysView, {
      global: {
        plugins: [router]
      }
    })
    await flushPromises()

    expect(apiMocks.listGateways).toHaveBeenCalledWith(expect.objectContaining({
      filters: { status: 'online' },
    }))
  })


})
