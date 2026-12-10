import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { computed, defineComponent } from 'vue'
import { flushPromises, mount } from '@vue/test-utils'
import { i18n } from '@/i18n'

const deviceMocks = vi.hoisted(() => ({
  listDeviceOnboardingPlatforms: vi.fn(),
  onboardManagedDevice: vi.fn(),
}))
const gatewayMocks = vi.hoisted(() => ({
  listGateways: vi.fn(),
}))
const onboardingMocks = vi.hoisted(() => ({
  listOnboardingPlatforms: vi.fn(),
}))
const pluginMocks = vi.hoisted(() => ({
  getUnifiedPluginUiResources: vi.fn(),
}))
vi.mock('@/api/modules/devices.api', () => deviceMocks)
vi.mock('@/api/modules/gateways.api', () => gatewayMocks)
vi.mock('@/api/modules/application-onboarding.api', () => onboardingMocks)
vi.mock('@/api/modules/plugins.api', () => pluginMocks)

import DeviceOnboardingWizard from '@/views/devices/DeviceOnboardingWizard.vue'

function response(data: unknown) {
  return { data }
}

const GcPluginFormStub = defineComponent({
  name: 'GcPluginForm',
  props: { schema: { type: Object, required: true } },
  setup(props) {
    const fields = computed(() => props.schema.sections.flatMap((section: { fields?: unknown[] }) => section.fields ?? []))
    return { fields }
  },
  template: '<div class="plugin-form"><span v-for="field in fields" :key="field.key" :data-field="field.key">{{ field.key }}</span></div>',
})

describe('DeviceOnboardingWizard', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    document.body.innerHTML = ''
    onboardingMocks.listOnboardingPlatforms.mockResolvedValue(response([]))
    pluginMocks.getUnifiedPluginUiResources.mockResolvedValue(response({ forms: {}, locale: { messages: {} } }))
    gatewayMocks.listGateways.mockResolvedValue(response({ items: [] }))
  })

  afterEach(() => {
    document.body.innerHTML = ''
    document.body.style.overflow = ''
  })

  it('按应用插件声明直接进入对应的 Agent 安装流程', async () => {
    deviceMocks.listDeviceOnboardingPlatforms.mockResolvedValue(response([{
      key: 'linux',
      displayNameKey: 'devices.onboarding.platforms.linux',
      productFamily: 'linux',
      managementMethod: 'AGENT',
      group: 'OTHER',
      onboardingKind: 'AGENT_INSTALL',
      supportStatus: 'SUPPORTED',
      formSchema: [],
    }]))
    deviceMocks.onboardManagedDevice.mockResolvedValue(response({ installSession: { installCommand: 'install-linux-agent', expiresAt: '2026-08-14T12:00:00.000Z' } }))

    const wrapper = mount(DeviceOnboardingWizard, {
      props: { open: true, initialSelection: { kind: 'AGENT_INSTALL', platformKey: 'linux' } },
      global: { plugins: [i18n], stubs: { Teleport: true, GcPluginForm: GcPluginFormStub } },
    })
    await flushPromises()

    // 进入安装页不能抢先创建直连会话，必须等用户确认网关选择后再提交。
    expect(deviceMocks.onboardManagedDevice).not.toHaveBeenCalled()
    await wrapper.find('.gc-button--primary').trigger('click')
    await flushPromises()
    expect(deviceMocks.onboardManagedDevice).toHaveBeenCalledWith({ platformKey: 'linux-red-hat' })
    wrapper.unmount()
  })

  it('将 Linux 发行版入口放入 Agent 分组并使用对应 Logo', async () => {
    deviceMocks.listDeviceOnboardingPlatforms.mockResolvedValue(response([{
      key: 'linux-red-hat', displayNameKey: 'devices.platforms.linuxRedHat', productFamily: 'Linux Server', managementMethod: 'AGENT',
      supportDescriptionKey: 'devices.platforms.linuxRedHatDescription',
      group: 'AGENT', onboardingKind: 'AGENT_INSTALL', supportStatus: 'SUPPORTED', formSchema: [],
    }, {
      key: 'linux-debian-ubuntu', displayNameKey: 'devices.platforms.linuxDebianUbuntu', productFamily: 'Linux Server', managementMethod: 'AGENT',
      supportDescriptionKey: 'devices.platforms.linuxDebianUbuntuDescription',
      group: 'AGENT', onboardingKind: 'AGENT_INSTALL', supportStatus: 'SUPPORTED', formSchema: [],
    }, {
      key: 'linux-kylin', displayNameKey: 'devices.platforms.linuxKylin', productFamily: 'Linux Server', managementMethod: 'AGENT',
      supportDescriptionKey: 'devices.platforms.linuxKylinDescription',
      group: 'AGENT', onboardingKind: 'AGENT_INSTALL', supportStatus: 'SUPPORTED', formSchema: [],
    }, {
      key: 'linux-uos', displayNameKey: 'devices.platforms.linuxUos', productFamily: 'Linux Server', managementMethod: 'AGENT',
      supportDescriptionKey: 'devices.platforms.linuxUosDescription',
      group: 'AGENT', onboardingKind: 'AGENT_INSTALL', supportStatus: 'SUPPORTED', formSchema: [],
    }]))

    const wrapper = mount(DeviceOnboardingWizard, {
      props: { open: true },
      global: { plugins: [i18n], stubs: { Teleport: true, GcPluginForm: GcPluginFormStub } },
    })
    await flushPromises()

    expect(wrapper.findAll('.device-wizard__platform-group')).toHaveLength(1)
    expect(wrapper.find('.device-wizard__platform-group h3').text()).toBe('Agent')
    expect(wrapper.text()).toContain('Red Hat 系列')
    expect(wrapper.text()).toContain('Debian/Ubuntu 系列')
    expect(wrapper.text()).toContain('麒麟系列')
    expect(wrapper.text()).toContain('统信 OS 系列')
    expect(wrapper.text()).toContain('RHEL/CentOS 7-9、Rocky/AlmaLinux 8-9；Linux 内核 3.2 及以上')
    expect(wrapper.text()).toContain('银河麒麟 V10-V11')
    expect(wrapper.text()).toContain('统信 UOS 20-25')
    expect(wrapper.text()).not.toContain('银河麒麟 V10-V11；Linux 内核 3.2 及以上')
    expect(wrapper.text()).not.toContain('统信 UOS 20-25；Linux 内核 3.2 及以上')
    expect(wrapper.find('img[src="/platform-logos/red-hat.svg"]').exists()).toBe(true)
    expect(wrapper.find('img[src="/platform-logos/debian.svg"]').exists()).toBe(true)
    expect(wrapper.find('img[src="/platform-logos/kylin.svg"]').exists()).toBe(true)
    expect(wrapper.find('img[src="/platform-logos/uos.svg"]').exists()).toBe(true)
    wrapper.unmount()
  })

  it('应用声明多个 Agent 平台时只显示这些平台并要求用户选择', async () => {
    deviceMocks.listDeviceOnboardingPlatforms.mockResolvedValue(response([{
      key: 'linux', displayNameKey: 'devices.platforms.linux', productFamily: 'Linux Server', managementMethod: 'AGENT',
      group: 'AGENT', onboardingKind: 'AGENT_INSTALL', supportStatus: 'SUPPORTED', formSchema: [],
    }, {
      key: 'windows-server-2016-plus', displayNameKey: 'devices.platforms.windowsServer2016Plus', productFamily: 'Windows Server', managementMethod: 'AGENT',
      group: 'AGENT', onboardingKind: 'AGENT_INSTALL', supportStatus: 'SUPPORTED', formSchema: [],
    }, {
      key: 'windows-server-2008-r2', displayNameKey: 'devices.platforms.windowsServer2008R2', productFamily: 'Windows Server', managementMethod: 'AGENT',
      group: 'AGENT', onboardingKind: 'AGENT_INSTALL', supportStatus: 'SUPPORTED', formSchema: [],
    }]))
    deviceMocks.onboardManagedDevice.mockResolvedValue(response({ installSession: { installCommand: 'install-windows-agent' } }))

    const wrapper = mount(DeviceOnboardingWizard, {
      props: {
        open: true,
        initialSelection: { kind: 'AGENT_INSTALL', platformKeys: ['linux', 'windows-server-2016-plus'] },
      },
      global: { plugins: [i18n], stubs: { Teleport: true, GcPluginForm: GcPluginFormStub } },
    })
    await flushPromises()
    const platformButtons = () => wrapper.findAll<HTMLButtonElement>('.device-wizard__platform')
    expect(platformButtons()).toHaveLength(2)
    expect(wrapper.text()).toContain('Linux')
    expect(wrapper.text()).toContain('Windows Server 2016+')
    expect(wrapper.text()).not.toContain('Windows Server 2008 R2')
    expect(deviceMocks.onboardManagedDevice).not.toHaveBeenCalled()

    const windowsButton = platformButtons().find((button) => button.text().includes('Windows Server 2016+'))
    expect(windowsButton).toBeDefined()
    await windowsButton!.trigger('click')
    await flushPromises()
    await wrapper.find('.gc-button--primary').trigger('click')
    await flushPromises()
    expect(deviceMocks.onboardManagedDevice).toHaveBeenCalledWith({ platformKey: 'windows-server-2016-plus' })
    wrapper.unmount()
  })

  it('按应用插件声明直接加载对应设备插件的表单', async () => {
    deviceMocks.listDeviceOnboardingPlatforms.mockResolvedValue(response([]))
    onboardingMocks.listOnboardingPlatforms.mockResolvedValue(response([{
      platformKey: 'citrix.adc',
      source: 'PLUGIN',
      pluginVersionId: 'plugin-version-citrix',
      pluginId: 'device.citrix.netscaler-adc',
      displayName: 'Citrix ADC',
      displayNameKey: 'plugin.citrixAdc.name',
      supportStatus: 'SUPPORTED',
    }]))
    pluginMocks.getUnifiedPluginUiResources.mockResolvedValue(response({
      forms: { device: { sections: [{ fields: [] }] } },
      locale: { messages: { 'plugin.citrixAdc.name': 'Citrix ADC' } },
    }))

    const wrapper = mount(DeviceOnboardingWizard, {
      props: { open: true, initialSelection: { kind: 'PLUGIN_MANAGED', pluginId: 'device.citrix.netscaler-adc' } },
      global: { plugins: [i18n], stubs: { Teleport: true, GcPluginForm: GcPluginFormStub } },
    })
    await flushPromises()
    expect(pluginMocks.getUnifiedPluginUiResources).toHaveBeenCalledWith('plugin-version-citrix', expect.any(String))
    expect(wrapper.find('.plugin-form').exists()).toBe(true)
    wrapper.unmount()
  })

  it('云服务插件复用同一资产接入入口并加载凭据引用表单', async () => {
    deviceMocks.listDeviceOnboardingPlatforms.mockResolvedValue(response([]))
    onboardingMocks.listOnboardingPlatforms.mockResolvedValue(response([{
      platformKey: 'cloud.aliyun.cdn',
      source: 'PLUGIN',
      pluginVersionId: 'plugin-version-aliyun',
      pluginId: 'cloud.aliyun',
      displayNameKey: 'plugin.cloud.aliyun.name',
      displayName: '阿里云 CDN',
      supportStatus: 'SUPPORTED',
    }]))
    pluginMocks.getUnifiedPluginUiResources.mockResolvedValue(response({
      forms: { cloud: { sections: [{ fields: [{ key: 'displayName' }, { key: 'credentialId', type: 'credential_ref', required: true }] }] } },
      locale: { messages: { 'plugin.cloud.aliyun.name': '阿里云 CDN' } },
    }))

    const wrapper = mount(DeviceOnboardingWizard, {
      props: { open: true },
      global: { plugins: [i18n], stubs: { Teleport: true, GcPluginForm: GcPluginFormStub } },
    })
    await flushPromises()

    expect(wrapper.find('.device-wizard__platform').text()).toContain('阿里云 CDN')
    await wrapper.find('.device-wizard__platform').trigger('click')
    await flushPromises()
    expect(pluginMocks.getUnifiedPluginUiResources).toHaveBeenLastCalledWith('plugin-version-aliyun', expect.any(String))
    expect(wrapper.findAll('.plugin-form [data-field]')).toHaveLength(2)
    expect(wrapper.find('[data-field="displayName"]').exists()).toBe(true)
    expect(wrapper.find('[data-field="credentialId"]').exists()).toBe(true)
    expect(wrapper.text()).not.toContain('Add cloud account')
    expect(wrapper.text()).not.toContain('添加云账号')
    wrapper.unmount()
  })

  it('插件平台只有明确声明 SUPPORTED 时才允许提交', async () => {
    deviceMocks.listDeviceOnboardingPlatforms.mockResolvedValue(response([]))
    onboardingMocks.listOnboardingPlatforms.mockResolvedValue(response([
      {
        platformKey: 'cloud.tencent.cdn',
        source: 'PLUGIN',
        pluginVersionId: 'plugin-version-supported',
        pluginId: 'cloud.tencent',
        displayNameKey: 'plugin.cloud.tencent.name',
        displayName: '腾讯云 CDN',
        supportStatus: 'SUPPORTED',
      },
      {
        platformKey: 'cloud.huawei.cdn',
        source: 'PLUGIN',
        pluginVersionId: 'plugin-version-review',
        pluginId: 'cloud.huawei',
        displayNameKey: 'plugin.cloud.huawei.name',
        displayName: '华为云 CDN（审核中）',
        supportStatus: 'IN_REVIEW',
      },
      {
        platformKey: 'cloud.unknown',
        source: 'PLUGIN',
        pluginVersionId: 'plugin-version-missing-status',
        pluginId: 'cloud.unknown',
        displayNameKey: 'plugin.cloud.unknown.name',
        displayName: '未声明状态的平台',
      },
    ]))
    pluginMocks.getUnifiedPluginUiResources.mockResolvedValue(response({
      forms: { cloud: { sections: [] } },
      locale: { messages: {} },
    }))
    deviceMocks.onboardManagedDevice.mockResolvedValue(response({ onboardingKind: 'PLUGIN_MANAGED' }))

    const wrapper = mount(DeviceOnboardingWizard, {
      props: { open: true },
      global: { plugins: [i18n], stubs: { Teleport: true, GcPluginForm: GcPluginFormStub } },
    })
    await flushPromises()

    const platformButtons = () => wrapper.findAll<HTMLButtonElement>('.device-wizard__platform')
    expect(platformButtons()).toHaveLength(3)

    const supportedButton = platformButtons().find((button) => button.text().includes('腾讯云 CDN'))
    expect(supportedButton).toBeDefined()
    await supportedButton!.trigger('click')
    await flushPromises()
    expect(wrapper.find('.gc-button--primary').attributes('disabled')).toBeUndefined()

    const previousButton = wrapper.findAll<HTMLButtonElement>('.gc-button').find((button) => button.text().includes('上一步'))
    expect(previousButton).toBeDefined()
    await previousButton!.trigger('click')
    await flushPromises()
    const reviewButton = platformButtons().find((button) => button.text().includes('审核中'))
    expect(reviewButton).toBeDefined()
    await reviewButton!.trigger('click')
    await flushPromises()
    expect(wrapper.find('.device-wizard__notice').text()).toContain('正在进行能力验证，暂不可接入')
    expect(wrapper.find('.gc-button--primary').attributes('disabled')).toBeDefined()
    await wrapper.find('.gc-button--primary').trigger('click')
    expect(deviceMocks.onboardManagedDevice).not.toHaveBeenCalled()

    const previousAfterReview = wrapper.findAll<HTMLButtonElement>('.gc-button').find((button) => button.text().includes('上一步'))
    expect(previousAfterReview).toBeDefined()
    await previousAfterReview!.trigger('click')
    await flushPromises()
    const missingStatusButton = platformButtons().find((button) => button.text().includes('未声明状态'))
    expect(missingStatusButton).toBeDefined()
    await missingStatusButton!.trigger('click')
    await flushPromises()
    expect(wrapper.find('.device-wizard__notice').text()).toContain('该平台尚未支持，不能提交')
    expect(wrapper.find('.gc-button--primary').attributes('disabled')).toBeDefined()
    await wrapper.find('.gc-button--primary').trigger('click')
    expect(deviceMocks.onboardManagedDevice).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it('通过 GcGatewaySelect 切换在线网关后更新状态并携带 gatewayId 生成安装命令', async () => {
    deviceMocks.listDeviceOnboardingPlatforms.mockResolvedValue(response([{
      key: 'windows-server-2016-plus',
      displayNameKey: 'devices.platforms.windowsServer2016Plus',
      productFamily: 'Windows Server',
      managementMethod: 'AGENT',
      group: 'AGENT',
      onboardingKind: 'AGENT_INSTALL',
      supportStatus: 'SUPPORTED',
      formSchema: [],
    }]))
    gatewayMocks.listGateways.mockResolvedValue(response({
      items: [
        { id: 'gw-edge-01', hostname: 'edge-gw-01', ipAddress: '10.255.0.74', status: 'ONLINE', version: '0.1.3', zone: 'dmz' },
      ],
    }))
    deviceMocks.onboardManagedDevice.mockResolvedValue(response({
      installSession: {
        installCommand: "irm 'http://10.255.0.85:5172/agent-install.ps1?token=12345678' | iex",
        expiresAt: '2026-12-10T14:10:00.000Z',
      },
    }))

    const wrapper = mount(DeviceOnboardingWizard, {
      props: { open: true, initialSelection: { kind: 'AGENT_INSTALL', platformKey: 'windows-server-2016-plus' } },
      global: { plugins: [i18n], stubs: { Teleport: true, GcPluginForm: GcPluginFormStub } },
    })
    await flushPromises()

    expect(wrapper.find('.gc-gateway-select').exists()).toBe(true)
    expect(wrapper.find('.gc-gateway-select .gc-tag').text()).toBe('直连')

    await wrapper.find('.gc-gateway-select__trigger').trigger('click')
    await flushPromises()
    const options = wrapper.findAll<HTMLButtonElement>('.gc-gateway-select__option')
    expect(options).toHaveLength(2)
    expect(options[1]?.text()).toContain('edge-gw-01')
    expect(options[1]?.text()).toContain('10.255.0.74 · dmz')

    await options[1]!.trigger('click')
    await flushPromises()
    expect(wrapper.find('.gc-gateway-select .gc-tag').text()).toBe('中转')

    await wrapper.find('.gc-button--primary').trigger('click')
    await flushPromises()
    expect(deviceMocks.onboardManagedDevice).toHaveBeenCalledWith({
      platformKey: 'windows-server-2016-plus',
      gatewayId: 'gw-edge-01',
    })
    wrapper.unmount()
  })

})
