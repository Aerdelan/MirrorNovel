<template>
 <div class="page-container bookshelf-page">
 <div class="page-header">
 <span>{{ $t('bookshelf.title') }}</span>
 <button v-if="novelStore.bookshelf.length > 0 && !batchMode" class="btn btn-sm btn-outline header-btn" @click="enterBatchMode">
 {{ $t('bookshelf.batchExport') }}
 </button>
 <button v-if="batchMode" class="btn btn-sm btn-outline header-btn" @click="exitBatchMode">
 {{ $t('bookshelf.cancel') }}
 </button>
 </div>

 <div v-if="batchMode && novelStore.bookshelf.length > 0" class="batch-bar">
 <label class="batch-check-label" @click.stop>
 <input type="checkbox" :checked="allSelected" @change="toggleSelectAll" />
 <span>{{ $t('bookshelf.selectAll') }}</span>
 </label>
 <span class="batch-count">{{ $t('bookshelf.selected', { count: selectedIds.length }) }}</span>
 <div class="batch-actions">
 <button class="btn btn-sm btn-primary" :disabled="selectedIds.length === 0 || exporting" @click="exportSelected">
 {{ exporting ? $t('common.loading') : $t('bookshelf.exportSelected') }}
 </button>
 <button class="btn btn-sm btn-primary" :disabled="exporting" @click="exportAll">
 {{ exporting ? $t('common.loading') : $t('bookshelf.exportAll') }}
 </button>
 </div>
 </div>

 <div class="bookshelf-content">
 <div v-if="loading" class="empty-state">
 <div class="loading-spinner" style="width: 32px; height: 32px;"></div>
 <div class="text" style="margin-top: 12px;">{{ $t('common.loading') }}</div>
 </div>

 <div v-else-if="novelStore.bookshelf.length === 0" class="empty-state">
 <div class="icon"></div>
 <div class="text">{{ $t('bookshelf.empty') }}</div>
 <div class="text" style="font-size: 13px; margin-top: 4px;">{{ $t('bookshelf.emptyHint') }}</div>
 <button class="btn btn-primary btn-sm" style="margin-top: 16px;" @click="goToGenerate">
 {{ $t('bookshelf.goGenerate') }}
 </button>
 </div>

 <div v-else class="novel-list">
 <div v-for="novel in novelStore.bookshelf" :key="novel._id" class="novel-card card"
 :class="{ 'batch-mode': batchMode, selected: selectedIds.includes(novel._id) }"
 @click="batchMode ? toggleSelect(novel._id) : openNovel(novel)">
 <div class="novel-header">
 <div v-if="batchMode" class="batch-check" @click.stop>
 <input type="checkbox" :checked="selectedIds.includes(novel._id)" @change="toggleSelect(novel._id)" />
 </div>
 <div class="novel-icon">{{ getTypeIcon(novel.novelTypeId) }}</div>
 <div class="novel-info">
 <div class="novel-title">{{ novel.title || $t('bookshelf.defaultTitle') }}</div>
 <div class="novel-type">{{ novel.novelTypeName }}</div>
 </div>
 <span v-if="novel.editorialTask?.status === 'running'" class="status-badge optimizing">⏳ {{ $t('bookshelf.badgeEditing') }}</span>
 <span v-else-if="novel.optimizeTask?.status === 'analyzing' || novel.optimizeTask?.status === 'optimizing'" class="status-badge optimizing">⏳ {{ $t('bookshelf.badgeOptimizing') }}</span>
 <span v-else class="status-badge" :class="novel.status">{{ statusMap[novel.status] || novel.status }}</span>
 <span v-if="novel.editorialTask?.status === 'completed'" class="status-badge editorial-applied">{{ $t('bookshelf.badgeEditorialApplied') }}</span>
 <span v-else-if="novel.editorialTask?.partial" class="status-badge editorial-partial">{{ $t('bookshelf.badgeEditorialPartial') }}</span>
 <span v-if="novel.storyBlueprintProposals?.some(p => p.status === 'pending')" class="status-badge blueprint-pending"> {{ $t('bookshelf.badgeBlueprintPending') }}</span>
 </div>
 <div class="novel-meta">
 <span> {{ novel.currentWordCount }} / {{ novel.targetWordCount }} {{ $t('generate.wordShort') }}</span>
 <span>{{ novel.targetChapterCount ? $t('novelDetail.chapterProgress', { current: novel.currentChapterIndex || 0, target: novel.targetChapterCount }) : $t('novelDetail.chaptersCount', { n: novel.currentChapterIndex || 0 }) }}</span>
 <span> {{ formatTime(novel.updatedAt) }}</span>
 </div>
 <div class="novel-actions" @click.stop>
 <button class="btn btn-sm btn-outline action-reedit" :disabled="!!novelActionBusy" @click="reeditNovel(novel)">{{ $t('recovery.reedit') }}</button>
 <button v-if="novel.status === 'generating'" class="btn btn-sm btn-outline" :disabled="isNovelActionBusy(novel, 'pause')" :aria-busy="isNovelActionBusy(novel, 'pause')" @click="pauseNovel(novel)">{{ isNovelActionBusy(novel, 'pause') ? $t('common.loading') : $t('bookshelf.pause') }}</button>
 <button v-if="novel.status === 'paused'" class="btn btn-sm btn-primary" :disabled="isContinuing" @click="showContinueDialog(novel)">{{ $t('bookshelf.resume') }}</button>
 <button v-if="novel.status === 'completed' || novel.status === 'paused'" class="btn btn-sm btn-outline action-warm" :disabled="isContinuing" @click="showContinueDialog(novel)">{{ $t('bookshelf.write') }}</button>
 <button class="btn btn-sm btn-outline action-info" :disabled="isNovelActionBusy(novel, 'outline')" @click.stop="editOutline(novel)">{{ $t('bookshelf.outline') }}</button>
 <button v-if="novel.status === 'completed' || novel.status === 'paused'" class="btn btn-sm btn-outline action-editorial" :disabled="editorialRunning || novelActionBusy" @click.stop="startEditorialBook(novel)">{{ editorialRunning ? $t('bookshelf.editorialRunning') : $t('bookshelf.editorial') }}</button>
 <button class="btn btn-sm btn-outline" style="color: var(--primary-color); border-color: var(--primary-color);" :disabled="exporting || novelActionBusy" @click="exportSingle(novel)">{{ exporting ? $t('common.loading') : $t('bookshelf.export') }}</button>
 <button class="btn btn-sm btn-outline" style="color: var(--error-color); border-color: var(--error-color);" :disabled="isNovelActionBusy(novel, 'delete')" :aria-busy="isNovelActionBusy(novel, 'delete')" @click="confirmDelete(novel)">{{ isNovelActionBusy(novel, 'delete') ? $t('common.loading') : $t('common.delete') }}</button>
 </div>
 </div>
 </div>
 </div>

 <Teleport to="body">
 <div v-if="outlineModal" class="outline-overlay" @click.self="outlineModal=false">
 <div class="outline-modal">
 <h3>{{ $t('bookshelf.editOutline') }} {{ outlineNovel?.title }}</h3>
 <textarea v-model="outlineText" class="outline-textarea" rows="8" :placeholder="$t('bookshelf.placeholderOutline')"></textarea>
 <div class="outline-actions">
 <button class="btn btn-outline btn-sm" @click="outlineModal=false">{{ $t('common.cancel') }}</button>
 <button class="btn btn-primary btn-sm" :disabled="outlineSaving" @click="saveOutline">{{ outlineSaving ? $t('common.loading') : $t('bookshelf.saveOutline') }}</button>
 </div>
 </div>
 </div>
 </Teleport>

 <Teleport to="body">
 <div v-if="continueDialogNovel" class="continue-overlay" @click.self="continueDialogNovel=null">
 <div class="continue-modal">
 <h3>{{ $t('bookshelf.writeMode') }} {{ continueDialogNovel?.title }}</h3>
 <p class="continue-desc">{{ continueDialogNovel.targetChapterCount ? $t('novelDetail.chapterProgress', { current: continueDialogNovel.currentChapterIndex || 0, target: continueDialogNovel.targetChapterCount }) : $t('bookshelf.progress', { current: continueDialogNovel.currentWordCount || 0, target: continueDialogNovel.targetWordCount || 0 }) }}</p>
 <div class="continue-options">
 <button class="continue-option primary" @click="startBookContinue(continueDialogNovel)" :disabled="isContinuing">
 <span class="option-icon"></span>
 <span class="option-text">{{ $t('bookshelf.continueBook') }}</span>
 <span class="option-desc">{{ continueDialogNovel.targetChapterCount ? $t('bookshelf.continuePlannedBookDesc', { n: continueDialogNovel.targetChapterCount }) : $t('bookshelf.continueBookDesc', { count: continueDialogNovel.targetWordCount || 0 }) }}</span>
 </button>
 <button v-if="!continueDialogNovel.targetChapterCount" class="continue-option" @click="startChapterContinue(continueDialogNovel)" :disabled="isContinuing">
 <span class="option-icon"></span>
 <span class="option-text">{{ $t('bookshelf.continueChapter') }}</span>
 <span class="option-desc">{{ $t('bookshelf.continueChapterDesc') }}</span>
 </button>
 </div>
 <button class="btn btn-outline btn-sm" style="margin-top:12px;" :disabled="isContinuing" @click="continueDialogNovel=null">{{ $t('common.cancel') }}</button>
 </div>
 </div>
 </Teleport>

 <Teleport to="body">
 <div v-if="editorialRunning" class="editorial-progress-overlay">
 <div class="editorial-progress-card">
 <div class="progress-title">{{ $t('bookshelf.editorialRunningTitle') }}</div>
 <div class="progress-novel-title">{{ editorialNovelTitle }}</div>
 <div class="progress-chapter">{{ editorialProgress }}</div>
 <div class="editorial-stages-display">
 <div v-for="s in editorialStageDisplay" :key="s.id" class="editorial-stage-item" :class="{ active: s.active, done: s.done, failed: s.error }">
 <span class="stage-num">{{ s.num }}</span>
 <span class="stage-name">{{ s.name }}{{ s.error ? '!' : '' }}</span>
 <span v-if="s.error" class="stage-error-msg">{{ s.errorMsg }}</span>
 </div>
 </div>
 <div class="progress-indicator"><span class="dot"></span><span class="dot"></span><span class="dot"></span></div>
 </div>
 </div>
</Teleport>

<Teleport to="body">
 <div v-if="isBookContinuing && continueProgressVisible" class="continue-progress-overlay" @click.self="hideContinueProgress">
 <div class="continue-progress-card">
 <button class="continue-progress-close" type="button" :aria-label="$t('bookshelf.hideProgress')" :title="$t('bookshelf.hideProgress')" @click="hideContinueProgress">×</button>
 <div class="progress-title">{{ $t('bookshelf.aiWriting') }}</div>
 <div v-if="currentContinueChapter" class="progress-chapter">{{ $t('bookshelf.currentChapter', { num: currentContinueChapter }) }}</div>
 <div v-if="continueWordCount === 0 && continueThinkingCount > 0" class="progress-word">{{ $t('bookshelf.thinking', { words: continueThinkingCount, seconds: continueThinkingSeconds }) }}</div>
 <div v-else class="progress-word">{{ $t('bookshelf.generated', { words: continueWordCount }) }}</div>
 <div class="progress-indicator"><span class="dot"></span><span class="dot"></span><span class="dot"></span></div>
 <div class="continue-background-hint">{{ $t('bookshelf.backgroundHint') }}</div>
 </div>
 </div>
 </Teleport>
 <button v-if="isBookContinuing && !continueProgressVisible" class="continue-background-task" type="button" @click="showContinueProgress">
 <span class="continue-background-task-dot"></span>
 <span>{{ $t('bookshelf.backgroundWriting') }}</span>
 <span v-if="currentContinueChapter">· {{ $t('bookshelf.currentChapter', { num: currentContinueChapter }) }}</span>
 <span>· {{ $t('bookshelf.generated', { words: continueWordCount }) }}</span>
 </button>
 <div style="height: 20px;"></div>
 </div>
</template>

<script setup>
import { ref, computed, onMounted, onUnmounted, onActivated, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { useNovelStore } from '../stores/novel'
import { useAuthStore } from '../stores/auth'
import { useI18n } from '../composables/useI18n'
import { saveBlob } from '../utils/download'
import api from '../api'
import { backendGenerationActive } from '../utils/generationRecovery'

const route = useRoute()
const router = useRouter()
const novelStore = useNovelStore()
const authStore = useAuthStore()
const { $t } = useI18n()
const loading = ref(true)

const batchMode = ref(false)
const selectedIds = ref([])
const exporting = ref(false)
const outlineModal = ref(false)
const outlineNovel = ref(null)
const outlineText = ref('')
const outlineSaving = ref(false)
const continueDialogNovel = ref(null)
const isContinuing = ref(false)
const isBookContinuing = ref(false)
const continueProgressVisible = ref(false)
const currentContinueChapter = ref(0)
const continueWordCount = ref(0)
const continueThinkingCount = ref(0)
const continueThinkingSeconds = ref(0)
const novelActionBusy = ref('')
const continuingNovelId = ref('')
let continueJobPollTimer = null
let continueJobPollEpoch = 0

// ---- 编辑引擎 ----
const editorialRunning = ref(false)
const editorialNovelTitle = ref('')
const editorialProgress = ref('')
const editorialStageDisplay = ref([
 { id: 'persona', num: 0, name: $t('generate.stagePersona'), active: false, done: false, error: false, errorMsg: '' },
 { id: 'structural', num: 1, name: $t('generate.stageStructural'), active: false, done: false, error: false, errorMsg: '' },
 { id: 'polish', num: 2, name: $t('generate.stageStyle'), active: false, done: false, error: false, errorMsg: '' },
 { id: 'deAI', num: 3, name: $t('generate.stageDeAI'), active: false, done: false, error: false, errorMsg: '' },
])
let editorialPollTimer = null

const statusMap = {
 generating: $t('bookshelf.statusGenerating'),
 paused: $t('bookshelf.statusPaused'),
 completed: $t('bookshelf.statusCompleted'),
 error: $t('bookshelf.statusError'),
}

const allSelected = computed(() => novelStore.bookshelf.length > 0 && selectedIds.value.length === novelStore.bookshelf.length)

onMounted(async () => {
 if (!authStore.isLoggedIn) { router.push('/login'); return }
 try { await novelStore.fetchBookshelf() } catch (e) { console.error('Failed to fetch bookshelf:', e) }
 await restoreBackgroundGeneration()
 loading.value = false
})

function hideContinueProgress() { continueProgressVisible.value = false }
function showContinueProgress() { if (isBookContinuing.value) continueProgressVisible.value = true }
function handleContinueProgressKeydown(event) {
 if (event.key === 'Escape' && continueProgressVisible.value) hideContinueProgress()
}
onMounted(() => window.addEventListener('keydown', handleContinueProgressKeydown))
onUnmounted(() => {
 window.removeEventListener('keydown', handleContinueProgressKeydown)
 if (continueJobPollTimer) clearTimeout(continueJobPollTimer)
 continueJobPollTimer = null
 continueJobPollEpoch += 1
})

// 从 keep-alive 缓存重新激活时刷新书架数据（切换 tab 回来时）
onActivated(async () => {
 if (!authStore.isLoggedIn) return
 loading.value = true
 try { await novelStore.fetchBookshelf() } catch (e) { console.error('Failed to refresh bookshelf:', e) }
 await restoreBackgroundGeneration()
 loading.value = false
})

const typeIcons = { xianxia: '', urban: '️', scifi: '', wuxia: '️', mystery: '', romance: '', historical: '️' }
function getTypeIcon(typeId) { return typeIcons[typeId] || '' }

function formatTime(dateStr) {
 if (!dateStr) return ''
 const date = new Date(dateStr)
 const now = new Date()
 const diff = now - date
 if (diff < 60000) return $t('bookshelf.justNow')
 if (diff < 3600000) return $t('bookshelf.minAgo', { m: Math.floor(diff / 60000) })
 if (diff < 86400000) return $t('bookshelf.hourAgo', { h: Math.floor(diff / 3600000) })
 return $t('bookshelf.dateMonthDay', { month: date.getMonth() + 1, day: date.getDate() })
}

function openNovel(novel) { router.push(`/novel/${novel._id}`) }
function reeditNovel(novel) { router.push({ path: '/generate', query: { editNovel: novel._id } }) }
function showContinueDialog(novel) { if (!isContinuing.value) continueDialogNovel.value = novel }
function isNovelActionBusy(novel, action) { return novelActionBusy.value === `${action}:${novel._id}` }

function isTokenExhaustedError(message) {
 if (!message) return false
 return /TOKEN_EXHAUSTED|余额不足|额度不足|insufficient (?:quota|credits?|balance)/i.test(message)
}

async function startBookContinue(novel) {
 continueDialogNovel.value = null; isContinuing.value = true; isBookContinuing.value = true; continueProgressVisible.value = true
 continuingNovelId.value = novel._id
 currentContinueChapter.value = 0; continueWordCount.value = 0; continueThinkingCount.value = 0; continueThinkingSeconds.value = 0
 let reportedError = false
 try {
 await novelStore.continueGeneration(novel._id, (chunk, fullText) => { continueWordCount.value = fullText.length }, (status) => {
 if (status.type === 'chapter_start') { currentContinueChapter.value = status.chapterNumber || 0; continueThinkingCount.value = 0; continueThinkingSeconds.value = 0; novelStore.fetchBookshelf().catch(() => {}) }
 if (status.type === 'chapter_end') novelStore.fetchBookshelf().catch(() => {})
 if (status.type === 'thinking') {
  continueThinkingCount.value = status.length || 0
  const elapsedMs = Number(status.elapsedMs)
  if (Number.isFinite(elapsedMs)) continueThinkingSeconds.value = Math.max(0, Math.floor(elapsedMs / 1000))
 }
 if (status.type === 'token_exhausted') { stopContinueTracking(); novelStore.fetchBookshelf() }
 else if (status.type === 'plan_needs_extension') { stopContinueTracking(); alert(status.message || $t('bookshelf.alertPlanMissing')); novelStore.fetchBookshelf() }
 else if (status.type === 'ending_extension_offer') {
  const decision = window.confirm(`${status.message || '原计划末尾仍有内容未收束。是否增加 3 章用于收束？'}\n\n点击“确定”增加章节，点击“取消”按现有章节强制结尾。`) ? 'extend' : 'force_end'
  novelStore.continueGeneration(novel._id, (chunk, fullText) => { continueWordCount.value = fullText.length }, (next) => {
   if (next.type === 'completed') { stopContinueTracking(); novelStore.fetchBookshelf() }
   else if (next.type === 'ending_extension_offer') {
    const again = window.confirm(`${next.message || '新增章节后仍未完成收束。是否再增加 3 章？'}\n\n点击“确定”继续加章，点击“取消”强制结尾。`) ? 'extend' : 'force_end'
    novelStore.continueGeneration(novel._id, (chunk, fullText) => { continueWordCount.value = fullText.length }, (finalEvent) => {
     if (finalEvent.type === 'completed' || finalEvent.type === 'error' || finalEvent.type === 'paused' || finalEvent.type === 'plan_needs_extension') { stopContinueTracking(); novelStore.fetchBookshelf() }
    }, 'book', again)
   } else if (next.type === 'error' || next.type === 'paused' || next.type === 'plan_needs_extension') { stopContinueTracking(); novelStore.fetchBookshelf() }
  }, 'book', decision)
 }
 else if (status.type === 'disconnected') { continueProgressVisible.value = false; reconcileContinueJob(novel._id) }
 else if (status.type === 'error') {
  stopContinueTracking(); novelStore.fetchBookshelf()
  reportedError = true
  if (isTokenExhaustedError(status.message)) alert($t('bookshelf.alertStopped'))
  else alert($t('bookshelf.alertContinueFailed', { message: status.message || $t('common.requestFailed') }))
 }
 else if (['completed', 'paused', 'cancelled'].includes(status.type)) { stopContinueTracking(); novelStore.fetchBookshelf() }
 }, 'book')
 } catch (e) {
 stopContinueTracking()
 if (!reportedError && isTokenExhaustedError(e.message)) alert($t('bookshelf.alertStopped'))
 else if (!reportedError && e.message !== 'paused') alert($t('bookshelf.alertContinueFailed', { message: e.message }))
 novelStore.fetchBookshelf()
 }
}

function stopContinueTracking() {
 continueJobPollEpoch += 1
 if (continueJobPollTimer) clearTimeout(continueJobPollTimer)
 continueJobPollTimer = null
 continuingNovelId.value = ''
 isContinuing.value = false
 isBookContinuing.value = false
 continueProgressVisible.value = false
}

async function reconcileContinueJob(novelId) {
 if (!novelId || continuingNovelId.value !== novelId) return
 const epoch = ++continueJobPollEpoch
 const current = () => epoch === continueJobPollEpoch && continuingNovelId.value === novelId
 if (continueJobPollTimer) clearTimeout(continueJobPollTimer)
 continueJobPollTimer = null
 try {
  const data = await novelStore.fetchGenerationJob(novelId)
  if (!current()) return
  const job = data.job
  if (backendGenerationActive(data)) {
   isContinuing.value = true
   isBookContinuing.value = true
   currentContinueChapter.value = Number(job?.chapterNumber || 0)
   continueWordCount.value = Number(job?.draftLength || 0)
   continueJobPollTimer = setTimeout(() => reconcileContinueJob(novelId), 2000)
   return
  }
 } catch (error) {
  if (!current()) return
  // A brief status-query failure must not manufacture a completion event.
  continueJobPollTimer = setTimeout(() => reconcileContinueJob(novelId), 4000)
  return
 }
 stopContinueTracking()
 novelStore.fetchBookshelf().catch(() => {})
}

async function restoreBackgroundGeneration() {
 if (isBookContinuing.value || continuingNovelId.value) return
 const candidate = novelStore.bookshelf.find((novel) => novel.status === 'generating')
 if (!candidate) return
 continuingNovelId.value = candidate._id
 isContinuing.value = true
 isBookContinuing.value = true
 continueProgressVisible.value = false
 await reconcileContinueJob(candidate._id)
}

async function startChapterContinue(novel) {
 if (isContinuing.value || novel.targetChapterCount) return
 isContinuing.value = true
 continueDialogNovel.value = null
 try {
 const detail = await novelStore.fetchNovelDetail(novel._id)
 const fullText = (detail.chapters || []).map(ch => `${ch.title || $t('generate.chapterTitle', { n: ch.chapterNumber })}\n${ch.content}`).join('\n\n')
 novelStore.setPrefillContinue({ novelId: detail._id, importedText: fullText, title: detail.title, novelTypeName: detail.novelTypeName })
 router.push('/continue')
 } catch (e) { alert($t('error.unknown')) }
 finally { isContinuing.value = false }
}

function goToGenerate() { router.push('/generate') }
/**
 * 批量导出模式的进出同步到地址栏的 ?action=export。
 *
 * 桌面端侧栏的「导出与备份」就是带这个参数进来的（见 desktop/src/nav/navItems.js），
 * 之前没人读它，导致它和「书架」看起来是同一个页面、而且两个菜单同时高亮。
 * 这里让地址与界面保持一致，侧栏也就能准确高亮对应菜单。
 */
function syncActionQuery(enabled) {
 const alreadyOn = route.query.action === 'export'
 if (alreadyOn === enabled) return
 const query = { ...route.query }
 if (enabled) query.action = 'export'
 else delete query.action
 router.replace({ query }).catch(() => {})
}

function enterBatchMode() { batchMode.value = true; selectedIds.value = []; syncActionQuery(true) }
function exitBatchMode() { batchMode.value = false; selectedIds.value = []; syncActionQuery(false) }

// 侧栏切到「导出与备份」时组件可能已被 keep-alive 缓存，用 watch 而不是 onMounted 才能响应
watch(() => route.query.action, (action) => {
 if (action === 'export') {
  if (!batchMode.value) { batchMode.value = true; selectedIds.value = [] }
 } else if (batchMode.value) {
  batchMode.value = false
  selectedIds.value = []
 }
}, { immediate: true })
function toggleSelect(id) { const idx = selectedIds.value.indexOf(id); idx > -1 ? selectedIds.value.splice(idx, 1) : selectedIds.value.push(id) }
function toggleSelectAll() { selectedIds.value = allSelected.value ? [] : novelStore.bookshelf.map(n => n._id) }

async function downloadZip(novelIds, filename) {
 if (exporting.value) return
 exporting.value = true
 try {
  // POST 走 auth 中间件：GET /export 只认 query token，带头部调 GET 会被判"未登录"
  const response = await api.post('/novel/export', { novelIds }, { responseType: 'blob', timeout: 0 })
  await saveBlob(response.data, filename, [{ name: 'ZIP 压缩包', extensions: ['zip'] }])
 } catch (error) {
  let message = error.message
  if (error.response?.data instanceof Blob) {
   try { message = JSON.parse(await error.response.data.text()).message || message } catch { /* 非 JSON 错误体 */ }
  } else if (error.response?.data?.message) message = error.response.data.message
  exporting.value = false
  alert(message || $t('error.unknown'))
  return
 }
 exporting.value = false
}

function exportSingle(novel) { downloadZip([novel._id], `${(novel.title || $t('bookshelf.defaultTitle')).replace(/[<>:"/\\|?*]/g, '_').substring(0, 30)}.zip`) }
function exportSelected() { if (selectedIds.value.length) downloadZip(selectedIds.value, $t('bookshelf.zipBatchName', { n: selectedIds.value.length, ts: Date.now() })) }
function exportAll() { const allIds = novelStore.bookshelf.map(n => n._id); downloadZip(allIds, $t('bookshelf.zipAllName', { n: allIds.length, ts: Date.now() })) }

async function pauseNovel(novel) {
 if (novelActionBusy.value) return
 novelActionBusy.value = `pause:${novel._id}`
 try { await novelStore.pauseNovel(novel._id); await novelStore.fetchBookshelf() }
 catch (e) { alert($t('bookshelf.alertPauseFailed')) }
 finally { novelActionBusy.value = '' }
}
async function confirmDelete(novel) {
 if (!confirm($t('bookshelf.deleteConfirm', { title: novel.title }))) return
 novelActionBusy.value = `delete:${novel._id}`
 try {
 await novelStore.deleteNovel(novel._id)
 await novelStore.fetchBookshelf()
 } catch (e) {
 alert($t('bookshelf.alertDeleteFailed', { message: e.response?.data?.message || e.message }))
 } finally { novelActionBusy.value = '' }
}

function editOutline(novel) { if (!novelActionBusy.value) { outlineNovel.value = novel; outlineText.value = novel.outline || ''; outlineModal.value = true } }

// ---- 编辑引擎 ----
async function startEditorialBook(novel) {
 if (!confirm($t('bookshelf.confirmEditorialEngine', { title: novel.title, chapters: novel.currentChapterIndex || 0 }))) return

 try {
 const res = await api.post(`/novel/editorial-book/${novel._id}`)
 if (res.data) {
 editorialRunning.value = true
 editorialNovelTitle.value = novel.title || $t('generate.untitled')
 editorialProgress.value = $t('bookshelf.statusStarted')
 editorialStageDisplay.value.forEach(s => { s.active = false; s.done = false; s.error = false; s.errorMsg = '' })
 // 开始轮询状态
 startEditorialPolling(novel._id)
 }
 } catch (e) {
 alert($t('bookshelf.alertEditorialStartFailed', { message: e.response?.data?.message || e.message }))
 }
}

function startEditorialPolling(novelId) {
 if (editorialPollTimer) clearInterval(editorialPollTimer)
 editorialPollTimer = setInterval(async () => {
 try {
 const res = await api.post(`/novel/editorial-status/${novelId}`)
 const task = res.data?.task
 if (!task) return

 editorialProgress.value = task.progress || ''

 // 更新阶段显示
 if (task.currentStage) {
 const stage = editorialStageDisplay.value.find(s => s.id === task.currentStage)
 if (stage) {
 // 检测是否失败（progress 中包含“失败”）
 if (task.progress && /(失败|fail)/i.test(task.progress)) {
 stage.error = true; stage.errorMsg = task.progress; stage.active = false
 } else {
 editorialStageDisplay.value.forEach(s => { if (!s.error) s.active = false })
 stage.active = true
 const idx = editorialStageDisplay.value.findIndex(s => s.id === task.currentStage)
 for (let i = 0; i < idx; i++) { if (!editorialStageDisplay.value[i].error) { editorialStageDisplay.value[i].done = true; editorialStageDisplay.value[i].active = false } }
 }
 }
 }

 if (task.status === 'completed' || task.status === 'error') {
 clearInterval(editorialPollTimer); editorialPollTimer = null
 editorialRunning.value = false
 editorialStageDisplay.value.forEach(s => { if (!s.error) { s.done = true; s.active = false } })
 await novelStore.fetchBookshelf()
 if (task.status === 'completed' && !task.partial) {
 alert($t('bookshelf.alertEditorialDone', { progress: task.progress || '' }))
 } else {
 alert(task.partial ? $t('bookshelf.alertEditorialPartialDone', { progress: task.progress || $t('bookshelf.alertEditorialFailedKeep') }) : $t('bookshelf.alertEditorialError', { message: task.error || task.progress || '' }))
 }
 }
 } catch (e) {
 console.error('Failed to poll editorial engine status:', e)
 }
 }, 5000)
}
async function saveOutline() {
 if (outlineSaving.value || !outlineNovel.value) return
 outlineSaving.value = true
 try { await api.put(`/novel/${outlineNovel.value._id}/outline`, { outline: outlineText.value }); outlineNovel.value.outline = outlineText.value; outlineModal.value = false }
 catch (e) { alert($t('error.unknown') + ':' + (e.response?.data?.message || e.message)) }
 finally { outlineSaving.value = false }
}
</script>

<style scoped>
.bookshelf-page { padding-top: var(--header-height); }
.page-header { position: fixed; top: 0; left: 0; right: 0; height: var(--header-height); background: var(--card-bg); display: flex; align-items: center; justify-content: center; font-size: 16px; font-weight: 600; border-bottom: 1px solid var(--border-color); z-index: 100; gap: 8px; }
.header-btn { position: absolute; right: 12px; font-size: 12px; }
.batch-bar { position: fixed; top: var(--header-height); left: 0; right: 0; height: 44px; background: var(--accent-light); border-bottom: 1px solid var(--warning-border); display: flex; align-items: center; padding: 0 12px; gap: 10px; z-index: 99; }
.batch-check-label { display: flex; align-items: center; gap: 4px; font-size: 13px; color: var(--text-secondary); cursor: pointer; user-select: none; }
.batch-check-label input[type="checkbox"] { width: 16px; height: 16px; accent-color: var(--primary-color); }
.batch-count { font-size: 12px; color: var(--text-light); flex-shrink: 0; }
.batch-actions { flex: 1; display: flex; justify-content: flex-end; gap: 6px; }
.novel-list { padding: 8px 0; }
.novel-card { cursor: pointer; transition: all 0.2s; position: relative; }
.novel-card:active { transform: scale(0.98); }
.novel-card.batch-mode { cursor: default; }
.novel-card.selected { border-color: var(--primary-color); background: var(--primary-light); }
.batch-check { display: flex; align-items: center; padding-right: 4px; }
.batch-check input[type="checkbox"] { width: 18px; height: 18px; accent-color: var(--primary-color); cursor: pointer; }
.novel-header { display: flex; align-items: flex-start; gap: 10px; margin-bottom: 10px; }
.novel-icon { font-size: 32px; flex-shrink: 0; }
.novel-info { flex: 1; min-width: 0; }
.novel-title { font-size: 16px; font-weight: 600; color: var(--text-primary); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.novel-type { font-size: 12px; color: var(--text-light); margin-top: 2px; }
.novel-meta { display: flex; gap: 12px; font-size: 12px; color: var(--text-light); flex-wrap: wrap; }
.novel-actions { display: flex; gap: 8px; margin-top: 12px; flex-wrap: wrap; }
.continue-overlay { position: fixed; inset: 0; z-index: 1000; background: rgba(0,0,0,0.45); display: flex; align-items: center; justify-content: center; animation: fadeIn 0.2s; }
.continue-modal { background: var(--card-bg); border-radius: 16px; padding: 24px; width: 90%; max-width: 380px; text-align: center; }
.continue-modal h3 { font-size: 17px; margin: 0 0 8px; color: var(--text-primary); }
.continue-desc { font-size: 13px; color: var(--text-light); margin: 0 0 20px; }
.continue-options { display: flex; flex-direction: column; gap: 12px; }
.continue-option { display: flex; flex-direction: column; align-items: center; gap: 4px; padding: 16px; border: 2px solid var(--border-color); border-radius: 12px; background: #f8f8f8; cursor: pointer; transition: all 0.2s; font-family: inherit; }
.continue-option:hover { border-color: var(--primary-color); background: var(--primary-light); }
.continue-option:active { transform: scale(0.97); }
.continue-option.primary { border-color: var(--primary-color); background: var(--primary-light); }
.continue-option .option-icon { font-size: 28px; }
.continue-option .option-text { font-size: 15px; font-weight: 600; color: var(--text-primary); }
.continue-option .option-desc { font-size: 12px; color: var(--text-light); }
.continue-progress-overlay { position: fixed; inset: 0; z-index: 1000; background: rgba(0,0,0,0.45); display: flex; align-items: center; justify-content: center; }
.continue-progress-card { position: relative; background: var(--card-bg); border-radius: 16px; padding: 32px; text-align: center; min-width: 260px; }
.continue-progress-close { position: absolute; top: 10px; right: 12px; width: 30px; height: 30px; padding: 0; border: 0; border-radius: 50%; background: transparent; color: var(--text-light); font: 24px/30px inherit; cursor: pointer; transition: background 0.2s, color 0.2s; }
.continue-progress-close:hover { background: var(--primary-light); color: var(--text-primary); }
.continue-background-hint { margin-top: 14px; font-size: 12px; color: var(--text-light); }
.continue-background-task { position: fixed; right: 24px; bottom: 24px; z-index: 990; display: flex; align-items: center; gap: 5px; max-width: min(520px, calc(100vw - 48px)); padding: 10px 14px; border: 1px solid var(--primary-color); border-radius: 999px; background: var(--card-bg); color: var(--text-secondary); box-shadow: 0 6px 24px rgba(0,0,0,0.14); font: inherit; font-size: 13px; cursor: pointer; }
.continue-background-task:hover { background: var(--primary-light); }
.continue-background-task-dot { width: 8px; height: 8px; border-radius: 50%; background: var(--primary-color); animation: dotPulse 1.2s infinite ease-in-out; flex-shrink: 0; }
.progress-title { font-size: 16px; font-weight: 600; color: var(--text-primary); margin-bottom: 12px; }
.progress-chapter { font-size: 15px; color: var(--primary-color); font-weight: 600; margin-bottom: 6px; }
.progress-word { font-size: 13px; color: var(--text-secondary); margin-bottom: 16px; }
.progress-indicator { display: flex; gap: 6px; justify-content: center; }
.progress-indicator .dot { width: 8px; height: 8px; border-radius: 50%; background: var(--primary-color); animation: dotPulse 1.2s infinite ease-in-out; }
.progress-indicator .dot:nth-child(2) { animation-delay: 0.2s; }
.progress-indicator .dot:nth-child(3) { animation-delay: 0.4s; }
@keyframes dotPulse { 0%,80%,100% { opacity: 0.3; transform: scale(0.8); } 40% { opacity: 1; transform: scale(1); } }
@keyframes editorialPulse { 0%,100% { opacity: 1; } 50% { opacity: 0.6; } }
@keyframes fadeIn { from { opacity: 0; } to { opacity: 1; } }

/* 编辑引擎进度 */
.editorial-progress-overlay { position: fixed; inset: 0; z-index: 1000; background: rgba(0,0,0,0.5); display: flex; align-items: center; justify-content: center; }
.editorial-progress-card { background: var(--card-bg, #fff); border-radius: 16px; padding: 28px 24px; text-align: center; min-width: 320px; max-width: 400px; }
.editorial-progress-card .progress-title { font-size: 16px; font-weight: 700; color: var(--accent-hover); margin-bottom: 8px; }
.editorial-progress-card .progress-novel-title { font-size: 13px; color: var(--text-secondary); margin-bottom: 12px; }
.editorial-stages-display { display: flex; flex-direction: column; gap: 6px; margin: 16px 0; }
.editorial-stage-item { display: flex; align-items: center; gap: 8px; padding: 6px 10px; border-radius: 8px; background: #f5f5f5; font-size: 13px; transition: all 0.3s; }
.editorial-stage-item.active { background: var(--accent-light); border: 1px solid #f0c58d; animation: editorialPulse 1.5s infinite; }
.editorial-stage-item.done { background: #f0f7f0; border: 1px solid #c0e0c0; }
.editorial-stage-item.failed { background: #fff5f5; border: 1px solid #ffc0c0; }
.editorial-stage-item.failed .stage-num { background: #e74c3c; color: #fff; }
.editorial-stage-item.failed .stage-name { color: #e74c3c; font-weight: 600; }
.stage-error-msg { font-size: 11px; color: #c0392b; margin-left: auto; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 200px; }
.editorial-stage-item .stage-num { display: flex; align-items: center; justify-content: center; width: 22px; height: 22px; border-radius: 50%; background: #ddd; color: #666; font-size: 11px; font-weight: 700; flex-shrink: 0; }
.editorial-stage-item.active .stage-num { background: var(--accent); color: #fff; }
.editorial-stage-item.done .stage-num { background: #27ae60; color: #fff; }
.editorial-stage-item .stage-name { color: #666; }
.editorial-stage-item.active .stage-name { color: var(--accent-hover); font-weight: 600; }
.editorial-stage-item.done .stage-name { color: #27ae60; }
.action-warm { color: var(--accent-hover); border-color: var(--accent); }
.action-warm:hover:not(:disabled) { color: var(--accent-hover); border-color: var(--accent); background: var(--accent-light); }
.action-info { color: var(--info); border-color: var(--info); }
.action-info:hover:not(:disabled) { color: var(--info); border-color: var(--info); background: var(--info-bg); }
.action-editorial { color: var(--accent-hover); border-color: var(--accent); }
.action-editorial:hover:not(:disabled) { color: var(--accent-hover); border-color: var(--accent); background: var(--accent-light); }
.editorial-applied { background: #eef8f0; color: #258344; border-color: #b9dfc1; }
.editorial-partial { background: #fff7e8; color: #a66a00; border-color: #efd39a; }
.blueprint-pending { color: #ad6800; background: #fff7e6; border-color: #ffd591; }

/* 大纲编辑弹窗 */
.outline-overlay { position: fixed; inset: 0; z-index: 1000; background: rgba(0,0,0,0.45); display: flex; align-items: center; justify-content: center; animation: fadeIn 0.2s; }
.outline-modal { background: var(--card-bg); border-radius: 16px; padding: 24px; width: 90%; max-width: 500px; }
.outline-modal h3 { font-size: 17px; font-weight: 700; color: var(--text-primary); margin-bottom: 14px; }
.outline-textarea { width: 100%; min-height: 200px; padding: 12px; border: 1px solid var(--border-color); border-radius: 8px; font-size: 13px; line-height: 1.6; resize: vertical; font-family: inherit; box-sizing: border-box; }
.outline-actions { display: flex; gap: 10px; margin-top: 14px; justify-content: flex-end; }
</style>
