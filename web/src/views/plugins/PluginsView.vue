<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { getActivePinia } from 'pinia'
import { useRoute } from 'vue-router'
import type { PluginVersionRecord } from '@/api/generated/schemas'
import {
  disableUnifiedPluginVersion,
  enableUnifiedPluginVersion,
  getPluginVersionManagementDetail,
  getUnifiedPluginUiResources,
  listPluginCatalog,
  listUnifiedPluginVersions,
  refreshBuiltinPluginCatalog,
} from '@/api/modules/plugins.api'
import { getTask } from '@/api/modules/tasks.api'
import type { ApiRecord, BusinessListQuery } from '@/api/modules/common'
import { GcDevicePresentation, GcEmptyState, GcModal, GcPagination, GcPluginForm, GcPluginLogo, type DevicePresentationSchema, type PluginFormSchema } from '@/design-system/components'
import { formatBrowserLocalTime } from '@/utils/browser-local-time'
import { translateDynamic } from '@/i18n/translate'
import { usePermissionStore } from '@/stores/permission.store'
import { PRODUCT_CATEGORIES, pluginLogoResourceUrl, toCatalogPluginRecord, type PluginRecord, type ProductCategory } from './plugin-record'

type SourceFilter = 'all' | PluginSource
type ValidityFilter = 'all' | 'valid' | 'invalid' | 'enabled' | 'disabled'
type PluginSource = 'builtin' | 'user'

interface PluginChip {
  key: string
  label: string
  kind: 'capability' | 'permission' | 'more'
  hiddenItems?: Array<Pick<PluginChip, 'key' | 'label' | 'kind'>>
}

const { t, te, locale } = useI18n()
const PLUGIN_PAGE_SIZE_STORAGE_KEY = 'gcac.plugins.page-size'
// 版本化会话锁，避免旧实现的失败标记永久阻断本轮自动同步。
const BUILTIN_CLOUD_AUTO_REFRESH_KEY = 'gcac.plugins.builtin-cloud-auto-refresh.v3'
const PLUGIN_PAGE_SIZE_OPTIONS = [20, 50, 100] as const

function readStoredPluginPageSize(): number {
  if (typeof window === 'undefined') return 20
  const stored = Number.parseInt(window.localStorage.getItem(PLUGIN_PAGE_SIZE_STORAGE_KEY) ?? '', 10)
  return (PLUGIN_PAGE_SIZE_OPTIONS as readonly number[]).includes(stored) ? stored : 20
}
const route = useRoute?.() ?? { query: {} as Record<string, string | string[] | undefined> }
// 插件中心也被无 Pinia 的组件测试和嵌入场景复用；没有 active Pinia 时降级为只读目录展示。
const permissionStore = getActivePinia() ? usePermissionStore() : undefined
let permissionRefreshPending = false
const loading = ref(false)
const loadError = ref('')
const plugins = ref<PluginRecord[]>([])
const keyword = ref('')
const sourceFilter = ref<SourceFilter>('all')
const validityFilter = ref<ValidityFilter>('all')
const categoryFilter = ref<'all' | ProductCategory>('all')
const pluginPage = ref(1)
const pluginPageSize = ref(readStoredPluginPageSize())
const selectedPlugin = ref<PluginRecord | null>(null)
const detailOpen = ref(false)
const changingPluginId = ref('')
const createError = ref('')
const agentActionError = ref('')
const pluginUiLoading = ref(false)
const pluginUiError = ref('')
const pluginForms = ref<Record<string, PluginFormSchema>>({})
// 插件展示资源支持多种 schema，先按运行时版本筛选后再交给专用组件。
const pluginPresentations = ref<Record<string, unknown>>({})
const pluginMessages = ref<Record<string, string>>({})
const pluginFormValues = ref<Record<string, unknown>>({})
const activePresentationTab = ref('')
let pluginUiRequestVersion = 0

const previewForm = computed(() => Object.values(pluginForms.value).find(isPluginFormSchema))
const previewPresentation = computed(() => findDevicePresentation(pluginPresentations.value))

const sourceOptions = computed(() => [
  { value: 'all' as const, label: t('plugins.filters.sourceAll') },
  { value: 'builtin' as const, label: t('plugins.filters.sourceBuiltin') },
  { value: 'user' as const, label: t('plugins.filters.sourceUser') },
])

const validityOptions = computed(() => [
  { value: 'all' as const, label: t('plugins.filters.allStatuses') },
  { value: 'valid' as const, label: t('plugins.statuses.valid') },
  { value: 'invalid' as const, label: t('plugins.statuses.invalid') },
  { value: 'enabled' as const, label: t('plugins.statuses.enabled') },
  { value: 'disabled' as const, label: t('plugins.statuses.disabled') },
])

const categoryOptions = computed(() => [
  { value: 'all' as const, label: t('plugins.categories.all') },
  ...PRODUCT_CATEGORIES.map((value) => ({ value, label: t(`plugins.categories.${value}`) })),
])

const filteredPlugins = computed(() => {
  const normalizedKeyword = keyword.value.trim().toLocaleLowerCase()
  return plugins.value.filter((plugin) => {
    if (sourceFilter.value !== 'all' && plugin.source !== sourceFilter.value) return false
    if (validityFilter.value === 'valid' && !plugin.valid) return false
    if (validityFilter.value === 'invalid' && plugin.valid) return false
    if (validityFilter.value === 'enabled' && plugin.status.toLowerCase() !== 'enabled') return false
    if (validityFilter.value === 'disabled' && plugin.status.toLowerCase() === 'enabled') return false
    if (categoryFilter.value !== 'all' && plugin.productCategory !== categoryFilter.value) return false
    if (!normalizedKeyword) return true
    const searchable = [
      plugin.metadata.displayName,
      plugin.metadata.name,
      plugin.metadata.description,
      plugin.pluginId,
      plugin.version,
      ...plugin.metadata.tags,
      ...plugin.capabilities,
      ...plugin.capabilities.map(pluginCapabilityLabel),
      ...plugin.permissions,
      ...plugin.permissions.map(pluginPermissionLabel),
    ].filter(Boolean).join(' ').toLocaleLowerCase()
    return searchable.includes(normalizedKeyword)
  })
})

const pluginPageCount = computed(() => Math.max(1, Math.ceil(filteredPlugins.value.length / pluginPageSize.value)))
const pagedPlugins = computed(() => {
  const start = (pluginPage.value - 1) * pluginPageSize.value
  return filteredPlugins.value.slice(start, start + pluginPageSize.value)
})

const builtinCount = computed(() => plugins.value.filter((plugin) => plugin.source === 'builtin').length)
const userCount = computed(() => plugins.value.filter((plugin) => plugin.source === 'user').length)
const enabledCount = computed(() => plugins.value.filter((plugin) => plugin.status.toLowerCase() === 'enabled').length)

onMounted(() => {
  const pluginVersionId = typeof route.query.pluginVersionId === 'string' ? route.query.pluginVersionId : ''
  if (route.query.detailModal === '1' && pluginVersionId) {
    void openRouteDetail(pluginVersionId)
  }
  void loadPlugins()
})

watch(() => permissionStore?.isLoaded ?? false, (loaded) => {
  if (!loaded) return
  if (loading.value) {
    permissionRefreshPending = true
    return
  }
  void loadPlugins()
})

watch(locale, () => {
  void loadPlugins()
})

watch(pluginPageSize, (size) => {
  if (typeof window !== 'undefined') window.localStorage.setItem(PLUGIN_PAGE_SIZE_STORAGE_KEY, String(size))
  pluginPage.value = 1
})

watch([keyword, sourceFilter, validityFilter, categoryFilter], () => {
  pluginPage.value = 1
})

watch(pluginPageCount, (count) => {
  if (pluginPage.value > count) pluginPage.value = count
})

async function loadPlugins(refreshBuiltins = false): Promise<void> {
  if (loading.value) return
  loading.value = true
  loadError.value = ''
  try {
    if (refreshBuiltins) {
      const refreshResult = await refreshBuiltinPluginCatalog()
      const taskId = readString(readRecord(refreshResult.data), 'taskId')
      if (taskId) await waitForRefreshTask(taskId)
    }
    const query = {
      pageSize: 500,
      sort: 'updatedAt:desc',
      // 分类筛选在页面统一执行；这样旧后端或目录缓存缺少 productCategory 时，仍可用版本 Manifest 补齐并正确显示。
      filters: { locale: locale.value },
    } as const
    let catalogItems = await loadAllPluginPages((pageQuery) => listPluginCatalog(pageQuery), query)
    let versionItems = await loadAllPluginPages((pageQuery) => listUnifiedPluginVersions(pageQuery), query).catch(() => [])
    let versionsById = new Map(versionItems.map((record) => [record.id, record]))
    if (!refreshBuiltins && canAutoRefreshBuiltinCatalog() && markBuiltinCloudRefreshAttempt()) {
      try {
        const refreshResult = await refreshBuiltinPluginCatalog()
        const taskId = readString(readRecord(refreshResult.data), 'taskId')
        if (taskId) await waitForRefreshTask(taskId)
        catalogItems = await loadAllPluginPages((pageQuery) => listPluginCatalog(pageQuery), query)
        versionItems = await loadAllPluginPages((pageQuery) => listUnifiedPluginVersions(pageQuery), query).catch(() => [])
        versionsById = new Map(versionItems.map((record) => [record.id, record]))
      } catch {
        // 首轮 GET 已经拿到可展示目录时，自动刷新失败不能覆盖或清空已有结果。
      }
    }
    plugins.value = catalogItems
      .map((record) => toCatalogPluginRecord(record, versionsById.get(record.pluginVersionId)))
      .filter((plugin): plugin is PluginRecord => Boolean(plugin))
    const selectedPluginVersionId = selectedPlugin.value?.pluginVersionId
    if (selectedPluginVersionId) {
      const refreshed = plugins.value.find((item) => item.pluginVersionId === selectedPluginVersionId)
      if (refreshed) selectedPlugin.value = refreshed
    }
  } catch (cause) {
    plugins.value = []
    loadError.value = cause instanceof Error ? cause.message : t('plugins.errors.loadFailed')
  } finally {
    loading.value = false
    if (permissionRefreshPending && canAutoRefreshBuiltinCatalog()) {
      permissionRefreshPending = false
      void loadPlugins()
    }
  }
}

function markBuiltinCloudRefreshAttempt(): boolean {
  if (typeof window === 'undefined') return false
  try {
    if (window.sessionStorage.getItem(BUILTIN_CLOUD_AUTO_REFRESH_KEY) === '1') return false
    window.sessionStorage.setItem(BUILTIN_CLOUD_AUTO_REFRESH_KEY, '1')
    return true
  } catch {
    return false
  }
}

function canAutoRefreshBuiltinCatalog(): boolean {
  return Boolean(permissionStore?.isLoaded && permissionStore.hasPermission('plugin.manage', { explicitOnly: true }))
}

async function loadAllPluginPages<T>(
  loader: (query: BusinessListQuery) => Promise<{ data?: { items: readonly T[]; total: number } }>,
  baseQuery: BusinessListQuery,
): Promise<T[]> {
  const items: T[] = []
  let page = 1
  let total = Number.POSITIVE_INFINITY
  while (items.length < total) {
    const result = await loader({ ...baseQuery, page })
    const pageItems = [...(result.data?.items ?? [])]
    items.push(...pageItems)
    const resultTotal = result.data?.total
    total = typeof resultTotal === 'number' && Number.isFinite(resultTotal) ? resultTotal : items.length
    if (pageItems.length === 0 || items.length >= total) break
    if (!Number.isFinite(result.data?.total) && pageItems.length < (baseQuery.pageSize ?? 20)) break
    page += 1
  }
  return items
}


async function refreshPlugins(): Promise<void> {
  await loadPlugins(true)
}

async function waitForRefreshTask(taskId: string): Promise<void> {
  const deadline = Date.now() + 30_000
  while (Date.now() < deadline) {
    const result = await getTask(taskId)
    const task = result.data?.task
    if (!task) return
    if (task.status === 'SUCCEEDED') return
    if (task.status === 'FAILED' || task.status === 'CANCELLED') {
      throw new Error(task.lastErrorMessage || t('plugins.errors.loadFailed'))
    }
    await new Promise((resolve) => window.setTimeout(resolve, 500))
  }
  throw new Error(t('plugins.errors.loadFailed'))
}

function readString(value: Record<string, unknown>, key: string): string {
  return typeof value[key] === 'string' ? value[key] as string : ''
}

function readRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

function translateCatalogValue(namespace: string, value?: string): string {
  return translateDynamic(t, te, namespace, value, 'common.notAvailable', 'plugins.unknownCatalogValue')
}

function pluginCapabilityLabel(capability: string): string {
  return translateCatalogValue('plugins.capabilityKeys', capability)
}

function pluginPermissionLabel(permission: string): string {
  return translateCatalogValue('plugins.permissionKeys', permission)
}

function pluginRuntimeLabel(runtime?: string): string {
  return translateCatalogValue('plugins.runtimeTypes', runtime)
}

function pluginExecutionSummary(plugin: PluginRecord): string {
  return t('plugins.card.stepCount', { count: plugin.stepCount })
}

function pluginHashEntries(plugin: PluginRecord): string[] {
  return [
    `packageSha256=${plugin.packageSha256}`,
    `manifestSha256=${plugin.manifestSha256}`,
    ...Object.entries(plugin.resourceSha256).sort(([left], [right]) => left.localeCompare(right)).map(([path, digest]) => `resourceSha256[${path}]=${digest}`),
  ]
}

function compactPluginChips(plugin: PluginRecord): PluginChip[] {
  const visibleCapabilities = plugin.capabilities.slice(0, 2)
  const visiblePermissions = plugin.permissions.slice(0, 2)
  const capabilityChips = visibleCapabilities.map((capability) => ({
    key: `capability:${capability}`,
    label: pluginCapabilityLabel(capability),
    kind: 'capability' as const,
  }))
  const permissionChips = visiblePermissions.map((permission) => ({
    key: `permission:${permission}`,
    label: pluginPermissionLabel(permission),
    kind: 'permission' as const,
  }))
  const hiddenItems: PluginChip['hiddenItems'] = [
    ...plugin.capabilities.slice(visibleCapabilities.length).map((capability) => ({
      key: `capability:${capability}`,
      label: pluginCapabilityLabel(capability),
      kind: 'capability' as const,
    })),
    ...plugin.permissions.slice(visiblePermissions.length).map((permission) => ({
      key: `permission:${permission}`,
      label: pluginPermissionLabel(permission),
      kind: 'permission' as const,
    })),
  ]
  const chips: PluginChip[] = [...capabilityChips, ...permissionChips]
  if (hiddenItems.length > 0) {
    chips.push({
      key: 'more',
      label: t('plugins.card.moreTags', { count: hiddenItems.length }),
      kind: 'more',
      hiddenItems,
    })
  }
  return chips
}

function pluginTitle(plugin: PluginRecord): string {
  return plugin.metadata.displayName ?? plugin.metadata.name
}

function pluginDescription(plugin: PluginRecord): string {
  return plugin.metadata.description ?? t('plugins.card.defaultDescription')
}

function pluginVersion(plugin: PluginRecord): string {
  return plugin.version || t('plugins.card.unversioned')
}

function pluginInitial(plugin: PluginRecord): string {
  return pluginTitle(plugin).trim() || plugin.pluginId
}

async function openDetail(plugin: PluginRecord): Promise<void> {
  const requestVersion = ++pluginUiRequestVersion
  selectedPlugin.value = plugin
  createError.value = ''
  agentActionError.value = ''
  detailOpen.value = true
  pluginForms.value = {}
  pluginPresentations.value = {}
  pluginMessages.value = {}
  pluginFormValues.value = {}
  activePresentationTab.value = ''
  await loadPluginUiResources(plugin, requestVersion)
}

async function openRouteDetail(pluginVersionId: string): Promise<void> {
  if (!pluginVersionId) return
  const requestVersion = ++pluginUiRequestVersion
  selectedPlugin.value = pluginRecordFromManagementDetail({ id: pluginVersionId, pluginVersionId })
  createError.value = ''
  agentActionError.value = ''
  detailOpen.value = true
  pluginForms.value = {}
  pluginPresentations.value = {}
  pluginMessages.value = {}
  pluginFormValues.value = {}
  activePresentationTab.value = ''
  pluginUiError.value = ''
  pluginUiLoading.value = true
  const uiRequest = loadPluginUiResources(selectedPlugin.value, requestVersion)
  try {
    const result = await getPluginVersionManagementDetail(pluginVersionId)
    if (requestVersion !== pluginUiRequestVersion || !detailOpen.value) return
    const plugin = pluginRecordFromManagementDetail(result.data ?? { id: pluginVersionId, pluginVersionId })
    selectedPlugin.value = plugin
  } catch (cause) {
    if (requestVersion === pluginUiRequestVersion && detailOpen.value) {
      pluginUiError.value = cause instanceof Error ? cause.message : t('plugins.forms.loadFailed')
    }
  }
  await uiRequest
}

async function loadPluginUiResources(plugin: PluginRecord, requestVersion: number): Promise<void> {
  pluginUiError.value = ''
  pluginUiLoading.value = true
  try {
    const result = await getUnifiedPluginUiResources(plugin.id, locale.value)
    if (requestVersion !== pluginUiRequestVersion || !detailOpen.value || selectedPlugin.value?.id !== plugin.id) return
    const payload = readRecord(result.data)
    const formResources = readRecord(payload.forms)
    pluginForms.value = Object.fromEntries(
      Object.entries(formResources).filter(([, value]) => isPluginFormSchema(value)),
    ) as Record<string, PluginFormSchema>
    pluginPresentations.value = readRecord(payload.presentations)
    pluginMessages.value = readRecord(readRecord(payload.locale).messages) as Record<string, string>
    activePresentationTab.value = findDevicePresentation(pluginPresentations.value)?.tabs[0]?.id ?? ''
  } catch (cause) {
    if (requestVersion === pluginUiRequestVersion && detailOpen.value) {
      pluginUiError.value = cause instanceof Error ? cause.message : t('plugins.forms.loadFailed')
    }
  } finally {
    if (requestVersion === pluginUiRequestVersion) pluginUiLoading.value = false
  }
}

function isPluginFormSchema(value: unknown): value is PluginFormSchema {
  const resource = readRecord(value)
  return resource.schemaVersion === 'gcac.plugin-form/v1'
    && Array.isArray(resource.sections)
    && resource.sections.every((section) => {
      const item = readRecord(section)
      return typeof item.id === 'string' && typeof item.titleKey === 'string' && Array.isArray(item.fields)
    })
}

function findDevicePresentation(resources: Record<string, unknown>): DevicePresentationSchema | undefined {
  return Object.values(resources).find(isDevicePresentationSchema)
}

function isDevicePresentationSchema(value: unknown): value is DevicePresentationSchema {
  const resource = readRecord(value)
  return resource.schemaVersion === 'gcac.device-presentation/v1'
    && Array.isArray(resource.overview)
    && Array.isArray(resource.tabs)
    && Array.isArray(resource.actions)
}

function handleDetailOpen(open: boolean): void {
  detailOpen.value = open
  if (!open) {
    // 关闭时让尚未返回的资源请求失效，避免离场过渡期间再次更新模态框内容。
    pluginUiRequestVersion += 1
  }
}

function pluginRecordFromManagementDetail(value: ApiRecord): PluginRecord {
  const manifest = readRecord(value.manifest)
  const logoResources = readRecord(readRecord(manifest.resources).logos)
  const pluginVersionId = String(value.pluginVersionId ?? value.id ?? '')
  const status = String(value.status ?? 'UNKNOWN')
  const displayNameKey = String(manifest.displayNameKey ?? '')
  const descriptionKey = String(manifest.descriptionKey ?? '')
  return {
    id: String(value.id ?? value.pluginVersionId ?? ''),
    pluginId: String(value.pluginId ?? manifest.pluginId ?? ''),
    pluginVersionId: String(value.pluginVersionId ?? value.id ?? ''),
    version: String(value.version ?? manifest.version ?? ''),
    source: String(value.source ?? manifest.source ?? '').toUpperCase() === 'USER' ? 'user' : 'builtin',
    valid: !['INVALID', 'REJECTED', 'QUARANTINED', 'RETIRED'].includes(status.toUpperCase()),
    updatedAt: String(value.updatedAt ?? ''),
    metadata: {
      name: String(manifest.pluginId ?? value.pluginId ?? value.id ?? ''),
      displayName: displayNameKey && te(displayNameKey) ? t(displayNameKey) : undefined,
      description: descriptionKey && te(descriptionKey) ? t(descriptionKey) : undefined,
      logoUrl: typeof logoResources.horizontal === 'string' && logoResources.horizontal.trim()
        ? pluginLogoResourceUrl(pluginVersionId, 'horizontal')
        : typeof manifest.logoUrl === 'string' ? manifest.logoUrl : undefined,
      logoSquareUrl: typeof logoResources.square === 'string' && logoResources.square.trim()
        ? pluginLogoResourceUrl(pluginVersionId, 'square')
        : typeof manifest.logoSquareUrl === 'string' ? manifest.logoSquareUrl : undefined,
      tags: [
        ...readStringList(readRecord(manifest.compatibility).productFamilies),
        ...readStringList(readRecord(manifest.compatibility).frameworkTypes),
        ...readStringList(readRecord(manifest.compatibility).targetTypes),
      ],
      platforms: [],
    },
    stepCount: 0,
    rollbackCount: 0,
    catalogType: 'UNIFIED_PLUGIN',
    status,
    runtime: String(value.runtime ?? manifest.runtime ?? ''),
    capabilities: readRecordList(manifest.capabilities)
      .map((item) => String(item.key ?? ''))
      .filter(Boolean),
    permissions: readStringList(manifest.permissions),
    packageSha256: String(value.packageSha256 ?? ''),
    manifestSha256: String(value.manifestSha256 ?? ''),
    resourceSha256: readStringMap(value.resourceSha256),
    runnerStatus: 'notObserved',
  }
}

function readRecordList(value: unknown): ApiRecord[] {
  return Array.isArray(value) ? value.filter((item): item is ApiRecord => Boolean(item) && typeof item === 'object' && !Array.isArray(item)) : []
}

function readStringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string' && item.trim().length > 0) : []
}

function readStringMap(value: unknown): Record<string, string> {
  const record = readRecord(value)
  return Object.fromEntries(
    Object.entries(record).filter((entry): entry is [string, string] => typeof entry[1] === 'string' && Boolean(entry[0].trim())),
  )
}

async function enableCatalogPlugin(plugin: PluginRecord): Promise<void> {
  if (!plugin.valid || plugin.status.toLowerCase() === 'enabled' || changingPluginId.value) return
  changingPluginId.value = plugin.id
  agentActionError.value = ''
  try {
    await enableUnifiedPluginVersion(plugin.id)
    detailOpen.value = false
    await loadPlugins()
  } catch (cause) {
    agentActionError.value = cause instanceof Error ? cause.message : t('plugins.agentDeployment.activateFailed')
  } finally {
    changingPluginId.value = ''
  }
}

async function disableCatalogPlugin(plugin: PluginRecord): Promise<void> {
  if (plugin.status.toLowerCase() !== 'enabled' || changingPluginId.value) return
  changingPluginId.value = plugin.id
  agentActionError.value = ''
  try {
    await disableUnifiedPluginVersion(plugin.id)
    detailOpen.value = false
    await loadPlugins()
  } catch (cause) {
    agentActionError.value = cause instanceof Error ? cause.message : t('plugins.agentDeployment.disableFailed')
  } finally {
    changingPluginId.value = ''
  }
}

function pluginStatusLabel(plugin: PluginRecord): string {
  if (!plugin.valid) return t('plugins.statuses.invalid')
  if (plugin.status.toLowerCase() === 'pending_approval') return t('plugins.statuses.pendingApproval')
  if (plugin.status.toLowerCase() !== 'enabled') return t('plugins.statuses.disabled')
  return t('plugins.statuses.enabled')
}

function pluginStatusClass(plugin: PluginRecord): string {
  if (!plugin.valid) return 'plugin-state--invalid'
  if (plugin.status.toLowerCase() !== 'enabled') return 'plugin-state--disabled'
  return 'plugin-state--available'
}

</script>

<template>
  <section class="plugins-page">
    <dl class="market-stats">
      <div class="market-stat market-stat--total">
        <div class="market-stat__topline">
          <span class="market-stat__icon" aria-hidden="true">
            <svg viewBox="0 0 24 24"><path d="M12 3 4.5 6v5.25c0 4.61 3.2 8.9 7.5 9.75 4.3-.85 7.5-5.14 7.5-9.75V6L12 3Z" /></svg>
          </span>
          <dd>{{ plugins.length }}</dd>
        </div>
        <dt>{{ t('plugins.metrics.total.title') }}</dt>
      </div>
      <div class="market-stat market-stat--builtin">
        <div class="market-stat__topline">
          <span class="market-stat__icon" aria-hidden="true">
            <svg viewBox="0 0 24 24"><path d="M6 3h12v18H6zM9 7h6M9 11h6M9 15h4" /></svg>
          </span>
          <dd>{{ builtinCount }}</dd>
        </div>
        <dt>{{ t('plugins.metrics.builtin.title') }}</dt>
      </div>
      <div class="market-stat market-stat--user">
        <div class="market-stat__topline">
          <span class="market-stat__icon" aria-hidden="true">
            <svg viewBox="0 0 24 24"><path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2M12 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8Z" /></svg>
          </span>
          <dd>{{ userCount }}</dd>
        </div>
        <dt>{{ t('plugins.metrics.user.title') }}</dt>
      </div>
      <div class="market-stat market-stat--enabled">
        <div class="market-stat__topline">
          <span class="market-stat__icon" aria-hidden="true">
            <svg viewBox="0 0 24 24"><path d="m5 12 4 4L19 6" /></svg>
          </span>
          <dd>{{ enabledCount }}</dd>
        </div>
        <dt>{{ t('plugins.metrics.enabled.title') }}</dt>
      </div>
    </dl>

    <section class="market-toolbar" :aria-label="t('plugins.aria.filters')">
      <div class="market-filter-group">
        <button
          v-for="option in sourceOptions"
          :key="option.value"
          class="market-filter"
          :class="{ 'market-filter--active': sourceFilter === option.value }"
          type="button"
          @click="sourceFilter = option.value"
        >
          {{ option.label }}
        </button>
      </div>
      <div class="market-filter-group" :aria-label="t('plugins.categories.label')">
        <button
          v-for="option in categoryOptions"
          :key="option.value"
          class="market-filter"
          :class="{ 'market-filter--active': categoryFilter === option.value }"
          type="button"
          @click="categoryFilter = option.value"
        >
          {{ option.label }}
        </button>
      </div>
      <label class="market-search" :aria-label="t('plugins.filters.searchLabel')">
        <span class="market-search__control">
          <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="11" cy="11" r="6.5" /><path d="m16 16 4.5 4.5" /></svg>
          <input v-model="keyword" type="search" :placeholder="t('plugins.filters.searchPlaceholder')">
        </span>
      </label>
      <label class="market-status-filter" :aria-label="t('plugins.filters.statusLabel')">
        <select v-model="validityFilter" class="market-select">
          <option v-for="option in validityOptions" :key="option.value" :value="option.value">{{ option.label }}</option>
        </select>
      </label>
      <button class="gc-button gc-button--primary market-refresh" type="button" :disabled="loading" :aria-busy="loading" @click="refreshPlugins">
        <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20 11a8 8 0 1 0 1 4M20 5v6h-6" /></svg>
        {{ loading ? t('plugins.actions.refreshing') : t('plugins.actions.refresh') }}
      </button>
    </section>

    <div v-if="loadError" class="market-error">
      <span>{{ loadError }}</span>
      <button class="gc-button" type="button" :disabled="loading" @click="refreshPlugins">
        {{ loading ? t('plugins.actions.refreshing') : t('businessPage.retry') }}
      </button>
    </div>

    <section v-if="filteredPlugins.length" class="plugin-grid" :aria-label="t('plugins.aria.list')">
      <article v-for="plugin in pagedPlugins" :key="plugin.id" class="plugin-card">
        <header class="plugin-card__header">
          <GcPluginLogo
            :logo-url="plugin.metadata.logoUrl"
            :square-logo-url="plugin.metadata.logoSquareUrl"
            :fallback-text="pluginInitial(plugin)"
            :alt="t('plugins.aria.logo', { name: pluginTitle(plugin) })"
            size="market"
          />
          <div class="plugin-card__badges">
            <span v-if="plugin.productCategory" class="plugin-category">{{ t(`plugins.categories.${plugin.productCategory}`) }}</span>
            <span class="plugin-source" :class="`plugin-source--${plugin.source}`">{{ t(`plugins.sources.${plugin.source}`) }}</span>
          </div>
        </header>

        <div class="plugin-card__body">
          <div class="plugin-card__title-row">
            <h3>{{ pluginTitle(plugin) }}</h3>
            <span class="plugin-version">{{ pluginVersion(plugin) }}</span>
          </div>
          <p>{{ pluginDescription(plugin) }}</p>
          <div v-if="compactPluginChips(plugin).length" class="plugin-card__chips">
            <span
              v-for="chip in compactPluginChips(plugin)"
              :key="chip.key"
              class="plugin-chip"
              :data-kind="chip.kind"
              :tabindex="chip.kind === 'more' ? 0 : undefined"
            >
              {{ chip.label }}
              <span v-if="chip.hiddenItems?.length" class="plugin-chip__popover" role="tooltip">
                <span
                  v-for="hiddenItem in chip.hiddenItems"
                  :key="hiddenItem.key"
                  class="plugin-chip plugin-chip--popover-item"
                  :data-kind="hiddenItem.kind"
                >
                  {{ hiddenItem.label }}
                </span>
              </span>
            </span>
          </div>
        </div>

        <footer class="plugin-card__footer">
          <span>{{ pluginExecutionSummary(plugin) }}</span>
          <div class="plugin-card__actions">
            <button class="gc-button" type="button" @click="openDetail(plugin)">{{ t('plugins.actions.detail') }}</button>
            <button
              v-if="plugin.status.toLowerCase() !== 'enabled'"
              class="gc-button gc-button--primary"
              type="button"
              :disabled="!plugin.valid || Boolean(changingPluginId)"
              @click="enableCatalogPlugin(plugin)"
            >
              {{ changingPluginId === plugin.id ? t('plugins.agentDeployment.activating') : t('plugins.actions.enable') }}
            </button>
            <button
              v-if="plugin.status.toLowerCase() === 'enabled'"
              class="gc-button"
              type="button"
              :disabled="Boolean(changingPluginId)"
              @click="disableCatalogPlugin(plugin)"
            >
              {{ changingPluginId === plugin.id ? t('plugins.actions.disabling') : t('plugins.actions.disable') }}
            </button>
          </div>
        </footer>
      </article>
    </section>

    <GcEmptyState
      v-else-if="!loading && !loadError"
      :title="t('plugins.empty.title')"
      :description="t('plugins.empty.description')"
    />

    <GcPagination
      v-if="filteredPlugins.length > 0 && !loading && !loadError"
      class="plugin-pagination"
      :total="filteredPlugins.length"
      :page="pluginPage"
      :page-size="pluginPageSize"
      :page-size-options="PLUGIN_PAGE_SIZE_OPTIONS"
      @update:page="pluginPage = $event"
      @update:page-size="(pageSize) => { pluginPageSize = pageSize; pluginPage = 1 }"
    />

    <GcModal
      :open="detailOpen"
      :title="selectedPlugin ? pluginTitle(selectedPlugin) : t('plugins.detail.title')"
      :description="t('plugins.detail.description')"
      size="xxl"
      @update:open="handleDetailOpen"
    >
      <section v-if="selectedPlugin" class="plugin-detail">
        <div class="plugin-detail__identity">
          <div class="plugin-detail__identity-main">
            <GcPluginLogo
              :logo-url="selectedPlugin.metadata.logoUrl"
              :square-logo-url="selectedPlugin.metadata.logoSquareUrl"
              :fallback-text="pluginInitial(selectedPlugin)"
              :alt="t('plugins.aria.logo', { name: pluginTitle(selectedPlugin) })"
              size="detail"
            />
            <div class="plugin-detail__identity-copy">
              <span class="market-hero__eyebrow">{{ t(`plugins.sources.${selectedPlugin.source}`) }}</span>
              <h3>{{ pluginTitle(selectedPlugin) }}</h3>
              <p>{{ pluginDescription(selectedPlugin) }}</p>
            </div>
          </div>
          <div class="plugin-detail__identity-side">
            <span class="plugin-state" :class="pluginStatusClass(selectedPlugin)">{{ pluginStatusLabel(selectedPlugin) }}</span>
            <span class="plugin-version">{{ pluginVersion(selectedPlugin) }}</span>
          </div>
        </div>

        <dl class="plugin-detail__facts">
          <div><dt>{{ t('plugins.fields.pluginId') }}</dt><dd>{{ selectedPlugin.pluginId }}</dd></div>
          <div><dt>{{ t('plugins.agentDeployment.type') }}</dt><dd>{{ t(`plugins.agentDeployment.types.${selectedPlugin.catalogType}`) }}</dd></div>
          <div><dt>{{ t('plugins.fields.version') }}</dt><dd>{{ pluginVersion(selectedPlugin) }}</dd></div>
          <div><dt>{{ t('plugins.fields.source') }}</dt><dd>{{ t(`plugins.sources.${selectedPlugin.source}`) }}</dd></div>
          <div><dt>{{ t('plugins.fields.steps') }}</dt><dd>{{ selectedPlugin.stepCount }}</dd></div>
          <div><dt>{{ t('plugins.fields.rollbackSteps') }}</dt><dd>{{ selectedPlugin.rollbackCount }}</dd></div>
          <div><dt>{{ t('plugins.fields.currentStatus') }}</dt><dd>{{ pluginStatusLabel(selectedPlugin) }}</dd></div>
          <div><dt>{{ t('plugins.fields.runtime') }}</dt><dd>{{ pluginRuntimeLabel(selectedPlugin.runtime) }}</dd></div>
          <div class="plugin-detail__fact-wide">
            <dt>{{ t('plugins.fields.capabilities') }}</dt>
            <dd class="plugin-detail__chip-list">
              <span v-for="capability in selectedPlugin.capabilities" :key="capability" class="plugin-chip" data-kind="capability" :title="capability">
                {{ pluginCapabilityLabel(capability) }}
              </span>
              <span v-if="!selectedPlugin.capabilities.length">{{ t('common.notAvailable') }}</span>
            </dd>
          </div>
          <div class="plugin-detail__fact-wide">
            <dt>{{ t('plugins.labels.permissions') }}</dt>
            <dd class="plugin-detail__chip-list">
              <span v-for="permission in selectedPlugin.permissions" :key="permission" class="plugin-chip" data-kind="permission" :title="permission">
                {{ pluginPermissionLabel(permission) }}
              </span>
              <span v-if="!selectedPlugin.permissions.length">{{ t('common.notAvailable') }}</span>
            </dd>
          </div>
          <div><dt>{{ t('plugins.fields.updatedAt') }}</dt><dd>{{ formatBrowserLocalTime(selectedPlugin.updatedAt) }}</dd></div>
          <div class="plugin-detail__fact-wide">
            <dt>{{ t('plugins.fields.signatureStatus') }}</dt>
            <dd class="plugin-detail__hash-list">
              <code v-for="hash in pluginHashEntries(selectedPlugin)" :key="hash">{{ hash }}</code>
            </dd>
          </div>
        </dl>
        <section v-if="selectedPlugin.catalogType === 'UNIFIED_PLUGIN'" class="plugin-detail__resource-preview">
          <h3>{{ t('plugins.forms.previewTitle') }}</h3>
          <p v-if="pluginUiLoading">{{ t('plugins.forms.loading') }}</p>
          <p v-else-if="pluginUiError" class="market-error">{{ pluginUiError }}</p>
          <GcPluginForm
            v-else-if="previewForm"
            v-model="pluginFormValues"
            :schema="previewForm"
            :plugin-messages="pluginMessages"
          />
          <p v-else>{{ t('plugins.forms.empty') }}</p>

          <h3 v-if="previewPresentation">{{ t('plugins.presentation.previewTitle') }}</h3>
          <GcDevicePresentation
            v-if="previewPresentation"
            v-model:active-tab="activePresentationTab"
            :schema="previewPresentation"
            :data="selectedPlugin as unknown as Record<string, unknown>"
            :plugin-messages="pluginMessages"
          />
        </section>
        <p v-if="createError" class="market-error">{{ createError }}</p>
        <p v-if="agentActionError" class="market-error">{{ agentActionError }}</p>
      </section>

      <template #actions>
        <button
          v-if="selectedPlugin && selectedPlugin.status.toLowerCase() !== 'enabled'"
          class="gc-button gc-button--primary"
          type="button"
          :disabled="!selectedPlugin.valid || Boolean(changingPluginId)"
          @click="enableCatalogPlugin(selectedPlugin)"
        >
          {{ changingPluginId === selectedPlugin.id ? t('plugins.agentDeployment.activating') : t('plugins.actions.enable') }}
        </button>
        <button
          v-if="selectedPlugin && selectedPlugin.status.toLowerCase() === 'enabled'"
          class="gc-button"
          type="button"
          :disabled="Boolean(changingPluginId)"
          @click="disableCatalogPlugin(selectedPlugin)"
        >
          {{ changingPluginId === selectedPlugin.id ? t('plugins.actions.disabling') : t('plugins.actions.disable') }}
        </button>
        <button class="gc-button" type="button" @click="handleDetailOpen(false)">{{ t('designSystem.dryRunResult.close') }}</button>
      </template>
    </GcModal>
  </section>
</template>

<style scoped>
.plugins-page {
  display: grid;
  gap: var(--gc-space-5);
}

.market-hero__eyebrow {
  color: var(--gc-color-primary);
  font-size: var(--gc-font-size-xs);
  font-weight: 800;
  letter-spacing: 0.12em;
  text-transform: uppercase;
}

.plugin-detail h3 {
  margin: 0;
  color: var(--gc-color-text-strong);
  font-size: var(--gc-font-size-lg);
  line-height: 1.1;
  overflow-wrap: anywhere;
}

.plugin-detail p {
  margin: 0;
  color: var(--gc-color-text-muted);
  line-height: 1.45;
  font-size: var(--gc-font-size-xs);
}

.market-stats {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(var(--gc-size-card-min), 1fr));
  gap: var(--gc-space-4);
  margin: 0;
}

.market-stats > div {
  display: grid;
  align-content: space-between;
  gap: var(--gc-space-3);
  min-height: calc(var(--gc-space-12) + var(--gc-space-12) + var(--gc-space-3));
  padding: var(--gc-space-5);
  border: var(--gc-border-width-default) solid var(--gc-color-border-subtle);
  border-radius: var(--gc-radius-xl);
  background: var(--gc-color-surface-workspace-glass);
  box-shadow: var(--gc-shadow-card);
  backdrop-filter: blur(var(--gc-space-4));
  -webkit-backdrop-filter: blur(var(--gc-space-4));
  transition: border-color 0.18s ease, background 0.18s ease, box-shadow 0.18s ease, transform 0.18s ease;
}

.market-stats > div:hover {
  border-color: var(--gc-color-primary-border);
  background: var(--gc-color-surface-hover);
  box-shadow: var(--gc-shadow-hover);
  transform: translateY(calc(var(--gc-space-tight) * -1));
}

.market-stat__topline {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: var(--gc-space-3);
}

.market-stat__icon {
  display: grid;
  place-items: center;
  inline-size: var(--gc-space-8);
  block-size: var(--gc-space-8);
  border-radius: var(--gc-radius-md);
  color: var(--gc-color-primary);
  background: var(--gc-color-primary-soft);
}

.market-stat__icon svg {
  inline-size: var(--gc-size-icon-md);
  block-size: var(--gc-size-icon-md);
  fill: none;
  stroke: currentColor;
  stroke-linecap: round;
  stroke-linejoin: round;
  stroke-width: var(--gc-border-width-thick);
}

.market-stat--builtin .market-stat__icon {
  color: var(--gc-color-success);
  background: var(--gc-color-success-soft);
}

.market-stat--user .market-stat__icon {
  color: var(--gc-color-info);
  background: var(--gc-color-info-soft);
}

.market-stat--enabled .market-stat__icon {
  color: var(--gc-color-success);
  background: var(--gc-color-success-soft);
}

.market-stats dt,
.plugin-detail__facts dt {
  color: var(--gc-color-text-muted);
  font-size: var(--gc-font-size-xs);
  font-weight: 700;
}

.market-stats dd {
  margin: 0;
  color: var(--gc-color-text-strong);
  font-size: var(--gc-font-size-xl);
  font-weight: 800;
  line-height: var(--gc-line-height-tight);
}

.market-toolbar {
  display: flex;
  align-items: center;
  gap: var(--gc-space-2);
  flex-wrap: wrap;
  padding: var(--gc-space-3);
  border: var(--gc-border-width-default) solid var(--gc-color-border-subtle);
  border-radius: var(--gc-radius-lg);
  background: var(--gc-color-surface-workspace-glass);
  box-shadow: var(--gc-shadow-card);
  backdrop-filter: blur(var(--gc-space-4));
  -webkit-backdrop-filter: blur(var(--gc-space-4));
}

.market-refresh {
  margin-left: 0;
  min-height: var(--gc-control-height-sm);
  padding-block: 0;
}

.market-refresh svg {
  inline-size: var(--gc-size-icon-sm);
  block-size: var(--gc-size-icon-sm);
  fill: none;
  stroke: currentColor;
  stroke-linecap: round;
  stroke-linejoin: round;
  stroke-width: var(--gc-border-width-thick);
}

.market-search {
  display: flex;
  align-items: center;
  flex: 0 0 var(--gc-size-plugin-search);
  width: var(--gc-size-plugin-search);
  min-width: var(--gc-size-plugin-search);
  margin-left: auto;
  gap: var(--gc-space-2);
  color: var(--gc-color-text-muted);
  font-size: var(--gc-font-size-xs);
  font-weight: 700;
}

.market-field-label {
  display: inline-flex;
  align-items: center;
  flex: 0 0 auto;
  width: auto;
  height: auto;
  padding: 0;
  margin: 0;
  overflow: visible;
  white-space: nowrap;
  border: 0;
  color: var(--gc-color-text-muted);
  font-size: var(--gc-font-size-xs);
  font-weight: 750;
  line-height: var(--gc-line-height-tight);
}

.market-field-label svg {
  inline-size: var(--gc-size-icon-sm);
  block-size: var(--gc-size-icon-sm);
  fill: none;
  stroke: var(--gc-color-primary);
  stroke-linecap: round;
  stroke-linejoin: round;
  stroke-width: var(--gc-border-width-thick);
}

.market-search__control {
  position: relative;
  display: block;
  flex: 1 1 auto;
  min-width: 0;
}

.market-search__control > svg {
  position: absolute;
  inset-block-start: 50%;
  inset-inline-start: var(--gc-space-3);
  inline-size: var(--gc-size-icon-md);
  block-size: var(--gc-size-icon-md);
  color: var(--gc-color-text-soft);
  fill: none;
  stroke: currentColor;
  stroke-linecap: round;
  stroke-linejoin: round;
  stroke-width: var(--gc-border-width-thick);
  pointer-events: none;
  transform: translateY(-50%);
}

.market-search input,
.market-select {
  min-height: var(--gc-control-height-sm);
  padding: 0 var(--gc-space-3);
  border: var(--gc-border-width-default) solid var(--gc-color-border);
  border-radius: var(--gc-radius-control);
  color: var(--gc-color-text);
  background: var(--gc-color-surface-field);
  font: inherit;
  font-size: var(--gc-font-size-xs);
}

.market-search input {
  width: var(--gc-size-plugin-search);
  padding-inline-start: calc(var(--gc-space-8) + var(--gc-space-1));
}

.market-search input:focus,
.market-select:focus {
  border-color: var(--gc-color-focus);
  outline: none;
  box-shadow: var(--gc-shadow-focus);
}

.market-status-filter {
  display: flex;
  align-items: center;
  flex: 0 0 var(--gc-size-plugin-status-filter);
  width: var(--gc-size-plugin-status-filter);
  min-width: var(--gc-size-plugin-status-filter);
  gap: var(--gc-space-2);
}

.market-status-filter .market-select {
  width: 100%;
}

.market-filter-group {
  display: flex;
  align-items: center;
  gap: var(--gc-space-1);
  flex-wrap: wrap;
  padding: var(--gc-space-tight);
  border: var(--gc-border-width-default) solid var(--gc-color-border);
  border-radius: var(--gc-radius-md);
  background: var(--gc-color-surface-field);
}

.market-filter {
  min-height: calc(var(--gc-control-height-sm) - var(--gc-space-tight));
  padding: 0 var(--gc-space-3);
  border: var(--gc-border-width-default) solid transparent;
  border-radius: var(--gc-radius-control);
  color: var(--gc-color-text-muted);
  background: transparent;
  cursor: pointer;
  font: inherit;
  font-size: var(--gc-font-size-xs);
  font-weight: 700;
  transition: border-color 0.18s ease, color 0.18s ease, background 0.18s ease, box-shadow 0.18s ease;
}

.market-filter:hover {
  color: var(--gc-color-text);
  background: var(--gc-color-surface-hover);
}

.market-filter--active {
  border-color: var(--gc-color-primary-border);
  color: var(--gc-color-primary);
  background: var(--gc-color-primary-soft);
  box-shadow: var(--gc-shadow-sm);
}

.market-error {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--gc-space-3);
  margin: 0;
  padding: var(--gc-space-3) var(--gc-space-4);
  border: var(--gc-border-width-default) solid var(--gc-color-danger-border);
  border-radius: var(--gc-radius-md);
  color: var(--gc-color-danger);
  background: var(--gc-color-danger-bg);
}

.plugin-pagination {
  justify-content: center;
}

.plugin-grid {
  display: grid;
  grid-template-columns: repeat(
    auto-fill,
    minmax(
      min(100%, calc(var(--gc-size-card-min) + var(--gc-space-10) + var(--gc-space-10) + var(--gc-space-10))),
      1fr
    )
  );
  gap: var(--gc-space-3);
}

.plugin-card {
  display: grid;
  grid-template-rows: auto 1fr auto;
  gap: var(--gc-space-2);
  min-width: 0;
  padding: var(--gc-space-3);
  border: var(--gc-border-width-default) solid var(--gc-color-border-soft);
  border-radius: var(--gc-radius-lg);
  background: var(--gc-color-surface-glass);
  box-shadow: var(--gc-shadow-sm);
  transition: transform 0.18s ease, border-color 0.18s ease, box-shadow 0.18s ease;
}

.plugin-card:hover {
  transform: translateY(calc(var(--gc-space-1) * -1));
  border-color: var(--gc-color-primary-border);
  box-shadow: var(--gc-shadow-hover);
}

.plugin-card__header,
.plugin-card__footer,
.plugin-card__title-row,
.plugin-detail__identity {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--gc-space-2);
}

.plugin-card__badges {
  display: flex;
  margin-left: auto;
  gap: var(--gc-space-1);
  flex-wrap: wrap;
  justify-content: flex-end;
}

.plugin-source,
.plugin-state,
.plugin-version,
.plugin-category,
.plugin-chip,
.plugin-methods span {
  display: inline-flex;
  align-items: center;
  min-height: var(--gc-space-4);
  padding: 0 var(--gc-space-1);
  border-radius: var(--gc-radius-sm);
  font-size: var(--gc-font-size-xs);
  font-weight: 700;
}

.plugin-source--builtin {
  color: var(--gc-color-info);
  background: var(--gc-color-info-bg);
}

.plugin-source--user {
  color: var(--gc-color-success);
  background: var(--gc-color-success-bg);
}

.plugin-category {
  color: var(--gc-color-primary);
  background: var(--gc-color-primary-soft);
}

.plugin-state--using {
  color: var(--gc-color-success);
  background: var(--gc-color-success-bg);
}

.plugin-state--available {
  color: var(--gc-color-success);
  background: var(--gc-color-success-bg);
}

.plugin-state--disabled {
  color: var(--gc-color-danger);
  background: var(--gc-color-danger-bg);
}

.plugin-state--invalid {
  color: var(--gc-color-danger);
  background: var(--gc-color-danger-bg);
}

.plugin-card__body {
  display: grid;
  align-content: start;
  gap: var(--gc-space-2);
}

.plugin-card__body h3 {
  min-width: 0;
  margin: 0;
  color: var(--gc-color-text-strong);
  font-size: var(--gc-font-size-sm);
  line-height: 1.35;
  overflow-wrap: anywhere;
  display: -webkit-box;
  overflow: hidden;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 2;
}

.plugin-version {
  flex: 0 0 auto;
  color: var(--gc-color-primary-strong);
  background: var(--gc-color-primary-soft);
}

.plugin-card__body p {
  margin: 0;
  color: var(--gc-color-text-muted);
  line-height: 1.5;
  font-size: var(--gc-font-size-xs);
  display: -webkit-box;
  overflow: hidden;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 3;
}

.plugin-methods {
  display: flex;
  gap: var(--gc-space-1);
  flex-wrap: wrap;
  justify-content: flex-start;
}

.plugin-methods span {
  color: var(--gc-color-primary-strong);
  background: var(--gc-color-primary-soft);
}

.plugin-chip[data-kind='capability'] {
  border: var(--gc-border-width-default) solid var(--gc-color-info-border);
  color: var(--gc-color-info);
  background: var(--gc-color-info-soft);
}

.plugin-chip[data-kind='permission'] {
  border: var(--gc-border-width-default) solid var(--gc-color-success-border);
  color: var(--gc-color-success);
  background: var(--gc-color-success-soft);
}

.plugin-chip[data-kind='more'] {
  position: relative;
  border: var(--gc-border-width-default) solid var(--gc-color-border-muted);
  color: var(--gc-color-text-muted);
  background: var(--gc-color-surface-hover);
  cursor: default;
}

.plugin-chip[data-kind='more']:focus-visible {
  outline: none;
  box-shadow: var(--gc-shadow-focus);
}

.plugin-chip__popover {
  position: absolute;
  left: 0;
  top: calc(100% + var(--gc-space-1));
  z-index: 5;
  display: none;
  flex-wrap: wrap;
  gap: var(--gc-space-1);
  width: max-content;
  max-width: min(70vw, calc(var(--gc-size-card-min) + var(--gc-space-10)));
  padding: var(--gc-space-2);
  border: var(--gc-border-width-default) solid var(--gc-color-border);
  border-radius: var(--gc-radius-md);
  background: var(--gc-color-surface-overlay);
  box-shadow: var(--gc-shadow-overlay);
}

.plugin-chip[data-kind='more']:hover .plugin-chip__popover,
.plugin-chip[data-kind='more']:focus .plugin-chip__popover,
.plugin-chip[data-kind='more']:focus-within .plugin-chip__popover {
  display: flex;
}

.plugin-chip--popover-item {
  white-space: nowrap;
}

.plugin-card__footer {
  padding-top: var(--gc-space-2);
  border-top: var(--gc-border-width-default) solid var(--gc-color-border-subtle);
  color: var(--gc-color-text-muted);
  font-size: var(--gc-font-size-xs);
}

.plugin-card__footer .gc-button {
  min-height: var(--gc-space-8);
  padding: 0 var(--gc-space-2);
  font-size: var(--gc-font-size-xs);
}

.plugin-card__actions {
  display: flex;
  align-items: center;
  gap: var(--gc-space-1);
}

.plugin-detail {
  display: grid;
  gap: var(--gc-space-2);
}

.plugin-detail__identity {
  justify-content: flex-start;
  align-items: center;
  padding: var(--gc-space-2) var(--gc-space-3);
  border: var(--gc-border-width-default) solid var(--gc-color-info-border);
  border-radius: var(--gc-radius-md);
  background: radial-gradient(circle at top right, var(--gc-color-primary-soft), transparent 26%), linear-gradient(140deg, var(--gc-color-surface-hover) 0%, var(--gc-color-surface-solid) 54%, var(--gc-color-surface-subtle) 100%);
}

.plugin-detail__identity-main {
  display: flex;
  align-items: center;
  min-width: 0;
  gap: var(--gc-space-2);
}

.plugin-detail__identity-copy,
.plugin-detail__identity-side {
  display: grid;
  min-width: 0;
  gap: var(--gc-space-1);
}

.plugin-detail__identity-side {
  justify-items: end;
  margin-left: auto;
}

.plugin-detail__facts {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(100%, calc(var(--gc-space-10) * 4)), 1fr));
  gap: var(--gc-space-2);
  margin: 0;
}

.plugin-detail__facts div {
  display: grid;
  gap: var(--gc-space-1);
  min-width: 0;
  padding: var(--gc-space-2);
  border: var(--gc-border-width-default) solid var(--gc-color-border-muted);
  border-radius: var(--gc-radius-sm);
  background: var(--gc-color-surface-hover);
}

.plugin-detail__facts dd {
  margin: 0;
  color: var(--gc-color-text);
  font-size: var(--gc-font-size-xs);
  font-weight: 700;
  overflow-wrap: anywhere;
}

.plugin-card__chips {
  display: flex;
  gap: var(--gc-space-1);
  min-width: 0;
  flex-wrap: nowrap;
  align-items: center;
}

.plugin-card__chips > .plugin-chip {
  min-width: 0;
  flex: 0 1 auto;
  white-space: nowrap;
}

.plugin-card__chips > .plugin-chip:not([data-kind='more']) {
  overflow: hidden;
  text-overflow: ellipsis;
}

.plugin-card__chips > .plugin-chip[data-kind='more'] {
  flex-shrink: 0;
}

.plugin-detail__chip-list {
  display: flex;
  gap: var(--gc-space-1);
  flex-wrap: wrap;
}

.plugin-detail__hash-list {
  display: grid;
  gap: var(--gc-space-1);
}

.plugin-detail__hash-list code {
  overflow-wrap: anywhere;
  color: var(--gc-color-text-secondary);
  font-family: var(--gc-font-family-mono);
  font-size: var(--gc-font-size-xs);
  font-weight: 600;
}

.plugin-detail__fact-wide {
  grid-column: 1 / -1;
}

.plugin-detail__error {
  border-color: var(--gc-color-danger-border) !important;
  color: var(--gc-color-danger);
  background: var(--gc-color-danger-bg) !important;
}

.plugin-detail__resource-preview { display: grid; gap: var(--gc-space-2); margin-top: var(--gc-space-1); }
.plugin-detail__resource-preview h3, .plugin-detail__resource-preview p { margin: 0; }

.plugin-detail__resource-preview h3 {
  font-size: var(--gc-font-size-sm);
}

@media (max-width: 56.25rem) {
  .market-stats {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
}

@media (max-width: 40rem) {
  .market-stats {
    grid-template-columns: 1fr;
  }

  .market-search,
  .market-filter-group,
  .market-status-filter,
  .market-refresh {
    width: 100%;
  }

  .market-search {
    flex: 1 1 100%;
    min-width: 0;
    margin-left: 0;
  }

  .market-search input {
    width: 100%;
  }

  .market-status-filter {
    flex: 1 1 100%;
    min-width: 0;
  }

  .market-filter {
    flex: 1 1 0;
  }

  .market-refresh {
    margin-left: 0;
  }

  .market-error,
  .plugin-pagination {
    align-items: stretch;
    flex-direction: column;
  }

  .plugin-detail__identity {
    align-items: stretch;
    flex-direction: column;
  }

  .plugin-detail__identity-main {
    align-items: flex-start;
  }

  .plugin-detail__identity-side {
    justify-items: start;
    margin-left: 0;
  }
}
</style>
