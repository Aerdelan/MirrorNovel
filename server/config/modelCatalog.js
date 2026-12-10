const { open, hintOf } = require('../services/secretBox');
const { toPublicImageConfig } = require('./imageGeneration');

const MODEL_ROUTE_DEFINITIONS = Object.freeze([
  { id: 'normal_1', alias: '普通线路模型一', envPrefix: 'MODEL_NORMAL_1' },
  { id: 'normal_2', alias: '普通线路模型二', envPrefix: 'MODEL_NORMAL_2' },
  { id: 'advanced_1', alias: '高级线路模型一', envPrefix: 'MODEL_ADVANCED_1' },
  { id: 'vip', alias: 'VIP线路模型', envPrefix: 'MODEL_VIP' },
  { id: 'svip', alias: 'SVIP线路模型', envPrefix: 'MODEL_SVIP' },
]);

const DEFAULT_ROUTE_ID = 'normal_1';
const MODEL_ROLE_KEYS = Object.freeze(['outline', 'writing', 'reasoning', 'polish']);

// The catalog is read synchronously by every generation request. Keep the
// database-backed override in process memory so an admin change takes effect
// without requiring a process restart.
let runtimeOverrides = null;

function normalizeOverrides(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  return Object.keys(value).reduce((result, id) => {
    const route = value[id];
    if (!route || typeof route !== 'object' || Array.isArray(route)) return result;
    result[id] = {
      baseUrl: String(route.baseUrl || '').trim(),
      apiKey: String(route.apiKey || '').trim(),
      model: String(route.model || '').trim(),
    };
    return result;
  }, {});
}

function parseOverrides(env) {
  if (!env.MODEL_CATALOG_JSON) return {};
  try {
    const parsed = JSON.parse(env.MODEL_CATALOG_JSON);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch (error) {
    console.warn('[Model] MODEL_CATALOG_JSON 不是合法 JSON，已忽略:', error.message);
    return {};
  }
}

function createModelCatalog(env = process.env) {
  const overrides = runtimeOverrides || parseOverrides(env);
  // 智谱遗留兜底（AI_API_BASE/AI_API_KEY/AI_MODEL）已按线路体系重构移除：
  // 服务器默认线路只允许两个来源——admin 管理端配置（runtimeOverrides）或
  // 各档位环境变量（MODEL_NORMAL_1_* 等）；都没有时线路就是空配置，
  // 由 aiService 在落默认线路前抛出明确的"未配置"错误，而不是悄悄打智谱。
  return MODEL_ROUTE_DEFINITIONS.map((definition) => {
    const override = overrides[definition.id] || {};
    const prefix = definition.envPrefix;
    return Object.freeze({
      id: definition.id,
      alias: definition.alias,
      baseUrl: override.baseUrl || env[`${prefix}_BASE_URL`] || '',
      apiKey: override.apiKey || env[`${prefix}_API_KEY`] || '',
      model: override.model || env[`${prefix}_MODEL`] || '',
    });
  });
}

function setCatalogOverrides(value) {
  runtimeOverrides = normalizeOverrides(value);
  // Keep the environment value in sync for code which still reads it
  // directly, and for consistency with the startup loading path.
  process.env.MODEL_CATALOG_JSON = JSON.stringify(runtimeOverrides);
  return runtimeOverrides;
}

function resolveRouteId(value, catalog = createModelCatalog()) {
  const requested = String(value || '').trim();
  const match = catalog.find((route) => route.id === requested || route.alias === requested);
  return match ? match.id : DEFAULT_ROUTE_ID;
}

function getServerRoute(value, catalog = createModelCatalog()) {
  const routeId = resolveRouteId(value, catalog);
  return catalog.find((route) => route.id === routeId) || catalog[0];
}

function getPublicRoutes(catalog = createModelCatalog()) {
  // 一并返回真实模型名：前端默认用"用户实际在用的模型名"作为线路显示名，
  // 不再暴露"普通/VIP"这类内部档位叫法（那组别名只作为兜底）。
  // 只回 id / alias / model，绝不回 baseUrl 与 apiKey。
  return catalog.map((route) => ({
    id: route.id,
    alias: route.alias,
    model: String(route.model || ''),
  }));
}

function toPublicRoleRoutes(roleRoutes, catalog = createModelCatalog()) {
  const source = roleRoutes && typeof roleRoutes === 'object' ? roleRoutes : {};
  return MODEL_ROLE_KEYS.reduce((result, role) => {
    const value = String(source[role] || '').trim();
    if (!value) { result[role] = ''; return result; }
    const route = catalog.find((candidate) => candidate.id === value || candidate.alias === value);
    result[role] = route ? route.id : '';
    return result;
  }, {});
}

function toProviderModelView(modelConfig, catalog = createModelCatalog()) {
  const provider = modelConfig?.provider || 'default';
  if (provider === 'default' || provider === 'system') {
    const route = getServerRoute(modelConfig?.routeId, catalog);
    return {
      provider: 'system',
      routeId: route.id,
      routeAlias: route.alias,
      roleRoutes: toPublicRoleRoutes(modelConfig?.roleRoutes, catalog),
    };
  }
  // 用户自带模型配置：只回传"是否已配置 + 尾部提示"，绝不回传密钥明文，
  // 否则任何一次 /profile 或 /model-config 返回都会把密钥暴露给前端与日志。
  if (provider === 'cloud') {
    return {
      provider: 'cloud',
      managed: false,
      baseUrl: String(modelConfig.cloudBaseUrl || ''),
      apiKeyConfigured: Boolean(modelConfig.cloudApiKey),
      apiKeyHint: hintOf(open(modelConfig.cloudApiKey)),
      models: {
        outline: String(modelConfig.cloudOutlineModel || ''),
        writing: String(modelConfig.cloudWritingModel || ''),
        reasoning: String(modelConfig.cloudReasoningModel || ''),
        polish: String(modelConfig.cloudPolishModel || ''),
      },
    };
  }
  if (provider === 'ollama') {
    return {
      provider: 'ollama',
      managed: false,
      baseUrl: String(modelConfig.ollamaBaseUrl || ''),
      models: {
        outline: String(modelConfig.ollamaOutlineModel || ''),
        writing: String(modelConfig.ollamaWritingModel || ''),
        reasoning: String(modelConfig.ollamaReasoningModel || ''),
        polish: String(modelConfig.ollamaPolishModel || ''),
      },
    };
  }
  return { provider, managed: false };
}

// 生图线路与文本 provider 无关，所以不管账号走哪条文本线路都要回显：
// 用户可能文本用本地 Ollama、生图用自己买的接口。密钥依旧只给尾号。
function toPublicModelConfig(modelConfig, catalog = createModelCatalog()) {
  return { ...toProviderModelView(modelConfig, catalog), image: toPublicImageConfig(modelConfig) };
}

module.exports = {
  MODEL_ROUTE_DEFINITIONS,
  DEFAULT_ROUTE_ID,
  createModelCatalog,
  setCatalogOverrides,
  resolveRouteId,
  getServerRoute,
  getPublicRoutes,
  MODEL_ROLE_KEYS,
  toPublicRoleRoutes,
  toPublicModelConfig,
};
