<script setup lang="ts">
import { computed, ref, watch, onUnmounted } from 'vue'
import { useI18n } from 'vue-i18n'
import { RouterLink, useRoute } from 'vue-router'
import BusinessResourcePage from '@/views/BusinessResourcePage.vue'
import type { BusinessPageConfig } from '@/views/business-page.types'
import { createGatewayInstallSession, listGateways, getGatewayDetail, getGatewayPolicy, listGatewayTargetHistory, deleteGateway } from '@/api/modules/gateways.api'
import { readNumber, readPath, readString, type ViewRow } from '@/composables/useBusinessPage'
import type { ApiRecord } from '@/api/modules/common'
import { GcModal, GcStatusTag } from '@/design-system/components'
import { copyTextToClipboard } from '@/utils/clipboard'
import { formatBrowserLocalTime, formatMaybeLocalTimeByCandidates } from '@/utils/browser-local-time'

type GatewayPlatform = 'linux_go' | 'windows_go'

const gatewayPlatformProfiles: Record<GatewayPlatform, {
  labelKey: 'devices.platforms.linux' | 'devices.platforms.windows'
}> = {
  linux_go: {
    labelKey: 'devices.platforms.linux',
  },
  windows_go: {
    labelKey: 'devices.platforms.windows',
  },
}

interface GatewayInstallSession {
  platform: GatewayPlatform
  zone: string
  installCommand: string
  expiresAt?: string
}

const pageRef = ref<InstanceType<typeof BusinessResourcePage> | null>(null)
const selectedGateway = ref<ViewRow | null>(null)
const detailModalOpen = ref(false)
const detailData = ref<Record<string, unknown>>({})
const detailError = ref('')
const installModalOpen = ref(false)
const installPending = ref(false)
const installError = ref('')
const commandCopied = ref(false)
const selectedInstallPlatform = ref<GatewayPlatform>('linux_go')
const installZone = ref('default')
const installSession = ref<GatewayInstallSession | null>(null)
const reinstallAgentKey = ref('')
const deleteError = ref('')
const { t } = useI18n()
const route = useRoute?.() ?? { query: {} as Record<string, string | string[] | undefined> }
const gatewayFilters = ref<Record<string, string>>({
  status: typeof route.query.status === 'string' ? route.query.status : '',
})

const platformOptions = computed<Array<{ value: GatewayPlatform; label: string; description: string }>>(() => [
  { value: 'linux_go', label: t(gatewayPlatformProfiles.linux_go.labelKey), description: t('gateways.platforms.linuxSystemd.description') },
  { value: 'windows_go', label: t(gatewayPlatformProfiles.windows_go.labelKey), description: t('gateways.platforms.windowsService.description') },
])

const gatewayRaw = computed<ApiRecord | null>(() => selectedGateway.value?.raw ?? null)
const routeChannels = computed(() => normalizeList(gatewayRaw.value, ['routeChannels', 'channels', 'adapters', 'protocols', 'supportedProtocols']))
const capabilities = computed(() => normalizeList(gatewayRaw.value, ['capabilities', 'capabilityKeys']))
const gatewayStats = computed(() => ({
  currentLoad: readNumber(gatewayRaw.value ?? {}, ['currentLoad', 'load', 'activeTasks']) ?? 0,
  maxConcurrentTasks: readNumber(gatewayRaw.value ?? {}, ['maxConcurrentTasks']) ?? 0,
  successRate: formatSuccessRate(readPath(gatewayRaw.value ?? {}, 'successRate') ?? readPath(gatewayRaw.value ?? {}, 'statistics.successRate')),
  lastHeartbeatAt: formatMaybeLocalTimeByCandidates(readString(gatewayRaw.value ?? {}, ['lastHeartbeatAt', 'lastSeenAt', 'heartbeatAt', 'updatedAt']), ['lastHeartbeatAt'])
}))
const gatewayRegion = computed(() => firstDisplayValue(gatewayRaw.value, ['zoneNames', 'zoneName', 'zoneId', 'zoneIds', 'networkZone']) || t('gateways.values.defaultRegion'))
const gatewayStatus = computed(() => readString(gatewayRaw.value ?? {}, ['status', 'state', 'onlineStatus']) || String(selectedGateway.value?.status ?? ''))
const gatewayDisplayName = computed(() => {
  const name = String(selectedGateway.value?.name ?? '').trim()
  if (name && !isTechnicalId(name)) return name
  return t('gateways.values.regionGatewayName', { region: gatewayRegion.value })
})
const gatewayOverview = computed(() => {
  const currentLoad = gatewayStats.value.currentLoad
  const maxConcurrentTasks = gatewayStats.value.maxConcurrentTasks
  return [
    { label: t('gateways.detail.overview.connectionStatus'), value: formatGatewayStatus(gatewayStatus.value), tone: statusTone(gatewayStatus.value) },
    { label: t('gateways.detail.overview.serviceRegion'), value: gatewayRegion.value },
    { label: t('gateways.detail.overview.processing'), value: t('gateways.values.taskCount', { count: currentLoad }) },
    { label: t('gateways.detail.overview.availableCapacity'), value: formatCapacity(currentLoad, maxConcurrentTasks) },
    { label: t('gateways.detail.overview.successRate'), value: gatewayStats.value.successRate },
    { label: t('gateways.detail.overview.lastContact'), value: gatewayStats.value.lastHeartbeatAt || '-' },
  ]
})
const gatewayAbilities = computed(() => {
  const values = new Set([...routeChannels.value, ...capabilities.value].map((item) => item.trim().toLowerCase()))
  const abilities: Array<{ key: string; title: string; description: string }> = []
  if (hasAny(values, ['relay.tcp', 'gateway.relay.tcp'])) {
    abilities.push({ key: 'relay', title: t('gateways.detail.abilities.relay.title'), description: t('gateways.detail.abilities.relay.description') })
  }
  return abilities
})
const policy = ref<Record<string, unknown>>({})
const policyError = ref('')
const policyBindings = computed(() => Array.isArray(policy.value.bindings) ? policy.value.bindings as GatewayPolicyBinding[] : [])
const policyRules = computed(() => Array.isArray(policy.value.rules) ? policy.value.rules as Array<{ host: string; port: number; sources: string[] }> : [])
const recentSessions = ref<GatewayTargetHistoryRecord[]>([])
const historyError = ref('')
let policyTimer: ReturnType<typeof setInterval> | undefined

interface GatewayPolicyBinding {
  targetId: string
  name?: string
  host?: string
  port?: number
  kind?: string
}

interface GatewayTargetHistoryRecord {
  id: string
  delegatedTargetId: string
  adapter?: string
  action?: string
  result?: string
  summary?: string
  createdAt?: string
}

async function refreshPolicy() {
  const id = selectedGateway.value?.id
  if (!id) return
  try {
    const result = await getGatewayPolicy(String(id))
    if (selectedGateway.value?.id === id) { policy.value = result.data ?? {}; policyError.value = '' }
  } catch (cause) { policyError.value = cause instanceof Error ? cause.message : t('api.errors.requestFailed') }
}

async function refreshHistory() {
  const id = selectedGateway.value?.id
  if (!id) return
  try {
    const result = await listGatewayTargetHistory(String(id), 20)
    if (selectedGateway.value?.id === id) { recentSessions.value = normalizeHistory(result.data?.items); historyError.value = '' }
  } catch (cause) { historyError.value = cause instanceof Error ? cause.message : t('api.errors.requestFailed') }
}

function normalizeHistory(items: readonly ApiRecord[] | undefined): GatewayTargetHistoryRecord[] {
  return (items ?? []).filter(isRecord).map((item) => ({
    id: readString(item, ['id']) || `${readString(item, ['delegatedTargetId'])}-${readString(item, ['createdAt'])}`,
    delegatedTargetId: readString(item, ['delegatedTargetId']) || '-',
    adapter: readString(item, ['adapter']),
    action: readString(item, ['action']),
    result: readString(item, ['result']),
    summary: readString(item, ['summary']),
    createdAt: readString(item, ['createdAt']),
  }))
}

watch(detailModalOpen, open => {
  if (policyTimer) clearInterval(policyTimer)
  if (open) {
    detailData.value = {}
    detailError.value = ''
    policy.value = {}
    recentSessions.value = []
    policyError.value = ''
    historyError.value = ''
    void refreshPolicy()
    void refreshHistory()
    policyTimer = setInterval(() => { void refreshPolicy() }, 10000)
  }
})
onUnmounted(() => { if (policyTimer) clearInterval(policyTimer) })

function openGatewayInstallModal() {
  installModalOpen.value = true
  installError.value = ''
  installSession.value = null
  reinstallAgentKey.value = ''
  commandCopied.value = false
}

async function openGatewayReinstallModal(row: ViewRow) {
  selectedGateway.value = row
  const raw = row.raw ?? {}
  const platform = readString(raw, ['platform', 'agentPlatform', 'os'])
  selectedInstallPlatform.value = /windows/i.test(platform) ? 'windows_go' : 'linux_go'
  installZone.value = firstDisplayValue(raw, ['zoneNames', 'zoneName', 'zoneId', 'networkZone']) || 'default'
  reinstallAgentKey.value = readString(raw, ['agentKey', 'id'])
  openGatewayInstallModal()
}

async function removeOfflineGateway(row: ViewRow) {
  deleteError.value = ''
  if (String(row.status ?? '').toLowerCase() !== 'offline') return
  try {
    // 网关目录 ID 与注册身份 ID 不可互换，删除接口需要关联的 Agent ID。
    await deleteGateway(String(row.id))
    await pageRef.value?.reload?.()
  } catch (cause) {
    deleteError.value = cause instanceof Error ? cause.message : t('api.errors.requestFailed')
  }
}

async function requestGatewayInstallCommand() {
  commandCopied.value = false
  installPending.value = true
  installError.value = ''
  try {
    const platform = selectedInstallPlatform.value
    const zone = installZone.value || 'default'
    const result = reinstallAgentKey.value
      ? await createGatewayInstallSession(platform, zone, reinstallAgentKey.value)
      : await createGatewayInstallSession(platform, zone)
    const data = result.data ?? {}
    const installCommand = readString(data, ['installCommand'])
    if (!installCommand) throw new Error(t('api.errors.requestFailed'))
    installSession.value = {
      platform,
      zone: readString(data, ['zone']) || zone,
      installCommand,
      expiresAt: readString(data, ['expiresAt']),
    }
  } catch (cause) {
    installError.value = cause instanceof Error ? cause.message : t('api.errors.requestFailed')
  } finally {
    installPending.value = false
  }
}

async function copyInstallCommand() {
  if (!installSession.value) return
  commandCopied.value = await copyTextToClipboard(installSession.value.installCommand)
}

function handleGatewaySelection(row: ViewRow | null) {
  selectedGateway.value = row
}

async function openDetailModal(row: ViewRow) {
  selectedGateway.value = row
  detailData.value = {}
  detailError.value = ''
  detailModalOpen.value = true
  try {
    const result = await getGatewayDetail(String(row.id))
    if (selectedGateway.value?.id === row.id) detailData.value = result.data ?? {}
  } catch (cause) {
    if (selectedGateway.value?.id === row.id) detailError.value = cause instanceof Error ? cause.message : t('api.errors.requestFailed')
    detailData.value = {}
  }
}

function firstDisplayValue(record: ApiRecord | null, paths: readonly string[]): string {
  if (!record) return ''
  for (const path of paths) {
    const value = readPath(record, path)
    if (value !== undefined && value !== null && value !== '') return renderValue(value)
  }
  return ''
}

function normalizeList(record: ApiRecord | null, paths: readonly string[]): string[] {
  if (!record) return []
  for (const path of paths) {
    const value = readPath(record, path)
    if (Array.isArray(value)) return value.map(renderValue).filter((item) => item && item !== '-')
    if (typeof value === 'string' && value.trim()) return value.split(',').map((item) => item.trim()).filter(Boolean)
  }
  return []
}

function formatSuccessRate(value: unknown): string {
  if (typeof value === 'number') return value <= 1 ? `${Math.round(value * 100)}%` : `${Math.round(value)}%`
  if (typeof value === 'string' && value.trim()) return value
  return '-'
}

function formatCapacity(currentLoad: number, maxConcurrentTasks: number): string {
  if (!maxConcurrentTasks) return '-'
  const available = Math.max(0, maxConcurrentTasks - currentLoad)
  return t('gateways.values.availableCapacity', { count: available })
}

function formatGatewayStatus(value: string): string {
  const normalized = value.trim().toLowerCase()
  if (normalized === 'online') return t('gateways.status.online')
  if (normalized === 'offline') return t('gateways.status.offline')
  if (normalized === 'disabled') return t('gateways.status.disabled')
  if (normalized === 'revoked') return t('gateways.status.revoked')
  if (normalized === 'upgrading') return t('gateways.status.upgrading')
  return value || '-'
}

function statusTone(value: string): string {
  const normalized = value.trim().toLowerCase()
  if (normalized === 'online') return 'good'
  if (normalized === 'offline' || normalized === 'disabled' || normalized === 'revoked') return 'bad'
  return 'warn'
}

function hasAny(values: Set<string>, candidates: readonly string[]): boolean {
  return candidates.some((candidate) => values.has(candidate))
}

function isTechnicalId(value: string): boolean {
  return /^(agt|gw|gateway|agent)_[a-z0-9_:-]+$/iu.test(value.trim())
}

function renderValue(value: unknown): string {
  if (value === null || value === undefined || value === '') return '-'
  if (Array.isArray(value)) return value.map(renderValue).join(', ')
  if (typeof value === 'object') return JSON.stringify(value)
  return String(value)
}

function isRecord(value: unknown): value is ApiRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function linkTarget(link: NonNullable<BusinessPageConfig['contextLinks']>[number]) {
  const row = selectedGateway.value
  if (!row) return null
  const value = link.candidates
    .map((candidate) => readPath(row.raw, candidate))
    .find((item) => item !== undefined && item !== null && item !== '')
  if (value === undefined || value === null || value === '') return null
  return { path: link.to, query: { [link.queryKey]: String(value) } }
}

function platformLabel(platform: GatewayPlatform): string {
  return t(gatewayPlatformProfiles[platform].labelKey)
}

function policyBindingLabel(binding: GatewayPolicyBinding): string {
  return binding.name || binding.targetId
}

function policyBindingEndpoint(binding: GatewayPolicyBinding): string {
  if (!binding.host || !binding.port) return '-'
  return `${binding.host}:${binding.port}`
}

function policyBindingKind(kind?: string): string {
  return kind?.trim().toLowerCase() === 'application'
    ? t('gateways.policy.application')
    : t('gateways.policy.asset')
}

function historyResultLabel(value?: string): string {
  const normalized = value?.trim().toLowerCase()
  if (normalized === 'success' || normalized === 'succeeded') return t('gateways.history.result.success')
  if (normalized === 'failed' || normalized === 'failure') return t('gateways.history.result.failed')
  if (normalized === 'cancelled' || normalized === 'canceled') return t('gateways.history.result.cancelled')
  if (normalized === 'timeout') return t('gateways.history.result.timeout')
  return value || '-'
}

function historyTargetLabel(targetId: string): string {
  return policyBindings.value.find((binding) => binding.targetId === targetId)?.name || targetId
}

const config = computed<BusinessPageConfig>(() => ({
  title: t('gateways.page.title'),
  description: t('gateways.page.description'),
  showHeader: false,
  showMetrics: false,
  showDetailPanel: false,
  showActionPanel: false,
  showTotalInPagination: true,
  readPermission: 'gateway.read',
  primaryPermission: 'gateway.write',
  primaryActionLabel: t('gateways.actions.addGatewayAgent'),
  primaryAction: openGatewayInstallModal,
  moduleName: 'gateways',
  resourceName: t('gateways.resourceName'),
  resourceListNote: t('gateways.page.testingNotice'),
  defaultStatus: 'ONLINE',
  defaultRisk: 'MEDIUM',
  columns: [
    { key: 'name', title: t('gateways.columns.hostname'), candidates: ['hostname', 'name', 'gatewayName', 'id'] },
    { key: 'zone', title: t('gateways.columns.region'), candidates: ['zoneNames', 'zoneName', 'zoneId', 'zoneIds', 'networkZone'] },
    { key: 'ipAddress', title: t('gateways.columns.ipAddress'), candidates: ['ipAddress'] },
    { key: 'version', title: t('gateways.columns.agentVersion'), candidates: ['version'] },
    { key: 'status', title: t('gateways.columns.status'), candidates: ['status', 'state', 'onlineStatus'] },
    { key: 'load', title: t('gateways.columns.load'), candidates: ['currentLoad', 'load', 'activeTasks'] },
    { key: 'updatedAt', title: t('gateways.columns.lastHeartbeat'), candidates: ['lastHeartbeatAt', 'lastSeenAt', 'heartbeatAt', 'updatedAt'] },
    { key: 'actions', title: t('gateways.columns.actions'), candidates: [] },
  ],
  metrics: [],
  detailFields: [],
  contextLinks: [
    { label: t('gateways.links.assets'), to: '/applications', queryKey: 'gatewayId', candidates: ['id', 'gatewayId'] },
    { label: t('gateways.links.executions'), to: '/executions', queryKey: 'gatewayId', candidates: ['id', 'gatewayId'] },
  ],
  filters: [{
    key: 'status',
    label: t('gateways.columns.status'),
    type: 'select',
    options: [
      { label: t('gateways.status.online'), value: 'online' },
      { label: t('gateways.status.offline'), value: 'offline' },
      { label: t('gateways.status.disabled'), value: 'disabled' },
      { label: t('gateways.status.revoked'), value: 'revoked' },
      { label: t('gateways.status.upgrading'), value: 'upgrading' },
    ],
  }],
  filterValues: gatewayFilters.value,
  onFiltersChange: (next) => { gatewayFilters.value = next },
  emptyTitle: t('gateways.empty.title'),
  emptyDescription: t('gateways.empty.description'),
  load: async (query) => {
    const response = await listGateways({ ...query, sort: 'updatedAt:desc', filters: gatewayFilters.value })
    if (!response.data) return response
    // 通用列表用 name 生成主链接，在此优先使用网关上报的主机名。
    return { ...response, data: { ...response.data, items: response.data.items.map(record => ({
      ...record, name: readString(record, ['hostname', 'name', 'gatewayName', 'id'])
    })) } }
  },
  actions: [],
  rowActions: [
    {
      label: t('gateways.actions.detail'),
      permission: 'gateway.read',
      reloadAfterRun: false,
      run: openDetailModal,
    },
    {
      label: t('gateways.actions.installGatewayAgent'),
      permission: 'gateway.write',
      reloadAfterRun: false,
      run: openGatewayReinstallModal,
    },
    {
      label: t('common.delete'),
      permission: 'gateway.write',
      hidden: row => String(row.status ?? '').toLowerCase() !== 'offline',
      reloadAfterRun: false,
      run: removeOfflineGateway,
    },
  ],
  onSelectionChange: handleGatewaySelection,
}))
</script>

<template>
  <section class="gc-page gateway-page">
    <p v-if="deleteError" role="alert" class="gateway-command-modal__error">{{ deleteError }}</p>
    <BusinessResourcePage ref="pageRef" :config="config" />

    <GcModal v-model:open="installModalOpen" :title="t('gateways.modals.install.title')" size="lg" :close-on-backdrop="false">
      <section class="gateway-command-modal">
        <div class="gateway-command-modal__field">
          <p class="gateway-command-modal__label">{{ t('gateways.fields.platform') }}</p>
          <div class="gateway-command-modal__platforms">
            <button
              v-for="option in platformOptions"
              :key="option.value"
              class="gateway-command-modal__platform"
              :data-active="selectedInstallPlatform === option.value"
              type="button"
              @click="selectedInstallPlatform = option.value"
            >
              <strong>{{ option.label }}</strong>
              <span>{{ option.description }}</span>
            </button>
          </div>
        </div>

        <label class="gateway-command-modal__field">
          <span class="gateway-command-modal__label">{{ t('gateways.fields.region') }}</span>
          <input v-model.trim="installZone" type="text" :placeholder="t('gateways.fields.defaultRegion')">
        </label>

        <p>{{ t('gateways.policy.installHint') }}</p>

        <button class="gc-button gateway-command-modal__primary" type="button" :disabled="installPending" @click="requestGatewayInstallCommand">
          {{ installPending ? t('gateways.actions.generating') : t('gateways.actions.generateInstallCommand') }}
        </button>
        <p v-if="installError" class="gateway-command-modal__error">{{ installError }}</p>

        <div v-if="installSession" class="gateway-command-modal__result">
          <dl class="gateway-command-modal__meta">
            <div><dt>{{ t('gateways.fields.platform') }}</dt><dd>{{ platformLabel(installSession.platform) }}</dd></div>
            <div><dt>{{ t('gateways.fields.region') }}</dt><dd>{{ installSession.zone }}</dd></div>
            <div><dt>{{ t('gateways.fields.expiresAt') }}</dt><dd>{{ formatBrowserLocalTime(installSession.expiresAt) || '-' }}</dd></div>
          </dl>
          <p>{{ t(installSession.platform === 'windows_go' ? 'gateways.installScript.windowsHint' : 'gateways.installScript.linuxHint') }}</p>
          <pre class="gateway-command-modal__command"><code>{{ installSession.installCommand }}</code></pre>
          <button class="gc-button" type="button" @click="copyInstallCommand">{{ t(commandCopied ? 'gateways.actions.copied' : 'gateways.actions.copyInstallCommand') }}</button>
        </div>
      </section>

      <template #actions>
        <button class="gc-button" type="button" @click="installModalOpen = false">{{ t('gateways.actions.close') }}</button>
      </template>
    </GcModal>

    <GcModal v-model:open="detailModalOpen" :title="t('gateways.modals.detail.title')" size="xl">
      <section v-if="selectedGateway" class="gateway-detail-modal">
        <header class="gateway-detail-modal__hero">
          <div>
            <p>{{ t('gateways.detail.eyebrow') }}</p>
            <h2>{{ gatewayDisplayName }}</h2>
            <span>{{ t('gateways.detail.heroDescription', { region: gatewayRegion }) }}</span>
          </div>
          <div class="gateway-detail-modal__hero-side">
            <GcStatusTag :status="String(selectedGateway.status)" />
          </div>
        </header>

        <p v-if="detailError" class="gateway-command-modal__error" role="alert">{{ detailError }}</p>

        <section class="gateway-detail-modal__sections">
          <article class="gateway-detail-modal__section">
            <div class="gateway-detail-modal__section-head">
              <div>
                <h3>{{ t('gateways.policy.title') }}</h3>
                <p class="gateway-detail-modal__section-note">{{ t(policy.status === 'applied' ? 'gateways.policy.applied' : 'gateways.policy.pending') }}</p>
              </div>
              <span class="gateway-detail-modal__count">{{ t('gateways.policy.bindingCount', { count: policyBindings.length }) }}</span>
            </div>
            <p v-if="policyError" class="gateway-command-modal__error">{{ policyError }}</p>
            <p v-if="!policyError && !policyBindings.length" class="gateway-detail-modal__empty">{{ t('gateways.policy.empty') }}</p>
            <ul v-else class="gateway-detail-modal__bindings">
              <li v-for="binding in policyBindings" :key="binding.targetId">
                <div>
                  <strong>{{ policyBindingLabel(binding) }}</strong>
                  <span>{{ binding.targetId }}</span>
                </div>
                <div class="gateway-detail-modal__binding-meta">
                  <span>{{ policyBindingKind(binding.kind) }}</span>
                  <span>{{ policyBindingEndpoint(binding) }}</span>
                </div>
              </li>
            </ul>
            <div v-if="policyRules.length" class="gateway-detail-modal__rules">
              <span v-for="rule in policyRules" :key="`${rule.host}:${rule.port}`">{{ rule.host }}:{{ rule.port }}</span>
            </div>
          </article>

          <article class="gateway-detail-modal__section">
            <div class="gateway-detail-modal__section-head">
              <h3>{{ t('gateways.detail.sections.overview') }}</h3>
            </div>
            <dl class="gateway-detail-modal__summary">
              <div
                v-for="item in gatewayOverview"
                :key="item.label"
                class="gateway-detail-modal__summary-item"
                :data-tone="item.tone || 'neutral'"
              >
                <dt>{{ item.label }}</dt>
                <dd>{{ item.value }}</dd>
              </div>
            </dl>
          </article>

           <article class="gateway-detail-modal__section">
             <div class="gateway-detail-modal__section-head">
               <h3>{{ t('gateways.detail.sections.services') }}</h3>
             </div>
            <ul v-if="gatewayAbilities.length" class="gateway-detail-modal__abilities">
              <li v-for="ability in gatewayAbilities" :key="ability.key">
                <strong>{{ ability.title }}</strong>
                <span>{{ ability.description }}</span>
              </li>
            </ul>
             <p v-else class="gateway-detail-modal__empty">-</p>
           </article>

            <article class="gateway-detail-modal__section">
            <div class="gateway-detail-modal__section-head">
              <div>
                <h3>{{ t('gateways.history.title') }}</h3>
                <p class="gateway-detail-modal__section-note">{{ t('gateways.history.description') }}</p>
              </div>
              <span class="gateway-detail-modal__count">{{ t('gateways.history.count', { count: recentSessions.length }) }}</span>
            </div>
            <p v-if="historyError" class="gateway-command-modal__error">{{ historyError }}</p>
            <p v-else-if="!recentSessions.length" class="gateway-detail-modal__empty">{{ t('gateways.history.empty') }}</p>
            <ul v-else class="gateway-detail-modal__history">
              <li v-for="session in recentSessions" :key="session.id">
                <div class="gateway-detail-modal__history-main">
                  <strong>{{ historyTargetLabel(session.delegatedTargetId) }}</strong>
                  <span>{{ session.summary || t('gateways.history.noSummary') }}</span>
                </div>
                <div class="gateway-detail-modal__history-meta">
                  <span>{{ session.adapter || '-' }}</span>
                  <span>{{ session.action || '-' }}</span>
                  <span :data-result="session.result">{{ historyResultLabel(session.result) }}</span>
                  <time>{{ formatBrowserLocalTime(session.createdAt) || '-' }}</time>
                </div>
              </li>
            </ul>
          </article>

          <nav class="gateway-detail-modal__links">
            <template v-for="link in config.contextLinks" :key="link.label">
              <RouterLink v-if="linkTarget(link)" class="gc-button" :to="linkTarget(link)!">{{ link.label }}</RouterLink>
            </template>
          </nav>
        </section>
      </section>
    </GcModal>
  </section>
</template>

<style scoped>
.gateway-page { display: grid; gap: var(--gc-space-5); }
.gateway-command-modal,
.gateway-detail-modal { display: grid; min-width: 0; gap: var(--gc-space-4); overflow-wrap: anywhere; }
.gateway-command-modal__field { display: grid; gap: var(--gc-space-2); }
.gateway-command-modal__label { margin: 0; color: var(--gc-color-text-muted); font-size: var(--gc-font-size-xs); font-weight: 850; }
.gateway-command-modal__platforms { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: var(--gc-space-3); }
.gateway-command-modal__platform {
  display: grid;
  min-height: var(--gc-control-height-lg);
  gap: var(--gc-space-2);
  border: var(--gc-border-width-default) solid var(--gc-color-border);
  border-radius: var(--gc-radius-control);
  padding: var(--gc-space-3);
  background: var(--gc-color-surface-solid);
  color: var(--gc-color-text);
  text-align: left;
  cursor: pointer;
}
.gateway-command-modal__platform:hover,
.gateway-command-modal__platform:focus-visible { border-color: var(--gc-color-primary-border-strong); background: var(--gc-color-surface-hover); outline: none; box-shadow: var(--gc-shadow-focus); }
.gateway-command-modal__platform[data-active='true'] { border-color: var(--gc-color-primary); background: var(--gc-color-primary-soft); }
.gateway-command-modal__platform strong,
.gateway-command-modal__platform span { display: block; }
.gateway-command-modal__platform span { color: var(--gc-color-text-muted); font-size: var(--gc-font-size-sm); line-height: var(--gc-line-height-relaxed); }
.gateway-command-modal input,
.gateway-command-modal select,
.gateway-command-modal textarea {
  width: 100%;
  min-height: var(--gc-control-height-md);
  border: var(--gc-border-width-default) solid var(--gc-color-border);
  border-radius: var(--gc-radius-control);
  padding: var(--gc-space-2) var(--gc-space-3);
  background: var(--gc-color-surface-field);
  color: var(--gc-color-text);
  font: inherit;
}
.gateway-command-modal textarea { min-height: calc(var(--gc-space-12) * 2); resize: vertical; font-family: var(--gc-font-family-mono); }
.gateway-command-modal input:focus,
.gateway-command-modal select:focus,
.gateway-command-modal textarea:focus { border-color: var(--gc-color-focus); outline: none; box-shadow: var(--gc-shadow-focus); background: var(--gc-color-surface-field-focus); }
.gateway-command-modal__primary { justify-self: start; box-shadow: var(--gc-shadow-button-primary); }
.gateway-command-modal__error { margin: 0; border: var(--gc-border-width-default) solid var(--gc-color-danger-border); border-radius: var(--gc-radius-md); padding: var(--gc-space-3); color: var(--gc-color-danger); background: var(--gc-color-danger-bg); font-weight: 800; }
.gateway-command-modal__result { display: grid; min-width: 0; gap: var(--gc-space-3); }
.gateway-command-modal > * { min-width: 0; }
.gateway-command-modal__command { min-width: 0; max-width: 100%; margin: 0; padding: var(--gc-space-3); white-space: pre-wrap; overflow-wrap: anywhere; border-radius: var(--gc-radius-control); background: var(--gc-color-surface-raised); font-family: var(--gc-font-family-mono); }
.gateway-command-modal__meta { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: var(--gc-space-3); margin: 0; }
.gateway-command-modal__meta > div { border: var(--gc-border-width-default) solid var(--gc-color-border); border-radius: var(--gc-radius-control); padding: var(--gc-space-3); background: var(--gc-color-surface-raised); }
.gateway-command-modal__meta dt { margin-bottom: var(--gc-space-1); color: var(--gc-color-text-muted); font-size: var(--gc-font-size-xs); font-weight: 850; }
.gateway-command-modal__meta dd { margin: 0; overflow-wrap: anywhere; color: var(--gc-color-text); font-weight: 800; }
.gateway-detail-modal__hero { display: flex; justify-content: space-between; gap: var(--gc-space-3); align-items: center; border: var(--gc-border-width-default) solid var(--gc-color-info-border); border-radius: var(--gc-radius-md); padding: var(--gc-space-4); background: var(--gc-gradient-hero); }
.gateway-detail-modal__hero p,
.gateway-detail-modal__hero h2 { margin: 0; }
.gateway-detail-modal__hero p { color: var(--gc-color-text-muted); font-size: var(--gc-font-size-xs); font-weight: 850; }
.gateway-detail-modal__hero h2 { margin-top: var(--gc-space-1); color: var(--gc-color-text-strong); font-size: var(--gc-font-size-lg); line-height: var(--gc-line-height-tight); }
.gateway-detail-modal__hero span { display: block; margin-top: var(--gc-space-1); color: var(--gc-color-text-muted); font-size: var(--gc-font-size-sm); font-weight: 700; }
.gateway-detail-modal__hero-side,
.gateway-detail-modal__links { display: flex; flex-wrap: wrap; gap: var(--gc-space-2); }
.gateway-detail-modal__hero-side { justify-content: flex-end; }
.gateway-detail-modal__sections { display: grid; gap: var(--gc-space-3); }
.gateway-detail-modal__section { display: grid; gap: var(--gc-space-2); border: var(--gc-border-width-default) solid var(--gc-color-border-soft); border-radius: var(--gc-radius-md); padding: var(--gc-space-4); background: var(--gc-color-surface-glass); box-shadow: var(--gc-shadow-sm); }
.gateway-detail-modal__section-head { display: flex; justify-content: space-between; align-items: start; gap: var(--gc-space-3); }
.gateway-detail-modal__section-head h3 { margin: 0; color: var(--gc-color-text-strong); font-size: var(--gc-font-size-md); }
.gateway-detail-modal__section-note { margin: var(--gc-space-1) 0 0; color: var(--gc-color-text-muted); font-size: var(--gc-font-size-xs); }
.gateway-detail-modal__count { flex: 0 0 auto; color: var(--gc-color-text-muted); font-size: var(--gc-font-size-xs); font-weight: 800; }
.gateway-detail-modal__summary { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: var(--gc-space-2); margin: 0; }
.gateway-detail-modal__summary-item { min-height: calc(var(--gc-space-10) * 2); border: var(--gc-border-width-default) solid var(--gc-color-border); border-radius: var(--gc-radius-control); padding: var(--gc-space-2) var(--gc-space-3); background: var(--gc-color-surface-solid); }
.gateway-detail-modal__summary-item[data-tone='good'] { border-color: var(--gc-color-success-border); background: var(--gc-color-success-soft); }
.gateway-detail-modal__summary-item[data-tone='warn'] { border-color: var(--gc-color-warning-border); background: var(--gc-color-warning-soft); }
.gateway-detail-modal__summary-item[data-tone='bad'] { border-color: var(--gc-color-danger-border); background: var(--gc-color-danger-soft); }
.gateway-detail-modal__summary-item dt { margin-bottom: var(--gc-space-1); color: var(--gc-color-text-muted); font-size: var(--gc-font-size-xs); font-weight: 850; }
.gateway-detail-modal__summary-item dd { margin: 0; overflow-wrap: anywhere; color: var(--gc-color-text); font-size: var(--gc-font-size-md); font-weight: 850; }
.gateway-detail-modal__abilities { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: var(--gc-space-2); margin: 0; padding: 0; list-style: none; }
.gateway-detail-modal__abilities li { min-height: calc(var(--gc-space-10) * 2); border: var(--gc-border-width-default) solid var(--gc-color-border); border-radius: var(--gc-radius-control); padding: var(--gc-space-2) var(--gc-space-3); background: var(--gc-color-surface-soft); color: var(--gc-color-text); }
.gateway-detail-modal__abilities strong,
.gateway-detail-modal__abilities span { display: block; }
.gateway-detail-modal__abilities strong { margin-bottom: var(--gc-space-1); font-size: var(--gc-font-size-sm); font-weight: 800; }
.gateway-detail-modal__abilities span { color: var(--gc-color-text-muted); font-size: var(--gc-font-size-xs); line-height: var(--gc-line-height-relaxed); font-weight: 700; }
.gateway-detail-modal__bindings,
.gateway-detail-modal__history { display: grid; gap: var(--gc-space-2); margin: 0; padding: 0; list-style: none; }
.gateway-detail-modal__bindings li,
.gateway-detail-modal__history li { display: flex; justify-content: space-between; gap: var(--gc-space-3); border: var(--gc-border-width-default) solid var(--gc-color-border); border-radius: var(--gc-radius-control); padding: var(--gc-space-2) var(--gc-space-3); background: var(--gc-color-surface-solid); }
.gateway-detail-modal__bindings strong,
.gateway-detail-modal__bindings span,
.gateway-detail-modal__history-main strong,
.gateway-detail-modal__history-main span { display: block; }
.gateway-detail-modal__bindings span,
.gateway-detail-modal__history-main span,
.gateway-detail-modal__binding-meta,
.gateway-detail-modal__history-meta { color: var(--gc-color-text-muted); font-size: var(--gc-font-size-xs); }
.gateway-detail-modal__binding-meta,
.gateway-detail-modal__history-meta { display: flex; flex-wrap: wrap; justify-content: flex-end; align-items: center; gap: var(--gc-space-2); text-align: right; }
.gateway-detail-modal__rules { display: flex; flex-wrap: wrap; gap: var(--gc-space-1); }
.gateway-detail-modal__rules span,
.gateway-detail-modal__history-meta span { border-radius: var(--gc-radius-sm); padding: var(--gc-space-1) var(--gc-space-2); background: var(--gc-color-surface-soft); font-family: var(--gc-font-family-mono); }
.gateway-detail-modal__history-main { min-width: 0; }
.gateway-detail-modal__history-main span { overflow-wrap: anywhere; }
.gateway-detail-modal__history-meta [data-result='success'],
.gateway-detail-modal__history-meta [data-result='succeeded'] { color: var(--gc-color-success); }
.gateway-detail-modal__history-meta [data-result='failed'],
.gateway-detail-modal__history-meta [data-result='failure'] { color: var(--gc-color-danger); }
.gateway-detail-modal__empty { margin: 0; color: var(--gc-color-text-muted); font-weight: 750; }
@media (max-width: 56.25rem) {
  .gateway-command-modal__platforms,
  .gateway-command-modal__meta,
  .gateway-detail-modal__summary,
  .gateway-detail-modal__abilities { grid-template-columns: 1fr; }
  .gateway-detail-modal__hero { display: grid; }
  .gateway-detail-modal__bindings li,
  .gateway-detail-modal__history li { display: grid; }
  .gateway-detail-modal__binding-meta,
  .gateway-detail-modal__history-meta { justify-content: flex-start; text-align: left; }
}
</style>
