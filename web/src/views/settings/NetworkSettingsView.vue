<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { getSystemNetworkSettings, runSystemNetworkDiagnostic, updateSystemNetworkSettings, type NetworkDiagnosticResult, type NetworkDiagnosticType } from '@/api/modules/system.api'
import { usePermissionStore } from '@/stores/permission.store'
import GcTabs from '@/design-system/components/GcTabs.vue'
import type { GcTabOption } from '@/design-system/components/GcTabs.vue'

const { t } = useI18n(); const permissionStore = usePermissionStore()
const canWrite = computed(() => permissionStore.hasPermission('settings.system.write'))
const hostsText = ref(''); const dnsText = ref(''); const version = ref(1); const loading = ref(false); const saving = ref(false); const errorMessage = ref(''); const successMessage = ref('')
const diagnosticTarget = ref(''); const diagnosticPort = ref<number | undefined>(undefined); const diagnosticProtocol = ref<'http' | 'https'>('https'); const diagnosticType = ref<NetworkDiagnosticType>('nslookup'); const diagnosticLoading = ref(false); const diagnosticResult = ref<NetworkDiagnosticResult | null>(null)
const diagnosticTabs = computed<GcTabOption[]>(() => [{ value: 'nslookup', label: t('settings.network.diagnostics.nslookup') }, { value: 'ping', label: t('settings.network.diagnostics.ping') }, { value: 'telnet', label: t('settings.network.diagnostics.telnet') }, { value: 'curl', label: t('settings.network.diagnostics.curl') }])
async function load(): Promise<void> { loading.value = true; errorMessage.value = ''; try { const result = await getSystemNetworkSettings(); if (!result.data) throw new Error(t('settings.network.errors.loadFailed')); version.value = result.data.version; hostsText.value = result.data.hosts.map((entry) => `${entry.address} ${entry.hostname}`).join('\n'); dnsText.value = result.data.dnsServers.join('\n') } catch (error) { errorMessage.value = error instanceof Error ? error.message : t('settings.network.errors.loadFailed') } finally { loading.value = false } }
function parseHosts(): { hostname: string; address: string }[] { return hostsText.value.split(/\r?\n/).map((line, index) => ({ line: line.trim(), index })).filter(({ line }) => line && !line.startsWith('#')).map(({ line, index }) => { const parts = line.split(/\s+/); if (parts.length !== 2) throw new Error(t('settings.network.errors.invalidLine', { line: index + 1 })); return { address: parts[0], hostname: parts[1] } }) }
async function save(): Promise<void> { if (!canWrite.value || saving.value) return; saving.value = true; errorMessage.value = ''; successMessage.value = ''; try { const result = await updateSystemNetworkSettings({ hosts: parseHosts(), dnsServers: dnsText.value.split(/\r?\n/).map((line) => line.trim()).filter(Boolean), version: version.value }); if (!result.data) throw new Error(t('settings.network.errors.saveFailed')); version.value = result.data.version; successMessage.value = t('settings.network.messages.saved') } catch (error) { errorMessage.value = error instanceof Error ? error.message : t('settings.network.errors.saveFailed') } finally { saving.value = false } }
onMounted(() => { void load() })
async function runDiagnostic(): Promise<void> { if (!diagnosticTarget.value.trim() || diagnosticLoading.value) return; diagnosticLoading.value = true; diagnosticResult.value = null; try { const result = await runSystemNetworkDiagnostic(diagnosticType.value, diagnosticTarget.value, diagnosticType.value === 'telnet' ? { port: diagnosticPort.value } : diagnosticType.value === 'curl' ? { protocol: diagnosticProtocol.value } : {}); diagnosticResult.value = result.data ?? null } catch (error) { diagnosticResult.value = { type: diagnosticType.value, target: diagnosticTarget.value, success: false, output: error instanceof Error ? error.message : t('settings.network.errors.saveFailed'), durationMs: 0 } } finally { diagnosticLoading.value = false } }
</script>
<template>
  <section class="gc-page network-settings"><header><p class="network-settings__eyebrow">{{ t('settings.network.eyebrow') }}</p><h2>{{ t('settings.network.title') }}</h2><p>{{ t('settings.network.description') }}</p></header>
    <p v-if="loading" class="network-settings__state">{{ t('common.loading') }}</p><p v-if="errorMessage" class="gc-form-error">{{ errorMessage }}</p><p v-if="successMessage" class="network-settings__success">{{ successMessage }}</p>
    <form class="gc-card network-settings__card network-settings__config-card" @submit.prevent="save"><div class="network-settings__field"><label><span>{{ t('settings.network.fields.hosts.label') }}</span><textarea v-model="hostsText" :placeholder="t('settings.network.fields.hosts.placeholder')" :disabled="!canWrite || loading || saving" rows="6" /><small>{{ t('settings.network.fields.hosts.hint') }}</small></label></div><div class="network-settings__field"><label><span>{{ t('settings.network.fields.dns.label') }}</span><textarea v-model="dnsText" :placeholder="t('settings.network.fields.dns.placeholder')" :disabled="!canWrite || loading || saving" rows="6" /><small>{{ t('settings.network.fields.dns.hint') }}</small></label></div><footer><span v-if="!canWrite" class="network-settings__readonly">{{ t('settings.network.readonly') }}</span><button class="gc-button gc-button--primary" type="submit" :disabled="!canWrite || loading || saving">{{ saving ? t('settings.network.actions.saving') : t('settings.network.actions.save') }}</button></footer></form>
    <section class="gc-card network-settings__card network-settings__terminal-card"><div class="network-settings__terminal-header"><h3>{{ t('settings.network.diagnostics.title') }}</h3><GcTabs v-model="diagnosticType" :tabs="diagnosticTabs" :aria-label="t('settings.network.diagnostics.title')" /></div><form class="network-settings__diagnostic-form" @submit.prevent="runDiagnostic"><label><span>{{ t('settings.network.diagnostics.target') }}</span><input v-model="diagnosticTarget" :placeholder="diagnosticType === 'telnet' ? t('settings.network.diagnostics.telnetTargetPlaceholder') : diagnosticType === 'curl' ? t('settings.network.diagnostics.curlTargetPlaceholder') : t('settings.network.diagnostics.targetPlaceholder')" autocomplete="off" /></label><label v-if="diagnosticType === 'telnet'"><span>{{ t('settings.network.diagnostics.port') }}</span><input v-model.number="diagnosticPort" type="number" min="1" max="65535" :placeholder="t('settings.network.diagnostics.portPlaceholder')" /></label><label v-if="diagnosticType === 'curl'"><span>{{ t('settings.network.diagnostics.protocol') }}</span><select v-model="diagnosticProtocol"><option value="https">HTTPS</option><option value="http">HTTP</option></select></label><button class="gc-button" type="submit" :disabled="diagnosticLoading || !diagnosticTarget.trim() || (diagnosticType === 'telnet' && !diagnosticPort)">{{ diagnosticLoading ? t('settings.network.diagnostics.running') : t('settings.network.diagnostics.run') }}</button></form><p v-if="!diagnosticResult" class="network-settings__state">{{ t('settings.network.diagnostics.empty') }}</p><div v-else class="network-settings__diagnostic-result"><strong :class="diagnosticResult.success ? 'network-settings__success' : 'network-settings__failure'">{{ diagnosticResult.success ? t('settings.network.diagnostics.success') : t('settings.network.diagnostics.failed') }}</strong><small>{{ diagnosticResult.target }} · {{ diagnosticResult.durationMs }} ms</small><pre>{{ diagnosticResult.output }}</pre></div></section>
  </section>
</template>
<style scoped>
.network-settings { display: grid; gap: var(--gc-space-4); }
.network-settings > header { display: grid; gap: var(--gc-space-1); }
.network-settings > header h2, .network-settings > header p { margin: 0; }
.network-settings > header p:not(.network-settings__eyebrow) { color: var(--gc-color-text-muted); line-height: var(--gc-line-height-relaxed); }
.network-settings__eyebrow { color: var(--gc-color-primary); font-size: var(--gc-font-size-xs); font-weight: 800; letter-spacing: 0; text-transform: uppercase; }
.network-settings__card { display: grid; gap: var(--gc-space-4); padding: var(--gc-space-4); }
.network-settings__config-card { grid-template-columns: repeat(2, minmax(0, 1fr)); align-items: start; }
.network-settings__field { min-width: 0; }
.network-settings__card h3 { margin: 0; }
label { display: grid; gap: var(--gc-space-1); }
label span { font-weight: 700; }
textarea, input, select { box-sizing: border-box; width: 100%; border: var(--gc-border-width-default) solid var(--gc-color-border-default); border-radius: var(--gc-radius-md); background: var(--gc-color-surface-solid); color: var(--gc-color-text-strong); padding: var(--gc-space-2) var(--gc-space-3); font: inherit; }
textarea { resize: vertical; line-height: var(--gc-line-height-relaxed); }
small { color: var(--gc-color-text-muted); line-height: var(--gc-line-height-relaxed); }
footer { display: flex; grid-column: 1 / -1; justify-content: flex-end; align-items: center; gap: var(--gc-space-3); }
.network-settings__terminal-card { gap: var(--gc-space-3); }
.network-settings__terminal-header { display: flex; justify-content: space-between; align-items: center; gap: var(--gc-space-3); }
.network-settings__diagnostic-form { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: var(--gc-space-3); align-items: end; }
.network-settings__diagnostic-result { display: grid; gap: var(--gc-space-1); }
.network-settings__diagnostic-result pre { margin: 0; max-height: var(--gc-modal-max-height); overflow: auto; padding: var(--gc-space-3); border-radius: var(--gc-radius-md); background: var(--gc-color-terminal-background); color: var(--gc-color-terminal-text); white-space: pre-wrap; font-family: var(--gc-font-family-mono); font-size: var(--gc-font-size-sm); line-height: var(--gc-line-height-relaxed); }
.network-settings__readonly, .network-settings__state { color: var(--gc-color-text-muted); }
.network-settings__success { color: var(--gc-color-success); }
.network-settings__failure { color: var(--gc-color-danger); }
@media (max-width: 40rem) { .network-settings__config-card { grid-template-columns: 1fr; } footer { grid-column: auto; } .network-settings__terminal-header, .network-settings__diagnostic-form { align-items: stretch; flex-direction: column; grid-template-columns: 1fr; } }
</style>
