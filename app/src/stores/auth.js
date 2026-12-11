import { defineStore } from 'pinia'
import { ref, computed } from 'vue'
import api from '../api'

function safeGet(key) {
  try {
    const v = typeof uni !== 'undefined' && uni.getStorageSync
      ? uni.getStorageSync(key)
      : localStorage.getItem(key)
    if (!v || v === 'undefined' || v === 'null') return null
    try { return JSON.parse(v) } catch { return v }
  } catch { return null }
}

function safeSet(key, val) {
  const str = typeof val === 'string' ? val : JSON.stringify(val)
  if (typeof uni !== 'undefined' && uni.setStorageSync) {
    uni.setStorageSync(key, str)
  } else {
    localStorage.setItem(key, str)
  }
}

function safeRemove(key) {
  if (typeof uni !== 'undefined' && uni.removeStorageSync) {
    uni.removeStorageSync(key)
  } else {
    localStorage.removeItem(key)
  }
}

// 线路一律由用户自备，客户端不再维护"平台线路"名单。服务端返回的公开视图只含
// 接口地址、是否已配密钥与尾号提示，绝不含密钥明文。
function sanitizeUserData(userData) {
  if (!userData || typeof userData !== 'object') return userData
  const { modelConfig, ...publicUser } = userData
  return publicUser
}

export const useAuthStore = defineStore('auth', () => {
  const cachedUser = sanitizeUserData(safeGet('user'))
  const user = ref(cachedUser)
  const token = ref(safeGet('token') || '')

  if (cachedUser) safeSet('user', cachedUser)

  const isLoggedIn = computed(() => !!token.value)

  function setAuth(userData, authToken) {
    const publicUser = sanitizeUserData(userData)
    user.value = publicUser
    token.value = authToken
    safeSet('user', publicUser)
    safeSet('token', authToken)
  }

  function clearAuth() {
    user.value = null
    token.value = ''
    safeRemove('user')
    safeRemove('token')
  }

  async function login(email, password) {
    const res = await api.post('/auth/login', { email, password })
    setAuth(res.user, res.token)
    return { ...res, user: user.value }
  }

  async function register(email, password, code, nickname, inviteCode) {
    const res = await api.post('/auth/register', { email, password, code, nickname, inviteCode })
    setAuth(res.user, res.token)
    return { ...res, user: user.value }
  }

  async function sendCode(email) {
    return api.post('/auth/send-code', { email })
  }

  async function getProfile() {
    const requestedToken = token.value
    const res = await api.get('/auth/profile')
    if (requestedToken !== token.value) return res
    user.value = sanitizeUserData(res.user)
    safeSet('user', user.value)
    return { ...res, user: user.value }
  }

  async function updateNickname(nickname) {
    const res = await api.put('/auth/profile', { nickname })
    if (user.value) {
      user.value.nickname = nickname
      safeSet('user', user.value)
    }
    return res
  }

  async function getModelConfig() {
    const res = await api.get('/auth/model-config')
    return res?.modelConfig || {}
  }

  async function saveModelConfig(payload) {
    return api.put('/auth/model-config', payload)
  }

  async function testModelConfig(payload) {
    return api.post('/auth/model-config/verify', payload)
  }

  async function getUserStats() {
    return api.get('/auth/stats')
  }

  async function getInviteInfo() {
    return api.get('/auth/invite-info')
  }

  async function checkAnnouncement() {
    try {
      const res = await api.get('/auth/announcement')
      return res.show
    } catch { return false }
  }

  async function dismissAnnouncement() {
    await api.post('/auth/dismiss-announcement')
    if (user.value) {
      user.value.showAnnouncement = false
      safeSet('user', user.value)
    }
  }

  function logout() {
    clearAuth()
  }

  return {
    user, token, isLoggedIn,
    login, register, sendCode, getProfile, updateNickname,
    getModelConfig, saveModelConfig, testModelConfig,
    getUserStats, getInviteInfo,
    checkAnnouncement, dismissAnnouncement,
    logout, setAuth, clearAuth,
  }
})
