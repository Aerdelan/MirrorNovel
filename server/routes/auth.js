const express = require('express');
const router = express.Router();
const User = require('../models/User');
const VerificationCode = require('../models/VerificationCode');
const {
  sendVerificationCode,
  startEmailHealthCheck,
  getEmailStatus,
} = require('../services/emailService');
const jwt = require('jsonwebtoken');
const { randomInt } = require('crypto');
const { codeResendSeconds } = require('../config/authPolicy');
const { text, normalizeEmail, validEmail, passwordError, consumeCode } = require('../services/authValidation');
const auth = require('../middleware/auth');
const {
  getPublicRoutes,
  getServerRoute,
  MODEL_ROLE_KEYS,
  toPublicModelConfig,
} = require('../config/modelCatalog');
const { seal, open } = require('../services/secretBox');
const { applyImageInput } = require('../config/imageGeneration');
const { getFriendlyErrorMessage, normalizeBaseUrl } = require('../services/aiService');

/**
 * 邮箱不可用时，是否把明文验证码回写到 HTTP 响应。
 * 默认关：开着它等于任何人调一次接口就能拿到验证码直接注册，甚至重置他人密码。
 * 本地排查需同时设 NODE_ENV=development 和 EMAIL_RETURN_CODE_ON_FAILURE=true。
 */
const RETURN_CODE_WHEN_EMAIL_DOWN = process.env.NODE_ENV === 'development' &&
  String(process.env.EMAIL_RETURN_CODE_ON_FAILURE || '').toLowerCase() === 'true';

// 启动时探测一次邮箱可用性。失败后由 emailService 的退避定时器自动重探并自愈，
// 不再像旧实现那样一次失败就闩死到进程重启。
startEmailHealthCheck();

/**
 * 统一构造验证码接口的响应。
 * emailSent 是给前端的硬标志：旧版不管服务端有没有真的发信都回一句“已发送”，
 * 前端又固定弹“请注意查收”，把降级完全掩盖住了。
 */
function buildCodeResponse({ sent, code, label }) {
  if (sent) return { message: `${label}验证码已发送到您的邮箱`, emailSent: true, retryAfter: codeResendSeconds };
  const reasons = { auth: '邮箱服务认证失败', timeout: '邮箱服务连接超时',
    tls: '邮箱服务安全连接失败', unreachable: '无法连接邮箱服务', network: '邮箱服务网络异常' };
  const reported = getEmailStatus?.().errorKind;
  const emailErrorKind = Object.hasOwn(reasons, reported) ? reported : 'unknown';
  return {
    message: `${label}验证码邮件发送失败${reasons[emailErrorKind] ? `（${reasons[emailErrorKind]}）` : ''}，请稍后重试或联系管理员`,
    emailSent: false,
    emailErrorKind,
    ...(RETURN_CODE_WHEN_EMAIL_DOWN ? { code } : {}),
  };
}

/** 明文离线验证码仅用于显式开启的本地开发模式。 */
function logOfflineCode(label, email, code) {
  console.log(`\n═══════════════════════════════════════`);
  console.log(`  📧 ${label}验证码（邮箱: ${email}）`);
  console.log(`  🔑 ${code}`);
  console.log(`  ⏰ 有效期 10 分钟`);
  console.log(`═══════════════════════════════════════\n`);
}

// 生成6位随机验证码
async function reserveCode(email, type) {
  const now = new Date();
  const verification = await VerificationCode.findOneAndUpdate({
    deliveryKey: `${type}:${email}`,
    createdAt: { $lte: new Date(now.getTime() - codeResendSeconds * 1000) },
  }, { $set: {
    email, type, code: randomInt(100000, 1000000).toString(), attempts: 0,
    createdAt: now, expiresAt: new Date(now.getTime() + 10 * 60 * 1000),
  } }, { upsert: true, new: true });
  // Remove pre-upgrade records only after reserving the unique delivery slot.
  await VerificationCode.deleteMany({ email, type, _id: { $ne: verification._id } });
  return verification;
}

async function respondCodeCooldown(email, type, res, recent) {
  const verification = recent || await VerificationCode.findOne({ email, type });
  const retryAfter = verification
    ? Math.max(1, Math.ceil((new Date(verification.createdAt).getTime() + codeResendSeconds * 1000 - Date.now()) / 1000))
    : 1;
  return res.set('Retry-After', String(retryAfter)).json({
    cooldown: true, retryAfter,
    message: '验证码正在发送或已发送，请稍候查收，无需重复获取',
  });
}

async function checkCodeCooldown(email, type, res) {
  const recent = await VerificationCode.findOne({ email, type, createdAt: { $gt: new Date(Date.now() - codeResendSeconds * 1000) } });
  if (!recent) return false;
  await respondCodeCooldown(email, type, res, recent);
  return true;
}

// 发送验证码
router.post('/send-code', async (req, res) => {
  try {
    const email = normalizeEmail(req.body?.email);
    if (!email) {
      return res.status(400).json({ message: '请输入邮箱地址' });
    }
    if (!validEmail(email)) return res.status(400).json({ message: '请输入有效的邮箱地址' });

    // 检查邮箱是否已注册
    const existingUser = await User.findOne({ email });
    if (existingUser) {
      return res.status(400).json({ message: '该邮箱已注册' });
    }
    if (await checkCodeCooldown(email, 'register', res)) return;

    const verificationCode = await reserveCode(email, 'register');
    const { code } = verificationCode;

    // 尝试发送邮件；失败只影响本次响应，健康状态由 emailService 统一维护
    // A failed background probe is advisory. The next user request must be
    // allowed to attempt delivery; otherwise transient probe failures block
    // every mailbox for up to five minutes despite a recovered SMTP server.
    {
      try {
        await sendVerificationCode(email, code, 'register');
        return res.json(buildCodeResponse({ sent: true, label: '注册' }));
      } catch (emailError) {
        console.error('注册验证码邮件发送失败:', emailError.message);
      }
    }

    if (RETURN_CODE_WHEN_EMAIL_DOWN) logOfflineCode('注册', email, code);
    if (!RETURN_CODE_WHEN_EMAIL_DOWN) await VerificationCode.deleteOne({ _id: verificationCode._id });
    res.json(buildCodeResponse({ sent: false, code, label: '注册' }));
  } catch (error) {
    if (error.code === 11000) return respondCodeCooldown(normalizeEmail(req.body?.email), 'register', res);
    console.error('发送验证码流程失败:', error);
    res.status(500).json({ message: '发送验证码失败，请稍后重试' });
  }
});

// 发送密码重置验证码
router.post('/send-reset-code', async (req, res) => {
  try {
    const email = normalizeEmail(req.body?.email);
    if (!email) return res.status(400).json({ message: '请输入邮箱地址' });
    if (!validEmail(email)) return res.status(400).json({ message: '请输入有效的邮箱地址' });

    const existingUser = await User.findOne({ email });
    // 不泄露邮箱是否存在；对不存在的邮箱返回与成功相同的提示。
    if (!existingUser) return res.json({ message: '如果该邮箱已注册，验证码将发送到您的邮箱' });
    if (await checkCodeCooldown(email, 'reset', res)) return;

    const verificationCode = await reserveCode(email, 'reset');
    const { code } = verificationCode;

    {
      try {
        await sendVerificationCode(email, code, 'reset');
        return res.json(buildCodeResponse({ sent: true, label: '密码重置' }));
      } catch (emailError) {
        console.error('密码重置邮件发送失败:', emailError.message);
      }
    }

    if (RETURN_CODE_WHEN_EMAIL_DOWN) logOfflineCode('密码重置', email, code);
    if (!RETURN_CODE_WHEN_EMAIL_DOWN) await VerificationCode.deleteOne({ _id: verificationCode._id });
    res.json(buildCodeResponse({ sent: false, code, label: '密码重置' }));
  } catch (error) {
    if (error.code === 11000) return respondCodeCooldown(normalizeEmail(req.body?.email), 'reset', res);
    console.error('发送密码重置验证码失败:', error);
    res.status(500).json({ message: '发送验证码失败，请稍后重试' });
  }
});

// 使用邮箱验证码设置新密码
router.post('/reset-password', async (req, res) => {
  try {
    const email = normalizeEmail(req.body?.email);
    const code = text(req.body?.code);
    const password = req.body?.password;
    if (!email || !code || !password) return res.status(400).json({ message: '请填写完整信息' });
    if (!validEmail(email)) return res.status(400).json({ message: '请输入有效的邮箱地址' });
    if (!/^\d{6}$/.test(code)) return res.status(400).json({ message: '请输入6位数字验证码' });
    const invalidPassword = passwordError(password);
    if (invalidPassword) return res.status(400).json({ message: invalidPassword });

    if (!await consumeCode(email, 'reset', code)) return res.status(400).json({ message: '验证码无效、已过期或尝试次数过多，请重新获取' });

    const user = await User.findOne({ email });
    if (!user) return res.status(400).json({ message: '验证码无效或已过期' });
    user.password = password;
    user.authVersion = (user.authVersion || 0) + 1;
    await user.save();
    res.json({ message: '密码重置成功' });
  } catch (error) {
    console.error('密码重置失败:', error);
    res.status(500).json({ message: '密码重置失败，请稍后重试' });
  }
});

// 注册
router.post('/register', async (req, res) => {
  try {
    const email = normalizeEmail(req.body?.email);
    const code = text(req.body?.code);
    const password = req.body?.password;
    const nickname = text(req.body?.nickname);
    const inviteCode = text(req.body?.inviteCode);

    if (!email || !password || !code) {
      return res.status(400).json({ message: '请填写完整信息' });
    }

    if (!validEmail(email)) return res.status(400).json({ message: '请输入有效的邮箱地址' });
    if (!/^\d{6}$/.test(code)) return res.status(400).json({ message: '请输入6位数字验证码' });
    const invalidPassword = passwordError(password);
    if (invalidPassword) return res.status(400).json({ message: invalidPassword });
    if (nickname.length > 20) return res.status(400).json({ message: '昵称不能超过20个字符' });

    // 检查邮箱是否已注册
    const existingUser = await User.findOne({ email });
    if (existingUser) {
      return res.status(400).json({ message: '该邮箱已注册' });
    }
    if (!await consumeCode(email, 'register', code)) return res.status(400).json({ message: '验证码无效、已过期或尝试次数过多，请重新获取' });

    // 创建用户
    let user = new User({
      email,
      password,
      nickname: nickname || '书友',
    });
    await user.save();

    // 处理邀请：注册时携带 inviteCode
    if (inviteCode) {
      try {
        const inviter = await User.findOne({ inviteCode });
        if (inviter && inviter._id.toString() !== user._id.toString()) {
          inviter.inviteCount = (inviter.inviteCount || 0) + 1;
          await inviter.save();
          user.invitedBy = inviter._id;
          await user.save();
          console.log(`[邀请] 用户 ${inviter.email} 获得新邀请`);
        }
      } catch (e) { console.error('[邀请] 处理失败:', e.message) }
    }

    // 生成JWT
    const token = jwt.sign(
      { userId: user._id, authVersion: user.authVersion || 0 },
      process.env.JWT_SECRET,
      { expiresIn: process.env.JWT_EXPIRES_IN || '7d' }
    );

    res.status(201).json({
      message: '注册成功',
      token,
      user: {
        id: user._id,
        email: user.email,
        nickname: user.nickname,
        avatar: user.avatar,
        role: user.role,
      },
    });
  } catch (error) {
    console.error('注册失败:', error);
    if (error.code === 11000 && error.keyPattern?.email) return res.status(400).json({ message: '该邮箱已注册' });
    res.status(500).json({ message: '注册失败' });
  }
});

// 登录
router.post('/login', async (req, res) => {
  try {
    const email = normalizeEmail(req.body?.email);
    const password = req.body?.password;

    if (!email || !password) {
      return res.status(400).json({ message: '请输入邮箱和密码' });
    }
    if (!validEmail(email) || typeof password !== 'string') return res.status(400).json({ message: '邮箱或密码错误' });

    let user = await User.findOne({ email });
    if (!user) {
      return res.status(400).json({ message: '邮箱或密码错误' });
    }

    const isMatch = await user.comparePassword(password);
    if (!isMatch) {
      return res.status(400).json({ message: '邮箱或密码错误' });
    }

    if (user.disabled) {
      return res.status(403).json({ message: '账号已被禁用，请联系管理员' });
    }

    // 更新最后登录时间
    user.lastLoginAt = new Date();
    await user.save();

    // 生成JWT
    const token = jwt.sign(
      { userId: user._id, authVersion: user.authVersion || 0 },
      process.env.JWT_SECRET,
      { expiresIn: process.env.JWT_EXPIRES_IN || '7d' }
    );

    res.json({
      message: '登录成功',
      token,
      user: {
        id: user._id,
        email: user.email,
        nickname: user.nickname,
        avatar: user.avatar,
        role: user.role,
      },
    });
  } catch (error) {
    console.error('登录失败:', error);
    res.status(500).json({ message: '登录失败' });
  }
});

// ====== 邀请信息 ======
router.get('/invite-info', auth, async (req, res) => {
  const user = req.user;
  const baseUrl = process.env.FRONTEND_URL || 'http://43.159.149.223:5173';
  res.json({
    inviteCode: user.inviteCode,
    inviteCount: user.inviteCount || 0,
    inviteLink: `${baseUrl}/register?invite=${user.inviteCode}`,
  });
});

// 获取用户信息
router.get('/profile', auth, async (req, res) => {
  res.json({
    user: {
      id: req.user._id,
      email: req.user.email,
      nickname: req.user.nickname,
      avatar: req.user.avatar,
      role: req.user.role,
      disabled: req.user.disabled,
      createdAt: req.user.createdAt,
      modelConfig: toPublicModelConfig(req.user.modelConfig),
      showAnnouncement: req.user.showAnnouncement,
    },
  });
});

// 更新昵称
router.put('/profile', auth, async (req, res) => {
  try {
    const { nickname } = req.body;
    if (nickname) {
      req.user.nickname = nickname;
      await req.user.save();
    }
    res.json({ message: '更新成功', nickname: req.user.nickname });
  } catch (error) {
    res.status(500).json({ message: '更新失败' });
  }
});

// ---- 模型配置 ----

// 获取模型配置
router.get('/model-config', auth, async (req, res) => {
  res.json({
    modelConfig: toPublicModelConfig(req.user.modelConfig),
    routes: getPublicRoutes(),
  });
});

// 保存模型配置
router.put('/model-config', auth, async (req, res) => {
  try {
    const { provider } = req.body;
    
    if (provider && !['default', 'system', 'ollama', 'cloud'].includes(provider)) {
      return res.status(400).json({ message: '无效的 provider' });
    }

    // 取前端所有字段
    const {
      ollamaBaseUrl, ollamaOutlineModel, ollamaWritingModel,
      ollamaPolishModel, ollamaReasoningModel,
      cloudOutlineModel, cloudWritingModel, cloudPolishModel, cloudReasoningModel,
    } = req.body;

    const config = { provider: provider || 'default' };
    if (config.provider === 'default' || config.provider === 'system') {
      const requestedRoute = String(req.body.routeId || 'normal_1');
      const route = getServerRoute(requestedRoute);
      if (route.id !== requestedRoute && route.alias !== requestedRoute) {
        return res.status(400).json({ message: '无效的线路' });
      }
      config.provider = 'system';
      config.routeId = route.id;
      const requestedRoleRoutes = req.body.roleRoutes && typeof req.body.roleRoutes === 'object'
        ? req.body.roleRoutes
        : (req.user.modelConfig?.roleRoutes || {});
      config.roleRoutes = {};
      for (const role of MODEL_ROLE_KEYS) {
        const requestedRole = String(requestedRoleRoutes[role] || '').trim();
        if (!requestedRole) {
          config.roleRoutes[role] = '';
          continue;
        }
        const roleRoute = getServerRoute(requestedRole);
        if (roleRoute.id !== requestedRole && roleRoute.alias !== requestedRole) {
          return res.status(400).json({ message: `无效的${role}线路` });
        }
        config.roleRoutes[role] = roleRoute.id;
      }
      // 无损切换：切回系统线路时保留已填的自定义模型字段，用户重新勾选
      // 「使用自定义模型」时不必重填。密钥保持密文原样转存，绝不回显明文。
      const previousConfig = req.user.modelConfig || {};
      if (previousConfig.cloudBaseUrl) {
        config.cloudBaseUrl = previousConfig.cloudBaseUrl;
        config.cloudApiKey = previousConfig.cloudApiKey;
        config.cloudOutlineModel = previousConfig.cloudOutlineModel || '';
        config.cloudWritingModel = previousConfig.cloudWritingModel || '';
        config.cloudPolishModel = previousConfig.cloudPolishModel || '';
        config.cloudReasoningModel = previousConfig.cloudReasoningModel || '';
      }
      if (previousConfig.ollamaBaseUrl) {
        config.ollamaBaseUrl = previousConfig.ollamaBaseUrl;
        config.ollamaOutlineModel = previousConfig.ollamaOutlineModel || '';
        config.ollamaWritingModel = previousConfig.ollamaWritingModel || '';
        config.ollamaPolishModel = previousConfig.ollamaPolishModel || '';
        config.ollamaReasoningModel = previousConfig.ollamaReasoningModel || '';
      }
    } else if (provider === 'ollama') {
      config.ollamaBaseUrl = ollamaBaseUrl || 'http://localhost:11434';
      config.ollamaOutlineModel = ollamaOutlineModel || '';
      config.ollamaWritingModel = ollamaWritingModel || '';
      config.ollamaPolishModel = ollamaPolishModel || '';
      config.ollamaReasoningModel = ollamaReasoningModel || '';
    } else if (provider === 'cloud') {
      // 用户自带模型（桌面端"存进账号"模式）：
      //  - 密钥加密后再入库，避免数据库备份/直连查询泄露明文；
      //  - 提交空密钥表示"保持原密钥不变"，而不是把它清空（前端只回显尾部提示）。
      const submittedBaseUrl = String(req.body.cloudBaseUrl || '').trim();
      if (submittedBaseUrl && !/^https?:\/\//i.test(submittedBaseUrl)) {
        return res.status(400).json({ message: '接口地址需以 http:// 或 https:// 开头' });
      }
      const submittedKey = String(req.body.cloudApiKey || '').trim();
      const existingKey = req.user.modelConfig?.cloudApiKey || '';
      const plainKey = submittedKey || open(existingKey);
      config.cloudBaseUrl = submittedBaseUrl;
      config.cloudApiKey = seal(plainKey);
      config.cloudOutlineModel = cloudOutlineModel || '';
      config.cloudWritingModel = cloudWritingModel || '';
      config.cloudPolishModel = cloudPolishModel || '';
      config.cloudReasoningModel = cloudReasoningModel || '';
      if (!config.cloudBaseUrl) return res.status(400).json({ message: '请填写模型接口地址' });
      if (!config.cloudWritingModel) return res.status(400).json({ message: '请至少填写写作模型名称' });
      // 同理保留系统线路选择：之后切回「系统模型」时，原来的线路/任务分配还在
      config.routeId = req.user.modelConfig?.routeId || 'normal_1';
      config.roleRoutes = { ...(req.user.modelConfig?.roleRoutes || {}) };
    }

    // 生图线路独立于文本 provider：换文本线路不该把用户填过的生图配置弄丢。
    const imageInput = applyImageInput(req.user.modelConfig || {}, req.body, { seal, open });
    if (imageInput.error) return res.status(400).json({ message: imageInput.error });
    config.imageBaseUrl = imageInput.modelConfig.imageBaseUrl;
    config.imageModel = imageInput.modelConfig.imageModel;
    config.imageApiKey = imageInput.modelConfig.imageApiKey;

    // 诊断：记录"谁把配置改成了什么线路来源"，便于排查"配了自定义模型却又走系统线路"
    // （只打 provider 与是否有自备地址，不含密钥）
    console.log(`[配置] ${req.user.email || req.user._id} 模型配置：${req.user.modelConfig?.provider || '空'} -> ${config.provider}${config.cloudBaseUrl ? ' (' + config.cloudBaseUrl + ')' : ''}`);
    req.user.modelConfig = config;
    await req.user.save();
    res.json({ message: '模型配置已保存', modelConfig: toPublicModelConfig(config) });
  } catch (error) {
    res.status(500).json({ message: '保存配置失败' });
  }
});

/**
 * 只更新生图线路。桌面端「模型线路」是本机配置、不落库，若让它走
 * PUT /model-config 整份覆盖，会顺手把账号的文本 provider 改成 cloud。
 */
router.put('/image-config', auth, async (req, res) => {
  try {
    const applied = applyImageInput(req.user.modelConfig || {}, req.body || {}, { seal, open });
    if (applied.error) return res.status(400).json({ message: applied.error });
    const { imageBaseUrl, imageModel, imageApiKey } = applied.modelConfig;
    req.user.modelConfig = { ...(req.user.modelConfig || {}), imageBaseUrl, imageModel, imageApiKey };
    await req.user.save();
    res.json({ message: '生图线路已保存', modelConfig: toPublicModelConfig(req.user.modelConfig) });
  } catch (error) {
    res.status(500).json({ message: '保存生图线路失败' });
  }
});

/**
 * 连通性测试：桌面端「模型线路」页填完 URL / Key / 模型后可直接验证，
 * 不必先跑一次真实生成才发现填错。服务端代发请求也顺便绕开了浏览器 CORS 限制。
 */
router.post('/model-config/verify', auth, async (req, res) => {
  // normalizeBaseUrl：用户把完整地址（含 /chat/completions）粘进来也不会拼成双层路径
  const baseUrl = normalizeBaseUrl(req.body?.baseUrl);
  let apiKey = String(req.body?.apiKey || '').trim();
  const model = String(req.body?.model || '').trim();
  // 未传密钥且账号里已保存过：用保存的密钥测试（前端只回显尾部提示，拿不到明文，
  // 所以「改了地址/模型但没重填密钥」的场景也能直接测）。
  if (!apiKey) {
    const sealedKey = req.user.modelConfig?.cloudApiKey || '';
    if (sealedKey) apiKey = open(sealedKey);
  }
  if (!baseUrl || !model) return res.status(400).json({ message: '请先填写接口地址与模型名称' });
  if (!/^https?:\/\//i.test(baseUrl)) return res.status(400).json({ message: '接口地址需以 http:// 或 https:// 开头' });

  const controller = new AbortController();
  // 免费模型负载高时，非流式的单次探测也可能超过 20 秒（曾实测 8.2s，20s 会被误判为配置错误）
  const timer = setTimeout(() => controller.abort(), 60000);
  const startedAt = Date.now();
  try {
    const response = await fetch(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
      },
      body: JSON.stringify({
        model,
        messages: [{ role: 'user', content: 'ping' }],
        max_tokens: 1,
        stream: false,
      }),
      signal: controller.signal,
    });
    const latencyMs = Date.now() - startedAt;
    const text = await response.text().catch(() => '');
    if (!response.ok) {
      const friendly = getFriendlyErrorMessage(response.status, text);
      return res.json({ ok: false, status: response.status, latencyMs, message: friendly });
    }
    // 少数网关用 200 返回错误体（例如账户余额不足）：只看状态码会误报"连接成功、模型可用"，
    // 用户接着去生成才会失败，非常难排查。
    if (!/"choices"/.test(text) && /"error"|insufficient|余额|额度/i.test(text)) {
      return res.json({ ok: false, status: response.status, latencyMs, message: getFriendlyErrorMessage(response.status, text) });
    }
    res.json({ ok: true, status: response.status, latencyMs, message: '连接成功，模型可用' });
  } catch (error) {
    const aborted = error.name === 'AbortError';
    res.json({
      ok: false,
      latencyMs: Date.now() - startedAt,
      message: aborted ? '连接超时（60 秒）：免费模型负载高时响应较慢，可稍后再试或换负载更低的模型' : `连接失败：${error.message}`,
    });
  } finally {
    clearTimeout(timer);
  }
});

// ---- 用户统计 ----
router.get('/stats', auth, async (req, res) => {
  try {
    const Novel = require('../models/Novel')
    const novels = await Novel.find({ userId: req.userId }).select('status currentWordCount')
    const totalNovels = novels.length
    const totalWords = novels.reduce((s, n) => s + (n.currentWordCount || 0), 0)
    const completedNovels = novels.filter(n => n.status === 'completed').length
    const inProgressNovels = novels.filter(n => n.status === 'generating' || n.status === 'paused').length
    res.json({ totalNovels, totalWords, completedNovels, inProgressNovels })
  } catch (error) {
    res.status(500).json({ message: '获取统计失败' })
  }
})

// 关闭公告
router.post('/dismiss-announcement', auth, async (req, res) => {
  req.user.showAnnouncement = false;
  await req.user.save();
  res.json({ ok: true });
});

// 检查是否显示公告
router.get('/announcement', auth, async (req, res) => {
  res.json({ show: req.user.showAnnouncement });
});

// 获取本地 Ollama 模型列表
router.get('/ollama/models', auth, async (req, res) => {
  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 5000);

    const response = await fetch('http://localhost:11434/api/tags', {
      signal: controller.signal,
    });
    clearTimeout(timeout);

    if (!response.ok) {
      throw new Error(`Ollama 返回 ${response.status}`);
    }

    const data = await response.json();
    const models = (data.models || data.models || []).map(m => ({
      name: m.name,
      size: m.size,
      modified: m.modified_at,
    }));
    res.json({ models });
  } catch (error) {
    if (error.name === 'AbortError') {
      return res.status(504).json({ message: 'Ollama 连接超时，请确认 Ollama 服务已启动' });
    }
    res.status(502).json({ message: '获取 Ollama 模型失败: ' + error.message });
  }
});

// POST 方式支持自定义 Ollama 地址（用于连接本机 Ollama）
router.post('/ollama/models', auth, async (req, res) => {
  try {
    const baseUrl = req.body.baseUrl || 'http://localhost:11434';
    const apiUrl = `${baseUrl.replace(/\/+$/, '')}/api/tags`;

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 5000);

    const response = await fetch(apiUrl, { signal: controller.signal });
    clearTimeout(timeout);

    if (!response.ok) {
      throw new Error(`Ollama 返回 ${response.status}`);
    }

    const data = await response.json();
    const models = (data.models || []).map(m => ({
      name: m.name,
      size: m.size,
      details: { size: m.size },
    }));
    res.json({ models });
  } catch (error) {
    if (error.name === 'AbortError') {
      return res.status(504).json({ message: `连接 ${baseUrl || 'localhost:11434'} 超时` });
    }
    res.status(502).json({ message: `获取 Ollama 模型失败 (${baseUrl}): ${error.message}` });
  }
});

module.exports = router;
