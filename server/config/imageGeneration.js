// 生图线路与文本模型同源：由用户在账号里自备（网页端「我的 → 模型配置」），
// 平台不再代配线路，所以这里没有"平台线路目录"，只负责把账号 modelConfig
// 还原成 imageService 需要的线路形状。
const ACCOUNT_IMAGE_MODEL_ID = 'account';
const ACCOUNT_IMAGE_ALIAS = '账号自备生图线路';
const IMAGE_MIN_INTERVAL_MS = 1500;

function cleanBaseUrl(value) {
  return String(value || '').trim().replace(/\/+$/, '');
}

function sameHost(a, b) {
  if (!a || !b) return false;
  try {
    return new URL(a).host === new URL(b).host;
  } catch {
    return false;
  }
}

function normalizeImageModel(model) {
  const baseUrl = cleanBaseUrl(model?.baseUrl);
  const name = String(model?.model || '').trim().slice(0, 120);
  const apiKey = String(model?.apiKey || '').trim();
  return {
    id: String(model?.id || ACCOUNT_IMAGE_MODEL_ID).slice(0, 40),
    alias: String(model?.alias || ACCOUNT_IMAGE_ALIAS).slice(0, 80),
    baseUrl,
    model: name,
    apiKey,
    configured: Boolean(baseUrl && name && apiKey),
  };
}

/**
 * 账号里的生图配置。密钥在库里是密文，这里原样带出，明文只在真正发请求时解一次。
 * 生图与文本同域名时沿用账号里的文本密钥，省得用户复制一遍；不同域名绝不带过去——
 * 那等于把 A 站的密钥发给 B 站。
 */
function accountImageConfig(modelConfig = {}) {
  const baseUrl = cleanBaseUrl(modelConfig?.imageBaseUrl);
  const name = String(modelConfig?.imageModel || '').trim().slice(0, 120);
  const textKey = String(modelConfig?.cloudApiKey || '').trim();
  const submittedKey = String(modelConfig?.imageApiKey || '').trim();
  const apiKey = submittedKey || (sameHost(baseUrl, cleanBaseUrl(modelConfig?.cloudBaseUrl)) ? textKey : '');
  const model = normalizeImageModel({
    id: ACCOUNT_IMAGE_MODEL_ID,
    alias: ACCOUNT_IMAGE_ALIAS,
    baseUrl,
    model: name,
    apiKey,
  });
  return { minIntervalMs: IMAGE_MIN_INTERVAL_MS, models: model.baseUrl && model.model && model.apiKey ? [model] : [] };
}

/**
 * 给前端回显用：永远不含密钥。即使只填了一半也返回这一条，
 * 界面上才能说清"差在哪"，而不是整个列表空掉。
 */
function toPublicImageConfig(modelConfig = {}) {
  const model = normalizeImageModel(accountImageConfig(modelConfig).models[0] || {
    baseUrl: cleanBaseUrl(modelConfig?.imageBaseUrl),
    model: modelConfig?.imageModel,
  });
  return {
    minIntervalMs: IMAGE_MIN_INTERVAL_MS,
    models: [{
      id: model.id,
      alias: model.alias,
      baseUrl: model.baseUrl,
      model: model.model,
      apiKeyConfigured: Boolean(model.apiKey),
      configured: model.configured,
    }],
  };
}

/**
 * 把请求体里的生图字段写进账号 modelConfig，规则与文本密钥一致：
 * 提交空密钥表示"保持原值"；接口地址或模型名被清空就连密钥一起丢掉，
 * 不在库里留一把不知道属于哪个主机的钥匙。
 * seal/open 由调用方注入，避免配置层反向依赖服务层。
 */
function applyImageInput(modelConfig = {}, body = {}, { seal, open } = {}) {
  const submitsBaseUrl = Object.prototype.hasOwnProperty.call(body, 'imageBaseUrl');
  const submitsModel = Object.prototype.hasOwnProperty.call(body, 'imageModel');
  const baseUrl = cleanBaseUrl(submitsBaseUrl ? body.imageBaseUrl : modelConfig.imageBaseUrl);
  const name = String(submitsModel ? body.imageModel : modelConfig.imageModel || '').trim().slice(0, 120);
  if (submitsBaseUrl && baseUrl && !/^https?:\/\//i.test(baseUrl)) {
    return { error: '生图接口地址需以 http:// 或 https:// 开头' };
  }
  const next = { ...modelConfig };
  if (baseUrl && name) {
    const plain = String(body.imageApiKey || '').trim() || open(modelConfig.imageApiKey || '');
    next.imageBaseUrl = baseUrl;
    next.imageModel = name;
    next.imageApiKey = plain ? seal(plain) : '';
  } else {
    next.imageBaseUrl = '';
    next.imageModel = '';
    next.imageApiKey = '';
  }
  return { modelConfig: next };
}

module.exports = {
  ACCOUNT_IMAGE_MODEL_ID,
  ACCOUNT_IMAGE_ALIAS,
  IMAGE_MIN_INTERVAL_MS,
  accountImageConfig,
  toPublicImageConfig,
  applyImageInput,
};
