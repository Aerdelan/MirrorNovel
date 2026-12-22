<template>
 <div class="card reference-selector">
  <h3>{{ $t('reference.useTitle') }}</h3><p>{{ $t('reference.useHint') }}</p>
  <button class="btn btn-outline btn-sm" @click="$router.push('/reference-upload')">{{ $t('reference.manage') }}</button>
  <button class="btn btn-outline btn-sm" @click="loadReferences">{{ $t('reference.refresh') }}</button>
  <p v-if="message" role="status">{{ message }}</p>
  <label v-for="reference in references" :key="reference._id" class="reference-option">
   <input type="checkbox" :checked="referenceIds.includes(reference._id)" :disabled="disabled || (!referenceIds.includes(reference._id) && referenceIds.length >= 3)" @change="toggle(reference._id)" /> {{ reference.title }}
   <span v-if="flavorLabel(reference)" class="flavor-tag">{{ flavorLabel(reference) }}</span>
   <button class="btn btn-outline btn-sm" :disabled="disabled || busy" @click.prevent="makePersona(reference._id)">{{ $t('reference.persona') }}</button>
   <button class="btn btn-outline btn-sm" :disabled="disabled || busy" @click.prevent="analyze({ referenceId: reference._id })">{{ $t('reference.analyze') }}</button>
  </label>
  <label v-if="showExamplesOption && referenceIds.length" class="reference-option">
   <input type="checkbox" :checked="useExamples" :disabled="disabled || busy" @change="$emit('update:useExamples', $event.target.checked)" /> {{ $t('reference.useExamples') }}
  </label>
  <p v-if="showExamplesOption && referenceIds.length">{{ $t('reference.examplesHint') }}</p>
  <p>{{ $t('reference.structureHint') }}</p>
  <label class="file-label">{{ $t('reference.distillFile') }}</label>
  <input type="file" accept=".txt,.md,.epub,.zip" :disabled="disabled || busy" @change="importAndDistill" />
  <textarea v-if="analysis" v-model="analysis" class="textarea" rows="5"></textarea>
  <button v-if="analysis" class="btn btn-primary btn-sm" :disabled="disabled" @click="$emit('update:structurePattern', analysis)">{{ $t('reference.applyStructure') }}</button>
  <p v-if="structurePattern">{{ $t('reference.structureApplied') }} <button class="btn btn-outline btn-sm" :disabled="disabled" @click="$emit('update:structurePattern', '')">{{ $t('common.cancel') }}</button></p>
 </div>
</template>
<script setup>
import { ref, onMounted, onActivated, onDeactivated, onUnmounted } from 'vue'
import api from '../api'
import { readReferenceNovelFile } from '../utils/personaReference'
import { usePersonaStore } from '../stores/persona'
import { useI18n } from '../composables/useI18n'
const props = defineProps({ referenceIds: { type: Array, default: () => [] }, structurePattern: { type: String, default: '' }, useExamples: Boolean, showExamplesOption: Boolean, disabled: Boolean, novelType: { type: String, default: 'normal' } })
const emit = defineEmits(['update:referenceIds', 'update:structurePattern', 'update:useExamples', 'persona-created'])
const { $t } = useI18n()
const personaStore = usePersonaStore()
const references = ref([]), busy = ref(false), message = ref(''), analysis = ref('')
let active = true, pollTimer = null
const FLAVOR_KEYS = { jp_translation: 'reference.flavorJp', cn_light: 'reference.flavorCn', mixed: 'reference.flavorMixed' }
function flavorLabel(reference) { const key = FLAVOR_KEYS[reference.lightNovel?.flavor]; return key ? `${$t('reference.flavor')}：${$t(key)}` : '' }
async function loadReferences() { try { references.value = (await api.get('/reference/list-by-type', { params: { type: props.novelType }, timeout: 15000 })).data || []; message.value = '' } catch (error) { message.value = error.response?.status === 404 ? $t('reference.needsBackend') : $t('reference.failed') } }
function toggle(id) { if (props.disabled) return; emit('update:referenceIds', props.referenceIds.includes(id) ? props.referenceIds.filter(value => value !== id) : [...props.referenceIds, id].slice(0, 3)) }
async function makePersona(id) { if (busy.value || props.disabled) return; busy.value = true; try { emit('persona-created', await personaStore.fromReference(id)); message.value = $t('reference.personaReady') } catch (error) { message.value = error.response?.data?.message || $t('reference.failed') } finally { busy.value = false } }
async function analyze(input) { if (busy.value || props.disabled) return; busy.value = true; message.value = $t('reference.analyzing'); try { analysis.value = (await api.post('/reference/analyze-structure', input, { timeout: 600000 })).data.analysis; message.value = '' } catch (error) { message.value = error.response?.data?.message || $t('reference.failed') } finally { busy.value = false } }
// 选文件即蒸馏入库：原来这里只做结构分析，参考库永远拿不到新作品，
// 轻小说页因此看起来"没有蒸馏功能"。
async function importAndDistill(event) {
 const file = event.target.files?.[0]; event.target.value = ''
 if (!file || busy.value || props.disabled) return
 busy.value = true
 try {
  const book = await readReferenceNovelFile(file, { maxChars: 5000000 })
  const title = book.name.replace(/\.[^.]+$/, '').slice(0, 120)
  const created = (await api.post('/reference/upload', { title, content: book.text, novelType: props.novelType, originalFileName: book.name })).data.novel
  message.value = $t('reference.distilling', { name: created.title })
  await loadReferences()
  void waitUntilDistilled(created._id, created.title)
 } catch (error) { message.value = error.response?.data?.message || $t('reference.importFailed') } finally { busy.value = false }
}
async function waitUntilDistilled(id, title) {
 for (let round = 0; round < 400 && active; round++) {
  await new Promise(resolve => { pollTimer = setTimeout(resolve, 3000) })
  if (!active) return
  try {
   const doc = (await api.get(`/reference/${id}`, { timeout: 15000 })).data
   if (doc.status === 'ready') {
    await loadReferences()
    if (!props.referenceIds.includes(id)) emit('update:referenceIds', [...props.referenceIds, id].slice(0, 3))
    message.value = $t('reference.distillDone', { name: title })
    return
   }
   if (doc.status === 'failed') { message.value = $t('reference.distillFailed', { name: title, message: doc.error || $t('reference.failed') }); return }
   message.value = doc.progress || $t('reference.distilling', { name: title })
  } catch { return }
 }
}
function stop() { active = false; clearTimeout(pollTimer) }
onMounted(loadReferences)
onActivated(() => { active = true; loadReferences() })
onDeactivated(stop)
onUnmounted(stop)
</script>
<style scoped>
.reference-option { display:flex; gap:8px; align-items:center; flex-wrap:wrap; margin:10px 0; }
.reference-selector p { margin:8px 0; color:var(--text-secondary); }
.reference-selector > button { margin-right:8px; }
.flavor-tag { font-size:12px; padding:2px 8px; border-radius:10px; background:var(--bg-secondary); color:var(--text-secondary); }
.file-label { display:block; margin:8px 0 4px; font-size:13px; color:var(--text-secondary); }
</style>