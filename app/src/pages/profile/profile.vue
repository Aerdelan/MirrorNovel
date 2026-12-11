<template>
  <view class="page-container">
    <view class="page-header"><text>我的</text></view>
    <view class="content">
      <view v-if="!authStore.isLoggedIn" class="card">
        <text>请先登录</text>
        <button class="btn btn-primary btn-block" @click="login">登录</button>
      </view>

      <view v-else>
        <view class="card">
          <text class="name">{{ authStore.user?.nickname || '书友' }}</text>
          <text>{{ authStore.user?.email }}</text>
        </view>

        <view class="card">
          <text class="title">创作统计</text>
          <view class="stats">
            <text>作品 {{ stats.totalNovels }}</text>
            <text>字数 {{ stats.totalWords }}</text>
            <text>已完成 {{ stats.completedNovels }}</text>
          </view>
        </view>

        <view class="card">
          <text class="title">模型配置（自备）</text>
          <text class="desc">填写你自己的模型接口，之后所有 AI 任务（大纲、正文、审稿、润色）都走这份配置。密钥保存在服务端并加密，界面只显示尾号。</text>
          <text v-if="legacyAccount" class="notice">平台代配的线路已停用，请先填写自己的接口地址与模型名称。</text>

          <view class="form-group">
            <text class="label">接口地址（OpenAI 兼容）</text>
            <input v-model.trim="form.baseUrl" class="input" type="text" placeholder="https://api.example.com/v1" :disabled="saving" />
          </view>

          <view class="form-group">
            <text class="label">API Key</text>
            <input v-model.trim="form.apiKey" class="input" type="text" password :disabled="saving"
              :placeholder="apiKeyConfigured ? `已保存（尾号 ${apiKeyHint}），留空表示不修改` : '填写你的 API Key，服务端加密保存'" />
          </view>

          <view class="form-group">
            <text class="label">写作模型（必填）</text>
            <input v-model.trim="form.writing" class="input" type="text" placeholder="如 deepseek-chat" :disabled="saving" />
          </view>

          <view class="link-row" @click="showMore = !showMore">
            <text class="link">{{ showMore ? '收起大纲 / 推理 / 润色模型' : '展开大纲 / 推理 / 润色模型（可选）' }}</text>
          </view>
          <view v-if="showMore">
            <view class="form-group">
              <text class="label">大纲模型</text>
              <input v-model.trim="form.outline" class="input" type="text" placeholder="留空则跟随写作模型" :disabled="saving" />
            </view>
            <view class="form-group">
              <text class="label">推理模型</text>
              <input v-model.trim="form.reasoning" class="input" type="text" placeholder="留空则跟随写作模型" :disabled="saving" />
            </view>
            <view class="form-group">
              <text class="label">润色模型</text>
              <input v-model.trim="form.polish" class="input" type="text" placeholder="留空则跟随写作模型" :disabled="saving" />
            </view>
          </view>

          <button class="btn btn-outline btn-block" :disabled="testing || !form.baseUrl || !form.writing" @click="testConnection">
            {{ testing ? '测试中…' : '测试连接' }}
          </button>
          <button class="btn btn-primary btn-block" :disabled="saving || !form.baseUrl || !form.writing" @click="saveModel">
            {{ saving ? '保存中…' : '保存配置' }}
          </button>
          <text v-if="message" class="msg" :class="{ ok: messageOk, error: !messageOk }">{{ message }}</text>
        </view>

        <button class="btn btn-outline btn-block" @click="logout">退出登录</button>
      </view>
    </view>
  </view>
</template>
<script setup>
import { onMounted, reactive, ref } from 'vue'
import { useAuthStore } from '../../stores/auth'

const authStore = useAuthStore()
const stats = ref({ totalNovels: 0, totalWords: 0, completedNovels: 0 })
const form = reactive({ baseUrl: '', apiKey: '', writing: '', outline: '', reasoning: '', polish: '' })
const showMore = ref(false)
const legacyAccount = ref(false)
const apiKeyConfigured = ref(false)
const apiKeyHint = ref('')
const saving = ref(false)
const testing = ref(false)
const message = ref('')
const messageOk = ref(false)

onMounted(async () => {
  if (!authStore.isLoggedIn) return
  const [summary, config] = await Promise.all([
    authStore.getUserStats().catch(() => stats.value),
    authStore.getModelConfig().catch(() => ({})),
  ])
  stats.value = summary || stats.value
  legacyAccount.value = config.provider !== 'cloud'
  apiKeyConfigured.value = Boolean(config.apiKeyConfigured)
  apiKeyHint.value = config.apiKeyHint || ''
  // 只有自备云模型才回填：老账号停在平台线路上时，那里没有可复用的地址与模型名
  const stored = config.provider === 'cloud' ? config : {}
  form.baseUrl = stored.baseUrl || ''
  form.writing = stored.models?.writing || ''
  form.outline = stored.models?.outline || ''
  form.reasoning = stored.models?.reasoning || ''
  form.polish = stored.models?.polish || ''
})

async function testConnection() {
  testing.value = true
  message.value = ''
  try {
    const res = await authStore.testModelConfig({ baseUrl: form.baseUrl, apiKey: form.apiKey, model: form.writing })
    messageOk.value = Boolean(res?.ok)
    const latency = res?.latencyMs ? `（${res.latencyMs}ms）` : ''
    message.value = `${res?.message || (res?.ok ? '连接成功' : '连接失败')}${latency}`
  } catch (error) {
    messageOk.value = false
    message.value = error.message || '测试失败'
  } finally {
    testing.value = false
  }
}

async function saveModel() {
  saving.value = true
  message.value = ''
  try {
    const res = await authStore.saveModelConfig({
      provider: 'cloud',
      cloudBaseUrl: form.baseUrl,
      cloudApiKey: form.apiKey,
      cloudWritingModel: form.writing,
      cloudOutlineModel: form.outline,
      cloudReasoningModel: form.reasoning,
      cloudPolishModel: form.polish,
    })
    const saved = res?.modelConfig || {}
    apiKeyConfigured.value = Boolean(saved.apiKeyConfigured)
    apiKeyHint.value = saved.apiKeyHint || ''
    // 密钥只在服务端加密保存，回显只有尾号，所以保存后立刻清空输入框
    form.apiKey = ''
    legacyAccount.value = saved.provider !== 'cloud'
    messageOk.value = true
    message.value = res?.message || '已保存'
  } catch (error) {
    messageOk.value = false
    message.value = error.message || '保存失败'
  } finally {
    saving.value = false
  }
}

function logout() {
  authStore.logout()
  uni.reLaunch({ url: '/pages/login/login' })
}

function login() {
  uni.navigateTo({ url: '/pages/login/login' })
}
</script>
<style scoped>
.page-container { padding-top: var(--header-height); }
.page-header { position: fixed; top: 0; left: 0; right: 0; height: var(--header-height); display: flex; align-items: center; justify-content: center; background: var(--card-bg); z-index: 1; }
.content { padding: 12px; }
.card { margin-bottom: 12px; display: grid; gap: 10px; }
.name, .title { font-weight: 700; }
.desc, .notice { font-size: 12px; color: var(--text-secondary); line-height: 1.6; }
.notice { padding: 10px 12px; border-radius: 8px; background: #fff7e6; color: #a86a17; }
.stats { display: flex; justify-content: space-between; font-size: 13px; }
.form-group { margin-bottom: 14px; }
.label { display: block; font-size: 13px; color: var(--text-secondary); margin-bottom: 6px; font-weight: 500; }
.link-row { padding: 6px 0 12px; }
.link { font-size: 13px; color: var(--primary-color); }
.msg { font-size: 13px; line-height: 1.6; }
.msg.ok { color: var(--primary-color); }
.msg.error { color: #d9534f; }
.btn-block { margin-top: 4px; }
</style>
