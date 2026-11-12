<script setup lang="ts">
import { computed } from 'vue'
import type { AssetConnectionGatewayOption } from '@/utils/asset-connection'

const props = withDefaults(defineProps<{
  modelValue: string
  gateways: readonly AssetConnectionGatewayOption[]
  label: string
  directLabel: string
  loadingLabel: string
  unavailableLabel: string
  disabled?: boolean
  loading?: boolean
  readonly?: boolean
  readonlyValue?: string
  hint?: string
}>(), {
  disabled: false,
  loading: false,
  readonly: false,
  readonlyValue: '',
  hint: '',
})

const emit = defineEmits<{
  'update:modelValue': [value: string]
  change: [value: string]
}>()

const options = computed<readonly AssetConnectionGatewayOption[]>(() => {
  if (!props.modelValue || props.gateways.some((gateway) => gateway.id === props.modelValue)) return props.gateways
  return [{
    id: props.modelValue,
    label: `${props.modelValue} · ${props.unavailableLabel}`,
    status: 'unknown',
    online: false,
  }, ...props.gateways]
})

const displayedValue = computed(() => {
  if (props.readonlyValue) return props.readonlyValue
  if (!props.modelValue) return props.directLabel
  return options.value.find((gateway) => gateway.id === props.modelValue)?.label ?? props.modelValue
})

const displayedHint = computed(() => props.loading ? props.loadingLabel : props.hint)

function selectConnection(event: Event): void {
  const value = (event.target as HTMLSelectElement).value
  emit('update:modelValue', value)
  emit('change', value)
}
</script>

<template>
  <label class="gc-asset-connection-selector" :aria-busy="loading || undefined">
    <span class="gc-asset-connection-selector__label">{{ label }}</span>
    <select
      v-if="!readonly"
      class="gc-asset-connection-selector__control"
      :value="modelValue"
      :disabled="disabled || loading"
      :aria-label="label"
      @change="selectConnection"
    >
      <option value="">{{ directLabel }}</option>
      <option v-for="gateway in options" :key="gateway.id" :value="gateway.id">
        {{ gateway.label }}
      </option>
    </select>
    <span v-else class="gc-asset-connection-selector__readonly">{{ displayedValue }}</span>
    <small v-if="displayedHint" class="gc-asset-connection-selector__hint">{{ displayedHint }}</small>
  </label>
</template>

<style scoped>
.gc-asset-connection-selector {
  display: grid;
  grid-template-columns: auto minmax(calc(var(--gc-space-10) * 4), 1fr);
  align-items: center;
  gap: var(--gc-space-1) var(--gc-space-2);
  min-width: 0;
  color: var(--gc-color-text-muted);
  font-size: var(--gc-font-size-xs);
  font-weight: 700;
}

.gc-asset-connection-selector__label {
  white-space: nowrap;
}

.gc-asset-connection-selector__control,
.gc-asset-connection-selector__readonly {
  box-sizing: border-box;
  min-width: 0;
  min-height: var(--gc-control-height-xs);
  border: var(--gc-border-width-default) solid var(--gc-color-border-muted);
  border-radius: var(--gc-radius-control);
  padding: var(--gc-space-1) var(--gc-space-2);
  background: var(--gc-color-surface-solid);
  color: var(--gc-color-text);
  font: inherit;
}

.gc-asset-connection-selector__control {
  width: 100%;
}

.gc-asset-connection-selector__readonly {
  display: inline-flex;
  align-items: center;
  overflow-wrap: anywhere;
}

.gc-asset-connection-selector__hint {
  grid-column: 1 / -1;
  color: var(--gc-color-text-soft);
  font-size: var(--gc-font-size-caption);
  font-weight: 600;
  line-height: var(--gc-line-height-compact);
}

@media (max-width: 720px) {
  .gc-asset-connection-selector {
    grid-template-columns: minmax(0, 1fr);
  }

  .gc-asset-connection-selector__hint {
    grid-column: auto;
  }
}
</style>
