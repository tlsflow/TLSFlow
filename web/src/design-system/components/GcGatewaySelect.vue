<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import GcStatusTag from './GcStatusTag.vue'
import type { StatusTone } from '@/design-system/status/status-map'

export type GatewaySelectOption = {
  id: string
  label: string
  meta?: string
}

const props = withDefaults(defineProps<{
  modelValue: string
  options: readonly GatewaySelectOption[]
  label: string
  hint?: string
  directLabel: string
  directTag: string
  relayTag: string
  disabled?: boolean
}>(), {
  hint: '',
  disabled: false,
})

const emit = defineEmits<{
  'update:modelValue': [value: string]
}>()

const open = ref(false)
const rootRef = ref<HTMLElement | null>(null)
const triggerRef = ref<HTMLButtonElement | null>(null)
const menuRef = ref<HTMLElement | null>(null)
const menuStyle = ref<Record<string, string>>({})

const selectedOption = computed(() =>
  props.options.find((item) => item.id === props.modelValue) ?? null,
)
const isRelay = computed(() => Boolean(props.modelValue))
const modeLabel = computed(() => (isRelay.value ? props.relayTag : props.directTag))
const modeTone = computed<StatusTone>(() => (isRelay.value ? 'info' : 'muted'))
const triggerTitle = computed(() => selectedOption.value?.label ?? props.directLabel)
const triggerMeta = computed(() => selectedOption.value?.meta ?? '')

function updateMenuPosition(): void {
  const trigger = triggerRef.value
  if (!trigger) return
  const rect = trigger.getBoundingClientRect()
  const viewportHeight = window.innerHeight
  const spaceBelow = viewportHeight - rect.bottom
  const openUpward = spaceBelow < 220 && rect.top > spaceBelow
  menuStyle.value = {
    left: `${rect.left}px`,
    width: `${rect.width}px`,
    ...(openUpward
      ? { bottom: `${viewportHeight - rect.top + 6}px`, top: 'auto' }
      : { top: `${rect.bottom + 6}px`, bottom: 'auto' }),
  }
}

function toggleMenu(): void {
  if (props.disabled) return
  open.value = !open.value
}

function closeMenu(): void {
  open.value = false
}

function selectValue(value: string): void {
  emit('update:modelValue', value)
  closeMenu()
  triggerRef.value?.focus()
}

function onDocumentPointerDown(event: PointerEvent): void {
  const target = event.target as Node | null
  if (!target) return
  if (rootRef.value?.contains(target) || menuRef.value?.contains(target)) return
  closeMenu()
}

function onDocumentKeydown(event: KeyboardEvent): void {
  if (!open.value) return
  if (event.key === 'Escape') {
    event.stopPropagation()
    closeMenu()
    triggerRef.value?.focus()
  }
}

function onViewportChange(): void {
  if (open.value) updateMenuPosition()
}

watch(open, async (isOpen) => {
  if (!isOpen) return
  updateMenuPosition()
  await nextTick()
  updateMenuPosition()
  menuRef.value?.querySelector<HTMLButtonElement>('[aria-selected="true"]')?.focus()
})

onMounted(() => {
  document.addEventListener('pointerdown', onDocumentPointerDown)
  document.addEventListener('keydown', onDocumentKeydown)
  window.addEventListener('resize', onViewportChange)
  window.addEventListener('scroll', onViewportChange, true)
})

onBeforeUnmount(() => {
  document.removeEventListener('pointerdown', onDocumentPointerDown)
  document.removeEventListener('keydown', onDocumentKeydown)
  window.removeEventListener('resize', onViewportChange)
  window.removeEventListener('scroll', onViewportChange, true)
})
</script>

<template>
  <div ref="rootRef" class="gc-gateway-select" :class="{ 'gc-gateway-select--open': open, 'gc-gateway-select--relay': isRelay }">
    <div class="gc-gateway-select__header">
      <span class="gc-gateway-select__icon" aria-hidden="true">
        <svg viewBox="0 0 24 24" fill="none">
          <rect x="3" y="4" width="18" height="6" rx="2" stroke="currentColor" stroke-width="1.6" />
          <rect x="3" y="14" width="18" height="6" rx="2" stroke="currentColor" stroke-width="1.6" />
          <circle cx="7.5" cy="7" r="1" fill="currentColor" />
          <circle cx="7.5" cy="17" r="1" fill="currentColor" />
          <path d="M12 10v4" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" />
        </svg>
      </span>
      <div class="gc-gateway-select__copy">
        <span class="gc-gateway-select__label">{{ label }}</span>
        <p v-if="hint" class="gc-gateway-select__hint">{{ hint }}</p>
      </div>
      <GcStatusTag :status="isRelay ? 'relay' : 'direct'" :label="modeLabel" :tone="modeTone" />
    </div>

    <button
      ref="triggerRef"
      class="gc-gateway-select__trigger"
      type="button"
      role="combobox"
      :disabled="disabled"
      :aria-label="label"
      :aria-expanded="open"
      aria-haspopup="listbox"
      @click="toggleMenu"
    >
      <span class="gc-gateway-select__dot" :class="isRelay ? 'gc-gateway-select__dot--online' : 'gc-gateway-select__dot--direct'" aria-hidden="true" />
      <span class="gc-gateway-select__value">
        <strong>{{ triggerTitle }}</strong>
        <span v-if="triggerMeta" class="gc-gateway-select__meta">{{ triggerMeta }}</span>
      </span>
      <span class="gc-gateway-select__chevron" aria-hidden="true">
        <svg viewBox="0 0 16 16" fill="none">
          <path d="M4 6l4 4 4-4" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" />
        </svg>
      </span>
    </button>

    <Teleport to="body">
      <div
        v-if="open"
        ref="menuRef"
        class="gc-gateway-select__menu"
        role="listbox"
        :aria-label="label"
        :style="menuStyle"
      >
        <button
          class="gc-gateway-select__option"
          :class="{ 'gc-gateway-select__option--active': !modelValue }"
          type="button"
          role="option"
          :aria-selected="!modelValue"
          @click="selectValue('')"
        >
          <span class="gc-gateway-select__dot gc-gateway-select__dot--direct" aria-hidden="true" />
          <span class="gc-gateway-select__option-copy">
            <strong>{{ directLabel }}</strong>
          </span>
          <span v-if="!modelValue" class="gc-gateway-select__check" aria-hidden="true">
            <svg viewBox="0 0 16 16" fill="none">
              <path d="M3.5 8.2 6.6 11.2 12.5 4.8" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" />
            </svg>
          </span>
        </button>

        <button
          v-for="item in options"
          :key="item.id"
          class="gc-gateway-select__option"
          :class="{ 'gc-gateway-select__option--active': item.id === modelValue }"
          type="button"
          role="option"
          :aria-selected="item.id === modelValue"
          @click="selectValue(item.id)"
        >
          <span class="gc-gateway-select__dot gc-gateway-select__dot--online" aria-hidden="true" />
          <span class="gc-gateway-select__option-copy">
            <strong>{{ item.label }}</strong>
            <span v-if="item.meta" class="gc-gateway-select__meta">{{ item.meta }}</span>
          </span>
          <span v-if="item.id === modelValue" class="gc-gateway-select__check" aria-hidden="true">
            <svg viewBox="0 0 16 16" fill="none">
              <path d="M3.5 8.2 6.6 11.2 12.5 4.8" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" />
            </svg>
          </span>
        </button>
      </div>
    </Teleport>
  </div>
</template>

<style scoped>
.gc-gateway-select {
  display: grid;
  gap: var(--gc-space-3);
  padding: var(--gc-space-4);
  background: var(--gc-color-surface-soft);
  border: var(--gc-border-width-default) solid var(--gc-color-border);
  border-radius: var(--gc-radius-card);
  box-shadow: var(--gc-shadow-sm);
  transition: border-color 160ms ease, background 160ms ease, box-shadow 160ms ease;
}

.gc-gateway-select--relay {
  border-color: var(--gc-color-primary-border);
  background: var(--gc-color-primary-soft);
}

.gc-gateway-select__header {
  display: grid;
  grid-template-columns: auto minmax(0, 1fr) auto;
  align-items: center;
  gap: var(--gc-space-3);
}

.gc-gateway-select__icon {
  display: grid;
  place-items: center;
  inline-size: var(--gc-size-icon-button);
  block-size: var(--gc-size-icon-button);
  color: var(--gc-color-primary);
  background: var(--gc-color-primary-soft);
  border: var(--gc-border-width-default) solid var(--gc-color-primary-border);
  border-radius: var(--gc-radius-sm);
}

.gc-gateway-select--relay .gc-gateway-select__icon {
  background: var(--gc-color-surface);
}

.gc-gateway-select__icon svg {
  inline-size: var(--gc-size-icon-md);
  block-size: var(--gc-size-icon-md);
}

.gc-gateway-select__copy {
  display: grid;
  gap: var(--gc-space-tight);
  min-inline-size: 0;
}

.gc-gateway-select__label {
  color: var(--gc-color-text-strong);
  font-size: var(--gc-font-size-sm);
  font-weight: var(--gc-font-weight-semibold);
  line-height: var(--gc-line-height-tight);
}

.gc-gateway-select__hint {
  margin: 0;
  color: var(--gc-color-text-muted);
  font-size: var(--gc-font-size-xs);
  line-height: var(--gc-line-height-compact);
}

.gc-gateway-select__trigger {
  display: grid;
  grid-template-columns: auto minmax(0, 1fr) auto;
  align-items: center;
  gap: var(--gc-space-3);
  inline-size: 100%;
  min-block-size: var(--gc-control-height-md);
  padding: var(--gc-space-2) var(--gc-space-3);
  text-align: left;
  color: var(--gc-color-text-strong);
  font-family: var(--gc-font-family);
  font-size: var(--gc-font-size-sm);
  cursor: pointer;
  background: var(--gc-color-surface);
  border: var(--gc-border-width-default) solid var(--gc-color-border-strong);
  border-radius: var(--gc-radius-sm);
  box-shadow: var(--gc-shadow-sm);
  transition: border-color 160ms ease, background 160ms ease, box-shadow 160ms ease;
}

.gc-gateway-select__trigger:hover:not(:disabled) {
  border-color: var(--gc-color-primary-border-strong);
  background: var(--gc-color-surface-field-focus);
}

.gc-gateway-select__trigger:focus-visible,
.gc-gateway-select--open .gc-gateway-select__trigger {
  outline: none;
  border-color: var(--gc-color-primary);
  box-shadow: var(--gc-shadow-focus);
  background: var(--gc-color-surface-field-focus);
}

.gc-gateway-select__trigger:disabled {
  cursor: not-allowed;
  opacity: var(--gc-opacity-disabled);
  background: var(--gc-color-disabled-bg);
}

.gc-gateway-select__value {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: var(--gc-space-1) var(--gc-space-2);
  min-inline-size: 0;
}

.gc-gateway-select__value strong {
  color: var(--gc-color-text-strong);
  font-weight: var(--gc-font-weight-semibold);
  overflow-wrap: anywhere;
}

.gc-gateway-select__meta {
  color: var(--gc-color-text-muted);
  font-family: var(--gc-font-family-mono);
  font-size: var(--gc-font-size-xs);
  overflow-wrap: anywhere;
}

.gc-gateway-select__dot {
  inline-size: var(--gc-space-2);
  block-size: var(--gc-space-2);
  border-radius: var(--gc-radius-full);
}

.gc-gateway-select__dot--direct {
  background: var(--gc-color-muted);
}

.gc-gateway-select__dot--online {
  background: var(--gc-color-success);
}

.gc-gateway-select__chevron {
  display: grid;
  place-items: center;
  color: var(--gc-color-text-muted);
  transition: transform 160ms ease, color 160ms ease;
}

.gc-gateway-select__trigger:hover .gc-gateway-select__chevron,
.gc-gateway-select--open .gc-gateway-select__chevron {
  color: var(--gc-color-primary);
}

.gc-gateway-select--open .gc-gateway-select__chevron {
  transform: rotate(180deg);
}

.gc-gateway-select__chevron svg {
  inline-size: var(--gc-size-icon-sm);
  block-size: var(--gc-size-icon-sm);
}
</style>

<style>
.gc-gateway-select__menu {
  position: fixed;
  z-index: var(--gc-z-toast);
  display: grid;
  gap: var(--gc-space-1);
  max-block-size: var(--gc-size-menu-max);
  padding: var(--gc-space-compact);
  overflow-y: auto;
  background: var(--gc-color-surface-overlay);
  border: var(--gc-border-width-default) solid var(--gc-color-border);
  border-radius: var(--gc-radius-card);
  box-shadow: var(--gc-shadow-lg);
  box-sizing: border-box;
}

.gc-gateway-select__option {
  display: grid;
  grid-template-columns: auto minmax(0, 1fr) auto;
  align-items: center;
  gap: var(--gc-space-3);
  inline-size: 100%;
  padding: var(--gc-space-2) var(--gc-space-3);
  text-align: left;
  color: var(--gc-color-text);
  font-family: var(--gc-font-family);
  font-size: var(--gc-font-size-sm);
  cursor: pointer;
  background: transparent;
  border: var(--gc-border-width-default) solid transparent;
  border-radius: var(--gc-radius-sm);
  transition: background 140ms ease, border-color 140ms ease, color 140ms ease;
}

.gc-gateway-select__option:hover,
.gc-gateway-select__option:focus-visible {
  outline: none;
  background: var(--gc-color-surface-hover);
  color: var(--gc-color-text-strong);
}

.gc-gateway-select__option--active {
  background: var(--gc-color-surface-selected);
  border-color: var(--gc-color-primary-border);
  color: var(--gc-color-primary-strong);
}

.gc-gateway-select__option-copy {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: var(--gc-space-1) var(--gc-space-2);
  min-inline-size: 0;
}

.gc-gateway-select__option-copy strong {
  color: inherit;
  font-weight: var(--gc-font-weight-semibold);
  overflow-wrap: anywhere;
}

.gc-gateway-select__check {
  display: grid;
  place-items: center;
  color: var(--gc-color-primary);
}

.gc-gateway-select__check svg {
  inline-size: var(--gc-size-icon-sm);
  block-size: var(--gc-size-icon-sm);
}
</style>
