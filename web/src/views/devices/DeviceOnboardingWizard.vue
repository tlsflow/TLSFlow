<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { listGateways } from '@/api/modules/gateways.api'
import { useI18n } from 'vue-i18n'
import { GcGatewaySelect, GcModal, GcPluginForm, GcPluginLogo, type GatewaySelectOption, type PluginFormSchema } from '@/design-system/components'
import { listDeviceOnboardingPlatforms, onboardManagedDevice } from '@/api/modules/devices.api'
import { listOnboardingPlatforms } from '@/api/modules/application-onboarding.api'
import { getUnifiedPluginUiResources } from '@/api/modules/plugins.api'
import type { ApiRecord } from '@/api/modules/common'
import { formatBrowserLocalTime } from '@/utils/browser-local-time'
import {
  buildDeviceOnboardingPayload,
  normalizeDeviceOnboardingResult,
  validateDeviceOnboarding,
  type DeviceOnboardingInitialSelection,
  type DeviceOnboardingPlatform,
  type DeviceOnboardingResultView,
} from './device-onboarding.model'

const props = defineProps<{ open: boolean; initialSelection?: DeviceOnboardingInitialSelection }>()
const emit = defineEmits<{ 'update:open': [value: boolean]; completed: [] }>()
const { t, locale } = useI18n()
const platforms = ref<DeviceOnboardingPlatform[]>([])
const selectedKey = ref('')
const values = ref<Record<string, unknown>>({})
const gatewayOptions = ref<ApiRecord[]>([])
const pluginForm = ref<PluginFormSchema | null>(null)
const pluginMessages = ref<Record<string, string>>({})
const pluginDisplayNames = ref<Record<string, string>>({})
const pending = ref(false)
const error = ref('')
const result = ref<DeviceOnboardingResultView | null>(null)
const commandCopied = ref(false)
const step = ref<1 | 2 | 3>(1)
let platformLoadPromise: Promise<void> | null = null

const selected = computed(() => platforms.value.find((item) => item.key === selectedKey.value))
const missingFields = computed(() => {
  if (!selected.value) return []
  // 插件平台的业务支持状态来自应用接入配方；待验收或未知状态必须默认拒绝提交。
  if (selected.value.supportStatus !== 'SUPPORTED') return ['UNSUPPORTED_PLATFORM']
  if (selected.value.pluginVersionId) return requiredPluginFields(pluginForm.value, values.value)
  return validateDeviceOnboarding(selected.value, values.value)
})
const canSubmit = computed(() => Boolean(selected.value) && missingFields.value.length === 0 && !pending.value)
const isAgentInstall = computed(() => selected.value?.onboardingKind === 'AGENT_INSTALL')
const gatewaySelectOptions = computed<GatewaySelectOption[]>(() =>
  gatewayOptions.value.map((gateway) => {
    const id = String(gateway.id ?? '')
    const primaryLabel = String(gateway.hostname || gateway.name || id)
    const ip = typeof gateway.ipAddress === 'string' && gateway.ipAddress.trim() && gateway.ipAddress.trim() !== primaryLabel
      ? gateway.ipAddress.trim()
      : ''
    const zone = typeof gateway.zone === 'string' && gateway.zone.trim() && gateway.zone.trim() !== 'default'
      ? gateway.zone.trim()
      : ''
    return {
      id,
      label: primaryLabel,
      meta: [ip, zone].filter(Boolean).join(' · ') || undefined,
    }
  }),
)
const initialAgentPlatformKeys = computed<readonly string[] | undefined>(() => {
  const initialSelection = props.initialSelection
  if (!initialSelection || initialSelection.kind !== 'AGENT_INSTALL') return undefined
  const keys = 'platformKeys' in initialSelection ? initialSelection.platformKeys : [initialSelection.platformKey]
  return keys.map(canonicalPlatformKey)
})
const visiblePlatforms = computed(() => {
  const allowed = initialAgentPlatformKeys.value
  if (!allowed) return platforms.value
  return platforms.value.filter((platform) => allowed.includes(platform.key))
})
const platformGroupDefinitions = [
  { key: 'agent', platformGroup: 'AGENT', titleKey: 'devices.onboarding.groups.agent' },
  { key: 'other', platformGroup: 'OTHER', titleKey: 'devices.onboarding.groups.other' },
] as const
const platformGroups = computed(() => [
  ...platformGroupDefinitions.map((definition) => ({
    key: definition.key,
    title: t(definition.titleKey),
    platforms: visiblePlatforms.value.filter((platform) => platform.group === definition.platformGroup),
  })),
].filter((group) => group.platforms.length > 0))

watch(() => props.open, (open) => {
  if (!open) return
  void initializeWizard()
}, { immediate: true })

async function initializeWizard(): Promise<void> {
  step.value = 1
  selectedKey.value = ''
  values.value = { tlsVerify: true, gatewayId: '' }
  result.value = null
  commandCopied.value = false
  error.value = ''
  await loadPlatforms()
  if (!props.open || !props.initialSelection) return
  if (props.initialSelection.kind === 'AGENT_INSTALL' && 'platformKeys' in props.initialSelection && props.initialSelection.platformKeys.length > 1) {
    const available = props.initialSelection.platformKeys
      .map(canonicalPlatformKey)
      .filter((key) => platforms.value.some((platform) => platform.key === key))
    if (available.length === 0) error.value = t('devices.onboarding.unsupported')
    return
  }
  const platformKey = resolveInitialPlatformKey(props.initialSelection)
  if (!platformKey) {
    error.value = t('devices.onboarding.unsupported')
    return
  }
  await selectPlatform(platformKey)
}

async function loadPlatforms(): Promise<void> {
  if (platforms.value.length > 0) return
  if (platformLoadPromise) return platformLoadPromise
  platformLoadPromise = (async () => {
    error.value = ''
    try {
      const [agentResult, onboardingResult] = await Promise.allSettled([
        listDeviceOnboardingPlatforms(),
        // 应用接入平台是 applicationAsset 配方的唯一事实来源，包含业务 supportStatus 和同源 Logo。
        listOnboardingPlatforms(locale.value),
      ])
      if (agentResult.status === 'rejected') throw agentResult.reason
      if (onboardingResult.status === 'rejected') throw onboardingResult.reason
      const agentResponse = agentResult.value
      const agentPlatforms = [...(agentResponse.data ?? [])]
        .map((item) => normalizeDeviceOnboardingPlatform(item as unknown as DeviceOnboardingPlatform))
      const onboardingData = onboardingResult.value.data as unknown
      const onboardingItems = Array.isArray(onboardingData)
        ? onboardingData.map((item) => asRecord(item))
        : []
      // 只消费已加载的 PLUGIN 配方。没有 applicationAsset 的只读包不会出现在这里，
      // 不能被误当成可接入平台；CA 配方也由服务端在该接口统一过滤。
      const pluginPlatforms = onboardingItems.filter(isOnboardingPlugin).map(toPluginPlatform)
      const localized = await Promise.all(pluginPlatforms
        .filter((platform) => !platform.displayName)
        .map(async (platform) => {
          const response = await getUnifiedPluginUiResources(platform.pluginVersionId ?? '', locale.value)
          const messages = asRecord(asRecord(response.data).locale).messages
          return [platform.key, String(asRecord(messages)[platform.displayNameKey] ?? platform.productFamily)] as const
        }))
      pluginDisplayNames.value = Object.fromEntries(localized)
      platforms.value = [...agentPlatforms, ...pluginPlatforms]
    } catch (cause) {
      error.value = cause instanceof Error ? cause.message : t('devices.errors.platformsLoadFailed')
    }
  })()
  try {
    await platformLoadPromise
  } finally {
    platformLoadPromise = null
  }
}

function resolveInitialPlatformKey(initialSelection: DeviceOnboardingInitialSelection): string | undefined {
  if (initialSelection.kind === 'AGENT_INSTALL') {
    const keys = 'platformKeys' in initialSelection ? initialSelection.platformKeys : [initialSelection.platformKey]
    const canonicalKeys = keys.map(canonicalPlatformKey)
    return platforms.value.find((platform) => platform.onboardingKind === 'AGENT_INSTALL' && canonicalKeys.includes(platform.key))?.key
  }
  return platforms.value.find((platform) => platform.pluginId === initialSelection.pluginId)?.key
}

function platformLabel(platform: DeviceOnboardingPlatform): string {
  if (platform.displayName) return platform.displayName
  if (platform.pluginVersionId) return pluginDisplayNames.value[platform.key] ?? platform.productFamily
  return t(platform.displayNameKey)
}

function platformDescription(platform: DeviceOnboardingPlatform): string {
  return platform.description || (platform.supportDescriptionKey ? t(platform.supportDescriptionKey) : platform.productFamily)
}

function supportNotice(platform: DeviceOnboardingPlatform): string {
  return platform.supportStatus === 'PREVIEW'
    ? t('applicationOnboarding.platforms.inReview')
    : t('devices.onboarding.unsupported')
}

function staticPlatformLogoUrl(platform: DeviceOnboardingPlatform): string | undefined {
  const staticLogos: Record<string, string> = {
    'windows-server-2008-r2': '/platform-logos/windows-server-2008-r2.svg',
    'windows-server-2012-r2': '/platform-logos/windows-server-2012-r2.svg',
    'windows-server-2016-plus': '/platform-logos/windows-server-2016-plus.svg',
    linux: '/platform-logos/linux.svg',
    'linux-red-hat': '/platform-logos/red-hat.svg',
    'linux-debian-ubuntu': '/platform-logos/debian.svg',
    'linux-kylin': '/platform-logos/kylin.svg',
    'linux-uos': '/platform-logos/uos.svg',
  }
  return staticLogos[platform.key]
}

function platformInitial(platform: DeviceOnboardingPlatform): string {
  return platformLabel(platform).trim().slice(0, 1).toLocaleUpperCase()
}

function fieldLabel(key: string): string {
  return t(`devices.onboarding.fields.${key}`)
}

async function submit(platform = selected.value) {
  if (!platform || pending.value) return
  if (missingFields.value.length > 0) {
    error.value = t('devices.errors.onboardingValidationFailed')
    return
  }
  pending.value = true
  error.value = ''
  try {
    const payload = buildDeviceOnboardingPayload(platform, values.value)
    const response = await onboardManagedDevice(payload)
    result.value = normalizeDeviceOnboardingResult(platform, response.data ?? {})
    commandCopied.value = false
    if (platform.onboardingKind !== 'AGENT_INSTALL') step.value = 3
    if (!platform.onboardingKind || platform.onboardingKind !== 'AGENT_INSTALL') emit('completed')
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : t('devices.errors.onboardingFailed')
  } finally {
    pending.value = false
  }
}

async function selectPlatform(platformKey: string) {
  const platform = platforms.value.find((item) => item.key === platformKey)
  selectedKey.value = platformKey
  values.value = { tlsVerify: true, gatewayId: '' }
  pluginForm.value = null
  pluginMessages.value = {}
  result.value = null
  commandCopied.value = false
  error.value = ''
  if (!platform) return
  if (platform.pluginVersionId) {
    pending.value = true
    try {
      const response = await getUnifiedPluginUiResources(platform.pluginVersionId, locale.value)
      const payload = asRecord(response.data)
      pluginForm.value = asRecord(payload.forms).device as PluginFormSchema | undefined
        ?? asRecord(payload.forms).cloud as PluginFormSchema | undefined
        ?? null
      pluginMessages.value = asRecord(asRecord(payload.locale).messages) as Record<string, string>
      values.value = defaultFormValues(pluginForm.value)
    } catch (cause) {
      error.value = cause instanceof Error ? cause.message : t('devices.errors.platformsLoadFailed')
      return
    } finally {
      pending.value = false
    }
  }
  if (platform.onboardingKind === 'AGENT_INSTALL' && platform.supportStatus === 'SUPPORTED') {
    step.value = 2
    try {
      gatewayOptions.value = [...((await listGateways({ page: 1, pageSize: 200 })).data?.items ?? [])]
        .filter(gateway => String(gateway.status ?? '').toLowerCase() === 'online' && supportsAgentProxy(String(gateway.version ?? '')))
      // Gateway 是明确的可选项，进入安装页或切换平台时始终默认直连。
      values.value.gatewayId = ''
    }
    catch (cause) { error.value = cause instanceof Error ? cause.message : t('api.errors.requestFailed') }
    // 先让用户选择直连或 Gateway，再由“生成安装命令”提交。
    // 不能在这里自动提交直连请求，否则用户尚未选择 Gateway 就会先创建一条直连安装会话。
    return
  }
  step.value = 2
}

function supportsAgentProxy(version: string): boolean {
  const [major = 0, minor = 0, patch = 0] = version.split('.').map(part => Number.parseInt(part, 10) || 0)
  return major > 0 || minor > 1 || (minor === 1 && patch >= 3)
}

function isOnboardingPlugin(item: ApiRecord): boolean {
  const source = normalizeEnum(item.source)
  return source === 'PLUGIN'
    && Boolean(readText(item.pluginVersionId))
    && Boolean(readText(item.pluginId))
}

function toPluginPlatform(item: ApiRecord): DeviceOnboardingPlatform {
  const pluginVersionId = readText(item.pluginVersionId)
  const pluginId = readText(item.pluginId)
  const platformKey = readText(item.platformKey)
  const identity = platformKey || pluginId || pluginVersionId
  return {
    key: `plugin:${pluginVersionId}`,
    displayNameKey: readText(item.displayNameKey) || pluginId,
    productFamily: pluginId || identity,
    managementMethod: 'PLUGIN',
    onboardingKind: 'API_CONNECTION',
    supportStatus: mapPluginSupportStatus(item),
    formSchema: [],
    group: 'OTHER',
    logoUrl: readText(item.logoUrl) || undefined,
    logoSquareUrl: readText(item.logoSquareUrl) || undefined,
    pluginVersionId,
    pluginId,
    displayName: readText(item.displayName) || undefined,
    description: readText(item.description) || undefined,
  }
}

function mapPluginSupportStatus(item: ApiRecord): DeviceOnboardingPlatform['supportStatus'] {
  const declared = normalizeEnum(item.supportStatus)
  if (declared === 'SUPPORTED') return 'SUPPORTED'
  if (declared === 'IN_REVIEW' || declared === 'PREVIEW') return 'PREVIEW'
  if (declared === 'UNSUPPORTED') return 'UNSUPPORTED'

  // 兼容服务端未来把业务状态放在 status 的响应形态；生命周期 ENABLED 本身不代表业务已验收。
  const lifecycle = normalizeEnum(item.status)
  if (lifecycle === 'IN_REVIEW' || lifecycle === 'PREVIEW') return 'PREVIEW'
  if (lifecycle && lifecycle !== 'ENABLED') return 'UNSUPPORTED'
  // Manifest 的 support（OFFICIAL/COMMUNITY/SELF_MANAGED）只是来源/维护等级，不能推导业务支持。
  return 'UNSUPPORTED'
}

function normalizeEnum(value: unknown): string {
  return typeof value === 'string' ? value.trim().toUpperCase() : ''
}

function readText(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

function canonicalPlatformKey(key: string): string {
  return key === 'linux' ? 'linux-red-hat' : key
}

function normalizeDeviceOnboardingPlatform(platform: DeviceOnboardingPlatform): DeviceOnboardingPlatform {
  if (platform.key !== 'linux') return platform
  return {
    ...platform,
    key: canonicalPlatformKey(platform.key),
    displayNameKey: 'devices.platforms.linuxRedHat',
    group: 'AGENT',
  }
}

function defaultFormValues(schema: PluginFormSchema | null): Record<string, unknown> {
  return Object.fromEntries((schema?.sections ?? []).flatMap((section) => section.fields)
    .filter((field) => field.defaultValue !== undefined)
    .map((field) => [field.key, field.defaultValue]))
}

function requiredPluginFields(schema: PluginFormSchema | null, currentValues: Record<string, unknown>): string[] {
  return (schema?.sections ?? []).flatMap((section) => section.fields)
    .filter((field) => field.required && isMissingFormValue(currentValues[field.key] ?? field.defaultValue))
    .map((field) => field.key)
}

function isMissingFormValue(value: unknown): boolean {
  if (value === undefined || value === null) return true
  if (typeof value === 'string') return value.trim() === ''
  return Array.isArray(value) && value.length === 0
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

function previousStep() {
  if (step.value === 3) {
    result.value = null
    commandCopied.value = false
    if (isAgentInstall.value) {
      selectedKey.value = ''
      step.value = 1
      return
    }
    step.value = 2
    return
  }
  selectedKey.value = ''
  step.value = 1
}

async function copyInstallCommand() {
  const command = result.value?.installCommand
  if (!command) return
  commandCopied.value = await copyToClipboard(command)
}

async function copyToClipboard(text: string): Promise<boolean> {
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text)
      return true
    } catch {
      // 浏览器未授予剪贴板权限时回退到兼容实现。
    }
  }
  const textarea = document.createElement('textarea')
  textarea.value = text
  textarea.setAttribute('readonly', '')
  textarea.style.position = 'fixed'
  textarea.style.left = '-9999px'
  document.body.appendChild(textarea)
  textarea.select()
  const copied = document.execCommand('copy')
  document.body.removeChild(textarea)
  return copied
}
</script>

<template>
  <GcModal
    :open="props.open"
    :title="t('devices.onboarding.title')"
    :description="t('devices.onboarding.description')"
    size="xxl"
    max-height="calc(100vh - var(--gc-space-10))"
    @update:open="emit('update:open', $event)"
  >
    <div class="device-wizard">
      <ol class="device-wizard__steps" :class="{ 'device-wizard__steps--agent': isAgentInstall }" :aria-label="t('devices.onboarding.stepsAria')">
        <li :class="{ active: step === 1, done: step > 1 }" :aria-current="step === 1 ? 'step' : undefined">
          <span class="device-wizard__step-marker" aria-hidden="true">
            <svg v-if="step > 1" viewBox="0 0 24 24" fill="none">
              <path d="m5 12 4 4L19 6" />
            </svg>
            <span v-else>1</span>
          </span>
          <span>{{ t('devices.onboarding.steps.platform') }}</span>
        </li>
        <li v-if="!isAgentInstall" :class="{ active: step === 2, done: step > 2 }" :aria-current="step === 2 ? 'step' : undefined">
          <span class="device-wizard__step-marker" aria-hidden="true">
            <svg v-if="step > 2" viewBox="0 0 24 24" fill="none">
              <path d="m5 12 4 4L19 6" />
            </svg>
            <span v-else>2</span>
          </span>
          <span>{{ t('devices.onboarding.steps.configure') }}</span>
        </li>
        <li :class="{ active: isAgentInstall ? step >= 2 : step === 3 }" :aria-current="(isAgentInstall ? step >= 2 : step === 3) ? 'step' : undefined">
          <span class="device-wizard__step-marker" aria-hidden="true">{{ isAgentInstall ? 2 : 3 }}</span>
          <span>{{ isAgentInstall ? t('devices.onboarding.steps.install') : t('devices.onboarding.steps.confirm') }}</span>
        </li>
      </ol>

      <div v-if="step === 1" class="device-wizard__platform-groups" :aria-label="t('devices.onboarding.platformAria')">
        <section v-for="group in platformGroups" :key="group.key" class="device-wizard__platform-group">
          <h3>{{ group.title }}</h3>
          <div class="device-wizard__platforms">
            <button
              v-for="platform in group.platforms"
              :key="platform.key"
              type="button"
              class="device-wizard__platform"
              :class="{ 'device-wizard__platform--active': selectedKey === platform.key }"
              :disabled="pending"
              @click="selectPlatform(platform.key)"
            >
              <GcPluginLogo
                class="device-wizard__platform-logo"
                :logo-url="platform.logoUrl ?? staticPlatformLogoUrl(platform)"
                :square-logo-url="platform.logoSquareUrl"
                :fallback-text="platformInitial(platform)"
                alt=""
                size="onboarding"
              />
              <span class="device-wizard__platform-copy">
                <strong>{{ platformLabel(platform) }}</strong>
                <span>{{ platformDescription(platform) }}</span>
              </span>
            </button>
          </div>
        </section>
      </div>

      <p v-if="error" class="device-wizard__error">{{ error }}</p>
      <p v-if="pending && isAgentInstall" class="device-wizard__notice">{{ t('common.loading') }}</p>
      <section v-if="step === 2 && selected" class="device-wizard__form">
        <p v-if="selected.supportStatus !== 'SUPPORTED'" class="device-wizard__notice">
          {{ supportNotice(selected) }}
        </p>
        <GcGatewaySelect
          v-if="isAgentInstall"
          :model-value="String(values.gatewayId ?? '')"
          :options="gatewaySelectOptions"
          :label="t('plugins.standardFields.gateway')"
          :hint="t('gateways.policy.bidirectional')"
          :direct-label="t('gateways.policy.direct')"
          :direct-tag="t('gateways.policy.directShort')"
          :relay-tag="t('gateways.policy.relayShort')"
          :disabled="pending"
          @update:model-value="values.gatewayId = $event"
        />
        <GcPluginForm
          v-if="selected.pluginVersionId && pluginForm"
          v-model="values"
          :schema="pluginForm"
          :plugin-messages="pluginMessages"
        />
        <label v-for="field in selected.pluginVersionId ? [] : selected.formSchema" :key="field.key">
          <span>{{ fieldLabel(field.key) }}</span>
          <input
            v-if="field.type !== 'BOOLEAN'"
            v-model="values[field.key]"
            :type="field.type === 'SECRET_INPUT' ? 'password' : field.type === 'NUMBER' ? 'number' : 'text'"
            :autocomplete="field.type === 'SECRET_INPUT' ? 'new-password' : 'off'"
          >
          <input v-else v-model="values[field.key]" type="checkbox">
        </label>
      </section>

      <section v-if="selected && result && (step === 3 || (isAgentInstall && step === 2))" class="device-wizard__result">
        <strong>{{ isAgentInstall ? t('devices.onboarding.installReady') : t('devices.onboarding.completed') }}</strong>
        <p v-if="isAgentInstall">{{ t('devices.onboarding.installDescription') }}</p>
        <p v-if="isAgentInstall && result.expiresAt" class="device-wizard__expiry">
          {{ t('devices.onboarding.expiresAt') }}：{{ formatBrowserLocalTime(result.expiresAt) || '-' }}
        </p>
        <div v-if="isAgentInstall" class="device-wizard__command">
          <pre><code>{{ result.installCommand }}</code></pre>
          <button
            class="device-wizard__copy-button"
            :class="{ 'device-wizard__copy-button--copied': commandCopied }"
            type="button"
            :disabled="!result.installCommand"
            :aria-label="commandCopied ? t('devices.actions.copied') : t('devices.actions.copyCommand')"
            :title="commandCopied ? t('devices.actions.copied') : t('devices.actions.copyCommand')"
            @click="copyInstallCommand"
          >
            <svg v-if="commandCopied" viewBox="0 0 24 24" fill="none" aria-hidden="true">
              <path d="m5 12 4 4L19 6" />
            </svg>
            <svg v-else viewBox="0 0 24 24" fill="none" aria-hidden="true">
              <rect x="8" y="8" width="11" height="11" rx="2" />
              <path d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2" />
            </svg>
            <span class="device-wizard__sr-only" aria-live="polite">{{ commandCopied ? t('devices.actions.copied') : '' }}</span>
          </button>
        </div>
        <p v-if="isAgentInstall" class="device-wizard__hint">{{ t('devices.onboarding.tokenHint') }}</p>
        <dl v-else>
          <div><dt>{{ t('devices.onboarding.connectionStatus') }}</dt><dd>{{ result.onboardingKind === 'PLUGIN_MANAGED' ? t('devices.onboarding.completed') : result.connectionSucceeded ? t('devices.onboarding.connectionTested') : t('devices.onboarding.connectionTestFailed') }}</dd></div>
          <div v-if="result.connectionErrorCode"><dt>{{ t('devices.onboarding.connectionErrorCode') }}</dt><dd>{{ result.connectionErrorCode }}</dd></div>
        </dl>
      </section>
    </div>
    <template #actions>
      <button class="gc-button" type="button" @click="emit('update:open', false)">{{ t('devices.actions.cancel') }}</button>
      <button v-if="step > 1" class="gc-button" type="button" @click="previousStep">{{ t('devices.actions.previous') }}</button>
      <button v-if="step === 2" class="gc-button gc-button--primary" type="button" :disabled="!canSubmit" @click="submit()">
        {{ pending ? t('common.loading') : isAgentInstall ? t('devices.actions.generateCommand') : t('devices.actions.add') }}
      </button>
      <button v-if="step === 2 && isAgentInstall && result" class="gc-button gc-button--primary" type="button" @click="emit('update:open', false)">{{ t('devices.actions.finish') }}</button>
      <button v-if="step === 3" class="gc-button gc-button--primary" type="button" @click="emit('update:open', false)">{{ t('devices.actions.finish') }}</button>
    </template>
  </GcModal>
</template>

<style scoped>
.device-wizard { display: grid; gap: var(--gc-space-4); }
.device-wizard__steps { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: var(--gc-space-2); padding: 0; margin: 0; list-style: none; }
.device-wizard__steps--agent { grid-template-columns: repeat(2, minmax(0, 1fr)); }
.device-wizard__steps li { display: flex; align-items: center; gap: var(--gc-space-3); padding: var(--gc-space-3); color: var(--gc-color-text-muted); background: var(--gc-color-surface-soft); border: var(--gc-space-hairline) solid transparent; border-radius: var(--gc-radius-sm); }
.device-wizard__steps li.active { color: var(--gc-color-text-inverse); background: var(--gc-gradient-primary); border-color: var(--gc-color-primary-border-strong); box-shadow: var(--gc-shadow-primary); }
.device-wizard__steps li.done { color: var(--gc-color-success); background: var(--gc-color-surface); border-color: var(--gc-color-success-border); }
.device-wizard__step-marker { display: grid; flex: 0 0 auto; place-items: center; inline-size: var(--gc-space-6); block-size: var(--gc-space-6); color: inherit; background: var(--gc-color-surface); border-radius: var(--gc-radius-xl); }
.device-wizard__steps li.active .device-wizard__step-marker { color: var(--gc-color-primary); }
.device-wizard__steps li.done .device-wizard__step-marker { color: var(--gc-color-text-inverse); background: var(--gc-color-success); }
.device-wizard__step-marker svg { inline-size: var(--gc-space-4); block-size: var(--gc-space-4); stroke: currentColor; stroke-width: var(--gc-border-width-thick); stroke-linecap: round; stroke-linejoin: round; }
.device-wizard__platform-groups { display: grid; min-block-size: 0; max-block-size: min(54vh, calc(100vh - (var(--gc-space-10) * 5))); gap: var(--gc-space-section); padding-inline-end: var(--gc-space-2); overflow-y: auto; overscroll-behavior: contain; scrollbar-gutter: stable; }
.device-wizard__platform-group { display: grid; gap: var(--gc-space-3); }
.device-wizard__platform-group h3 { margin: 0; color: var(--gc-color-text-strong); font-size: var(--gc-font-size-heading-xs); font-weight: var(--gc-font-weight-semibold); }
.device-wizard__platforms { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: var(--gc-space-3); }
.device-wizard__platform { display: grid; grid-template-columns: calc(var(--gc-space-4) * 3) minmax(0, 1fr); align-items: start; gap: var(--gc-space-2); padding: var(--gc-space-3); text-align: left; color: var(--gc-color-text); cursor: pointer; background: var(--gc-color-surface-soft); border: var(--gc-space-hairline) solid var(--gc-color-border); border-radius: var(--gc-radius-card); box-shadow: var(--gc-shadow-sm); transition: border-color 160ms ease, background 160ms ease, box-shadow 160ms ease, transform 160ms ease; }
.device-wizard__platform:hover:not(:disabled) { background: var(--gc-color-surface); border-color: var(--gc-color-primary-border-strong); box-shadow: var(--gc-shadow-hover); transform: translateY(calc(var(--gc-space-hairline) * -1)); }
.device-wizard__platform:focus-visible { outline: none; box-shadow: var(--gc-shadow-focus); }
.device-wizard__platform:disabled { cursor: wait; opacity: var(--gc-opacity-disabled); }
.device-wizard__platform--active { border-color: var(--gc-color-primary); background: var(--gc-color-primary-soft); box-shadow: var(--gc-shadow-primary); }
.device-wizard__platform-copy { display: grid; min-inline-size: 0; gap: var(--gc-space-compact); }
.device-wizard__platform-copy strong { color: var(--gc-color-text-strong); font-size: var(--gc-font-size-label); line-height: var(--gc-line-height-tight); overflow-wrap: anywhere; }
.device-wizard__platform-copy > span { color: var(--gc-color-text-muted); font-size: var(--gc-font-size-caption); line-height: var(--gc-line-height-tight); overflow-wrap: anywhere; }
.device-wizard__form { display: grid; gap: var(--gc-space-3); }
.device-wizard__form label { display: grid; gap: var(--gc-space-2); }
.device-wizard__form input { padding: var(--gc-space-3); color: var(--gc-color-text); background: var(--gc-color-surface-field); border: var(--gc-space-hairline) solid var(--gc-color-border); border-radius: var(--gc-radius-sm); }
.device-wizard__notice { color: var(--gc-color-warning); background: var(--gc-color-warning-soft); border: var(--gc-space-hairline) solid var(--gc-color-warning-border); border-radius: var(--gc-radius-sm); padding: var(--gc-space-3); }
.device-wizard__error { color: var(--gc-color-danger); }
.device-wizard__result { display: grid; gap: var(--gc-space-3); padding: var(--gc-space-3); background: var(--gc-color-success-soft); border: var(--gc-space-hairline) solid var(--gc-color-success-border); border-radius: var(--gc-radius-sm); }
.device-wizard__command { display: grid; grid-template-columns: minmax(0, 1fr) auto; align-items: start; gap: var(--gc-space-3); }
.device-wizard__result pre { overflow: auto; margin: 0; padding: var(--gc-space-3); color: var(--gc-color-text-inverse); background: var(--gc-color-code-bg); border-radius: var(--gc-radius-sm); white-space: pre-wrap; }
.device-wizard__result code { overflow-wrap: anywhere; }
.device-wizard__result dl, .device-wizard__result p { margin: 0; }
.device-wizard__expiry, .device-wizard__hint { color: var(--gc-color-text-muted); }
.device-wizard__copy-button { display: grid; place-items: center; padding: var(--gc-space-3); color: var(--gc-color-text-inverse); cursor: pointer; background: var(--gc-gradient-primary); border: var(--gc-space-hairline) solid var(--gc-color-primary-border-strong); border-radius: var(--gc-radius-md); box-shadow: var(--gc-shadow-primary); }
.device-wizard__copy-button:hover { background: var(--gc-color-primary-hover); transform: translateY(calc(var(--gc-space-hairline) * -1)); }
.device-wizard__copy-button:focus-visible { outline: none; box-shadow: var(--gc-shadow-focus); }
.device-wizard__copy-button:disabled { cursor: not-allowed; opacity: var(--gc-opacity-disabled); transform: none; }
.device-wizard__copy-button--copied { color: var(--gc-color-text-inverse); background: var(--gc-color-success); border-color: var(--gc-color-success-border); box-shadow: var(--gc-shadow-sm); }
.device-wizard__copy-button svg { inline-size: var(--gc-space-5); block-size: var(--gc-space-5); stroke: currentColor; stroke-width: var(--gc-border-width-thick); stroke-linecap: round; stroke-linejoin: round; }
.device-wizard__sr-only { position: absolute; inline-size: var(--gc-space-hairline); block-size: var(--gc-space-hairline); padding: 0; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; border: 0; }

@media (max-width: 64rem) {
  .device-wizard__platforms { grid-template-columns: repeat(2, minmax(0, 1fr)); }
}

@media (max-width: 48rem) {
  .device-wizard__platform-groups { max-block-size: none; padding-inline-end: 0; overflow: visible; }
  .device-wizard__platforms { grid-template-columns: 1fr; }
  .device-wizard__command { grid-template-columns: 1fr; }
}
</style>
