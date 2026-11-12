<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { useRoute, RouterLink, RouterView } from 'vue-router'
import { useRouter } from 'vue-router'
import { ApiClientError } from '@/api/client'
import { changeCurrentUserPassword } from '@/api/modules/security.api'
import { getLicensingStatus, type LicenseStatus } from '@/api/modules/licensing.api'
import { GcExecutionDetailModal, GcModal } from '@/design-system/components'
import { productBrand } from '@/brand/product-brand'
import { localeLabels, supportedLocales, type SupportedLocale } from '@/i18n'
import { useAppStore } from '@/stores/app.store'
import { useAuthStore } from '@/stores/auth.store'
import { usePermissionStore } from '@/stores/permission.store'
import { useSystemCapabilitiesStore } from '@/stores/system-capabilities.store'
import { TENANT_CONTEXT_CHANGED_EVENT } from '@/stores/tenant-context.events'
import { useTenantStore, type TenantOption } from '@/stores/tenant.store'
import type { MenuItem } from '@/types/router'
import { gcacVersion } from '@/version'
import { docsPath } from '@/docs-version'
import { useExecutionDetail } from '@/composables/useExecutionDetail'
import type { ViewRow } from '@/composables/useBusinessPage'
import GlobalSearchModal from '@/views/global-search/GlobalSearchModal.vue'
import TaskDrawer from '@/views/tasks/TaskDrawer.vue'
import { isDeploymentRunTask, subscribeOpenDeploymentExecution, subscribeTaskActivity, subscribeTaskRealtime, type DeploymentExecutionOpenDetail, type TaskRealtimeMessage } from '@/views/tasks/task-events'

type ToastTone = 'success' | 'warning' | 'danger' | 'info'

interface ToastNotice {
  readonly id: number
  readonly message: string
  readonly tone: ToastTone
}

interface ToastEventDetail {
  readonly message?: string
  readonly tone?: ToastTone
  readonly durationMs?: number
}

const route = useRoute()
const router = useRouter()
const appStore = useAppStore()
const authStore = useAuthStore()
const permissionStore = usePermissionStore()
const systemCapabilities = useSystemCapabilitiesStore()
const tenantStore = useTenantStore()
const { t } = useI18n()

const USER_MODE_MENU_ITEMS: readonly MenuItem[] = [
  {
    titleKey: 'viewMode.steps.certificates',
    path: '/certificates',
    module: 'certificate',
    permission: 'certificate.asset.read',
    icon: 'certificate',
  },
  {
    titleKey: 'viewMode.steps.applications',
    path: '/applications',
    module: 'asset',
    permission: 'service_asset.read',
    icon: 'stack',
  },
  {
    titleKey: 'viewMode.steps.deployments',
    path: '/deployment-plans',
    module: 'certificate-deployment',
    permission: 'deployment.plan.read',
    icon: 'rocket',
  },
]

const isUserViewMode = computed(() => appStore.viewMode === 'user')
const userModeMenuItems = computed(() => USER_MODE_MENU_ITEMS.filter((item) => (
  !item.permission || permissionStore.hasPermission(item.permission)
)))
const settingsMenuItem = computed(() => permissionStore.visibleMenuItems.find((item) => item.module === 'settings') ?? null)
const navItems = computed(() => {
  if (isUserViewMode.value) return userModeMenuItems.value
  return permissionStore.visibleMenuItems.filter((item) => item.module !== 'settings')
})
const activeTopItem = computed(() => navItems.value.find((item) => isMenuItemActive(item)) ?? (settingsMenuItem.value && isMenuItemActive(settingsMenuItem.value) ? settingsMenuItem.value : null))
const activeChildren = computed(() => isUserViewMode.value ? [] : (activeTopItem.value?.children ?? []))
const brandTarget = computed(() => isUserViewMode.value ? '/certificates' : '/dashboard')
const lockContentScroll = computed(() => route.path === '/certificates')
const currentPageTitle = computed(() => {
  if (!route.meta.heroTitle) return ''
  const titleKey = route.meta.titleKey
  if (typeof titleKey === 'string' && titleKey) return t(titleKey)
  const title = route.meta.title
  if (typeof title === 'string' && title) return title
  return ''
})
const showTaskEntry = computed(() => permissionStore.hasPermission('task.read'))
const globalSearchOpen = ref(false)
const taskDrawerOpen = ref(false)
const tenantViewVersion = ref(0)
const activeTaskCount = ref(0)
const taskEntryConnected = ref(false)
const mobileNavOpen = ref(false)
const isMobileViewport = ref(false)
const sidebarCollapsed = ref(false)
const mobileNavCloseButton = ref<HTMLButtonElement | null>(null)
const mobileNavToggleButton = ref<HTMLButtonElement | null>(null)
const userMenuOpen = ref(false)
const languageMenuOpen = ref(false)
const userMenuRoot = ref<HTMLElement | null>(null)
const taskEntryRoot = ref<HTMLElement | null>(null)
const submenuNav = ref<HTMLElement | null>(null)
const submenuIndicator = ref<HTMLElement | null>(null)
const toastNotices = ref<ToastNotice[]>([])
const passwordDialogOpen = ref(false)
const passwordSubmitting = ref(false)
const passwordError = ref('')
const passwordSuccess = ref('')
const globalExecutionModalOpen = ref(false)
const globalExecutionRow = ref<ViewRow | null>(null)
const licensingStatus = ref<LicenseStatus | null>(null)
const authorizationWarningDismissed = ref(false)
const passwordForm = reactive({
  currentPassword: '',
  newPassword: '',
  confirmPassword: ''
})
const currentUserName = computed(() => authStore.user?.displayName ?? t('common.userFallback'))
const currentTenantName = computed(() => tenantStore.tenants.find((tenant) => tenant.tenantId === tenantStore.currentTenantId)?.name ?? authStore.user?.tenantName ?? t('common.tenantFallback'))
const currentUserInitial = computed(() => currentUserName.value.slice(0, 1).toUpperCase())
const currentThemeLabel = computed(() => appStore.theme === 'dark' ? t('preferences.themeDark') : t('preferences.themeLight'))
const currentLocaleLabel = computed(() => localeLabels[appStore.locale])
const switchableTenants = computed(() => tenantStore.switchableTenants)
const tenantSwitcherVisible = computed(() => tenantStore.hasTenantSwitcher)
const hasValidLicense = computed(() => {
  const status = licensingStatus.value
  if (!status || status.integrityStatus !== 'verified' || !status.versionCompatible) return false
  return status.state === 'active' || status.state === 'upgrade_grace' || status.state === 'grace'
})
const showAuthorizationWarning = computed(() => Boolean(licensingStatus.value) && !hasValidLicense.value && !authorizationWarningDismissed.value)
const currentVersion = computed(() => systemCapabilities.currentVersion ?? gcacVersion)
let disposeTaskActivity: (() => void) | undefined
let disposeTaskRealtime: (() => void) | undefined
let toastSequence = 0
let mobileNavPreviousFocus: HTMLElement | null = null
let mobileViewportQuery: MediaQueryList | undefined
let overlayStateObserver: MutationObserver | undefined
let sidebarCollapsedBeforeModal = false
const toastTimers = new Map<number, number>()
const executionTaskSuccessToastIds = new Set<string>()
let disposeOpenDeploymentExecution: (() => void) | undefined

async function loadLicensingStatus(): Promise<void> {
  try {
    const response = await getLicensingStatus()
    if (response.data) licensingStatus.value = response.data
  } catch {
    // 中文说明：授权状态读取失败时不误报无授权，避免网络抖动遮挡整个工作台。
  }
}

function closeAuthorizationWarning(): void {
  authorizationWarningDismissed.value = true
}

const globalExecutionDetail = useExecutionDetail(globalExecutionRow, { t })

function isMenuItemActive(item: MenuItem): boolean {
  if (route.path === item.path) return true
  if (item.activePaths?.includes(route.path)) return true
  return item.children?.some((child) => isMenuItemActive(child)) ?? false
}

function menuTitle(item: MenuItem): string {
  return item.titleKey ? t(item.titleKey) : (item.title ?? item.path)
}

function submenuTitle(item: MenuItem): string {
  return item.submenuTitleKey ? t(item.submenuTitleKey) : menuTitle(item)
}

function isUserModePath(path: string): boolean {
  return USER_MODE_MENU_ITEMS.some((item) => item.path === path)
}

function firstUserModePath(): string {
  return userModeMenuItems.value[0]?.path ?? '/certificates'
}

function toggleSidebar(): void {
  if (isMobileViewport.value) {
    toggleMobileNav()
    return
  }
  sidebarCollapsed.value = !sidebarCollapsed.value
}

function syncModalNavigation(): void {
  const modalOpen = document.documentElement.classList.contains('gc-modal-open')
    || Boolean(document.body.querySelector('.gc-modal__mask, .gc-confirm__mask, .gc-drawer__layer'))
  if (modalOpen) {
    if (!sidebarCollapsed.value) {
      sidebarCollapsedBeforeModal = true
      sidebarCollapsed.value = true
    }
    closeMobileNav(false)
    return
  }
  if (sidebarCollapsedBeforeModal) {
    sidebarCollapsed.value = false
    sidebarCollapsedBeforeModal = false
  }
}

function updateMobileViewport(): void {
  isMobileViewport.value = Boolean(mobileViewportQuery?.matches)
  if (!isMobileViewport.value) closeMobileNav()
}

function openMobileNav(): void {
  if (mobileNavOpen.value) return
  mobileNavPreviousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null
  mobileNavOpen.value = true
}

function closeMobileNav(restoreFocus = true): void {
  if (!mobileNavOpen.value) return
  mobileNavOpen.value = false
  if (!restoreFocus) {
    mobileNavPreviousFocus = null
    return
  }
  const focusTarget = mobileNavPreviousFocus?.isConnected
    ? mobileNavPreviousFocus
    : mobileNavToggleButton.value
  mobileNavPreviousFocus = null
  void nextTick(() => focusTarget?.focus())
}

function toggleMobileNav(): void {
  if (mobileNavOpen.value) {
    closeMobileNav()
    return
  }
  openMobileNav()
}

function handleShellKeydown(event: KeyboardEvent): void {
  if (event.key === 'Escape' && mobileNavOpen.value) {
    event.preventDefault()
    closeMobileNav()
  }
}

watch(mobileNavOpen, (opened) => {
  if (!opened) return
  void nextTick(() => mobileNavCloseButton.value?.focus())
})

watch(() => route.fullPath, () => {
  closeMobileNav(false)
  authorizationWarningDismissed.value = false
  void loadLicensingStatus()
})

function iconPath(icon?: string): string {
  const paths: Record<string, string> = {
    dashboard: 'M4 5.5A1.5 1.5 0 0 1 5.5 4h3A1.5 1.5 0 0 1 10 5.5v3A1.5 1.5 0 0 1 8.5 10h-3A1.5 1.5 0 0 1 4 8.5v-3Zm10 0A1.5 1.5 0 0 1 15.5 4h3A1.5 1.5 0 0 1 20 5.5v3a1.5 1.5 0 0 1-1.5 1.5h-3A1.5 1.5 0 0 1 14 8.5v-3ZM4 15.5A1.5 1.5 0 0 1 5.5 14h3a1.5 1.5 0 0 1 1.5 1.5v3A1.5 1.5 0 0 1 8.5 20h-3A1.5 1.5 0 0 1 4 18.5v-3Zm10 0a1.5 1.5 0 0 1 1.5-1.5h3a1.5 1.5 0 0 1 1.5 1.5v3a1.5 1.5 0 0 1-1.5 1.5h-3a1.5 1.5 0 0 1-1.5-1.5v-3Z',
    certificate: 'M12 3.5 18.5 7v5c0 4-2.4 7.5-6.5 9-4.1-1.5-6.5-5-6.5-9V7L12 3.5Zm-2.5 8 1.7 1.7 3.8-3.8',
    stack: 'M4 7.5 12 4l8 3.5-8 3.5-8-3.5Zm0 4.5 8 3.5 8-3.5M4 16.5 12 20l8-3.5',
    rocket: 'M14.5 4.5c2.5-.3 4.7.2 5.5 1s1.3 3 .9 5.5l-5.1 5.1-4.2-4.2 2.9-2.9ZM11.6 7.4 8.3 5.8 5.1 8.9l3.2 1.1m4.4 4.4-1.1 3.2-3.2 3.2-1.1-4.4 2.9-2.9m-2.2 2.2-2.4-.1',
    plug: 'M9 3v5m6-5v5m-8 0h10v3a5 5 0 0 1-5 5v5m-4-10H5a2 2 0 1 0 0 4h2m10-4h2a2 2 0 1 1 0 4h-2',
    activity: 'M3 12h4l2.5-6 4.5 12 2.5-6H21',
    document: 'M6 3.5h8l4 4V20.5H6V3.5Zm8 0v4h4M9 12h6m-6 3.5h6',
    sliders: 'M4 6h16M4 12h16M4 18h16M8 4v4m8 4v4m-5 4v4',
    shield: 'M12 3.5 19 6v5.2c0 4.5-2.9 8.2-7 9.3-4.1-1.1-7-4.8-7-9.3V6l7-2.5Z',
    server: 'M5 5h14v5H5V5Zm0 9h14v5H5v-5Zm3-6.5h.01M8 16.5h.01',
    bolt: 'm13 2-8 12h6l-1 8 9-13h-6l0-7Z',
    workflow: 'M5 7a2 2 0 1 1 4 0 2 2 0 0 1-4 0Zm10 10a2 2 0 1 1 4 0 2 2 0 0 1-4 0ZM7 9v3a3 3 0 0 0 3 3h5m-5-8h5a3 3 0 0 1 3 3v5',
    plugin: 'M12 2.5 3.5 7.25v9.5L12 21.5l8.5-4.75v-9.5L12 2.5Zm0 2.2 4.75 2.65L12 10 7.25 7.35 12 4.7Zm-6.5 4.3 5.5 3.05v6.5l-5.5-3.08V9Zm13 0v6.47L13 18.55v-6.5L18.5 9Z',
    pulse: 'M3 12h4l2-6 4 12 2-6h6',
    settings: 'M12 8.75a3.25 3.25 0 1 0 0 6.5 3.25 3.25 0 0 0 0-6.5Zm7.4 3.25c0-.36-.03-.72-.08-1.06l2.02-1.5-2-3.46-2.4 1a8.05 8.05 0 0 0-1.84-1.06L14.8 3h-5.6l-.3 2.92c-.66.26-1.28.62-1.84 1.06l-2.4-1-2 3.46 2.02 1.5a7.4 7.4 0 0 0 0 2.12l-2.02 1.5 2 3.46 2.4-1c.56.44 1.18.8 1.84 1.06l.3 2.92h5.6l.3-2.92c.66-.26 1.28-.62 1.84-1.06l2.4 1 2-3.46-2.02-1.5c.05-.34.08-.7.08-1.06Z'
  }
  return paths[icon ?? ''] ?? paths.dashboard
}

async function logout() {
  closeUserMenu()
  await authStore.logout()
  await router.push({ name: 'login' })
}

async function switchTenant(target: TenantOption): Promise<void> {
  if (tenantStore.switching || target.current) return
  if (!window.confirm(t('tenantSwitcher.confirm', { tenant: target.name }))) return
  try {
    await tenantStore.switchTenant(target.tenantId)
    closeUserMenu()
    window.dispatchEvent(new CustomEvent('gcac:toast', {
      detail: { message: t('tenantSwitcher.success', { tenant: target.name }), tone: 'success' },
    }))
  } catch (cause) {
    if (cause instanceof ApiClientError && cause.errorCode === 'TENANT_CONTEXT_STALE') {
      try {
        await tenantStore.refreshTenantContext()
        await tenantStore.loadAccessibleTenants()
      } catch {
        // 中文说明：上下文刷新失败时保留原租户状态，向用户给出可操作的统一提示。
      }
      window.dispatchEvent(new CustomEvent('gcac:toast', {
        detail: { message: t('tenantSwitcher.errors.contextStale'), tone: 'warning' },
      }))
      return
    }
    const key = cause instanceof ApiClientError && cause.errorCode === 'TENANT_MEMBERSHIP_REQUIRED'
      ? 'tenantSwitcher.errors.membershipRequired'
      : cause instanceof ApiClientError && cause.errorCode === 'TENANT_MODE_CONFLICT'
        ? 'tenantSwitcher.errors.modeConflict'
        : 'tenantSwitcher.errors.switchFailed'
    window.dispatchEvent(new CustomEvent('gcac:toast', {
      detail: { message: t(key), tone: 'danger' },
    }))
  }
}

function toggleUserMenu() {
  globalSearchOpen.value = false
  taskDrawerOpen.value = false
  userMenuOpen.value = !userMenuOpen.value
  if (!userMenuOpen.value) languageMenuOpen.value = false
}

function toggleTaskDrawer() {
  globalSearchOpen.value = false
  closeUserMenu()
  taskDrawerOpen.value = !taskDrawerOpen.value
}

function openGlobalSearch() {
  closeUserMenu()
  taskDrawerOpen.value = false
  globalSearchOpen.value = true
}

function closeUserMenu() {
  userMenuOpen.value = false
  languageMenuOpen.value = false
}

function refreshTenantBoundRoute(): void {
  tenantViewVersion.value += 1
}

let submenuIndicatorLeft = 0
let submenuIndicatorReady = false
let submenuResizeObserver: ResizeObserver | undefined

function syncSubmenuIndicator(): void {
  const nav = submenuNav.value
  const indicator = submenuIndicator.value
  if (!nav || !indicator) return
  const activeItem = nav.querySelector<HTMLElement>('.gc-workbench__submenu-item--active')
  if (!activeItem) {
    indicator.style.opacity = '0'
    return
  }
  const left = activeItem.offsetLeft
  const width = activeItem.offsetWidth
  indicator.dataset.direction = submenuIndicatorReady && left !== submenuIndicatorLeft
    ? (left > submenuIndicatorLeft ? 'forward' : 'backward')
    : ''
  if (!submenuIndicatorReady) {
    indicator.classList.add('gc-workbench__submenu-indicator--no-anim')
    void indicator.offsetWidth
  }
  indicator.style.opacity = '1'
  indicator.style.transform = `translateX(${left}px)`
  indicator.style.width = `${width}px`
  if (!submenuIndicatorReady) {
    requestAnimationFrame(() => indicator.classList.remove('gc-workbench__submenu-indicator--no-anim'))
  }
  submenuIndicatorLeft = left
  submenuIndicatorReady = true
}

function handleDocumentPointerDown(event: PointerEvent) {
  if (!event.target) return
  const target = event.target as Node
  if (userMenuRoot.value?.contains(target)) {
    taskDrawerOpen.value = false
    return
  }
  closeUserMenu()
  if (taskEntryRoot.value?.contains(target)) return
  taskDrawerOpen.value = false
}

function resetPasswordForm() {
  passwordForm.currentPassword = ''
  passwordForm.newPassword = ''
  passwordForm.confirmPassword = ''
  passwordError.value = ''
  passwordSuccess.value = ''
  passwordSubmitting.value = false
}

function openPasswordDialog() {
  closeUserMenu()
  resetPasswordForm()
  passwordDialogOpen.value = true
}

function toggleThemePreference() {
  languageMenuOpen.value = false
  void appStore.setTheme(appStore.theme === 'dark' ? 'light' : 'dark')
}

function selectLocalePreference(locale: SupportedLocale) {
  void appStore.setLocale(locale)
  languageMenuOpen.value = false
}

async function submitPasswordChange() {
  passwordError.value = ''
  passwordSuccess.value = ''
  if (passwordForm.newPassword.length < 8) {
    passwordError.value = t('password.tooShort')
    return
  }
  if (passwordForm.newPassword !== passwordForm.confirmPassword) {
    passwordError.value = t('password.mismatch')
    return
  }

  passwordSubmitting.value = true
  try {
    await changeCurrentUserPassword({
      currentPassword: passwordForm.currentPassword,
      newPassword: passwordForm.newPassword
    })
    passwordSuccess.value = t('password.success')
    passwordDialogOpen.value = false
    resetPasswordForm()
  } catch (cause) {
    passwordError.value = cause instanceof Error ? cause.message : t('password.failed')
  } finally {
    passwordSubmitting.value = false
  }
}

watch(passwordDialogOpen, (opened) => {
  if (!opened) resetPasswordForm()
})

watch(
  [() => appStore.viewMode, () => route.path, userModeMenuItems],
  ([mode, path]) => {
    if (mode !== 'user' || isUserModePath(String(path))) return
    void router.replace(firstUserModePath())
  },
  { immediate: true },
)

watch(showTaskEntry, (visible) => {
  if (!visible) activeTaskCount.value = 0
}, { immediate: true })

watch(
  () => route.fullPath,
  () => {
    void nextTick(syncSubmenuIndicator)
  },
)

watch(activeChildren, (children) => {
  if (!children.length) {
    submenuIndicatorReady = false
    submenuIndicatorLeft = 0
  }
})

onMounted(() => {
  void loadLicensingStatus()
  void systemCapabilities.load().catch(() => undefined)
  if (typeof window.matchMedia === 'function') {
    mobileViewportQuery = window.matchMedia('(max-width: 60rem)')
    mobileViewportQuery.addEventListener('change', updateMobileViewport)
  }
  updateMobileViewport()
  overlayStateObserver = new MutationObserver(syncModalNavigation)
  overlayStateObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] })
  overlayStateObserver.observe(document.body, { childList: true })
  syncModalNavigation()
  window.addEventListener('keydown', handleShellKeydown)
  document.addEventListener('pointerdown', handleDocumentPointerDown)
  window.addEventListener('gcac:toast', handleToastEvent as EventListener)
  window.addEventListener(TENANT_CONTEXT_CHANGED_EVENT, refreshTenantBoundRoute)
  disposeOpenDeploymentExecution = subscribeOpenDeploymentExecution(openGlobalExecutionModal)
  disposeTaskActivity = subscribeTaskActivity((state) => {
    taskEntryConnected.value = state.connected
    activeTaskCount.value = state.activeCount
  })
  disposeTaskRealtime = subscribeTaskRealtime(handleTaskRealtime)
  syncSubmenuIndicator()
  if (typeof ResizeObserver === 'function' && submenuNav.value) {
    submenuResizeObserver = new ResizeObserver(() => syncSubmenuIndicator())
    submenuResizeObserver.observe(submenuNav.value)
  }
})

onBeforeUnmount(() => {
  window.removeEventListener('keydown', handleShellKeydown)
  mobileViewportQuery?.removeEventListener('change', updateMobileViewport)
  mobileViewportQuery = undefined
  overlayStateObserver?.disconnect()
  overlayStateObserver = undefined
  submenuResizeObserver?.disconnect()
  submenuResizeObserver = undefined
  document.removeEventListener('pointerdown', handleDocumentPointerDown)
  window.removeEventListener('gcac:toast', handleToastEvent as EventListener)
  window.removeEventListener(TENANT_CONTEXT_CHANGED_EVENT, refreshTenantBoundRoute)
  disposeOpenDeploymentExecution?.()
  disposeTaskActivity?.()
  disposeTaskRealtime?.()
  disposeTaskActivity = undefined
  disposeTaskRealtime = undefined
  disposeOpenDeploymentExecution = undefined
  executionTaskSuccessToastIds.clear()
  toastTimers.forEach((timer) => window.clearTimeout(timer))
  toastTimers.clear()
})

function handleToastEvent(event: Event): void {
  const detail = (event as CustomEvent<ToastEventDetail | undefined>).detail
  const message = typeof detail?.message === 'string' ? detail.message.trim() : ''
  if (!message) return
  const id = toastSequence + 1
  toastSequence = id
  toastNotices.value = [
    ...toastNotices.value.filter((item) => item.message !== message),
    { id, message, tone: normalizeToastTone(detail?.tone) },
  ].slice(-4)
  const durationMs = typeof detail?.durationMs === 'number' && Number.isFinite(detail.durationMs)
    ? Math.max(1_500, detail.durationMs)
    : 4_000
  const timer = window.setTimeout(() => removeToastNotice(id), durationMs)
  toastTimers.set(id, timer)
}

function handleTaskRealtime(message: TaskRealtimeMessage): void {
  if (message.type !== 'task.changed') return
  const task = message.task
  if (task.status !== 'SUCCEEDED' || !isDeploymentRunTask(task)) return
  if (executionTaskSuccessToastIds.has(task.id)) return
  executionTaskSuccessToastIds.add(task.id)
  window.dispatchEvent(new CustomEvent('gcac:toast', {
    detail: {
      message: t('deploymentPlans.feedback.executionTaskSucceeded'),
      tone: 'success',
    },
  }))
}

function normalizeToastTone(tone: ToastEventDetail['tone']): ToastTone {
  return tone === 'success' || tone === 'warning' || tone === 'danger' || tone === 'info' ? tone : 'info'
}

function openGlobalExecutionModal(detail: DeploymentExecutionOpenDetail): void {
  globalExecutionRow.value = {
    id: detail.runId,
    name: detail.planName || t('deploymentPlans.execution.fallbackName', { runId: detail.runId }),
    status: detail.status || 'DISPATCHED',
    risk: detail.mode === 'dry-run' ? 'MEDIUM' : 'HIGH',
    raw: {
      id: detail.runId,
      runId: detail.runId,
      deploymentPlanId: detail.deploymentPlanId,
      status: detail.status || 'DISPATCHED',
      type: detail.mode === 'dry-run' ? 'dry_run' : detail.mode,
      planName: detail.planName,
      taskId: detail.taskId,
      startedAt: detail.startedAt,
      finishedAt: detail.finishedAt,
      summary: detail.summary,
    },
  }
  globalExecutionModalOpen.value = true
}

function closeGlobalExecutionModal(): void {
  globalExecutionModalOpen.value = false
  globalExecutionRow.value = null
}

function removeToastNotice(id: number): void {
  const timer = toastTimers.get(id)
  if (timer !== undefined) window.clearTimeout(timer)
  toastTimers.delete(id)
  toastNotices.value = toastNotices.value.filter((item) => item.id !== id)
}

</script>

<template>
  <div
    class="gc-shell gc-workbench"
    :class="{
      'gc-workbench--nav-open': mobileNavOpen,
      'gc-workbench--nav-collapsed': sidebarCollapsed && !isMobileViewport,
    }"
  >
    <aside
      id="gc-workbench-navigation"
      class="gc-workbench__sidebar"
      :inert="isMobileViewport && !mobileNavOpen"
      :aria-hidden="isMobileViewport && !mobileNavOpen"
    >
      <div class="gc-workbench__sidebar-header">
        <RouterLink class="gc-workbench__brand" :to="brandTarget" :aria-label="t('shell.backDashboard')" @click="closeMobileNav(false)">
          <span class="gc-workbench__brand-mark" aria-hidden="true">
            <img :src="productBrand.markAssetUrl" alt="">
          </span>
          <span class="gc-workbench__brand-text">{{ t('app.brand') }}</span>
        </RouterLink>
        <button
          ref="mobileNavCloseButton"
          class="gc-workbench__icon-button gc-workbench__sidebar-close"
          type="button"
          :aria-label="t('shell.currentGroupNavigation')"
          @click="closeMobileNav()"
        >
          <span aria-hidden="true">×</span>
        </button>
      </div>

      <nav class="gc-workbench__nav" :aria-label="t('nav.dashboard')">
        <RouterLink
          v-for="item in navItems"
          :key="item.path"
          class="gc-workbench__nav-item"
          :class="{ 'gc-workbench__nav-item--active': isMenuItemActive(item) }"
          :to="item.path"
          :aria-label="sidebarCollapsed ? menuTitle(item) : undefined"
          :title="sidebarCollapsed ? menuTitle(item) : undefined"
          @click="closeMobileNav(false)"
        >
          <svg class="gc-workbench__nav-icon" viewBox="0 0 24 24" aria-hidden="true">
            <path :d="iconPath(item.icon)" />
          </svg>
          <span class="gc-workbench__nav-label">{{ menuTitle(item) }}</span>
          <span v-if="isMenuItemActive(item) && !sidebarCollapsed" class="gc-workbench__nav-active-mark" aria-hidden="true" />
        </RouterLink>
      </nav>

      <div class="gc-workbench__sidebar-footer">
        <RouterLink
          v-if="settingsMenuItem"
          class="gc-workbench__nav-item gc-workbench__settings-item"
          :class="{ 'gc-workbench__nav-item--active': isMenuItemActive(settingsMenuItem) }"
          :to="settingsMenuItem.path"
          :aria-label="sidebarCollapsed ? menuTitle(settingsMenuItem) : undefined"
          :title="sidebarCollapsed ? menuTitle(settingsMenuItem) : undefined"
          @click="closeMobileNav(false)"
        >
          <svg class="gc-workbench__nav-icon" viewBox="0 0 24 24" aria-hidden="true">
            <path :d="iconPath(settingsMenuItem.icon)" />
          </svg>
          <span class="gc-workbench__nav-label">{{ menuTitle(settingsMenuItem) }}</span>
          <span v-if="isMenuItemActive(settingsMenuItem) && !sidebarCollapsed" class="gc-workbench__nav-active-mark" aria-hidden="true" />
        </RouterLink>
        <div class="gc-workbench__sidebar-meta">
          <span class="gc-workbench__version">{{ t('app.versionLabel', { version: currentVersion }) }}</span>
          <button
            class="gc-workbench__icon-button gc-workbench__sidebar-toggle"
            type="button"
            :aria-label="sidebarCollapsed ? t('shell.sidebarExpand') : t('shell.sidebarCollapse')"
            :aria-expanded="!sidebarCollapsed"
            aria-controls="gc-workbench-navigation"
            @click="toggleSidebar"
          >
            <span aria-hidden="true">{{ sidebarCollapsed ? '›' : '‹' }}</span>
          </button>
        </div>
      </div>
    </aside>

    <button
      v-if="mobileNavOpen"
      class="gc-workbench__scrim"
      type="button"
      :aria-label="t('shell.currentGroupNavigation')"
      @click="closeMobileNav()"
    />

    <div class="gc-workbench__main">
      <header class="gc-workbench__topbar">
        <button
          ref="mobileNavToggleButton"
          class="gc-workbench__icon-button gc-workbench__mobile-toggle"
          type="button"
          :aria-label="t('shell.currentGroupNavigation')"
          :aria-expanded="mobileNavOpen"
          aria-controls="gc-workbench-navigation"
          @click="toggleMobileNav"
        >
          <span aria-hidden="true">☰</span>
        </button>

        <div class="gc-workbench__context">
          <div class="gc-workbench__context-heading">
            <h1 class="gc-workbench__context-title">{{ currentPageTitle || (activeTopItem ? menuTitle(activeTopItem) : t('nav.dashboard')) }}</h1>
          </div>
        </div>

        <nav
          v-if="activeChildren.length"
          ref="submenuNav"
          class="gc-workbench__submenu"
          :aria-label="t('shell.currentGroupNavigation')"
        >
          <span ref="submenuIndicator" class="gc-workbench__submenu-indicator" aria-hidden="true" />
          <RouterLink
            v-for="child in activeChildren"
            :key="child.path"
            class="gc-workbench__submenu-item"
            :class="{ 'gc-workbench__submenu-item--active': isMenuItemActive(child) }"
            :to="child.path"
            @click="closeMobileNav(false)"
          >
            {{ submenuTitle(child) }}
          </RouterLink>
        </nav>

        <div class="gc-workbench__account-actions">
          <button
            class="gc-shell__search-button"
            type="button"
            :aria-label="t('globalSearch.aria.open')"
            :aria-expanded="globalSearchOpen"
            @click="openGlobalSearch"
          >
            <svg viewBox="0 0 24 24" aria-hidden="true">
              <circle cx="11" cy="11" r="6.5" />
              <path d="m16 16 4.5 4.5" />
            </svg>
          </button>

          <div v-if="showTaskEntry" ref="taskEntryRoot" class="gc-shell__task-entry">
            <button
              class="gc-shell__task-button"
              :class="{ 'gc-shell__task-button--active': activeTaskCount > 0, 'gc-shell__task-button--connected': taskEntryConnected }"
              type="button"
              :aria-label="t('tasks.aria.openDrawer')"
              :aria-expanded="taskDrawerOpen"
              @click="toggleTaskDrawer"
            >
              <svg viewBox="0 0 24 24" aria-hidden="true">
                <path d="M7 4.5h10A2.5 2.5 0 0 1 19.5 7v10a2.5 2.5 0 0 1-2.5 2.5H7A2.5 2.5 0 0 1 4.5 17V7A2.5 2.5 0 0 1 7 4.5Z" />
                <path d="m8 12 2.2 2.2L16 8.5" />
              </svg>
              <span v-if="activeTaskCount > 0" class="gc-shell__task-badge">{{ activeTaskCount > 99 ? '99+' : activeTaskCount }}</span>
            </button>
            <TaskDrawer :open="taskDrawerOpen" @close="taskDrawerOpen = false" />
          </div>

          <div ref="userMenuRoot" class="gc-shell__user" :aria-label="t('userMenu.currentUser')">
            <button
              class="gc-shell__user-button"
              type="button"
              aria-haspopup="menu"
              :aria-expanded="userMenuOpen"
              @click="toggleUserMenu"
            >
              <span class="gc-shell__user-avatar" aria-hidden="true">{{ currentUserInitial }}</span>
              <span class="gc-shell__user-meta">
                <span class="gc-shell__user-name">{{ currentUserName }}</span>
              </span>
              <span class="gc-shell__user-chevron" aria-hidden="true">⌄</span>
            </button>

            <div v-if="userMenuOpen" class="gc-shell__user-menu" role="menu">
              <div class="gc-shell__user-menu-header">
                <span class="gc-shell__user-avatar gc-shell__user-avatar--menu" aria-hidden="true">{{ currentUserInitial }}</span>
                <span>
                  <strong>{{ currentUserName }}</strong>
                  <small v-if="tenantStore.mode === 'hierarchical'">{{ currentTenantName }}</small>
                </span>
              </div>

              <div class="gc-shell__user-menu-list" role="none">
                <div v-if="tenantSwitcherVisible" class="gc-shell__tenant-switcher" role="group" :aria-label="t('tenantSwitcher.aria')">
                  <span class="gc-shell__tenant-switcher-label">{{ t('tenantSwitcher.title') }}</span>
                  <button
                    v-for="tenant in switchableTenants"
                    :key="tenant.tenantId"
                    class="gc-shell__tenant-switcher-option"
                    :class="{ 'gc-shell__tenant-switcher-option--current': tenant.current }"
                    type="button"
                    :disabled="tenantStore.switching || tenant.current"
                    @click="switchTenant(tenant)"
                  >
                    <span><strong>{{ tenant.name }}</strong><small>{{ tenant.code }}</small></span>
                    <span v-if="tenant.current" class="gc-shell__tenant-switcher-current">{{ t('tenantSwitcher.current') }}</span>
                    <span v-else-if="tenantStore.switching" class="gc-shell__tenant-switcher-current">{{ t('tenantSwitcher.switching') }}</span>
                  </button>
                </div>
                <button class="gc-shell__user-menu-action" type="button" role="menuitem" @click="openPasswordDialog">
                  <span class="gc-shell__user-menu-icon" aria-hidden="true">
                    <svg viewBox="0 0 24 24"><path d="M14 10a4 4 0 1 0-3.2 3.9L13 16h2v2h3v-3.2l-3.7-3.7" /><path d="M7.5 10.5h.01" /></svg>
                  </span>
                  <span>{{ t('userMenu.changePassword') }}</span>
                </button>

            <button
              class="gc-shell__user-menu-action"
              type="button"
              role="menuitem"
              :aria-label="t('preferences.themeToggle')"
              @click="toggleThemePreference"
            >
              <span class="gc-shell__user-menu-icon" aria-hidden="true">
                <svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="4" /><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4" /></svg>
              </span>
              <span>{{ t('preferences.theme') }}</span>
              <span class="gc-shell__user-menu-value">{{ currentThemeLabel }}</span>
            </button>

            <div class="gc-shell__user-menu-branch" role="none">
              <button
                class="gc-shell__user-menu-action"
                type="button"
                role="menuitem"
                aria-haspopup="menu"
                :aria-expanded="languageMenuOpen"
                :aria-label="t('preferences.languageSelect')"
                @click="languageMenuOpen = !languageMenuOpen"
              >
                <span class="gc-shell__user-menu-icon" aria-hidden="true">
                  <svg viewBox="0 0 24 24"><path d="M4 5h10M9 3v2M10 5c-.7 3.4-2.6 6.2-5 8" /><path d="M6 9c1.1 1.8 2.7 3.2 5 4" /><path d="m13 21 4-9 4 9M14.3 18h5.4" /></svg>
                </span>
                <span>{{ t('preferences.language') }}</span>
                <span class="gc-shell__user-menu-value">{{ currentLocaleLabel }}</span>
              </button>

              <div v-if="languageMenuOpen" class="gc-shell__locale-menu" role="menu" :aria-label="t('preferences.languageSelect')">
                <button
                  v-for="locale in supportedLocales"
                  :key="locale"
                  class="gc-shell__locale-menu-item"
                  :class="{ 'gc-shell__locale-menu-item--active': locale === appStore.locale }"
                  type="button"
                  role="menuitemradio"
                  :aria-checked="locale === appStore.locale"
                  @click="selectLocalePreference(locale)"
                >
                  <span>{{ localeLabels[locale] }}</span>
                  <span v-if="locale === appStore.locale" aria-hidden="true">✓</span>
                </button>
              </div>
            </div>

            <a
              class="gc-shell__user-menu-action"
              :href="docsPath"
              target="_blank"
              rel="noopener noreferrer"
              role="menuitem"
              @click="closeUserMenu"
            >
              <span class="gc-shell__user-menu-icon" aria-hidden="true">
                <svg viewBox="0 0 24 24"><path d="M6 3.5h8l4 4V20.5H6V3.5Z" /><path d="M14 3.5v4h4M9 12h6M9 15.5h6" /></svg>
              </span>
              <span>{{ t('userMenu.userGuide') }}</span>
            </a>

            <button class="gc-shell__user-menu-action gc-shell__user-menu-action--danger" type="button" role="menuitem" @click="logout">
              <span class="gc-shell__user-menu-icon" aria-hidden="true">
                <svg viewBox="0 0 24 24"><path d="M10 17 15 12l-5-5" /><path d="M15 12H3" /><path d="M21 5v14" /></svg>
              </span>
              <span>{{ t('userMenu.logout') }}</span>
            </button>

            <div class="gc-shell__user-menu-version">
              {{ t('app.versionLabel', { version: currentVersion }) }}
            </div>
              </div>
            </div>
          </div>
        </div>
      </header>

      <div v-if="showAuthorizationWarning" class="gc-shell__authorization-warning" role="alert">
        <span class="gc-shell__authorization-warning-icon" aria-hidden="true">!</span>
        <span class="gc-shell__authorization-warning-message">{{ t('shell.authorizationWarning') }}</span>
        <RouterLink class="gc-shell__authorization-warning-action" to="/settings/licensing">
          {{ t('shell.authorizationWarningAction') }}
        </RouterLink>
        <button
          class="gc-shell__authorization-warning-close"
          type="button"
          :aria-label="t('shell.authorizationWarningClose')"
          :title="t('shell.authorizationWarningClose')"
          @click="closeAuthorizationWarning"
        >
          <span aria-hidden="true">×</span>
        </button>
      </div>

    <main
      class="gc-shell__content gc-workbench__content"
      :class="{
        'gc-shell__content--locked': lockContentScroll,
        'gc-workbench__content--locked': lockContentScroll,
        'gc-workbench__content--dashboard': route.path === '/dashboard',
      }"
    >
      <RouterView :key="`${route.path}:${tenantViewVersion}`" />
    </main>
    </div>

    <GcModal v-model:open="passwordDialogOpen" size="sm" :title="t('password.title')" :description="t('password.description')">
      <form class="gc-password-form" @submit.prevent="submitPasswordChange">
        <label class="gc-form-field">
          <span>{{ t('password.current') }}</span>
          <input v-model="passwordForm.currentPassword" type="password" autocomplete="current-password" required>
        </label>
        <label class="gc-form-field">
          <span>{{ t('password.new') }}</span>
          <input v-model="passwordForm.newPassword" type="password" autocomplete="new-password" minlength="8" required>
        </label>
        <label class="gc-form-field">
          <span>{{ t('password.confirm') }}</span>
          <input v-model="passwordForm.confirmPassword" type="password" autocomplete="new-password" minlength="8" required>
        </label>
        <p v-if="passwordError" class="gc-form-error">{{ passwordError }}</p>
        <p v-else-if="passwordSuccess" class="gc-form-success">{{ passwordSuccess }}</p>
        <div class="gc-form-actions">
          <button class="gc-button" type="button" :disabled="passwordSubmitting" @click="passwordDialogOpen = false">
            {{ t('password.cancel') }}
          </button>
          <button class="gc-button gc-button--primary" type="submit" :disabled="passwordSubmitting">
            {{ passwordSubmitting ? t('password.submitting') : t('password.submit') }}
          </button>
        </div>
      </form>
    </GcModal>

    <GlobalSearchModal :open="globalSearchOpen" @close="globalSearchOpen = false" />

    <GcExecutionDetailModal
      :open="globalExecutionModalOpen"
      :row="globalExecutionRow"
      :summary="globalExecutionDetail.dryRunSummary.value"
      :steps="globalExecutionDetail.steps.value"
      :lines="globalExecutionDetail.lines.value"
      :target-label="globalExecutionDetail.runTargetLabel?.value"
      :started-at="globalExecutionDetail.runStartedAt?.value"
      :finished-at="globalExecutionDetail.runFinishedAt?.value"
      :loading="globalExecutionDetail.loading.value"
      :error="globalExecutionDetail.error.value"
      @update:open="(value) => value ? (globalExecutionModalOpen = true) : closeGlobalExecutionModal()"
    />

    <Teleport to="body">
      <TransitionGroup name="gc-shell-toast" tag="div" class="gc-shell__toasts">
        <div
          v-for="notice in toastNotices"
          :key="notice.id"
          class="gc-shell__toast"
          :class="`gc-shell__toast--${notice.tone}`"
          role="status"
        >
          <span class="gc-shell__toast-dot" aria-hidden="true" />
          <span class="gc-shell__toast-message">{{ notice.message }}</span>
          <button class="gc-shell__toast-close" type="button" :aria-label="t('designSystem.toast.close')" @click="removeToastNotice(notice.id)">
            {{ t('designSystem.toast.close') }}
          </button>
        </div>
      </TransitionGroup>
    </Teleport>

  </div>
</template>

<style scoped>
.gc-shell__tenant-switcher {
  display: grid;
  gap: var(--gc-space-2);
  padding: var(--gc-space-3);
  border-bottom: var(--gc-border-width-thin) solid var(--gc-color-border-soft);
}

.gc-shell__tenant-switcher-label,
.gc-shell__tenant-switcher-option small {
  color: var(--gc-color-text-muted);
  font-size: var(--gc-font-size-sm);
}

.gc-shell__tenant-switcher-option {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--gc-space-3);
  width: 100%;
  padding: var(--gc-space-3);
  color: var(--gc-color-text);
  text-align: left;
  border: var(--gc-border-width-thin) solid var(--gc-color-border);
  border-radius: var(--gc-radius-sm);
  background: var(--gc-color-surface);
}

.gc-shell__tenant-switcher-option:not(:disabled):hover {
  background: var(--gc-color-surface-subtle);
}

.gc-shell__tenant-switcher-option:disabled {
  cursor: default;
  opacity: var(--gc-opacity-disabled);
}

.gc-shell__tenant-switcher-option > span:first-child {
  display: grid;
  gap: var(--gc-space-1);
  min-width: 0;
}

.gc-shell__tenant-switcher-current {
  color: var(--gc-color-primary);
  font-size: var(--gc-font-size-sm);
}

.gc-workbench__content--locked {
  height: calc(100vh - var(--gc-control-height-md) - var(--gc-space-4));
  overflow: hidden;
}

.gc-workbench__content--dashboard {
  padding: 0;
}

.gc-shell__authorization-warning {
  display: flex;
  align-items: center;
  gap: var(--gc-space-3);
  width: 100%;
  min-height: var(--gc-control-height-md);
  padding: var(--gc-space-3) var(--gc-space-8);
  color: var(--gc-color-text-inverse);
  background: var(--gc-color-danger);
  box-shadow: var(--gc-shadow-sm);
}

.gc-shell__authorization-warning-icon {
  display: inline-grid;
  flex: 0 0 auto;
  place-items: center;
  width: var(--gc-space-6);
  height: var(--gc-space-6);
  border: var(--gc-border-width-default) solid currentColor;
  border-radius: var(--gc-radius-full);
  font-weight: var(--gc-font-weight-semibold);
  line-height: 1;
}

.gc-shell__authorization-warning-message {
  flex: 1 1 auto;
  min-width: 0;
  font-size: var(--gc-font-size-body);
  font-weight: var(--gc-font-weight-semibold);
}

.gc-shell__authorization-warning-action {
  display: inline-flex;
  flex: 0 0 auto;
  align-items: center;
  min-height: var(--gc-control-height-sm);
  padding: 0 var(--gc-space-3);
  border: var(--gc-border-width-default) solid currentColor;
  border-radius: var(--gc-radius-control);
  color: inherit;
  font-size: var(--gc-font-size-sm);
  font-weight: var(--gc-font-weight-semibold);
  text-decoration: none;
  white-space: nowrap;
}

.gc-shell__authorization-warning-action:hover,
.gc-shell__authorization-warning-action:focus-visible {
  background: var(--gc-color-danger-border);
}

.gc-shell__authorization-warning-close {
  display: inline-grid;
  flex: 0 0 auto;
  place-items: center;
  width: var(--gc-size-icon-button);
  height: var(--gc-size-icon-button);
  border: var(--gc-border-width-default) solid transparent;
  border-radius: var(--gc-radius-control);
  color: inherit;
  background: transparent;
  cursor: pointer;
  font-size: var(--gc-font-size-heading-xs);
}

.gc-shell__authorization-warning-close:hover,
.gc-shell__authorization-warning-close:focus-visible {
  border-color: currentColor;
  background: var(--gc-color-danger-border);
}

@media (max-width: 60rem) {
  .gc-shell__authorization-warning {
    flex-wrap: wrap;
    padding-inline: var(--gc-space-4);
  }

  .gc-shell__authorization-warning-message {
    flex-basis: calc(100% - var(--gc-space-9));
  }

  .gc-shell__authorization-warning-action {
    margin-left: calc(var(--gc-space-6) + var(--gc-space-3));
  }
}

@media (max-width: 60rem) {
  .gc-workbench__sidebar:not([aria-hidden="true"]) {
    transform: translateX(0);
  }
}
</style>
