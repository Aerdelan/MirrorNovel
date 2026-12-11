<template>
 <div class="page-container profile-page">
 <div class="page-header">
 <span>{{ $t('profile.title') }}</span>
 </div>

 <div class="profile-content">
 <!-- 未登录 -->
 <div v-if="!authStore.isLoggedIn" class="card not-logged-in">
 <div class="avatar-placeholder"></div>
 <div class="text" style="margin:12px 0;font-size:16px;">{{ $t('profile.loginFirst') }}</div>
 <button class="btn btn-primary btn-block" @click="goToLogin">{{ $t('auth.login') }}</button>
 <button class="btn btn-outline btn-block" style="margin-top:8px;" @click="goToRegister">{{ $t('auth.register') }}</button>
 </div>

 <!-- 已登录 -->
 <div v-else>
 <!-- 用户信息 -->
 <div class="card user-card">
 <div class="avatar">{{ authStore.user?.email?.charAt(0).toUpperCase() || 'U' }}</div>
 <div class="user-info">
 <div class="user-name">{{ authStore.user?.nickname || $t('profile.userFallback') }}</div>
 <div class="user-email">{{ authStore.user?.email }}</div>
 </div>
 </div>

 <!-- 统计 -->
 <div class="card stats-card">
 <div class="section-title">{{ $t('profile.stats') }}</div>
 <div class="stats-grid">
 <div class="stat-item"><div class="stat-number">{{ stats.totalNovels }}</div><div class="stat-label">{{ $t('profile.totalWorks') }}</div></div>
 <div class="stat-item"><div class="stat-number">{{ stats.totalWords }}</div><div class="stat-label">{{ $t('profile.totalWords') }}</div></div>
 <div class="stat-item"><div class="stat-number">{{ stats.completedNovels }}</div><div class="stat-label">{{ $t('profile.completed') }}</div></div>
 <div class="stat-item"><div class="stat-number">{{ stats.inProgressNovels }}</div><div class="stat-label">{{ $t('profile.inProgress') }}</div></div>
 </div>
 </div>

 <!-- 邀请（桌面端为单机版，没有邀请体系，隐藏此卡片） -->
 <div v-if="!isDesktop" class="card invite-card">
 <div class="section-title"> {{ $t('profile.inviteTitle') }}</div>
 <div class="invite-stats">
 <div class="invite-stat"><span class="stat-num">{{ inviteInfo.inviteCount }}</span><span>{{ $t('profile.invited') }}</span></div>
 </div>
 <div class="invite-code-row">
 <span class="invite-label">{{ $t('profile.inviteCode') }}</span>
 <span class="invite-code" @click="copyInviteCode">{{ inviteInfo.inviteCode }}</span>
 <button class="btn btn-sm btn-outline" :disabled="copyingInvite" @click="copyInviteLink">{{ copyingInvite ? $t('common.loading') : $t('profile.copyLink') }}</button>
 </div>
 <div class="invite-qr" v-if="inviteInfo.inviteLink">
 <img :src="'https://api.qrserver.com/v1/create-qr-code/?size=160x160&data=' + encodeURIComponent(inviteInfo.inviteLink)" alt="QR" />
 </div>
 <div class="invite-hint">{{ $t('profile.inviteHint') }}</div>
 </div>

 <!-- 昵称 -->
 <div class="card">
 <div class="section-title">{{ $t('profile.editNick') }}</div>
 <div class="nickname-edit">
 <input v-model.trim="newNickname" class="input" :disabled="savingNickname" :placeholder="$t('profile.placeholderNick')" maxlength="20" />
 <button class="btn btn-primary btn-sm" @click="updateNickname" :disabled="!newNickname.trim() || savingNickname" :aria-busy="savingNickname">{{ savingNickname ? $t('common.loading') : $t('common.save') }}</button>
 </div>
 </div>

 <!-- 语言切换 -->
 <div class="card">
 <div class="section-title">{{ $t('profile.langSwitch') }}</div>
 <div class="lang-switch-row">
 <button class="toggle-btn" :class="{ active: isZh }" @click="setLocale('zh')">{{ $t('profile.langZh') }}</button>
 <button class="toggle-btn" :class="{ active: !isZh }" @click="setLocale('en')">{{ $t('profile.langEn') }}</button>
 </div>
 </div>

 <!-- 生成线路配置（桌面端）：线路完全由用户自己配置，这里只做任务分配 -->
 <div v-if="isDesktop" class="card model-config-card">
 <div class="section-title">{{ $t('profile.aiConfig') }}</div>
 <div class="config-desc">{{ $t('desktop.profile.routeDesc') }}</div>
 <template v-if="localRoutes.length">
 <div class="form-group route-selector">
 <label for="desktop-default-route">{{ $t('desktop.profile.defaultRoute') }}</label>
 <select id="desktop-default-route" v-model="desktopRoutes.defaultRouteId" class="input select-input">
 <option v-for="route in localRoutes" :key="route.id" :value="route.id">{{ localRouteLabel(route) }}</option>
 </select>
 </div>
 <details class="role-routes-details" open>
 <summary>{{ $t('desktop.profile.taskRoutes') }}</summary>
 <div class="config-desc role-routes-desc">{{ $t('desktop.profile.taskRoutesDesc') }}</div>
 <div v-for="role in modelRoles" :key="role.key" class="form-group role-route-row">
 <label :for="`desktop-role-${role.key}`">{{ $t(`profile.${role.labelKey}`) }}</label>
 <select :id="`desktop-role-${role.key}`" v-model="desktopRoutes.taskRoutes[role.key]" class="input select-input">
 <option value="">{{ $t('desktop.profile.followDefault') }}</option>
 <option v-for="route in localRoutes" :key="route.id" :value="route.id">{{ localRouteLabel(route) }}</option>
 </select>
 </div>
 </details>
 <button class="btn btn-primary btn-block" style="margin-top:14px;" @click="saveDesktopRoutes">{{ $t('desktop.profile.saveAssign') }}</button>
 </template>
 <div v-else class="config-desc">{{ $t('desktop.profile.noRoutes') }}</div>
 <button class="btn btn-outline btn-block" style="margin-top:10px;" @click="router.push('/models')">{{ $t('desktop.profile.goModelRoutes') }}</button>
 <div v-if="configMsg" class="config-msg" :class="{ ok: configMsgOk }">{{ configMsg }}</div>
 </div>

 <!-- 模型配置（Web 端）：与桌面端一致，线路全部由用户自己填写，密钥只在服务端加密保存 -->
 <div v-if="!isDesktop" class="card model-config-card">
 <div class="section-title">{{ $t('profile.webModelTitle') }}</div>
 <div class="config-desc">{{ $t('profile.webModelDesc') }}</div>
 <div v-if="legacySystemAccount" class="config-desc notice">{{ $t('profile.systemRouteRetired') }}</div>

 <div class="form-group">
 <label for="custom-base-url">{{ $t('profile.customBaseUrl') }}</label>
 <input id="custom-base-url" v-model="customModel.baseUrl" class="input" :placeholder="$t('profile.customBaseUrlHint')" :disabled="savingConfig" autocomplete="off" spellcheck="false" />
 </div>
 <div class="form-group">
 <label for="custom-api-key">{{ $t('profile.customApiKey') }}</label>
 <input id="custom-api-key" v-model="customModel.apiKey" class="input" type="password" :placeholder="apiKeyConfigured ? $t('profile.customApiKeyKeep', { hint: apiKeyHint }) : $t('profile.customApiKeyHint')" :disabled="savingConfig" autocomplete="new-password" />
 </div>
 <div class="form-group">
 <label for="custom-writing-model">{{ $t('profile.customWritingModel') }}</label>
 <input id="custom-writing-model" v-model="customModel.writing" class="input" :disabled="savingConfig" spellcheck="false" />
 </div>
 <details class="role-routes-details">
 <summary>{{ $t('profile.customMoreModels') }}</summary>
 <div class="config-desc role-routes-desc">{{ $t('profile.customMoreModelsDesc') }}</div>
 <div v-for="role in customModelRoles" :key="role.key" class="form-group role-route-row">
 <label :for="`custom-${role.key}-model`">{{ $t(`profile.${role.labelKey}`) }}</label>
 <input :id="`custom-${role.key}-model`" v-model="customModel[role.key]" class="input" :disabled="savingConfig" spellcheck="false" />
 </div>
 </details>
 <details class="role-routes-details">
 <summary>{{ $t('profile.imageRouteTitle') }}</summary>
 <div class="config-desc role-routes-desc">{{ $t('profile.imageRouteDesc') }}</div>
 <div class="form-group">
 <label for="image-base-url">{{ $t('profile.imageBaseUrl') }}</label>
 <input id="image-base-url" v-model="imageRoute.baseUrl" class="input" :placeholder="$t('profile.imageBaseUrlHint')" :disabled="savingConfig" autocomplete="off" spellcheck="false" />
 </div>
 <div class="form-group">
 <label for="image-model-name">{{ $t('profile.imageModelName') }}</label>
 <input id="image-model-name" v-model="imageRoute.model" class="input" :placeholder="$t('profile.imageModelNameHint')" :disabled="savingConfig" spellcheck="false" />
 </div>
 <div class="form-group">
 <label for="image-api-key">{{ $t('profile.imageApiKey') }}</label>
 <input id="image-api-key" v-model="imageRoute.apiKey" class="input" type="password" :placeholder="imageKeyConfigured ? $t('profile.imageApiKeyKeep') : $t('profile.imageApiKeyHint')" :disabled="savingConfig" autocomplete="new-password" />
 </div>
 </details>
 <button class="btn btn-outline btn-block" style="margin-top:14px;" :disabled="testing || !customModel.baseUrl || !customModel.writing" :aria-busy="testing" @click="testCustomModel">
 {{ testing ? $t('common.loading') : $t('profile.testModel') }}
 </button>

 <button class="btn btn-primary btn-block" style="margin-top:14px;" :disabled="savingConfig || !customModel.baseUrl || !customModel.writing" :aria-busy="savingConfig" @click="saveConfig">
 {{ savingConfig ? $t('common.loading') : $t('profile.saveConfig') }}
 </button>
 <div v-if="configMsg" class="config-msg" :class="{ ok: configMsgOk }">{{ configMsg }}</div>
 </div>

 <!-- 退出登录 -->
 <button class="btn btn-outline btn-block logout-btn" @click="handleLogout">{{ $t('auth.logout') }}</button>
 </div>
 </div>
 </div>
</template>

<script setup>
import { ref, computed, onMounted, onActivated } from 'vue'
import { useRouter } from 'vue-router'
import { useAuthStore } from '../stores/auth'
import { useNovelStore } from '../stores/novel'
import { useI18n } from '../composables/useI18n'
import { readLocalModelConfig, writeLocalModelConfig, normalizeLocalConfig } from '../utils/modelOverride'

const router = useRouter()
const authStore = useAuthStore()
const novelStore = useNovelStore()
const { t, setLocale, $t } = useI18n()
const newNickname = ref('')

// 邀请
const inviteInfo = ref({ inviteCode: '', inviteCount: 0, inviteRewards: 0, inviteLink: '' })

const modelRoles = [
 { key: 'outline', labelKey: 'modelOutline' },
 { key: 'writing', labelKey: 'modelWriting' },
 { key: 'reasoning', labelKey: 'modelReasoning' },
 { key: 'polish', labelKey: 'modelPolish' },
]
const savingConfig = ref(false)
const savingNickname = ref(false)
const copyingInvite = ref(false)
const configMsg = ref('')
const configMsgOk = ref(false)

// ===== Web 端自备模型：存账号（密钥服务端加密），所有 AI 任务都走这份配置 =====
const customModel = ref({ baseUrl: '', apiKey: '', writing: '', outline: '', reasoning: '', polish: '' })
const apiKeyConfigured = ref(false)
const apiKeyHint = ref('')
const legacySystemAccount = ref(false)
const imageRoute = ref({ baseUrl: '', model: '', apiKey: '' })
const imageKeyConfigured = ref(false)
const testing = ref(false)
const customModelRoles = [
 { key: 'outline', labelKey: 'modelOutline' },
 { key: 'reasoning', labelKey: 'modelReasoning' },
 { key: 'polish', labelKey: 'modelPolish' },
]

// ===== 桌面端：线路完全由用户自己配置（本机），这里只负责"任务 → 线路"的分配 =====
const isDesktop = typeof window !== 'undefined' && Boolean(window.mnDesktop?.isDesktop)
const localRoutes = ref([])
const desktopRoutes = ref({
 defaultRouteId: '',
 taskRoutes: { outline: '', writing: '', reasoning: '', polish: '' },
})

function localRouteLabel(route) {
 return route?.name || route?.models?.writing || $t('profile.unnamedRoute')
}

function loadLocalRoutes() {
 if (!isDesktop) return
 const config = readLocalModelConfig()
 localRoutes.value = config?.routes || []
 desktopRoutes.value = {
 defaultRouteId: config?.defaultRouteId || localRoutes.value[0]?.id || '',
 taskRoutes: {
  outline: config?.taskRoutes?.outline || '',
  writing: config?.taskRoutes?.writing || '',
  reasoning: config?.taskRoutes?.reasoning || '',
  polish: config?.taskRoutes?.polish || '',
 },
 }
}

function saveDesktopRoutes() {
 configMsg.value = ''
 const config = readLocalModelConfig()
 if (!config?.routes?.length) {
 configMsg.value = $t('desktop.profile.errNoRoutes')
 configMsgOk.value = false
 return
 }
 // 复用共享模块的归一化：会自动纠正悬空的任务分配（指向已删除的线路）
 const next = normalizeLocalConfig({
 ...config,
 defaultRouteId: desktopRoutes.value.defaultRouteId,
 taskRoutes: desktopRoutes.value.taskRoutes,
 })
 if (!next) {
 configMsg.value = $t('desktop.profile.errIncomplete')
 configMsgOk.value = false
 return
 }
 if (!writeLocalModelConfig(next)) {
 configMsg.value = $t('desktop.profile.errIncomplete')
 configMsgOk.value = false
 return
 }
 loadLocalRoutes()
 configMsg.value = $t('desktop.profile.savedAssign')
 configMsgOk.value = true
}

// 统计
const stats = ref({ totalNovels: 0, totalWords: 0, completedNovels: 0, inProgressNovels: 0 })

onMounted(async () => {
 if (!authStore.isLoggedIn) return
 loadStats()
 loadModelConfig()
 loadLocalRoutes()
 if (!isDesktop) loadInviteInfo()
})

// 从 keep-alive 缓存重新激活时刷新数据
onActivated(() => {
 if (!authStore.isLoggedIn) return
 newNickname.value = ''
 configMsg.value = ''
 loadStats()
 loadLocalRoutes()
 if (!isDesktop) loadInviteInfo()
})

async function loadInviteInfo() {
 try {
 inviteInfo.value = await authStore.getInviteInfo()
 } catch {}
}


function copyToClipboard(text, label) {
 // 优先使用 Clipboard API（HTTPS 环境）
 if (navigator.clipboard && navigator.clipboard.writeText) {
 return navigator.clipboard.writeText(text).then(() => {
 alert($t('profile.copied', { label }))
}).catch(() => {
 return fallbackCopy(text, label)
 })
 } else {
 return fallbackCopy(text, label)
 }
}

function fallbackCopy(text, label) {
 const ta = document.createElement('textarea')
 ta.value = text
 ta.style.position = 'fixed'
 ta.style.left = '-9999px'
 ta.style.top = '-9999px'
 document.body.appendChild(ta)
 ta.select()
 ta.setSelectionRange(0, text.length)
 try {
 document.execCommand('copy')
 alert($t('profile.copied', { label }))
 } catch {
 // 全失败时引导用户手动复制
 prompt($t('profile.manualCopy'), text)
 }
 document.body.removeChild(ta)
 return Promise.resolve()
}

function copyInviteCode() {
 if (inviteInfo.value.inviteCode) {
 copyToClipboard(inviteInfo.value.inviteCode, $t('profile.inviteCode'))
 }
}

async function copyInviteLink() {
 if (!inviteInfo.value.inviteLink || copyingInvite.value) return
 copyingInvite.value = true
 try { await copyToClipboard(inviteInfo.value.inviteLink, $t('profile.inviteLink')) }
 finally { copyingInvite.value = false }
}

async function loadStats() {
 try { stats.value = await authStore.getUserStats() }
 catch (e) { console.error('Failed to load invite stats:', e) }
}

async function loadModelConfig() {
 try {
 const payload = await authStore.getModelConfig()
 const config = payload?.modelConfig || payload || {}
 legacySystemAccount.value = config.provider !== 'cloud'
 apiKeyConfigured.value = Boolean(config.apiKeyConfigured)
 apiKeyHint.value = config.apiKeyHint || ''
 // 只有自备云模型才回填：老账号若停在系统线路/本地 Ollama 上，把那些地址写进
 // 这个表单再保存，会得到一份地址能填上、密钥却为空的半成品配置。
 const stored = config.provider === 'cloud' ? config : {}
 customModel.value = {
  baseUrl: stored.baseUrl || '',
  apiKey: '',
  writing: stored.models?.writing || '',
  outline: stored.models?.outline || '',
  reasoning: stored.models?.reasoning || '',
  polish: stored.models?.polish || '',
 }
 // 生图线路与文本 provider 无关，账号里填过就回填，不管文本走哪条线路。
 const image = config.image?.models?.[0] || {}
 imageRoute.value = { baseUrl: image.baseUrl || '', model: image.model || '', apiKey: '' }
 imageKeyConfigured.value = Boolean(image.apiKeyConfigured)
} catch (e) { console.error('Failed to load model config:', e) }
}

async function saveConfig() {
 savingConfig.value = true; configMsg.value = ''
 try {
 const response = await authStore.saveModelConfig({
  provider: 'cloud',
  cloudBaseUrl: customModel.value.baseUrl,
  cloudApiKey: customModel.value.apiKey, // 留空 = 保持已保存的密钥不变
  cloudWritingModel: customModel.value.writing,
  cloudOutlineModel: customModel.value.outline,
  cloudReasoningModel: customModel.value.reasoning,
  cloudPolishModel: customModel.value.polish,
  imageBaseUrl: imageRoute.value.baseUrl,
  imageModel: imageRoute.value.model,
  imageApiKey: imageRoute.value.apiKey, // 留空 = 保持已保存的生图密钥不变
 })
 const savedConfig = response?.modelConfig || response || {}
 apiKeyConfigured.value = Boolean(savedConfig.apiKeyConfigured)
 apiKeyHint.value = savedConfig.apiKeyHint || ''
 customModel.value.apiKey = ''
 imageKeyConfigured.value = Boolean(savedConfig.image?.models?.[0]?.apiKeyConfigured)
 imageRoute.value.apiKey = ''
 legacySystemAccount.value = false
 configMsg.value = ' ' + t('profile.saved')
 configMsgOk.value = true
 } catch (e) {
 configMsg.value = ' ' + (e.response?.data?.message || e.message)
 configMsgOk.value = false
 }
 savingConfig.value = false
}

async function testCustomModel() {
 if (testing.value) return
 testing.value = true; configMsg.value = ''
 try {
  const res = await authStore.testModelConfig({
   baseUrl: customModel.value.baseUrl,
   apiKey: customModel.value.apiKey, // 留空时服务端自动用已保存的密钥
   model: customModel.value.writing,
  })
  configMsg.value = res?.ok
   ? ' ' + $t('profile.testModelOk', { message: res.message || '', latency: `${((res.latencyMs || 0) / 1000).toFixed(1)}s` })
   : ' ' + (res?.message || $t('profile.testModelFail'))
  configMsgOk.value = Boolean(res?.ok)
 } catch (e) {
  configMsg.value = ' ' + (e.response?.data?.message || e.message)
  configMsgOk.value = false
 }
 testing.value = false
}

function goToLogin() { router.push('/login') }
function goToRegister() { router.push('/register') }
async function updateNickname() {
 if (!newNickname.value.trim() || savingNickname.value) return
 savingNickname.value = true
 try { await authStore.updateProfile(newNickname.value.trim()); alert(t('profile.nickUpdated')) }
 catch (e) { alert(t('profile.nickFail') + (e.response?.data?.message || e.message)) }
 finally { savingNickname.value = false }
}
async function handleLogout() {
 authStore.logout()
 router.push('/login')
}
</script>

<style scoped>
.profile-page { padding-top: var(--header-height); }
.page-header {
 position: fixed; top: 0; left: 0; right: 0; height: var(--header-height);
 background: var(--card-bg); display: flex; align-items: center; justify-content: center;
 font-size: 16px; font-weight: 600; border-bottom: 1px solid var(--border-color); z-index: 100;
}
.profile-content { padding: 8px 0; }
.not-logged-in { text-align: center; padding: 40px 20px; }
.avatar-placeholder { font-size: 48px; }
.user-card { display: flex; align-items: center; gap: 14px; }
.avatar {
 width: 48px; height: 48px; border-radius: 50%;
 background: linear-gradient(135deg, var(--primary-color), var(--accent));
 color: white; display: flex; align-items: center; justify-content: center;
 font-size: 20px; font-weight: 700; flex-shrink: 0;
}
.user-info { flex: 1; min-width: 0; }
.user-name { font-size: 16px; font-weight: 600; color: var(--text-primary); }
.user-email { font-size: 12px; color: var(--text-light); margin-top: 2px; }
/* 邀请 */
.invite-card { text-align: center; border-color: var(--warning-border); background: linear-gradient(135deg, var(--accent-light), #fffaf0); }
.invite-stats { display: flex; gap: 20px; justify-content: center; margin: 12px 0; }
.invite-stat { display: flex; flex-direction: column; align-items: center; }
.invite-stat .stat-num { font-size: 22px; font-weight: 700; color: var(--primary-color); }
.invite-stat span:last-child { font-size: 11px; color: var(--text-light); }
.invite-code-row { display: flex; align-items: center; gap: 8px; justify-content: center; margin-bottom: 10px; }
.invite-label { font-size: 13px; color: var(--text-secondary); }
.invite-code { font-size: 18px; font-weight: 700; color: var(--primary-color); cursor: pointer; letter-spacing: 2px; }
.invite-code:hover { text-decoration: underline; }
.invite-qr { margin: 10px 0; }
.invite-qr img { border-radius: 8px; border: 1px solid var(--border-color); }
.invite-hint { font-size: 12px; color: var(--text-light); margin-top: 6px; }
.invite-hint strong { color: var(--primary-color); }

/* 语言切换 */
.lang-switch-row { display: flex; gap: 10px; }
.toggle-btn { flex: 1; padding: 10px; border: 2px solid var(--border-color); border-radius: 10px; font-size: 14px; font-weight: 600; background: #f8f8f8; cursor: pointer; font-family: inherit; transition: all 0.2s; }
.toggle-btn.active { border-color: var(--primary-color); background: var(--primary-light); }
.model-config-card { border: 1px solid var(--warning-border); }
.route-selector { margin-top: 14px; }
.role-routes-details { margin-top: 14px; border-top: 1px solid var(--border-color); padding-top: 12px; }
.role-routes-details summary { cursor: pointer; color: var(--primary-hover); font-size: 13px; font-weight: 600; }
.role-routes-desc { margin-top: 10px; margin-bottom: 12px; }
.role-route-row { margin-bottom: 12px; }
.config-desc { font-size: 12px; color: var(--text-light); margin-bottom: 12px; }
.config-desc.notice { color: var(--warning, #b45309); background: var(--accent-light); border-radius: 8px; padding: 10px 12px; }
.form-group { margin-bottom: 14px; }
.form-group label { display: block; font-size: 13px; font-weight: 500; color: var(--text-secondary); margin-bottom: 6px; }
.select-input { appearance: auto; cursor: pointer; }
.system-info { background: var(--accent-light); border-radius: 8px; padding: 14px; margin-bottom: 14px; border: 1px solid var(--warning-border); }
.system-info-icon { font-size: 24px; margin-bottom: 6px; }
.system-info div:not(:last-child) { margin-bottom: 4px; }
.system-info .system-price { font-size: 12px; color: var(--text-light); }
.system-info .system-balance { font-size: 13px; }
.model-list { margin-top: 10px; max-height: 160px; overflow-y: auto; border: 1px solid var(--border-color); border-radius: 8px; }
.model-item { padding: 8px 12px; cursor: pointer; font-size: 13px; border-bottom: 1px solid var(--border-color); transition: background 0.15s; }
.model-item:hover { background: #f5f5f5; }
.model-item:last-child { border-bottom: none; }
.model-name { color: var(--text-primary); font-weight: 500; }
.model-size { color: var(--text-light); font-size: 11px; margin-left: 8px; }
.model-error { color: var(--error-color); font-size: 12px; margin-top: 8px; }
.config-msg { margin-top: 10px; font-size: 14px; font-weight: 500; color: var(--error-color); }
.config-msg.ok { color: var(--success-color); }
.stats-grid { display: grid; grid-template-columns: repeat(4,1fr); gap: 8px; }
.stat-item { text-align: center; }
.stat-number { font-size: 18px; font-weight: 700; color: var(--primary-color); }
.stat-label { font-size: 12px; color: var(--text-light); margin-top: 2px; }
.nickname-edit { display: flex; gap: 8px; }
.nickname-edit .input { flex: 1; }
.nickname-edit .btn { flex-shrink: 0; }
.logout-btn { margin-top: 12px; color: var(--error-color); border-color: var(--error-color); }
.logout-btn:hover { background: #fff1f0; }
@keyframes fadeIn { from { opacity: 0; } to { opacity: 1; } }
</style>
