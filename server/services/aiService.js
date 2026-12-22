const novelTypes = require('../config/novelTypes');
const deslop = require('../config/deslop');
const { hasAcceptableRewriteLength, buildRewriteReviewPrompt } = require('./rewriteReview');
const { resolveGenreContract } = require('../config/genreContracts');
const { getServerRoute } = require('../config/modelCatalog');
const { getRequestModelConfig } = require('./requestContext');
const { buildSemanticContext, renderSemanticContext } = require('./semanticMemory');
const { createChapterContinuationWriter } = require('./chapterStreamRecovery');
const { getClosingWindowStart } = require('./storyState');
const { normalizeTargetChapterCount } = require('./bookChapterCount');
const {
  resolveThinkingPolicy,
  thinkingFieldCandidates,
  enableThinking,
  tightenThinking,
  describeThinkingPolicy,
} = require('./thinkingPolicy');

// 正文输出的最小可用预算：低于这个值任何任务都写不出有效内容。
const MIN_CONTENT_TOKENS = 256;

// 思考失控后的二次收紧手段：部分线路（如智谱 GLM）的 thinking 字段只支持
// enabled/disabled，没有可调的预算数字，光压缩预算对请求没有实际影响。
// 此时在系统提示里追加"简明思考"要求，是唯一能真正缩短思考的杠杆。
const BRIEF_THINKING_NOTE = '\n\n【思考要求】如需思考，请保持简洁：先给结论再列必要依据，不要反复自我论证或复述题目；思考结束请立即开始输出正文。';

// ===== 风格光谱六轴（style axes） =====
// 每轴 1-5。数值只描述"风格落在光谱哪一端"，不直接等同质量好坏。
// 优先级：人格 axes > 风格基调标签(tones) > 题材/子类型默认 axes，由 mergeAxes 依传入顺序合并。
const STYLE_AXES = {
  temperature: { label: '叙述温度', low: '冷峻克制、留白多、少抒情', high: '温热外放、情感直给' },
  diction: { label: '语言密度', low: '素白简劲、动词优先、少形容', high: '浓丽铺陈、意象密集、修饰丰富' },
  narrator: { label: '叙述者姿态', low: '隐形在场、不介入、不评论', high: '介入张扬、可议论/吐槽/与读者互动' },
  pacing: { label: '叙事节奏', low: '短促紧绷、场景切碎、推进快', high: '舒缓绵长、从容铺展、细描慢写' },
  humor: { label: '幽默许可', low: '正剧无谐、极少玩笑', high: '高频谐趣、梗与反差常见' },
  emotion: { label: '情绪表达', low: '内敛、靠潜台词与动作', high: '直抒浓烈、允许情绪外溢' },
};
const STYLE_AXIS_KEYS = Object.keys(STYLE_AXES);

/** 把任意来源的 axes 规范化为 { 轴: 1-5 整数 }；无有效值返回 null。 */
function normalizeAxes(axes) {
  if (!axes || typeof axes !== 'object') return null;
  const out = {};
  let any = false;
  for (const key of STYLE_AXIS_KEYS) {
    const v = Number(axes[key]);
    if (Number.isFinite(v)) {
      out[key] = Math.max(1, Math.min(5, Math.round(v)));
      any = true;
    }
  }
  return any ? out : null;
}

/** 合并多份 axes：按传入顺序，靠后的来源逐轴覆盖靠前（用于 人格>tones>题材 优先级）。 */
function mergeAxes(...sources) {
  const merged = {};
  for (const src of sources) {
    const n = normalizeAxes(src);
    if (!n) continue;
    Object.assign(merged, n);
  }
  return Object.keys(merged).length ? merged : null;
}

/** 单轴取值的文字描述。 */
function describeStyleAxis(key, value) {
  const def = STYLE_AXES[key];
  if (!def || !Number.isFinite(value)) return '';
  if (value <= 2) return `${def.low}（偏低，${value}/5）`;
  if (value >= 4) return `${def.high}（偏高，${value}/5）`;
  return `居中略偏${value < 3 ? def.low : def.high}（${value}/5）`;
}

/**
 * 渲染"本书风格档案"块。无有效轴时返回空串（向后兼容：旧人格/旧类型不带 axes 时不注入档案）。
 * 该块声明为最高风格权威，工艺指南与去AI味底线只能在档案许可范围内适用。
 */
function buildStyleProfileBlock(axes) {
  const n = normalizeAxes(axes);
  if (!n) return '';
  const lines = STYLE_AXIS_KEYS.map(k => describeStyleAxis(k, n[k])).filter(Boolean);
  if (!lines.length) return '';
  return `【本书风格档案 — 最高风格权威】
本书文风以下列六轴为准，全篇保持一致：
${lines.map(l => `◇ ${l}`).join('\n')}
下方通用叙事工艺指南与去AI味底线，只在上述档案许可的范围内适用；绝不可借"去AI味"或"写作规范"之名，把本书拉回与本档案相反的统一克制腔。`;
}


/**
 * 接口地址归一化：允许用户把完整的请求地址粘进"接口地址"。
 * 生成时会自动在末尾补 /chat/completions，若用户已经带上，就会拼成
 * .../chat/completions/chat/completions → 上游直接 404（真实踩过）。
 */
function normalizeBaseUrl(baseUrl) {
  return String(baseUrl || '')
    .trim()
    .replace(/\/+$/, '')
    .replace(/\/chat\/completions$/i, '')
    .replace(/\/+$/, '');
}

/**
 * 配置/额度类错误：重试不会自愈，只会让用户多等几秒（两次重试 = 1s + 2s）
 * 并掩盖真正原因。命中时返回可直接展示的中文提示，否则返回 null（属可重试的临时故障）。
 */
function describeConfigError(message) {
  const text = String(message || '');
  if (/balance is insufficient|insufficient[_ ]?balance|insufficient_quota|insufficient funds|quota exceeded|exceeded your current quota|余额不足|余额.*不足|额度已用完|欠费/i.test(text)) {
    return '上游账户余额/额度不足：请为该线路充值，或换一条可用线路（重试不会恢复）';
  }
  if (/invalid api key|incorrect api key|invalid_api_key|unauthorized|authentication/i.test(text)) {
    return 'AI 服务认证失败，请检查该线路的 API Key 是否正确';
  }
  if (/model not found|does not exist|unknown model|not found|404/i.test(text)) {
    return '找不到该模型或接口地址有误（404）：请核对「接口地址」与「模型名」';
  }
  return null;
}

/**
 * 上游是否"拒绝思考/推理参数"。
 * 各家措辞差异极大：英文 unknown/unsupported/not support、中文"当前模型不支持该能力：reasoning"，
 * 甚至只报参数名不给动词。统一在这里判定 =「同时命中参数名 + 拒绝语义」，
 * 避免把无关的 400（如 max_tokens 参数非法）也误判成思考问题。
 */
const THINKING_FIELD_HINT = /thinking|reasoning|budget_tokens|enable_thinking|思考|推理/i;
const THINKING_REJECT_HINT = /unknown|unsupported|not\s+support|does\s+not\s+support|unrecognized|invalid|不支持|无效|无法识别|能力/i;

function isThinkingParamRejected(errorText) {
  const text = String(errorText || '');
  return THINKING_FIELD_HINT.test(text) && THINKING_REJECT_HINT.test(text);
}

/** 已探明"该线路 + 模型不接受思考字段"的缓存（key = baseUrl|model），后续请求直接不带 */
const thinkingRejectedCache = new Set();
function thinkingRejectedKey(config) {
  return `${config?.baseUrl || ''}|${config?.model || ''}`.toLowerCase();
}

/**
 * 将 AI API 错误转换为对用户友好的提示
 */
function getFriendlyErrorMessage(statusCode, errorBody) {
  // 尝试解析 JSON 错误体
  let errorCode = '';
  let apiMessage = '';
  try {
    const parsed = JSON.parse(errorBody);
    errorCode = parsed.error?.code || parsed.code || '';
    apiMessage = parsed.error?.message || parsed.message || '';
  } catch {}

  // 余额/额度不足（中转网关常见，如 "Sorry, your account balance is insufficient"）：
  // 与状态码无关，必须优先识别并说清楚，否则用户只会看到"生成莫名其妙停了"。
  if (/balance is insufficient|insufficient[_ ]?balance|insufficient_quota|insufficient funds|quota exceeded|余额不足|余额.*不足|额度已用完|欠费/i.test(`${apiMessage} ${errorBody}`)) {
    return '上游账户余额/额度不足：请为该线路充值，或换一条可用线路';
  }

  // 内容审核拦截（悬疑灵异/恐怖等题材常见）：与状态码无关，优先识别
  if (/flagged|usage policy|content policy|invalid prompt|moderation/i.test(apiMessage)) {
    return '本次内容被 AI 服务的内容审核拦截（悬疑灵异、恐怖等题材常见）。可尝试：直接重试、更换模型/线路，或调整大纲与世界观设定后再生成';
  }

  // 429 频率限制
  if (statusCode === 429) {
    if (apiMessage.includes('访问量过大') || apiMessage.includes('rate limit') || apiMessage.includes('too many')) {
      return 'AI 服务当前访问量过大，请稍后重试（建议等待 1-2 分钟）';
    }
    if (apiMessage.includes('余额') || apiMessage.includes('quota') || apiMessage.includes('credit')) {
      return 'AI 服务额度已用完，请检查模型提供商配置';
    }
    return 'AI 服务请求过于频繁，请稍后再试';
  }

  // 402 支付要求：网关直接判定额度不足（AMD Radeon Cloud 免费模型额度用尽就是这个）
  if (statusCode === 402) {
    return `上游账户额度不足（HTTP 402）：请到模型提供方查看免费额度/代币是否用尽，或更换线路${apiMessage ? `（上游原文：${apiMessage}）` : ''}`;
  }

  // 503 服务不可用
  if (statusCode === 503) {
    return 'AI 服务暂时不可用，请稍后重试';
  }

  // 401/403 认证问题
  if (statusCode === 401 || statusCode === 403) {
    return 'AI 服务认证失败，请检查 API Key 配置';
  }

  // 400 请求错误
  if (statusCode === 400) {
    // 优先判"思考/推理参数被拒"：这类消息里也常带 not supported，
    // 必须先于下面"模型不在目录"判定，否则会被误归类。
    if (isThinkingParamRejected(apiMessage)) {
      return '该线路不支持当前思考参数（400）：系统已自动降级为不带思考重试；若反复出现，请为该线路关闭深度思考';
    }
    // 模型名不在目录里（如 AMD 网关对未知模型返回 "Requested model xxx not supported"）
    if (/requested model|model[^,;]{0,40}(not found|not supported|does not exist|unsupported)|unknown model|模型[^,;]{0,20}(不存在|不支持)/i.test(apiMessage)) {
      return `该模型不在可用目录里（400）：请核对「模型名」是否与提供方控制台完全一致${apiMessage ? `（上游原文：${apiMessage}）` : ''}`;
    }
    if (apiMessage.includes('context length') || apiMessage.includes('token limit') || apiMessage.includes('maximum')) {
      return '文本过长，超出 AI 模型处理限制，请缩短内容后重试';
    }
    return `AI 请求参数有误：${apiMessage || '请检查配置'}`;
  }

  // 500/502 服务器错误
  if (statusCode >= 500) {
    return 'AI 服务器内部错误，请稍后重试';
  }

  // 有 API 返回的具体消息就用它
  if (apiMessage) return apiMessage;
  if (errorCode) return `AI 服务错误（代码 ${errorCode}）`;

  return `AI 服务请求失败（${statusCode}），请稍后重试`;
}

/**
 * 估算 token 消耗（中文字符 ≈ 1.5 token，英文 ≈ 0.3 token）
 */
function countTokens(text) {
  if (!text) return 0;
  let tokens = 0;
  for (const ch of text) {
    if (/[\u4e00-\u9fff]/.test(ch)) {
      tokens += 1.5; // 中文
    } else if (/[a-zA-Z0-9]/.test(ch)) {
      tokens += 0.3;  // 英文/数字
    } else {
      tokens += 0.5; // 标点/空格
    }
  }
  return Math.ceil(tokens);
}

/**
 * 构建小说生成系统提示词（支持男女频区分 + 写作人格注入）
 * @param {string} novelTypeId - 类型 ID
 * @param {string} [gender] - 'male' | 'female' | 'unisex'
 * @param {object} [persona] - 写作人格（WritingPersona 文档或等价对象）
 *   - voice: 作者声线
 *   - tone:  语气与节奏
 *   - rules: 题材约束与人物声音规则
 *   - vocab: 推荐/禁用词表
 *   - overrideDeslop: 是否用 rules 接管默认 deslop 策略
 *   - name:  人格名称（仅用于日志）
 *
 * 注入策略（Q1 方案：替换声线 + 允许覆盖 deslop）：
 *   - persona 提供时，用其 voice/tone/rules 替换硬编码的"作者声线+写作要求"段
 *   - 题材信息（type.name/keywords/outline/aiWordBank）始终保留，因为这是题材元数据而非人格
 *   - overrideDeslop=false（默认）时，仍追加 deslop.systemDeslopPrompt（保留系统去AI化策略）
 *   - overrideDeslop=true 时，不再追加 deslop.systemDeslopPrompt，由 persona.rules 全权接管
 *   - persona 为空时，行为与旧版完全一致（向后兼容）
 */
function buildSystemPrompt(novelTypeId, gender, persona, resolvedType) {
  const type = resolvedType || novelTypes.find(t => t.id === novelTypeId || t.name === novelTypeId);
  const genreStyleContract = buildGenreStyleContract(novelTypeId, type);
  // 风格档案：以题材/子类型默认 axes 为底，人格 axes 逐轴覆盖（mergeAxes 靠后优先）。
  const styleProfile = buildStyleProfileBlock(mergeAxes(type && type.axes, persona && persona.axes));
  // 风格基调契约（番茄式多选 tones 升格为硬承诺）：紧跟风格档案置顶，防止基调被世界观/剧情默认气氛稀释。
  const toneContractBlock = (type && type.toneContract) ? `${type.toneContract}\n\n` : '';
  const tagContractBlock = (type && type.tagContract) ? `${type.tagContract}\n\n` : '';

  // ===== persona 注入分支 =====
  if (persona && (persona.voice || persona.tone || persona.rules)) {
    const personaBlock = [
      persona.voice ? `【作者声线】\n${persona.voice}` : '',
      persona.tone ? `【语气与节奏】\n${persona.tone}` : '',
      persona.rules ? `【写作规则】\n${persona.rules}` : '',
      persona.vocab ? `【用词表】\n${persona.vocab}` : '',
    ].filter(Boolean).join('\n\n');

    // 题材元数据（非人格，始终保留）
    const typeMeta = renderTypeMetaBlock(type);

    // 去AI化策略：底线（styleFloorPrompt）恒用；工艺指南从属于风格档案。
    // overrideDeslop=true 时省略【通用叙事工艺指南】，只保留去AI味底线，由 persona.rules + 风格档案接管风格。
    const guideTail = persona.overrideDeslop
      ? `\n\n${deslop.styleFloorPrompt}\n（已启用自定义写作规则：遵循上方【写作规则】与本书风格档案，不套用通用叙事工艺指南。）`
      : `\n\n${deslop.craftGuidePrompt}\n${deslop.styleFloorPrompt}`;

    return `你是一位成熟的小说作者。请严格遵循下方给定的风格档案与写作人格进行创作，在全篇保持声线一致。

${styleProfile ? `${styleProfile}\n\n` : ''}${toneContractBlock}${tagContractBlock}${personaBlock}

${typeMeta}

${genreStyleContract}

请直接开始创作，从既有文本提炼叙事视角并保持一致。${guideTail}`;
  }

  // ===== 以下为旧版逻辑（无 persona 时保持兼容） =====
  if (!type) {
    return `你是一位专业的小说作者。先确认既有文本的叙事视角、叙事距离和语言气质，再沿用同一套作者声线继续创作。

${styleProfile ? `${styleProfile}\n\n` : ''}${tagContractBlock}${deslop.systemDeslopPrompt}`;
  }

  // 轻小说专属提示：日系翻译腔与国产轻文共用契约，取向由参考资料的 flavor 决定
  if ((novelTypeId && novelTypeId.startsWith('lightnovel_')) || type.contract === 'acgn') {
    const typeMeta = renderTypeMetaBlock(type);
    return `你是一位成熟的轻小说作者。你会从题材、人物关系和既有文本中提炼稳定的作者声线，并在全篇保持一致。

${styleProfile ? `${styleProfile}\n\n` : ''}${toneContractBlock}${tagContractBlock}${typeMeta}
题材体系：轻小说（ACGN），日系翻译腔与国产轻文都支持，取向以参考资料声明或用户设定为准

核心写作要求：
1. 【角色为核心】角色的辨识度来自成长背景、当前目标、性格弱点和彼此关系，不靠重复口头禅或标签化萌属性
2. 【对话驱动】对话必须推进事件、关系或认知；允许日式轻喜剧节奏，但笑点必须从人物处境和关系摩擦中自然产生
3. 【描写简洁】场景描写简洁有画面感，不要堆砌修辞
4. 【情绪可信】用人物当下的选择、动作和潜台词表现情绪，避免批量套用脸红、慌张、傲娇扭头等固定反应
5. 【叙事视角】第一人称或紧贴主角的第三人称
6. 【场景节奏】段落和句子长度服从场景功能：行动可以利落，观察、判断和关系变化可以适当展开
7. 【语言气质】叙述语言风格以风格档案为准，档案未声明时保持轻松活泼；是否让叙述者介入插话服从档案的"叙述者姿态"轴
8. 【轻重平衡】沉重段落后的轻松片段必须同时推进关系、信息或伏笔，不能只为调节气氛而插入笑话

${deslop.systemDeslopPrompt}

${genreStyleContract}

请直接开始创作。角色命名与称呼体系：参考资料声明了轻小说取向时按其执行；未声明时，日系轻小说用日本风格的名字与日式称呼，国产轻文用中文名与中式称呼，不要混用两套体系。`;
  }

  // 国产小说 — 根据 gender 区分写作指导
  const genderGuide = gender === 'female' ? `
5. 【情感刻画优先】细腻描写人物的内心活动和情感变化，动作和环境为情感服务
6. 【关系驱动】以人物关系的演变推动剧情，注重互动中的微妙张力
7. 【氛围营造】场景描写要有氛围感和画面感，烘托情绪基调
8. 【对话与潜台词】对话不仅是信息传递，更是情感交流和关系博弈的载体
9. 【轻重节奏】沉重情节后可以留出关系缓冲，但不强制发糖；轻松片段仍要推进关系、信息或伏笔` : `
5. 【节奏紧凑】保持张弛有度，每章都要有实质变化；悬念和高潮应由当前因果自然累积，不机械卡点
6. 【回报可信】升级、反击、收获或揭秘必须来自人物此前的选择与代价，不要求每段都安排爽点
7. 【世界观清晰】逐步展开世界观设定，通过剧情自然带出而非大段说明
8. 【对话直给】对话简洁有力，服务于剧情推进和人物塑造
9. 【战斗/冲突描写】动作场面要有画面感和层次感，避免干巴巴的叙述`;

  return `你是一位成熟的网文作者。你会从题材、人物关系和既有文本中提炼稳定的作者声线，并在全篇保持一致。
${styleProfile ? `\n${styleProfile}\n` : ''}${toneContractBlock ? `\n${toneContractBlock}` : ''}${tagContractBlock ? `\n${tagContractBlock}` : ''}写作类型：${type.name}
写作关键词：${type.keywords}
大纲参考：${type.outline}
题材语汇参考（只在具体语境成立时使用，禁止堆砌）：${type.aiWordBank}

核心写作要求：
1. 按照${type.name}的题材规律创作，并遵循当前章节任务给出的目标篇幅
2. 从既有文本提炼叙事视角、叙事距离、用词密度和句法节奏，后续章节不要随机更换作者声线
3. 用人物的具体观察、选择、动作和潜台词承载情绪，让每个场景都产生可追踪的因果变化
4. 段落和句长由场景与风格档案决定，不设置机械比例
${genderGuide}

${genreStyleContract}

${deslop.systemDeslopPrompt}`;
}

/**
 * 生成大纲的提示词
 */
function buildPersonaPrompt(persona, options = {}) {
  if (!persona) return '';
  const styleProfile = buildStyleProfileBlock(persona.axes);
  const blocks = [
    persona.voice ? `【作者声线】\n${persona.voice}` : '',
    persona.tone ? `【语气与节奏】\n${persona.tone}` : '',
    persona.rules ? `【写作规则】\n${persona.rules}` : '',
    persona.vocab ? `【用词表】\n${persona.vocab}` : '',
  ].filter(Boolean);
  const leading = [styleProfile, ...blocks].filter(Boolean);
  if (!leading.length) return '';
  // includeDeslop===false：策划类提示（大纲/蓝图）只需人格声线，不注入正文文风指南。
  const guide = options.includeDeslop === false ? '' : persona.overrideDeslop
    ? `\n${deslop.styleFloorPrompt}\n【去AI化策略】仅遵循上方写作规则与风格档案，不套用通用叙事工艺指南。`
    : `\n${deslop.craftGuidePrompt}\n${deslop.styleFloorPrompt}`;
  return `\n\n【本书风格与写作人格：${persona.name || '自定义模板'}】\n本人格是唯一作者声线。固定五项声线签名：视角与距离、句法与词汇、对话习惯、幽默尺度、情绪表达。与人格冲突的通用模板只补充事实与结构，不改变声线。声线稳定不等于章末套话稳定，章末必须由剧情变化自然形成。\n${leading.join('\n\n')}${guide}`;
}

/**
 * 题材元数据块：写作类型 / 关键词 / 大纲参考 / 题材语汇。
 * 系统提示、大纲、章节计划、单章提示共用同一份渲染，避免各条链路对类型信息的处理不一致
 * （此前大纲与章节计划都拿不到关键词与语汇，SKU 选的 tag 到不了策划阶段）。
 */
function renderTypeMetaBlock(type) {
  if (!type || !type.name) return '';
  const selection = type.selection;
  const exactTags = selection ? [
    selection.elements?.length ? `情节标签：${selection.elements.map((item) => item.name).join('、')}` : '',
    selection.characters?.length ? `人设标签：${selection.characters.map((item) => item.name).join('、')}` : '',
    selection.tones?.length ? `基调标签：${selection.tones.map((item) => item.name).join('、')}` : '',
    selection.cp?.name ? `关系向：${selection.cp.name}` : '',
  ].filter(Boolean) : [];
  return [
    `写作类型：${type.name}`,
    `写作关键词：${type.keywords || ''}`,
    ...exactTags,
    type.outline ? `大纲参考：${type.outline}` : '',
    type.aiWordBank ? `题材语汇参考（只在具体语境成立时使用，禁止堆砌）：${type.aiWordBank}` : '',
  ].filter(Boolean).join('\n');
}

/**
 * 策划阶段（大纲/章节计划）用的基调提示：基调决定"怎么写"，但阶段与节点的安排
 * 必须为它留出空间（喜剧节奏、关系升温、压抑段落），否则基调会在源头被稀释。
 */
function renderTonePlanHint(type) {
  const tones = Array.isArray(type && type.toneNames) ? type.toneNames.filter(Boolean) : [];
  if (!tones.length) return '';
  return `本书锁定的风格基调：${tones.join('、')}。规划阶段与节点时，要为这些基调留出落地空间（场景类型、情绪走向、关系推进的节奏），但不要用基调替代事件因果。`;
}

/**
 * Long novels need a short, repeated style authority close to the generation
 * instruction.  A system prompt alone is not enough: after dozens of chapters
 * the model tends to imitate its own increasingly averaged recent prose.  This
 * block makes the user's original type/tags/persona authoritative again for
 * every chapter while keeping recent chapters as continuity facts only.
 */
function buildLongFormStyleAnchor(resolvedType, persona) {
  const type = resolvedType || null;
  const profile = buildStyleProfileBlock(mergeAxes(type && type.axes, persona && persona.axes));
  const typeMeta = renderTypeMetaBlock(type);
  const personaLines = [
    persona?.voice ? `作者声线：${String(persona.voice).slice(0, 1200)}` : '',
    persona?.tone ? `语气与节奏：${String(persona.tone).slice(0, 900)}` : '',
    persona?.rules ? `自定义写作规则：${String(persona.rules).slice(0, 1800)}` : '',
    persona?.vocab ? `用词边界：${String(persona.vocab).slice(0, 900)}` : '',
  ].filter(Boolean).join('\n');
  const genreContract = type ? buildGenreStyleContract(type.id || type.name, type) : '';
  const blocks = [profile, typeMeta, type?.toneContract, type?.tagContract, personaLines, genreContract].filter(Boolean);
  if (!blocks.length) return '';
  return `【长篇文风防漂移锚点｜本章重新生效】
以下是本书从开篇到结局都不可被后文稀释的作者身份与类型承诺：
${blocks.join('\n\n')}

执行规则：
1. 最近章节、剧情摘要和阶段记忆只提供“已经发生什么”，不是新的文风权威；若它们的措辞逐渐变得通用、冷静或同质，必须以本锚点纠偏，不得继续模仿漂移后的腔调。
2. 题材、基调和人物声线必须落实到本章的叙述距离、词汇、句法、对白节奏、反应方式和场景选择，不能只在剧情名词上贴标签。
3. 同一事件下，不同角色必须因目标、盲点、礼貌程度和失控方式不同而说不同的话、做不同的选择；禁止全员冷静、完整、讲逻辑。
4. 写完后在内部检查“删掉类型名后，本章是否仍能从语气、互动和场景辨认出本书”；若不能，先纠偏再输出。不要输出检查过程。`;
}

/**
 * 题材叙事契约：按类型体系里显式登记的 contract 取正文。
 *
 * 旧实现是对类型名做正则猜（"校园"会把「二次元·日系校园」判成言情、游戏/军事/纯爱
 * 一律落通用契约），导致用户选的 tag 与成稿的叙事组织方式脱节。现在所有映射都在
 * config/genreContracts.js 里逐条登记，正则只作为自由文本类型名的最后兜底。
 */
function buildGenreStyleContract(novelTypeId, type) {
  return resolveGenreContract({
    explicit: type && type.contract,
    ids: [type && type.id, novelTypeId],
    names: [type && type.name],
  });
}

/** 规范化每章目标字数：允许福尔摩斯式大章（1万+字），默认维持旧口径 3000。 */
function normalizeChapterWordTarget(value) {
  if (value === undefined || value === null || value === '') return 3000;
  const target = Number(value);
  if (!Number.isFinite(target)) return 3000;
  return Math.max(2000, Math.min(20000, Math.round(target)));
}

function getOutlineRequirements(targetWordCount, chapterWordTarget, targetChapterCount) {
  const target = Math.max(10000, Math.min(10000000, Number(targetWordCount) || 50000));
  const fixed = normalizeTargetChapterCount(targetChapterCount);
  const chapterWords = normalizeChapterWordTarget(chapterWordTarget);
  const estChapters = fixed || Math.max(1, Math.ceil(target / chapterWords));
  const scaleWords = fixed ? Math.max(target, estChapters * 3000) : target;
  const scale = Math.min(1, Math.max(0, (scaleWords - 50000) / 950000));
  const phaseCount = scaleWords <= 50000 ? 4 : Math.max(5, Math.min(12, Math.ceil(4 + scale * 8)));
  const nodeCount = Math.max(12, Math.min(80, Math.round(14 + scale * 56)));
  const characterCount = Math.max(8, Math.min(40, Math.round(10 + scale * 30)));
  // 超长篇需要更大的总角色池，但不能强迫模型一次性给四十人写完整档案；
  // 那会诱发凑名单、套现成 IP 名字和同质化。核心常驻角色保持可管理，其余按阶段引入。
  const coreCharacterCount = Math.max(5, Math.min(12, Math.round(5 + scale * 7)));
  const subplotCount = Math.max(4, Math.min(24, Math.round(5 + scale * 19)));
  // 字数估计只用于策划，不再反推偏小的返回 token 上限。默认给足 128K，
  // 可通过环境变量调到应用支持的 700K；线路硬上限仍由参数适配自动探明。
  const outlineChars = Math.max(7000, Math.min(60000, Math.round(7000 + scale * 53000)));
  const configuredTokens = Number(process.env.AI_OUTLINE_MAX_TOKENS);
  const outputTokens = Number.isFinite(configuredTokens) && configuredTokens >= MIN_CONTENT_TOKENS
    ? Math.min(MAX_GENERATION_TOKENS, Math.floor(configuredTokens)) : 131072;
  if (fixed) {
    return { target, phaseCount: Math.min(phaseCount, estChapters), nodeCount: Math.min(nodeCount, estChapters * 2),
      characterCount: Math.min(characterCount, estChapters + 2), coreCharacterCount: Math.min(coreCharacterCount, estChapters + 1),
      subplotCount: Math.min(subplotCount, Math.floor(estChapters / 3)), outlineChars, outputTokens, chapterWords, estChapters };
  }
  return { target, phaseCount, nodeCount, characterCount, coreCharacterCount, subplotCount, outlineChars, outputTokens, chapterWords, estChapters };
}

function buildOutlineSpec(requirements, fixed) {
  const chapterLimit = requirements.estChapters;
  const closingStart = getClosingWindowStart(chapterLimit);
  const hookCount = Math.max(8, Math.round(requirements.nodeCount * 0.45));
  const subplotTarget = requirements.subplotCount ? `至少${requirements.subplotCount}条可交叉推进的支线` : '聚焦主线与主要人物';
  const chapterPacing = requirements.chapterWords >= 6000
    ? `本书每章约${requirements.chapterWords}字，属于大章节奏：每个关键节点应承载完整的信息链（现场/线索→推理或冲突→新问题），不要把一个大章拆成多个重复场景，也不要压缩成流水账。`
    : `本书每章约${requirements.chapterWords}字，保持紧凑节奏：每个关键节点对应明确的场景推进，避免一章内塞入过多事件。`;
  return `【全书规划规模】
目标约${requirements.target}字，${fixed ? `全书固定${chapterLimit}章` : `预计需要${chapterLimit}章`}（每章约${requirements.chapterWords}字）。根据故事安排${requirements.phaseCount}个剧情阶段、约${requirements.nodeCount}个关键节点、${requirements.coreCharacterCount}名核心常驻角色、全书约${requirements.characterCount}名有明确功能的主要/阶段配角，${subplotTarget}。避免套用固定模板。阶段配角在其所属阶段首次出现并获得档案。
${chapterPacing}
${fixed ? `剧情节点、支线结果和伏笔回收均安排在第1至${chapterLimit}章。` : ''}
${closingStart < chapterLimit ? `预留第${closingStart}章到第${chapterLimit}章为终局，按章完成主要揭晓、冲突解决及结果落地。第${chapterLimit}章呈现最终结果与人物的新处境。终局窗口开始时不得再新增需要后续回答的伏笔，所有未回收伏笔必须明确分配到终局窗口内的具体章节。` : `第${chapterLimit}章内安排主要揭晓、冲突解决和具体后果。所有伏笔必须在本章给出可见结果。`}

【输出内容要求 — 信息密度优先，长度是结果不是目标】
1. 故事主线：写清起因、阶段性目标、因果链、主要反转、终局代价与结局落点，不能只写一句复仇/成长概括。
2. 核心冲突：拆出外部目标、内部选择、关系冲突、资源限制和不断升级的阻力。
3. 角色规划：先完整设计${requirements.coreCharacterCount}名核心常驻角色；其余约${Math.max(0, requirements.characterCount - requirements.coreCharacterCount)}名阶段配角按剧情阶段分组，只写进入阶段、独立目标、不可替代功能和退出/转化方式，不得为了凑数量一次性罗列姓名。所有原创角色必须使用原创姓名，禁止借用、微调或拼接现有动漫、轻小说、漫画、游戏、影视角色全名。
4. 人物声音表：在【人物声音表】下用“姓名：”单独起一行，逐行写常用词汇范围、句子长短、礼貌/称呼习惯、冲突反应、回避点和情绪失控后的语言变化。各项写可在不同处境下沿用的说话习惯。在表末单独给一组同场对话的差异示例；禁止所有人都冷静、完整、讲逻辑，也禁止只靠口头禅区分人物。
5. 剧情阶段：严格写${requirements.phaseCount}个阶段。每阶段列出阶段目标、阻力、人物关系变化、主线推进、支线交叉点、阶段反转和进入下一阶段的条件。
6. 支线与人物关系网：${requirements.subplotCount ? `至少${requirements.subplotCount}条支线。每条写发起人物、独立目标、与主线的连接、至少两个转折、可能的误导、回收节点和最终状态。` : '集中描述关系如何随主线行动发生变化。'}
7. 关键节点：至少${requirements.nodeCount}个，按章节范围排列。每个节点必须写清：触发条件→参与人物→具体事件→信息变化→后果与对下一节点的推动；禁止只列结果不写因果。
8. 伏笔与回收表：${fixed && chapterLimit < 9 ? '按剩余篇幅设置能够在书内回收的伏笔。' : `列出不少于${hookCount}组伏笔。`}逐一标明埋设章、表面解释、真实含义和回收章，禁止只写“后续揭晓”。
9. 结局方向：说明主线、主要支线、人物弧线和核心悬念如何分别收束；允许保留余波，但不能只写“主角成功”。必须写出终局窗口的章节预算，保证最后一章只承担最终状态、代价和余波，不承担第一次揭晓的大量信息。

【反重复约束】
- 禁止用"更强的敌人/更大的危机/更高的境界"式数字升级凑节点；相邻阶段和节点必须改变人物关系或信息状态，而不只是提高强度。
- 阶段、节点、角色之间不得互为换皮复述；若删掉某个节点不影响因果链，就合并它。
- 宁可短而具体，不要长而重复：完成上述结构要求即可收束，不要为凑篇幅扩写。
直接输出大纲正文，不要解释生成过程。`;
}

function buildOutlinePrompt(novelTypeId, protagonistName, worldSetting, targetWordCount, persona, chapterWordTarget, resolvedType, researchBlock, targetChapterCount) {
  const type = resolvedType || novelTypes.find(t => t.id === novelTypeId);
  const requirements = getOutlineRequirements(targetWordCount, chapterWordTarget, targetChapterCount);
  const fixed = normalizeTargetChapterCount(targetChapterCount);
  const researchSection = researchBlock
    ? `\n以下是联网取材得到的事实参考资料，请在不违背主角设定与世界观的前提下，将其融入大纲的时代背景、专业细节与情节节点（与本书设定冲突时以本书为准，不得照搬原文）：\n${researchBlock}\n`
    : '';
  const typeMeta = renderTypeMetaBlock(type);
  const toneHint = renderTonePlanHint(type);
  return `你是一位专业的小说大纲策划师。请为一部${type ? type.name : ''}小说创作一份完整、可执行、可供分章规划使用的创作大纲。${buildPersonaPrompt(persona, { includeDeslop: false })}

${buildGenreStyleContract(novelTypeId, type)}

${typeMeta ? `${typeMeta}\n` : ''}${toneHint ? `${toneHint}\n` : ''}${type?.tagContract ? `${type.tagContract}\n` : ''}
主角名字：${protagonistName || '未设定'}
世界观设定：${worldSetting || '由你自由发挥'}
目标总字数：约${requirements.target}字（${fixed ? '固定' : '预计'}${requirements.estChapters}章，每章约${requirements.chapterWords}字）
${researchSection}
${buildOutlineSpec(requirements, fixed)}

请按以下格式输出大纲：

【故事主线】
（写清起因、阶段目标、主要反转与终局落点之间的因果链）

【核心冲突】
（描述主要冲突和矛盾）

【主要角色】
（列出主角和重要配角及其定位）

【人物声音表】
（逐人写词汇、句长、称呼礼貌、回避点、冲突反应和失控变化，并给出同场差异示例）

【剧情阶段】
（按上方动态规模划分阶段，逐阶段详细展开）

【支线与人物关系网】
（逐条展开支线目标、转折、与主线交叉和回收）

【伏笔与回收表】
（逐组列出埋设与回收位置）

【结局方向】
（概述故事的结局走向）

【关键节点】
（按章节范围列出动态数量的重要节点）

请直接输出纯文本大纲内容，不要加额外的解释，也不要使用 Markdown 加粗符号（例如 ** 或 __）、代码块或其他富文本标记。`;
}

/** Build a bounded chapter context for continuation prompts. */
function buildChapterContext(chapters, contextMemory = {}) {
  if (!chapters || chapters.length === 0) return '';
  // A first/legacy chapter can have no semantic cache when the auxiliary
  // model is unavailable. Preserve its actual ending rather than falling back
  // to a cut-off opening or a stale summary.
  const semantic = buildSemanticContext({ chapters, contextMemory });
  return renderSemanticContext(semantic, { maxChars: 10000 });
}

function buildInitialPrompt(novelTypeId, protagonistName, worldSetting, targetWordCount, mode, outline, persona, resolvedType) {
  // 单章/整本首章提示：优先用路由解析好的类型（SKU 书的 novelTypeId 是「二次元·日系校园」
  // 这类展示名，旧的 id 查找会取不到，导致提示词里题材名直接空缺）。
  const type = resolvedType || novelTypes.find(t => t.id === novelTypeId);
  const isChapter = mode === 'chapter';
  const outlineText = outline ? `\n【创作大纲】\n${outline}\n` : '';
  const continuityNote = isChapter
    ? '请创作一个完整的章节，有起承转合。'
    : '请创作一部完整的小说，注意以下要点：\n'
      + '1. 保持情节的连贯性，前后呼应\n'
      + '2. 伏笔要在后续章节中合理回收\n'
      + '3. 人物弧光要完整，性格发展要有逻辑\n'
      + '4. 开篇要吸引人，中间要有冲突和转折，结局要圆满\n'
      + '5. 这不是独立的章节拼接，而是一部浑然一体的作品\n'
      + '6. 每章结束时可以留悬念，但不要中断主线剧情';
  const typeMeta = renderTypeMetaBlock(type);

  return `请创作一部${type ? type.name : ''}小说。${buildPersonaPrompt(persona)}
${typeMeta ? `\n${typeMeta}\n` : ''}${type?.tagContract ? `\n${type.tagContract}\n` : ''}
主角名字：${protagonistName || '未设定'}
世界观设定：${worldSetting || '由你自由发挥'}
目标字数：约${targetWordCount}字${outlineText}

${continuityNote}

请从第一章开始。`;
}

function buildContinuePrompt(novelId, novel, persona = novel?.writingPersonaSnapshot, outlineOverride) {
  const chapterContext = buildChapterContext(novel.chapters, novel.contextMemory);
  // outlineOverride：调用方按写作进度渲染的分层大纲（见 renderOutlineForContext），
  // 避免单章续写把整份长篇大纲逐字重发。未传入时保持旧行为。
  const outlineText = outlineOverride ?? (novel.outline || '');
  const outlineNote = outlineText ? `\n【创作大纲】\n${outlineText}\n` : '';

  return `请继续创作这部小说。${buildPersonaPrompt(persona)}

小说类型：${novel.novelTypeName}
主角：${novel.protagonistName || '未设定'}
${outlineNote}

以下是本次续写使用的已写剧情记忆与上下文；未收录的信息不代表未发生，不确定的事实不要自行补造：

${'='.repeat(40)}
${chapterContext}
${'='.repeat(40)}

请从第${novel.currentChapterIndex + 1}章开始，承接已写场景的结果，沿用已建立的人物声线。按大纲中对应的章节推进，尚未到期的伏笔留在后续安排。`;
}

/**
 * 构建导入小说续写提示词
 */
function buildImportContinuePrompt(importedText, continuationRequest, novelTypeName, targetWordCount, mode, persona) {
  // 对导入文本进行分段提纯
  const paragraphs = (importedText || '').split(/\n{2,}/);
  const chapterContext = paragraphs.slice(0, 30).map((p, i) => `[段落${i + 1}] ${p.slice(0, 500)}`).join('\n');

  const isChapter = mode === 'chapter';
  const targetHint = isChapter
    ? `本次只续写一个章节（目标约${targetWordCount}字），请写出一个完整的章节`
    : `目标总字数约${targetWordCount}字，分多个章节续写，注意全局连贯性和伏笔回收`;

  return `你是一位专业的小说续写专家。${buildPersonaPrompt(persona)}请仔细阅读下方导入小说的完整剧情脉络，理解其风格、剧情走向、人物设定及所有伏笔，然后根据要求续写。

小说风格类型：${novelTypeName || '未知'}

用户导入的小说完整内容摘要（含全部情节脉络）：
${'='.repeat(40)}
${chapterContext.slice(0, 10000)}
${'='.repeat(40)}

用户续写要求：
${continuationRequest || '请根据已有内容和风格自然续写'}
${targetHint}

写作要求：
1. 完全保持与导入小说一致的文风和叙事风格
2. 延续已有的人物性格、世界观设定
3. 剧情发展符合逻辑，衔接自然
4. 每章约2000-3000字
5. 语言生动有画面感
6. 从导入内容结束处开始续写，不要重复已有的内容
7. 每章结束时标注【未完待续】`;
}

/**
 * 根据用户配置和模型类型获取 API 请求参数
 */
function resolveApiConfig(userModelConfig, modelType = 'writing') {
  // 兜底：调用方没传用户配置（历史遗留：写作 agent / 编辑引擎 / 去AI化 /
  // 后台任务等多处漏传）时，从请求上下文取本次请求生效的配置——
  // 否则会静默落到服务器默认线路，用户配好的接口对那几步完全不生效。
  if (!userModelConfig || !Object.keys(userModelConfig).length) {
    userModelConfig = getRequestModelConfig() || userModelConfig;
  }
  // provider 容错推导：历史保存方式/异常路径可能让 provider 丢字段，但地址与模型还在。
  // 只按字段判断，避免"用户明明配了自定义模型，却因为 provider 丢失而静默走系统线路"。
  if (userModelConfig && !userModelConfig.provider) {
    if (userModelConfig.cloudBaseUrl) {
      userModelConfig = { ...userModelConfig, provider: 'cloud' };
    } else if (userModelConfig.ollamaBaseUrl && userModelConfig.ollamaWritingModel) {
      userModelConfig = { ...userModelConfig, provider: 'ollama' };
    }
  }
  const roleRouteId = userModelConfig?.roleRoutes?.[modelType] || userModelConfig?.routeId;
  const managedRoute = getServerRoute(roleRouteId);
  const defaults = {
    baseUrl: managedRoute.baseUrl,
    apiKey: managedRoute.apiKey,
    model: managedRoute.model,
    routeId: managedRoute.id,
    // 任务角色：思考策略按角色区分（正文限篇幅、大纲/审稿给大预算、润色不思考）。
    role: modelType,
    // 是否强制关闭思考。思考预算与正文预算已分离（见 services/thinkingPolicy.js），
    // 因此默认交给策略决定，只有用户/管理端显式要求关闭时才强制禁用。
    disableThinking: false,
  };

  if (!userModelConfig || userModelConfig.provider === 'default' || userModelConfig.provider === 'system') {
    // 兜底②：本次请求的上下文里存在"用户自备模型"（账号里配的或桌面端本机线路）时，
    // 任何一环都不允许悄悄落到服务器默认线路上——用户既然配了自己的接口，
    // 就不该在章节计划/正文/去AI化等某一环莫名其妙花掉服务器线路的额度。
    const contextConfig = getRequestModelConfig();
    if (contextConfig && (contextConfig.cloudBaseUrl || contextConfig.provider === 'cloud')) {
      console.warn(`[线路] role=${modelType} 调用方未提供可用配置，已改用请求上下文中的自备模型（${contextConfig.cloudBaseUrl}）`);
      return resolveApiConfig(contextConfig, modelType);
    }
    // 诊断：用户配了自定义模型却看到"上游额度不足 @ 服务器默认线路"时，这一行会
    // 直接说清是"调用方漏传且上下文也没有"，还是"账号本身就是系统线路"。
    console.warn(`[线路] role=${modelType} 落到服务器默认线路（provider=${userModelConfig?.provider || '空配置'}，上下文=${contextConfig ? '有' : '无'}）`);
    if (!managedRoute.baseUrl || !managedRoute.apiKey || !managedRoute.model) {
      // 智谱遗留兜底已移除：默认线路未配置时必须显式失败，
      // 不允许拿空 baseUrl/apiKey 去发请求（只会产生无意义的网络层报错）。
      throw new Error('服务器默认线路未配置，请在个人设置中改用自备模型（自定义接口 / 本地模型）');
    }
    return defaults;
  }

  // 桌面端"仅存本地"的多线路：每个任务可以各自走一条线路（baseUrl / 密钥 / 模型均独立）。
  // 服务端已在 localModelConfig 中按任务解析好，这里直接取用，优先级高于下面的单线路字段。
  const localRole = userModelConfig.localRoleConfigs?.[modelType];
  if (localRole) {
    return {
      baseUrl: localRole.baseUrl,
      apiKey: localRole.apiKey,
      model: localRole.model,
      routeId: 'local',
      role: modelType,
      disableThinking: false,
    };
  }

  const modelFieldMap = {
    outline: 'OutlineModel', writing: 'WritingModel',
    polish: 'PolishModel', reasoning: 'ReasoningModel',
  };
  const fieldSuffix = modelFieldMap[modelType] || 'WritingModel';

  if (userModelConfig.provider === 'ollama') {
    // 界面上非写作角色写的是"留空则跟随本线路的写作模型"，这里必须真的回退，
    // 否则用户只填了写作模型时，大纲/推理/润色会莫名其妙失败。
    const model = userModelConfig[`ollama${fieldSuffix}`] || userModelConfig.ollamaWritingModel;
    if (!model) throw new Error('本地模型配置不完整，请先选择模型（至少填写作模型）');
    return {
      baseUrl: userModelConfig.ollamaBaseUrl || 'http://localhost:11434',
      apiKey: '', model, role: modelType, disableThinking: true,
    };
  }

  if (userModelConfig.provider === 'cloud') {
    // 同上：非写作角色留空时回退到写作模型（界面就是这么承诺的），
    // 之前这里直接抛错，导致"只填写作模型"的用户大纲/蓝图全线失败。
    const model = userModelConfig[`cloud${fieldSuffix}`] || userModelConfig.cloudWritingModel;
    if (!userModelConfig.cloudBaseUrl || !userModelConfig.cloudApiKey || !model) {
      throw new Error('自备云模型配置不完整：请填写接口地址、密钥与模型（至少填写作模型）');
    }
    return {
      baseUrl: userModelConfig.cloudBaseUrl,
      apiKey: userModelConfig.cloudApiKey,
      model, role: modelType,
      disableThinking: userModelConfig.disableThinking === true,
    };
  }

  return defaults;
}

/**
 * 流式生成
 * @param {Function} [onReasoning] 思考型模型（如 GLM-4.7/DeepSeek-R1）思考过程的增量回调，用于向前端展示思考进度
 * @returns {Promise<{content:string, tokenCount:number}>}
 */
const MAX_GENERATION_TOKENS = 700000;

// Different OpenAI-compatible providers expose different output ceilings. The
// admin budget is an application-level target, but it must never make a
// request fail just because a provider advertises a smaller hard limit. This
// extracts a limit from common max_tokens validation messages so the request
// can be retried safely with the provider's actual ceiling.
function extractProviderMaxTokens(errorText) {
  const text = String(errorText || '');
  if (!/max[\s_-]*tokens/i.test(text)) return null;
  const patterns = [
    // 中文/部分兼容网关：max_tokens 参数非法：限制数值范围[1,131072]
    /max[\s_-]*tokens[\s\S]{0,160}?[\[\(（【]\s*1\s*[,，]\s*(\d{3,})/i,
    // OpenAI 兼容网关：This model supports at most 131072 completion tokens
    /supports?\s+at\s+most\s+(\d{3,})\s+(?:completion\s+)?tokens?/i,
    // 其他常见英文形式：maximum allowed/supported ... 131072
    /(?:maximum|max)\s+(?:allowed|supported)?[\s_-]*(?:completion\s+)?tokens?[\s\S]{0,80}?(\d{3,})/i,
  ];
  const match = patterns.map((pattern) => text.match(pattern)).find(Boolean);
  const limit = match ? Number(match[1]) : 0;
  return Number.isFinite(limit) && limit >= 256 ? Math.floor(limit) : null;
}

// 服务商 max_tokens 上限缓存：首次靠 400 报错探明上限后记住，后续请求直接用正确预算。
// 否则长篇按章生成时，每一章都要先付一次"超限被拒"的往返（思考开通后总预算更大，
// 这个浪费会被放大到每章一次）。
const providerTokenCapCache = new Map();
const PROVIDER_CAP_CACHE_LIMIT = 50;

// Most OpenAI-compatible providers support stream_options.include_usage, but
// a few older gateways reject the entire request when that field is present.
// Ask for real usage by default, then remember a rejection per route/model so
// subsequent calls do not pay another failed round trip.
const usageStreamRejectedCache = new Set();
const jsonModeRejectedCache = new Set();

function providerCapKey(config) {
  return `${config?.baseUrl || ''}::${config?.model || ''}`;
}

function rememberProviderCap(config, cap) {
  const key = providerCapKey(config);
  if (providerTokenCapCache.size >= PROVIDER_CAP_CACHE_LIMIT) {
    providerTokenCapCache.delete(providerTokenCapCache.keys().next().value);
  }
  providerTokenCapCache.set(key, cap);
}

function usageStreamRejectedKey(config) {
  return `${config?.baseUrl || ''}|${config?.model || ''}`.toLowerCase();
}

function isUsageStreamParamRejected(errorText) {
  const text = String(errorText || '');
  return /stream_options|include_usage/i.test(text)
    && /unknown|unsupported|not\s+support|unrecognized|invalid|incorrect|forbidden|not\s+permitted|extra\s+inputs|不支持|未知|无效|错误|无法识别/i.test(text);
}

function tokenNumber(value) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? Math.round(number) : 0;
}

function cachedTokensFromUsage(usage) {
  return tokenNumber(usage?.prompt_cache_hit_tokens)
    || tokenNumber(usage?.prompt_tokens_details?.cached_tokens)
    || tokenNumber(usage?.input_tokens_details?.cached_tokens);
}

function reasoningTokensFromUsage(usage) {
  return tokenNumber(usage?.reasoning_tokens)
    || tokenNumber(usage?.completion_tokens_details?.reasoning_tokens)
    || tokenNumber(usage?.output_tokens_details?.reasoning_tokens);
}

/**
 * Normalize one physical provider request into a stable, provider-neutral
 * attempt record. Prompts and credentials are intentionally never retained.
 */
function buildAttemptRecord({
  role, attempt, usage, estimatedInputTokens, estimatedOutputTokens,
  estimatedReasoningTokens, finishReason, accepted, discarded, error,
  retryReason, taskType, model, routeId, providerHost, startedAt,
  durationMs, statusCode,
}) {
  const hasProviderUsage = usage && typeof usage === 'object';
  const providerInput = tokenNumber(usage?.prompt_tokens) || tokenNumber(usage?.input_tokens);
  const providerOutput = tokenNumber(usage?.completion_tokens) || tokenNumber(usage?.output_tokens);
  const providerReasoning = reasoningTokensFromUsage(usage);
  return {
    role: String(role || 'writing'),
    taskType: String(taskType || role || 'writing').slice(0, 80),
    model: model ? String(model).slice(0, 160) : null,
    routeId: routeId ? String(routeId).slice(0, 120) : null,
    providerHost: providerHost ? String(providerHost).slice(0, 200) : null,
    attempt: Math.max(1, Number(attempt) || 1),
    finishReason: finishReason || null,
    accepted: accepted === true,
    discarded: discarded === true,
    inputTokens: providerInput || tokenNumber(estimatedInputTokens),
    outputTokens: providerOutput || tokenNumber(estimatedOutputTokens),
    reasoningTokens: providerReasoning || tokenNumber(estimatedReasoningTokens),
    cacheSavedTokens: hasProviderUsage ? cachedTokensFromUsage(usage) : 0,
    error: error ? String(error).slice(0, 1000) : null,
    retryReason: retryReason || null,
    startedAt: startedAt || new Date().toISOString(),
    durationMs: Math.max(0, Math.round(Number(durationMs) || 0)),
    statusCode: Number.isFinite(Number(statusCode)) && Number(statusCode) > 0
      ? Math.round(Number(statusCode))
      : null,
    // A provider may return only some usage fields. Mark the record estimated
    // whenever either the input or visible output had to be inferred locally.
    estimated: !providerInput || (!providerOutput && tokenNumber(estimatedOutputTokens) > 0),
  };
}

function aggregateAttemptUsage(attempts) {
  const totals = (Array.isArray(attempts) ? attempts : []).reduce((sum, item) => {
    sum.prompt_tokens += tokenNumber(item?.inputTokens);
    sum.completion_tokens += tokenNumber(item?.outputTokens);
    sum.reasoning_tokens += tokenNumber(item?.reasoningTokens);
    sum.prompt_cache_hit_tokens += tokenNumber(item?.cacheSavedTokens);
    if (item?.estimated) sum.estimated_attempts += 1;
    return sum;
  }, {
    prompt_tokens: 0,
    completion_tokens: 0,
    reasoning_tokens: 0,
    prompt_cache_hit_tokens: 0,
    estimated_attempts: 0,
  });
  totals.total_tokens = totals.prompt_tokens + totals.completion_tokens;
  totals.estimated = totals.estimated_attempts > 0;
  return totals;
}

/**
 * 截断续写时去掉"重复开头"：返回 head 与 existing 末尾重叠的字符数。
 * 只在前 300 字范围内判定，避免把真正的正文误判为重复而丢弃。
 */
function countOverlapSuffix(existing, head) {
  const max = Math.min(String(existing || '').length, String(head || '').length, 300);
  for (let k = max; k > 0; k--) {
    if (existing.endsWith(head.slice(0, k))) return k;
  }
  return 0;
}

async function streamGenerate(systemPrompt, userPrompt, onChunk, signal, apiConfig, retries = 2, temperature = 0.85, maxTokens = 16384, timeoutMs = 90000, onReasoning, options = {}) {
  const config = apiConfig || resolveApiConfig(null);
  // 线路诊断：每次 AI 调用打一行"实际连的域名/模型"，只含域名与模型名，绝不含密钥。
  // 用于排查"以为在用 A 线路、其实连的是 B 线路"（例如某条链路漏传了账号/本机配置）。
  try {
    // routeId 含义：'local'=桌面端本机线路；'normal_1'/'vip' 等=服务器默认线路（危险信号：
    // 用户配了自定义模型却出现在这里，说明这条调用链没拿到用户配置）；未标注=账号自备模型。
    console.log(`[线路] ${config.role || 'writing'} → ${new URL(config.baseUrl).host}/${config.model}（来源=${config.routeId || '账号自备'}）`);
  } catch {}
  if (!config.baseUrl || !config.model) {
    const error = new Error('模型线路尚未配置：请在「我的 → 模型配置」（桌面端为「模型线路」）填写你自己的接口地址与模型名称');
    error.isApiError = true;
    throw error;
  }
  const baseUrl = normalizeBaseUrl(config.baseUrl);
  const isOllama = /localhost:11434|127\.0\.0\.1:11434/.test(baseUrl);
  const apiUrl = isOllama ? `${baseUrl}/api/chat` : `${baseUrl}/chat/completions`;
  const jsonModeKey = providerCapKey(config);
  const useJsonMode = () => options.jsonMode === true && !jsonModeRejectedCache.has(jsonModeKey);

  const headers = { 'Content-Type': 'application/json' };
  if (config.apiKey) headers['Authorization'] = `Bearer ${config.apiKey}`;

  // 调用方期望的"正文"输出预算（不含思考）。
  let contentLimitRequested = Math.max(MIN_CONTENT_TOKENS, Math.min(MAX_GENERATION_TOKENS, Number(maxTokens) || 16384));
  // 额度预扣型网关（按 max_tokens 预留额度）会对"要价太大"的请求直接回 402/余额不足：
  // 这类错误原参数重试没有意义，但把输出预算砍小往往就能过 —— 只降级重试一次。
  let quotaShrinkTried = false;
  // 思考策略：预算分离（思考不吃正文预算）、按线路家族选字段、看门狗阈值。
  // 详见 services/thinkingPolicy.js。
  let thinkingPolicy = resolveThinkingPolicy({
    role: config.role || 'writing',
    baseUrl: config.baseUrl,
    contentLimitTokens: contentLimitRequested,
    // 已知上限（历史 400 探明）直接用于预算分配，省掉一次失败的往返。
    providerCapTokens: providerTokenCapCache.get(providerCapKey(config)) || null,
    forceDisabled: config.disableThinking === true,
    hint: options.thinkingHint,
  });
  // 思考字段候选：被服务商拒绝时逐级降级（最后一档不带思考字段）。
  // 线路明确要求"必须开启思考"时，候选顺序改为显式开启字段优先。
  // 已经探明该线路+模型不吃思考字段时，直接只留"不带思考字段"这一档（省掉必然失败的往返）。
  let preferExplicitThinking = false;
  const buildCandidates = (policy) => (thinkingRejectedCache.has(thinkingRejectedKey(config))
    ? thinkingFieldCandidates(policy, { omitAll: true })
    : thinkingFieldCandidates(policy, { preferExplicitEnable: preferExplicitThinking }));
  const rebuildCandidates = (preferExplicit) => {
    if (preferExplicit !== undefined) preferExplicitThinking = preferExplicit;
    fieldCandidates = buildCandidates(thinkingPolicy);
    candidateIndex = 0;
  };
  let fieldCandidates = buildCandidates(thinkingPolicy);
  let candidateIndex = 0;
  let thinkingDowngrades = 0;
  let watchdogHits = 0;
  let emptyReasoningHits = 0;
  // 跨尝试累计的思考字数：被看门狗掐断的那一次思考同样是真实开销，
  // 只统计最后一次会让"思考到底花了多少"失真。
  let totalReasoningChars = 0;
  // 追加"简明思考"要求：线路不支持数字限制思考篇幅时，从第一次请求就主动约束，
  // 避免模型把数万字思考写满才输出正文（这是"首字响应慢"的主因之一）。
  let briefThinkingNote = thinkingPolicy.enabled && !thinkingPolicy.budgetEnforced;
  // 看门狗最多掐断 1 次：被掐断恰恰说明模型需要比阈值更长的思考，
  // 继续逐级"收紧重试"只会让下一轮更早被掐死（表现为长时间生成不完）。
  // 掐一次拿到"这不是失控"的证据后就放行，让本次尝试跑完，由 timeoutMs 兜底。
  const MAX_WATCHDOG_HITS = 1;
  // 一个 streamGenerate 可能包含参数探测、临时错误重试以及截断续写。
  // 过去只返回最后一次请求的 usage，会把前面已经消耗的 token 全部漏掉。
  // 这里按每个真实 HTTP 请求建账，最终统一聚合。
  const attemptsLedger = [];
  let attemptSequence = 0;
  let providerHost = null;
  try { providerHost = new URL(config.baseUrl).host; } catch {}
  const appendAttempt = (data) => {
    const record = buildAttemptRecord({
      ...data,
      role: data?.role || config.role || 'writing',
      taskType: data?.taskType || options.taskType || config.taskType || config.role || 'writing',
      model: data?.model || config.model,
      routeId: data?.routeId || config.routeId || null,
      providerHost: data?.providerHost || providerHost,
      attempt: ++attemptSequence,
    });
    attemptsLedger.push(record);
    return record;
  };
  const appendChildAttempts = (children) => {
    for (const child of (Array.isArray(children) ? children : [])) {
      attemptsLedger.push({
        ...child,
        role: child?.role || config.role || 'writing',
        attempt: ++attemptSequence,
      });
    }
  };
  const attachTelemetry = (error, partialContent = '', extra = {}) => {
    const target = error instanceof Error ? error : new Error(String(error || 'AI API 请求失败'));
    const usage = aggregateAttemptUsage(attemptsLedger);
    target.attempts = attemptsLedger.map(item => ({ ...item }));
    target.usage = usage;
    target.inputTokens = usage.prompt_tokens;
    target.tokenCount = usage.completion_tokens;
    if (partialContent) {
      target.partial = true;
      target.partialContent = partialContent;
    }
    Object.assign(target, extra);
    return target;
  };

  const currentCandidate = () => fieldCandidates[Math.min(candidateIndex, fieldCandidates.length - 1)];

  const buildRequestBody = () => {
    const system = briefThinkingNote ? `${systemPrompt}${BRIEF_THINKING_NOTE}` : systemPrompt;
    return isOllama
      ? { model: config.model, messages: [{ role: 'system', content: system }, { role: 'user', content: userPrompt }], stream: true,
        options: { temperature, num_predict: thinkingPolicy.contentBudget }, ...(useJsonMode() ? { format: 'json' } : {}) }
      : {
        model: config.model,
        messages: [{ role: 'system', content: system }, { role: 'user', content: userPrompt }],
        stream: true,
        temperature,
        max_tokens: thinkingPolicy.maxTokens,
        ...(useJsonMode() ? { response_format: { type: 'json_object' } } : {}),
        ...(usageStreamRejectedCache.has(usageStreamRejectedKey(config))
          ? {}
          : { stream_options: { include_usage: true } }),
        ...currentCandidate().fields,
      };
  };

  for (let attempt = 0; attempt <= retries; attempt++) {
    // An external abort is a caller decision (for example, the chapter-plan
    // deadline). It must end the operation immediately instead of turning
    // into another full-length retry.
    if (signal?.aborted) {
      const error = new Error('AI API 请求已取消');
      error.name = 'AbortError';
      throw error;
    }
    let timeoutId;
    let currentSignal;
    let requestInputEstimate = 0;
    let fullContent = '';
    let providerUsage = null;
    let finishReason = null;
    let providerDone = false;
    let malformedStreamFrames = 0;
    let reasoningChars = 0;
    let reasoningTokenEstimate = 0;
    let attemptRecorded = false;
    let attemptRecord = null;
    let streamStarted = false;
    const attemptStartedAtMs = Date.now();
    let responseStatus = null;
    const recordPhysicalAttempt = (data = {}) => {
      if (attemptRecorded) {
        if (data.retryReason) attemptRecord.retryReason = data.retryReason;
        if (data.error) attemptRecord.error = String(data.error).slice(0, 1000);
        return attemptRecord;
      }
      attemptRecord = appendAttempt({
        usage: providerUsage,
        estimatedInputTokens: requestInputEstimate,
        estimatedOutputTokens: countTokens(fullContent),
        estimatedReasoningTokens: reasoningTokenEstimate,
        finishReason,
        startedAt: new Date(attemptStartedAtMs).toISOString(),
        durationMs: Date.now() - attemptStartedAtMs,
        statusCode: data.statusCode || responseStatus,
        ...data,
      });
      attemptRecorded = true;
      return attemptRecord;
    };
    try {
      const timeoutController = new AbortController();
      // 超时按"每次尝试"计算，不是全请求共享：思考型线路一次空输出尝试
      // 可能消耗数百秒，若共享剩余时间，最后一次尝试会立刻超时。
      timeoutId = setTimeout(() => timeoutController.abort(), Math.max(5000, Number(timeoutMs) || 90000));

      // 构建本次尝试的合并 signal
      // 关键：重试时如果外部 signal 已被 abort（如章节计划 45s 超时），
      // 不能重复使用它（否则重试立刻失败），此时只使用内部超时 signal
      if (signal && !signal.aborted) {
        if (typeof AbortSignal.any === 'function') {
          currentSignal = AbortSignal.any([signal, timeoutController.signal]);
        } else {
          signal.addEventListener('abort', () => timeoutController.abort(), { once: true });
          currentSignal = signal;
        }
      } else {
        currentSignal = timeoutController.signal;
      }

      const requestBody = buildRequestBody();
      const jsonModeRequested = Boolean(requestBody.response_format || requestBody.format === 'json');
      requestInputEstimate = (requestBody.messages || []).reduce(
        (sum, message) => sum + countTokens(message?.content || ''),
        0,
      );
      const response = await fetch(apiUrl, { method: 'POST', headers, body: JSON.stringify(requestBody), signal: currentSignal });
      responseStatus = response.status || (response.ok ? 200 : null);

      if (!response.ok) {
        const errorText = await response.text();
        clearTimeout(timeoutId);
        // Only retry without JSON mode when the provider rejects that parameter
        // before generating. Remember the rejection for the remaining parts.
        if (jsonModeRequested && [400, 422].includes(response.status)
            && (isOllama ? /\bformat\b/i : /response_format|json_object/i).test(errorText)
            && /unsupported|not\s+support|unknown|unrecognized|invalid|not\s+(?:permitted|allowed)|extra\s+(?:field|inputs)|不支持|未知|无效|无法识别/i.test(errorText)) {
          if (jsonModeRejectedCache.size >= PROVIDER_CAP_CACHE_LIMIT) {
            jsonModeRejectedCache.delete(jsonModeRejectedCache.keys().next().value);
          }
          jsonModeRejectedCache.add(jsonModeKey);
          recordPhysicalAttempt({ accepted: false, discarded: true, error: errorText, retryReason: 'json_mode_unsupported' });
          attempt -= 1;
          continue;
        }
        // Some compatible gateways reject include_usage instead of ignoring it.
        // Adapt once, cache the capability, and keep the failed physical request
        // in the attempt ledger.
        if (!isOllama && isUsageStreamParamRejected(errorText)
            && !usageStreamRejectedCache.has(usageStreamRejectedKey(config))) {
          usageStreamRejectedCache.add(usageStreamRejectedKey(config));
          recordPhysicalAttempt({
            accepted: false, discarded: true, error: errorText,
            retryReason: 'usage_stream_unsupported',
          });
          console.warn(`AI 线路不接受 stream_options.include_usage，已降级并记住：${config.model}`);
          attempt -= 1;
          continue;
        }
        // 1) 模型要求"必须开启深度思考"：不再直接报"不支持"，而是开启思考并把
        //    思考预算纳入预算分离（正文预算不受影响），这样深度思考模型可以直接使用。
        if (/必须开启|must\s+(be\s+)?enable|required/i.test(errorText) && /深度思考|thinking|reasoning/i.test(errorText)) {
          const nextPolicy = enableThinking(thinkingPolicy);
          const changed = !thinkingPolicy.enabled || thinkingPolicy.thinkingBudget !== nextPolicy.thinkingBudget;
          thinkingPolicy = nextPolicy;
          rebuildCandidates(true);
          if (changed) {
            recordPhysicalAttempt({
              accepted: false, discarded: true, error: errorText,
              retryReason: 'thinking_required',
            });
            console.warn(`AI 线路要求必须开启深度思考，已按策略开启：${describeThinkingPolicy(thinkingPolicy)}`);
            attempt -= 1; // 参数适配不计入重试次数
            continue;
          }
        }
        // 2) 思考字段不被识别/不受支持：thinking / enable_thinking / reasoning_effort /
        //    reasoning（DeepSeek 会报"当前模型不支持该能力：reasoning"）。
        //    逐级降级到下一组候选，最后一档完全不带思考字段；判定统一走 isThinkingParamRejected。
        if (isThinkingParamRejected(errorText) && candidateIndex < fieldCandidates.length - 1) {
          const rejected = currentCandidate().label;
          candidateIndex += 1;
          thinkingDowngrades += 1;
          // 已降到"完全不带思考字段"这一档：说明该线路+模型整体不吃这类参数，记住它
          if (candidateIndex >= fieldCandidates.length - 1) {
            thinkingRejectedCache.add(thinkingRejectedKey(config));
            console.warn(`AI 线路不接受思考参数（${rejected}），后续请求不再下发思考字段：${config.model}`);
          }
          recordPhysicalAttempt({
            accepted: false, discarded: true, error: errorText,
            retryReason: 'thinking_parameter_fallback',
          });
          console.warn(`AI API 拒绝思考参数（${rejected}），降级为 ${currentCandidate().label} 后重试`);
          attempt -= 1;
          continue;
        }
        // 3) max_tokens 超出线路上限：优先压缩思考预算，正文预算尽量保住。
        const providerMaxTokens = extractProviderMaxTokens(errorText);
        if (providerMaxTokens && thinkingPolicy.maxTokens > providerMaxTokens) {
          const previous = thinkingPolicy;
          rememberProviderCap(config, providerMaxTokens);
          thinkingPolicy = resolveThinkingPolicy({
            role: config.role || 'writing',
            baseUrl: config.baseUrl,
            contentLimitTokens: contentLimitRequested,
            providerCapTokens: providerMaxTokens,
            forceDisabled: config.disableThinking === true,
          });
          recordPhysicalAttempt({
            accepted: false, discarded: true, error: errorText,
            retryReason: 'provider_token_cap',
          });
          console.warn(`AI API max_tokens 超限（${previous.maxTokens}→${thinkingPolicy.maxTokens}，上限 ${providerMaxTokens}），已优先压缩思考预算：${describeThinkingPolicy(thinkingPolicy)}`);
          attempt -= 1;
          continue;
        }
        if ((response.status === 503 || response.status === 429) && attempt < retries) {
          recordPhysicalAttempt({
            accepted: false, discarded: true, error: errorText,
            retryReason: response.status === 429 ? 'rate_limited' : 'service_unavailable',
          });
          const delay = Math.pow(2, attempt) * 1000;
          console.warn(`AI API 请求 ${response.status}，第 ${attempt + 1} 次重试，等待 ${delay}ms`);
          await new Promise(r => setTimeout(r, delay));
          continue;
        }
        // 所有重试耗尽或不可重试的错误，抛出友好提示
        const friendlyMsg = getFriendlyErrorMessage(response.status, errorText);
        const err = new Error(friendlyMsg);
        err.statusCode = response.status;
        err.isApiError = true;
        err.attemptRecord = recordPhysicalAttempt({
          accepted: false, discarded: true, error: errorText,
        });
        throw err;
      }

      streamStarted = true;
      const reader = response.body.getReader();
      // 宽容解码：线路偶发非法字节时保留为 U+FFFD（�）并继续生成，
      // 不因个别乱码中止或重试，避免重复消耗整次生成的 token。
      const decoder = new TextDecoder('utf-8');
      let buffer = '';
      // 服务商在流末尾返回的实际用量（若支持）。DeepSeek 附带
      // prompt_cache_hit_tokens，OpenAI 兼容线路在 prompt_tokens_details.cached_tokens
      // 中给出前缀缓存命中量。不做请求体改动，被动捕获即可，兼容所有线路。
      // finish_reason 与 reasoning 累计用于空输出诊断与看门狗判定。
      // 看门狗：思考长度超过策略上限且正文仍未开始 → 立刻掐断本次尝试。
      // 旧实现只能等模型把思考写完（实测可达数万字、数百秒）才知道正文没了。
      let watchdogTripped = false;

      const consumeProviderLine = (line) => {
        const trimmed = String(line || '').trim();
        if (!trimmed || trimmed.startsWith(':')) return;
        if (!isOllama && !trimmed.startsWith('data:')) return;
        const data = isOllama ? trimmed : trimmed.slice(5).trimStart();
        if (data === '[DONE]') { providerDone = true; return; }
        let parsed;
        try { parsed = JSON.parse(data); } catch { malformedStreamFrames += 1; return; }
        const content = isOllama ? parsed.message?.content || '' : parsed.choices?.[0]?.delta?.content || '';
        if (content) { fullContent += content; if (onChunk) onChunk(content); }
        // 思考字段兼容：DeepSeek/智谱等用 reasoning_content，AMD RADEON 等平台用
        // reasoning。只认前者会让这类线路的思考完全"不可见"——reasoningChars 恒为 0，
        // "思考耗尽预算 → 自动收紧思考"的止血机制因此失效，空输出重试全部失败。
        const delta = isOllama ? null : parsed.choices?.[0]?.delta;
        const reasoning = (delta?.reasoning_content || delta?.reasoning || '');
        if (reasoning) {
          reasoningChars += reasoning.length;
          reasoningTokenEstimate += countTokens(reasoning);
          if (onReasoning) onReasoning(reasoning);
        }
        const reason = isOllama ? parsed.done_reason : parsed.choices?.[0]?.finish_reason;
        if (reason) finishReason = reason;
        if (isOllama && parsed.done) providerDone = true;
        if (isOllama && parsed.done && (parsed.prompt_eval_count || parsed.eval_count)) {
          providerUsage = { prompt_tokens: parsed.prompt_eval_count, completion_tokens: parsed.eval_count };
        } else if (parsed.usage && typeof parsed.usage === 'object') providerUsage = parsed.usage;
      };

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });

        const lines = buffer.split('\n');
        buffer = lines.pop() || '';
        for (const line of lines) consumeProviderLine(line);

        // 看门狗判定：思考已经超出预算且正文仍未开始输出，继续等下去只会烧时间与 token。
        // 阈值由 thinkingPolicy 给出（按思考预算换算为字数）。
        // 但"掐断"只能试两次：有些线路（如必须开启深度思考的线路）既关不掉思考、
        // 又习惯先思考数千字再动笔，反复掐断会让每次尝试都停在思考阶段、正文永远为空
        // （表现为"大纲生成失败/生成过程中出现错误"）。掐到上限后就放它跑完，
        // 由 timeoutMs 兜底，而不是把请求掐死。
        if (!watchdogTripped
            && watchdogHits < MAX_WATCHDOG_HITS
            && thinkingPolicy.maxReasoningChars > 0
            && reasoningChars > thinkingPolicy.maxReasoningChars
            && fullContent.trim().length < 200) {
          watchdogTripped = true;
          console.warn(`[Thinking] 思考已达 ${reasoningChars} 字（上限 ${thinkingPolicy.maxReasoningChars} 字）且正文未开始，掐断本次尝试`);
          try { await reader.cancel(); } catch {}
          break;
        }
      } // while

      // 冲刷 TextDecoder 内部可能保留的尾字节；不完整 UTF-8 会被替换为 �，不中止生成。
      buffer += decoder.decode();
      // Some gateways close the last data line without a newline. Its JSON
      // closers, finish_reason and usage are just as important as earlier lines.
      if (!watchdogTripped && buffer.trim()) consumeProviderLine(buffer);
      buffer = '';

      // 超时需覆盖整个流式读取过程：头部到达即停表会让慢速流（思考模型
      // 长推理）在无超时保护下无限挂起。到这里流已结束，停表。
      clearTimeout(timeoutId);
      totalReasoningChars += reasoningChars;

      // 看门狗掐断：收紧思考策略（连续掐断则直接关闭思考）后立即重试。
      // 这是"深度思考模型响应慢"的主要止血点——不再等模型把失控的思考写完。
      if (watchdogTripped && watchdogHits < MAX_WATCHDOG_HITS) {
        recordPhysicalAttempt({
          accepted: false,
          discarded: true,
          retryReason: 'thinking_watchdog',
          error: `reasoning exceeded ${thinkingPolicy.maxReasoningChars} chars before usable content`,
        });
        watchdogHits += 1;
        const disable = watchdogHits >= MAX_WATCHDOG_HITS;
        thinkingPolicy = tightenThinking(thinkingPolicy, { disableThinking: disable });
        rebuildCandidates();
        // 仍保留思考的线路（无预算数字可调）改用提示层收紧。
        if (thinkingPolicy.enabled) briefThinkingNote = true;
        console.warn(`[Thinking] 第 ${watchdogHits} 次掐断，收紧为：${describeThinkingPolicy(thinkingPolicy)}`);
        attempt -= 1; // 参数适配不计入重试次数
        await new Promise(r => setTimeout(r, 400));
        continue;
      }

      if (options.requireTerminal && fullContent.trim() && !providerDone && !finishReason) {
        throw new Error('模型正文流未发送结束标记，正在从已保存的草稿恢复');
      }

      // 空输出检测：模型返回 200 但正文为空，视为失败并重试。
      // 若原因是思考吃满预算（finish=length 且有 reasoning），旧实现"放大总预算"
      // 只会让下一次思考更长更慢；改为压缩/关闭思考并保持正文预算不变。
      if (!fullContent.trim() && attempt < retries) {
        recordPhysicalAttempt({
          accepted: false,
          discarded: true,
          retryReason: finishReason === 'length' && reasoningChars > 0
            ? 'reasoning_exhausted_budget'
            : 'empty_output',
          error: 'provider returned no usable content',
        });
        const delay = Math.pow(2, attempt) * 1500;
        if (finishReason === 'length' && reasoningChars > 0) {
          emptyReasoningHits += 1;
          const disable = emptyReasoningHits >= 2;
          thinkingPolicy = tightenThinking(thinkingPolicy, { disableThinking: disable });
          rebuildCandidates();
          if (thinkingPolicy.enabled) briefThinkingNote = true;
          console.warn(`AI 思考耗尽输出预算（reasoning ${reasoningChars} 字），${disable ? '已关闭思考' : '已压缩思考预算'}并保持正文预算 ${thinkingPolicy.contentBudget} 后重试：${describeThinkingPolicy(thinkingPolicy)}`);
        }
        console.warn(`AI API 返回空内容，第 ${attempt + 1} 次重试，等待 ${delay}ms`);
        await new Promise(r => setTimeout(r, delay));
        continue;
      }

      // This physical request is now part of the returned result. A truncated
      // response is accepted as a prefix and may be completed by child calls;
      // it must not be counted as discarded output.
      recordPhysicalAttempt({
        accepted: Boolean(fullContent.trim()),
        discarded: !fullContent.trim(),
        error: fullContent.trim() ? null : 'provider returned no usable content',
      });

      // 截断续写：finish=length 说明正文被输出预算截断，此时结果本身是可用正文，
      // 与其把半截大纲丢弃，不如补一次“从中断处继续”。仅调用方显式开启时生效。
      // 大纲可显式取消轮数限制，由调用方的总截止时间和取消信号兜底。
      // 其他任务保留原有轮数限制，避免改变结构化分块等调用的重试策略。
      let stitchedRounds = 0;
      const maxStitchRounds = options.stitchOnTruncation === true
        ? (options.continueUntilComplete === true && signal
          ? Infinity : Math.max(0, Math.min(8, Number(options.maxStitchRounds ?? 1))))
        : 0;
      // 散文接缝完整性：结尾不是句末/结构终止符说明上一轮在句子中间被截断，
      // 直接字符串拼接会在接缝处产生断裂语义（大纲预览实测出现过）。
      // JSON 分支有自己的结构化续写协议，不做句子边界判断。
      const SENTENCE_END_RE = /[.。?？!！;；…”"'』」)】]$/;
      let lastBoundaryBroken = false;
      while (finishReason === 'length'
             && fullContent.trim().length > 0
             && !signal?.aborted
             && stitchedRounds < maxStitchRounds) {
        stitchedRounds += 1;
        options.onStitch?.(stitchedRounds);
        const overlapLimit = 300;
        const tail = fullContent.slice(-6000);
        const jsonOutput = options.outputFormat === 'json';
        const boundaryBroken = !jsonOutput && !SENTENCE_END_RE.test(fullContent.trimEnd());
        lastBoundaryBroken = boundaryBroken;
        if (boundaryBroken) {
          options.onStitchBoundary?.({ round: stitchedRounds, boundaryBroken, boundaryText: fullContent.slice(-60) });
        }
        const seamInstruction = boundaryBroken
          ? `\n\n【接续边界】上一次输出在句子中间被截断，结尾是「…${fullContent.slice(-60)}」。请从这个字之后无缝接续，先把这半句话补写完整（不要重复已有文字），再继续后续内容。`
          : '';
        const continuationPrompt = jsonOutput
          ? `【原始结构化任务，仍须完整执行】\n${userPrompt}\n\n上一次JSON因输出上限中断。只输出紧接中断位置的剩余字符，补齐尚未完成的字段、数组和根对象；不重新输出整个对象，不加代码围栏或说明，不能把嵌套对象当成完整蓝图。\n【已输出JSON的开头】\n${fullContent.slice(0, 1800)}\n【已输出JSON的末端，严格从此后继续】\n${fullContent.slice(-6000)}`
          : `【原始任务，仍须完整执行所有要求】\n${userPrompt}\n\n你的上一次输出因为长度限制被截断了。请**只输出尚未写完的剩余部分**，严格从中断处接续，不要重复已经写过的内容，不要重新开头，不要输出任何解释或标记。必须完成原始任务的全部要求，不要因本次是续写而提前总结收尾。${seamInstruction}\n\n【已输出内容的开头（仅供核对结构，切勿重复）】\n${fullContent.slice(0, 1800)}\n【已输出内容的结尾片段（仅供衔接参考，切勿重复）】\n${tail}`;
        // A repeated brace or quote is often required JSON syntax, not prose
        // overlap. Never drop structural characters at the stitch boundary.
        const continuationOverlap = held => jsonOutput ? 0 : countOverlapSuffix(fullContent, held.slice(0, overlapLimit));
        // 续写内容先缓冲前 300 字用于去掉与既有内容的重复前缀，其余实时透传，
        // 避免前端出现"重复了一段"的观感。emitted 记录"已发给前端的新增部分"，
        // 保证服务端累加值与前端所见完全一致。
        let held = '';
        let flushing = false;
        let emitted = '';
        const chapterWriter = options.taskType === 'chapter_write' && !jsonOutput
          ? createChapterContinuationWriter(fullContent, onChunk) : null;
        const forward = (chunk) => {
          if (flushing) { emitted += chunk; if (onChunk) onChunk(chunk); return; }
          held += chunk;
          if (held.length >= overlapLimit) {
            const overlap = continuationOverlap(held);
            const rest = held.slice(overlap);
            held = '';
            flushing = true;
            if (rest) { emitted += rest; if (onChunk) onChunk(rest); }
          }
        };
        try {
          const continued = await streamGenerate(
            systemPrompt, continuationPrompt, chapterWriter?.write || forward, signal, apiConfig,
            0, temperature, Math.max(2048, thinkingPolicy.contentBudget),
            timeoutMs, onReasoning, { ...options, stitchOnTruncation: false }
          );
          if (chapterWriter) emitted = chapterWriter.finish();
          // 流已结束但缓冲未满 300 字：此时才能判定重复前缀并补发。
          if (!flushing) {
            const overlap = continuationOverlap(held);
            const rest = held.slice(overlap);
            held = '';
            if (rest) { emitted += rest; if (onChunk) onChunk(rest); }
          }
          if (!emitted) {
            appendChildAttempts((continued?.attempts || []).map(item => ({
              ...item,
              accepted: false,
              discarded: true,
              retryReason: item.retryReason || 'duplicate_continuation',
            })));
            console.warn('[Stitch] 续写未产生新增内容，停止拼接');
            break;
          }
          appendChildAttempts(continued?.attempts);
          fullContent = `${fullContent}${emitted}`;
          finishReason = continued?.finishReason || null;
          if (continued?.reasoningChars) totalReasoningChars += continued.reasoningChars;
          console.log(`[Stitch] 第 ${stitchedRounds} 轮补全完成，正文 ${fullContent.length} 字（继续状态：${finishReason || 'done'}）`);
        } catch (error) {
          if (chapterWriter) emitted = chapterWriter.finish(true);
          // 续写失败不应让已产出的正文作废。若子调用已经流出一部分，
          // forward 已完成去重与透传，这里也把同一份 emitted 合并进返回值，
          // 保证调用方保存的内容与用户实际看到的内容一致。
          if (!flushing && held) {
            const overlap = continuationOverlap(held);
            const rest = held.slice(overlap);
            held = '';
            if (rest) { emitted += rest; if (onChunk) onChunk(rest); }
          }
          appendChildAttempts((error?.attempts || []).map(item => emitted ? item : ({
            ...item,
            accepted: false,
            discarded: true,
            retryReason: item.retryReason || 'continuation_failed',
          })));
          if (emitted) fullContent = `${fullContent}${emitted}`;
          if (Number(error?.reasoningChars) > 0) totalReasoningChars += Number(error.reasoningChars);
          console.warn('[Stitch] 截断续写失败，保留已生成内容:', error.message);
          break;
        }
      }

      const cumulativeUsage = aggregateAttemptUsage(attemptsLedger);
      return {
        content: fullContent,
        tokenCount: countTokens(fullContent),
        inputTokens: cumulativeUsage.prompt_tokens,
        usage: cumulativeUsage,
        attempts: attemptsLedger.map(item => ({ ...item })),
        // 诊断字段：思考字数与截断状态供调用方记账/展示。
        reasoningChars: totalReasoningChars,
        finishReason,
        jsonModeRequested,
        malformedStreamFrames,
        stitchedRounds,
        // 最近一次截断接缝是否落在句子中间；调用方可据此提示人工检查接缝语句。
        stitchBoundaryIncomplete: stitchedRounds > 0 && lastBoundaryBroken,
        thinkingDowngrades,
        thinkingPolicy: {
          enabled: thinkingPolicy.enabled,
          family: thinkingPolicy.family,
          budgetTokens: thinkingPolicy.thinkingBudget,
          contentBudget: thinkingPolicy.contentBudget,
          effort: thinkingPolicy.effort,
        },
      };

    } catch (e) {
      clearTimeout(timeoutId);
      // Once any visible正文 has been streamed, restarting the original prompt
      // would emit a second beginning and bill the user twice. Surface a
      // resumable partial error instead; the generation job can checkpoint the
      // exact prefix and continue from its tail.
      if (streamStarted && fullContent.length > 0) {
        recordPhysicalAttempt({
          accepted: true,
          discarded: false,
          error: e?.message || 'stream interrupted after partial output',
          retryReason: 'partial_output_requires_resume',
          finishReason: finishReason || 'stream_error',
        });
        const partialError = attachTelemetry(e, fullContent, {
          finishReason: finishReason || 'stream_error',
          reasoningChars: totalReasoningChars + reasoningChars,
          resumable: true,
        });
        partialError.isApiError = true;
        throw partialError;
      }

      // Network/HTTP failures before正文 may still be retried. Keep every
      // physical attempt, including capability probing and timeouts, in the
      // ledger even when the provider supplied no usage frame.
      recordPhysicalAttempt({
        accepted: false,
        discarded: true,
        error: e?.message || String(e),
      });
      // 强制深推模型换参数重试也必然失败，直接把提示抛给用户
      if (e.forceThinking) throw attachTelemetry(e);
      if (signal?.aborted) {
        const cancelled = (e.name === 'AbortError')
          ? new Error('AI API 请求已取消')
          : e;
        cancelled.name = 'AbortError';
        throw attachTelemetry(cancelled);
      }
      // ① 额度预扣型网关：按 max_tokens 预留额度，请求"要价"太大就直接回 402/余额不足
      //    （同一个 key 在别的客户端能用，就是因为那边 max_tokens 小得多）。
      //    原参数重试没用，但把输出预算砍到 1/4 并关掉思考后往往能过 → 降级重试一次。
      const quotaRejected = /balance is insufficient|insufficient[_ ]?balance|insufficient_quota|insufficient funds|quota|402|余额|额度/i.test(String(e.message || ''));
      if (quotaRejected && !quotaShrinkTried) {
        attemptRecord.retryReason = 'quota_budget_shrink';
        quotaShrinkTried = true;
        const previousBudget = thinkingPolicy.maxTokens;
        contentLimitRequested = Math.max(1024, Math.floor(contentLimitRequested / 4));
        thinkingPolicy = resolveThinkingPolicy({
          role: config.role || 'writing',
          baseUrl: config.baseUrl,
          contentLimitTokens: contentLimitRequested,
          forceDisabled: true,
        });
        fieldCandidates = buildCandidates(thinkingPolicy);
        candidateIndex = 0;
        briefThinkingNote = false;
        console.warn(`[额度] 上游按预留额度拒绝请求（原 max_tokens≈${previousBudget}），改用更小预算重试：max_tokens≈${thinkingPolicy.maxTokens}，已关闭思考`);
        // Budget negotiation gets one request even when transient retries are disabled.
        attempt--;
        continue;
      }
      // ② Key 错误 / 模型名或地址错这类配置问题，重试不会自愈，直接抛出可读原因；
      //    额度类错误若已降级试过仍被拒，也在这里给出结论。
      // 错误里带上"当前线路"，一眼看出是哪个端点在报错（避免"以为在用 A、其实连的是 B"）
      let routeHost = config.baseUrl;
      try { routeHost = new URL(config.baseUrl).host } catch {}
      const configError = quotaRejected ? '上游账户余额/额度不足，请检查当前线路的可用额度' : describeConfigError(e.message);
      const shrinkNote = quotaRejected && quotaShrinkTried ? '（已尝试更小的输出预算仍被拒）' : '';
      if (configError) {
        const configErr = new Error(`${configError} —— 当前线路：${config.model} @ ${routeHost}${shrinkNote}`);
        // 必须带上 isApiError / statusCode：SSE 路由层靠 isApiError 决定是否把真实原因透给用户
        // （见 routes/novel.js 的 catch），漏了它用户只会看到"生成过程中出现错误，请稍后重试"
        // 这种无从下手的兜底文案 —— 额度不足、Key 错误等都会被这一句吃掉。
        configErr.isApiError = true;
        configErr.statusCode = e?.statusCode || 0;
        if (quotaRejected) configErr.code = 'AI_PROVIDER_QUOTA';
        throw attachTelemetry(configErr);
      }
      if (attempt < retries) {
        attemptRecord.retryReason = e?.name === 'AbortError' ? 'timeout' : 'transient_error';
        const delay = Math.pow(2, attempt) * 1000;
        console.warn(`AI API 请求异常（${e.message}），第 ${attempt + 1} 次重试，等待 ${delay}ms`);
        await new Promise(r => setTimeout(r, delay));
        continue;
      }
      // 所有重试耗尽，向外抛。超时与连接中断同样属于“调用方可见的上游错误”：
      // 漏掉 isApiError，SSE 路由只会退化成“初始蓝图生成失败，请稍后重试”这类
      // 无信息兜底文案，错误编号在日志里也没法对应具体原因。
      const timedOut = e?.name === 'AbortError';
      const finalError = timedOut
        ? new Error(`AI API 请求超时（${Math.round((Number(timeoutMs) || 90000) / 1000)}s）`)
        : (e instanceof Error ? e : new Error(String(e || 'AI API 请求失败')));
      const connectionLost = timedOut || /fetch failed|ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|socket hang up|terminated|stream (?:error|reset|closed)/i.test(String(e?.message || ''));
      if (connectionLost) {
        let routeHost = config.baseUrl;
        try { routeHost = new URL(config.baseUrl).host; } catch {}
        finalError.message = `${finalError.message} —— 当前线路：${config.model} @ ${routeHost}`;
        finalError.isApiError = true;
        finalError.statusCode = e?.statusCode || 0;
        finalError.failureSource = 'provider_network';
      }
      throw attachTelemetry(finalError);
    }
  } // for
  // 所有尝试均失败（理论上不会到达，但保留以防万一）
  throw attachTelemetry(new Error('AI API 请求失败，所有重试均已耗尽'));
}

/**
 * 构建章节计划表（细化到每一章的事件、伏笔、字数）
 */
function getChapterPlanOutputTokens(targetWordCount, chapterWordTarget, targetChapterCount, initialBatchEnd) {
  const chapterWords = normalizeChapterWordTarget(chapterWordTarget);
  const fixed = normalizeTargetChapterCount(targetChapterCount);
  const totalChapters = fixed || Math.max(10, Math.ceil((Number(targetWordCount) || 50000) / chapterWords));
  const chapters = fixed && Number.isSafeInteger(initialBatchEnd) && initialBatchEnd > 0 ? Math.min(totalChapters, initialBatchEnd) : totalChapters;
  return Math.max(16384, Math.min(120000, Math.ceil(chapters * 135)));
}

function buildChapterPlan(outline, targetWordCount, protagonistName, worldSetting, persona, storyBlueprint, chapterWordTarget, resolvedType, targetChapterCount, initialBatchEnd) {
  // 兼容两种历史调用形态：旧形态第 5 位是一个已废弃的上下文参数
  // (outline, target, proto, world, unusedContext, persona, blueprint)，
  // 新形态是 (outline, target, proto, world, persona, blueprint, chapterWordTarget, resolvedType)。
  // 第 7 位是数字即新形态，否则按旧形态重排（此时第 8 位只可能是类型对象）。
  if (arguments.length >= 7 && arguments.length < 9 && typeof arguments[6] !== 'number') {
    storyBlueprint = arguments[6];
    persona = arguments[5];
    chapterWordTarget = undefined;
    resolvedType = (arguments.length >= 8 && arguments[7] && typeof arguments[7] === 'object') ? arguments[7] : undefined;
  }
  const chapterWords = normalizeChapterWordTarget(chapterWordTarget);
  const fixed = normalizeTargetChapterCount(targetChapterCount);
  const estChapters = fixed || Math.max(10, Math.ceil((Number(targetWordCount) || 50000) / chapterWords));
  const batchEnd = fixed && Number.isSafeInteger(initialBatchEnd) && initialBatchEnd > 0 ? Math.min(estChapters, initialBatchEnd) : estChapters;
  const closingStart = getClosingWindowStart(estChapters);
  const plannedBreaths = Math.max(fixed ? 0 : 1, Math.round(estChapters * 0.09));
  // 章节字数带宽：3000 字时为 2000-4200（与旧口径一致），大章按比例放宽。
  const wordBandLow = Math.max(1200, Math.floor(chapterWords * 0.67));
  const wordBandHigh = Math.ceil(chapterWords * 1.4);
  const chapterPacing = chapterWords >= 6000
    ? `\n8. 每章约${chapterWords}字属于大章：必须承载完整的信息链或冲突推进（场景→交锋/推理→新局面），禁止把一章拆成多个场景重复或压缩成事件清单。`
    : '';
  const blueprint = storyBlueprint && typeof storyBlueprint === 'object' ? storyBlueprint : {};
  const compactBlueprintStage = (phase, includeSubphases = false) => ({
    title: phase.title || '', startChapter: phase.startChapter || 1, endChapter: phase.endChapter || estChapters,
    goal: phase.goal || '', obstacle: phase.obstacle || '', reversal: phase.reversal || '', threads: phase.threads || [],
    ...(phase.planText ? { planText: phase.planText } : {}),
    tagCommitments: phase.tagCommitments || [], characterBeats: phase.characterBeats || [],
    requiredScenes: phase.requiredScenes || [], forbiddenDrift: phase.forbiddenDrift || [],
    entryCondition: phase.entryCondition || '', exitCondition: phase.exitCondition || '',
    foreshadowing: phase.foreshadowing || [], unresolvedQuestions: phase.unresolvedQuestions || [],
    ...(includeSubphases ? { subphases: (phase.subphases || []).map((item) => compactBlueprintStage(item, false)) } : {}),
  });
  const blueprintPhases = Array.isArray(blueprint.phases)
    ? blueprint.phases.slice(0, 16).map((phase) => compactBlueprintStage(phase, true))
    : [];
  const rollingPlan = blueprint.rollingPlan && typeof blueprint.rollingPlan === 'object'
    ? blueprint.rollingPlan
    : null;
  const blueprintBrief = blueprintPhases.length
    ? `

【用户已确认的故事蓝图（必须落实到章节计划）】
主线：${String(blueprint.mainArc || '').slice(0, 1600)}
  全书标签清单：${Array.isArray(blueprint.tagChecklist) ? blueprint.tagChecklist.join('、') : '无'}
不可改写事实：${Array.isArray(blueprint.lockedFacts) ? blueprint.lockedFacts.join('；') : '无'}
  全书篇章与篇章内小阶段：${JSON.stringify(blueprintPhases)}
  滚动执行蓝图：${rollingPlan ? JSON.stringify(rollingPlan) : '无'}
  章节计划必须逐项落实蓝图的阶段边界、标签兑现、人物目标/冲突/变化/声线、必备场景、禁止漂移、关系变化与伏笔位置。滚动执行窗口内的章节必须优先采用逐章执行卡，不能只在总述里提及。`
    : `

【故事蓝图】当前没有用户确认的细化蓝图。请根据大纲和人物关系自行形成阶段、支线和伏笔安排，但不要凭空改变大纲已确定的事实。`;

  // 类型元数据与基调提示：章节计划决定每章写什么，缺了它们 SKU/类型选的 tag
  // 只能在正文阶段补救（此前计划提示里完全没有类型信息，是"选什么都一样"的来源之一）。
  const planTypeMeta = renderTypeMetaBlock(resolvedType);
  const planToneHint = renderTonePlanHint(resolvedType);
  let planPrompt = `你是一位专业的小说章节规划师。请根据以下素材制定一份详细的章节计划表。${buildPersonaPrompt(persona, { includeDeslop: false })}

目标：约${targetWordCount}字，${fixed ? '全书固定' : '预计'}${estChapters}章（每章约${chapterWords}字）
${batchEnd < estChapters ? `本次仅制定第1至第${batchEnd}章的执行卡。全书的阶段边界、揭晓、回收和终局仍按第${estChapters}章完结安排。` : ''}

素材：
主角：${protagonistName || '未设定'}
世界观：${worldSetting || '自由发挥'}
${planTypeMeta ? `${planTypeMeta}\n` : ''}${planToneHint ? `${planToneHint}\n` : ''}${resolvedType?.tagContract ? `${resolvedType.tagContract}\n` : ''}大纲：
${outline || '无大纲，请自行规划故事'}`;

  planPrompt += blueprintBrief;

  planPrompt += `\n\n为避免长篇计划在输出时被截断，必须使用下面的紧凑 JSON 格式。不要 Markdown、不要解释、不要代码块：
{"version":1,"phases":["阶段名：目标"],"chapters":[[章节号,目标字数,"核心事件","埋伏笔（无则空字符串）","回收伏笔（无则空字符串）","关键角色（无则空字符串）","章节角色",张力,"章节短标题","所属阶段","本章支线焦点（无则空字符串）","关系变化","缓冲功能（无则空字符串）","标签兑现（顿号分隔）","人物目标/冲突/变化/声线","必备场景（顿号分隔）","禁止漂移（顿号分隔）"]]}

示例：
{"version":1,"phases":["开端：建立危机"],"chapters":[[1,3000,"收到匿名来信","旧钥匙","","林舟、苏晚","主线推进",5,"雨夜来信","开端","苏晚的隐瞒","两人从合作转为互相试探","","校园、搞笑","林舟想藏信却越描越黑；苏晚用短句追问，林舟慌乱跑题","午休教室","禁止霸总式命令、禁止全员理性说明"]]}

关键规则：
1. 必须完整输出第 1 至第 ${batchEnd} 章，不能省略、不能用“其余同理”。每个核心事件限 18-42 个汉字，其他字符串尽量短。
2. 每章只能有一个核心事件；相邻章节不得重复。章节角色只可使用：主线推进、关系推进、信息揭示、喘息推进、收束。
3. 同一伏笔在埋设与回收字段使用同一名称。将回收分配到对应剧情出现的章节，第${closingStart}章起集中完成剩余伏笔和人物关系的收束。进入终局窗口时，检查所有未回收伏笔并把它们重新分配到剩余章节。第${estChapters}章必须是“收束”，以具体场景呈现核心冲突结果、人物选择和后果。终局只推进已建立的矛盾，不再埋设需要后续章节回答的伏笔。没有伏笔或角色请使用空字符串。
4. 张力是 1-10；连续 3 章不得都高于 7；全书约安排 ${plannedBreaths} 个喘息推进章，但位置和形式必须由当前人物压力、关系状态、题材和前后事件决定，禁止固定每隔 N 章安排，也禁止所有作品使用同一种日常模板。
5. 喘息推进章不是无意义凑字数：必须让关系、信息、记忆、物件、支线或伏笔发生可见变化；可以是生活、旅途、工作、仪式、梦境、共同空间或题材特有的低压场景，但只能选择适合本书世界和人物的形式。
6. 每条蓝图支线至少要有进入章节、一次中段变化和回收/转化章节；阶段反转必须落到具体章节，不能只写在 phases 总述。
7. 每章目标字数 ${wordBandLow}-${wordBandHigh}，全书${fixed ? '固定' : '约'} ${estChapters} 章。章节短标题字段必须给出 4-12 个汉字，具体、有画面感、不得重复，不要包含“第X章”。
8. 两名以上主要角色同场时，核心事件或关系变化必须体现各自不同的当场目的与反应方式；后续正文严格沿用大纲中的人物声音表，不能把所有人的台词统一成冷静、完整、讲逻辑的说明句。
9. 蓝图已有对应内容时，最后四个字段不得为空：必须把 tagCommitments、characterBeats、requiredScenes、forbiddenDrift 转译成当章可执行约束；尤其不能把题材标签只写在 phases 总述。${chapterPacing}`;

  return planPrompt;
}

/**
 * 根据章节计划和已完成章数，构建当前故事状态摘要
 */
function buildStoryStateSummary(chapterPlan, currentChapter, totalChapters, currentWords, targetWords) {
  const progress = Math.round((currentWords / targetWords) * 100);
  const phase = progress < 25 ? '开端' : progress < 55 ? '发展' : progress < 80 ? '转折' : '高潮结局';
  const remaining = totalChapters - currentChapter + 1;

  // 从章节计划中提取本阶段和伏笔信息
  // 简单实现：直接提取计划文本中相关段落
  let currentPhase = '';
  let pendingForeshadowing = '（请参考章节计划表）';
  let revealedForeshadowing = '（请参考章节计划表）';

  // 根据进度判断当前所处阶段
  if (chapterPlan) {
    const phases = chapterPlan.match(/阶段\d+:[^\n]+/g) || [];
    const phaseIdx = Math.min(Math.floor(progress / 25), phases.length - 1);
    currentPhase = phases[phaseIdx] || '进行中';
  }

  return `【当前故事状态】
当前阶段: ${currentPhase} (已完成 ${progress}%)
已生成: ${currentChapter - 1}/${totalChapters} 章, ${currentWords}/${targetWords} 字
剩余: ${remaining} 章

【伏笔追踪】
${pendingForeshadowing}

${revealedForeshadowing}

【写作提示】
- 当前处于${phase}阶段，注意节奏把控
- ${remaining <= 8 ? '⚠️ 剩余章节不多，开始集中回收伏笔，准备结局！' : ''}
- ${remaining <= 3 ? '⚡ 最后几章，收束所有故事线，给出有力量的结局！' : ''}
- ${progress >= 80 ? '📌 已接近目标字数，确保在剩余章节内完成主线和副线收束。' : '📌 按章节计划推进，确保每章有明确的目标。'}`;
}

/**
 * 构建全文调优分析提示词
 */
function buildOptimizeAnalysisPrompt(chapters, outline, protagonistName, worldSetting, persona, novelTypeId) {
  const fullText = chapters.map(ch =>
    `【第${ch.chapterNumber}章（${ch.wordCount}字）】\n${(ch.content || '').slice(0, 3000)}`
  ).join('\n\n').slice(0, 40000);

  return `你是一位专业的小说编辑。${buildPersonaPrompt(persona, { includeDeslop: false })}

${buildGenreStyleContract(novelTypeId, novelTypes.find(t => t.id === novelTypeId || t.name === novelTypeId))}

请分析以下小说的全文，输出一份详细的调优分析报告。

小说信息：
主角：${protagonistName || '未设定'}
世界观：${worldSetting || '未设定'}
大纲：${(outline || '无').slice(0, 1000)}
总章节数：${chapters.length} 章

小说全文摘要（每章前3000字）：
${fullText}

请按以下格式输出分析报告：

【问题诊断】
逐章列出以下问题：
- 情节重复：与前面某章核心事件高度相似的章节
- 流水账：缺乏矛盾冲突、纯粹堆砌对话/描写的章节
- 伏笔未回收：设置了但未在后续回收的伏笔清单
- 节奏问题：推进过快或过慢的章节

【修复方案】
对每个有问题的章节，给出明确的修复建议和重写方向

【优化后章节计划】
列出每章是否需要重写，以及重写后的目标方向
格式：第N章 → 无需修改/轻微润色/需要重写（原因+方向）`;
}

/**
 * 构建单章调优重写提示词
 */
function buildOptimizeChapterPrompt(chapter, chapterNumber, analysis, outline, persona, novelTypeId) {
  return `你是一位专业的小说编辑。${buildPersonaPrompt(persona)}

${buildGenreStyleContract(novelTypeId, novelTypes.find(t => t.id === novelTypeId || t.name === novelTypeId))}

请根据以下小说全文分析报告，对第${chapterNumber}章进行优化重写。

小说大纲：${(outline || '无').slice(0, 2000)}

全文分析报告（相关部分）：
${analysis.slice(0, 6000)}

【当前章节原文（第${chapterNumber}章）】
${(chapter.content || '').slice(0, 5000)}

要求：
1. 修复分析报告中指出的问题（情节重复、流水账、伏笔等）
2. 保持文风和整体风格一致
3. 保持与前后的剧情连贯性
4. 如果分析报告未指出本章问题，则仅做精简润色，不要大幅改写
5. 输出优化后的完整章节内容，不要省略任何段落
6. 字数与原章相近，不要过度扩展或压缩

请直接输出优化后的章节内容。`;
}

/**
 * 提取章节摘要（用于生成下一章时提示不要重复）
 */
function extractChapterSummary(content) {
  if (!content || content.length < 100) return '';
  // 取开头500字中的关键信息 + 结尾200字
  const head = content.slice(0, 500).replace(/\s+/g, ' ').trim();
  const tail = content.slice(-200).replace(/\s+/g, ' ').trim();
  return `本章概要：${head}...本章结尾：${tail}`;
}

/**
 * 双轮叙事改写。
 * 第一遍：在事实、视角和篇幅不变的前提下去除模板化表达。
 * 第二遍：以原文为事实基准，复核作者声线、人物声音和场景节奏。
 * @param {string} text - AI生成的原始文本
 * @param {Object} apiConfig - API配置
 * @param {Function} [onChunk] - 流式回调，实时推送改写内容
 * @returns {Promise<string>} 改写后的人味文本
 */
async function humanizeRewrite(text, apiConfig, onChunk) {
  if (!text || text.length < 200) return text;

  const deslop = require('../config/deslop');
  const config = apiConfig || resolveApiConfig(null, 'writing');
  console.log(`[人味改写] 开始，原文 ${text.length} 字`);

  const hasAcceptableLength = hasAcceptableRewriteLength;

  // === 第一遍：保真重写，去除模板化表达 ===
  let pass1 = text;
  try {
    const result1 = await streamGenerate(
      '你是一位资深小说文字编辑。你的首要职责是守住原文事实、情节、视角、作者声线和篇幅，只修正削弱叙事可信度的表达。',
      `${deslop.humanizeRewritePrompt}\n\n以下是需要改写的小说草稿：\n\n${text}`,
      onChunk ? (chunk) => { onChunk(chunk, 'pass1'); } : null,
      null, config, 2, 0.72
    );
    if (result1 && hasAcceptableLength(result1.content, text)) {
      pass1 = result1.content;
      console.log(`[人味改写-第1遍] ${text.length}字 → ${pass1.length}字`);
    } else {
      console.warn(`[人味改写-第1遍] 篇幅漂移(${result1?.content?.length || 0}字)，使用原文`);
      return text;
    }
  } catch (e) {
    console.error('[人味改写-第1遍] 失败:', e.message);
    return text;
  }

  // 等待几秒避免触发 API 限流
  await new Promise(r => setTimeout(r, 3000));

  // === 第二遍：以原文为基准做连续性与声线复核 ===
  const pass2Prompt = buildRewriteReviewPrompt(text, pass1);

  try {
    const result2 = await streamGenerate(
      '你是一位谨慎的小说终审编辑。先保证事实、情节、视角、声线和篇幅不漂移，再做最少且必要的语言调整。',
      pass2Prompt,
      onChunk ? (chunk) => { onChunk(chunk, 'pass2'); } : null,
      null, config, 2, 0.55
    );
    if (result2 && hasAcceptableLength(result2.content, text)) {
      console.log(`[人味改写-第2遍] ${pass1.length}字 → ${result2.content.length}字`);
      return result2.content;
    }
    console.warn(`[人味改写-第2遍] 篇幅漂移(${result2?.content?.length || 0}字)，使用第1遍结果`);
    return pass1;
  } catch (e) {
    console.error('[人味改写-第2遍] 失败:', e.message);
    return pass1;
  }
}

/**
 * 单轮非流式补全：内部复用 streamGenerate（丢弃增量），返回完整文本。
 * 供联网取材等资料浓缩使用，默认走 polish 线路（不思考、省 token）。
 */
async function completeOnce(systemPrompt, userPrompt, apiConfig, options = {}) {
  const { temperature = 0.4, maxTokens = 2048, timeoutMs = 60000, retries = 1 } = options;
  const config = apiConfig || resolveApiConfig(null, 'polish');
  const result = await streamGenerate(
    systemPrompt, userPrompt, null, null, config,
    retries, temperature, maxTokens, timeoutMs, null,
    { taskType: options.taskType || 'single_completion' },
  );
  return (result && result.content) || '';
}

module.exports = {
  buildSystemPrompt, buildPersonaPrompt, buildInitialPrompt, buildContinuePrompt,
  buildImportContinuePrompt, buildOutlinePrompt,
  getOutlineRequirements, buildOutlineSpec, getChapterPlanOutputTokens, buildGenreStyleContract,
  buildLongFormStyleAnchor,
  // 风格光谱六轴与档案工具（供 routes/novel.js 做 人格>tones>题材 的 axes 合并与渲染）
  STYLE_AXES, STYLE_AXIS_KEYS, normalizeAxes, mergeAxes, buildStyleProfileBlock,
  normalizeChapterWordTarget,
  buildChapterPlan, buildStoryStateSummary,
  buildOptimizeAnalysisPrompt, buildOptimizeChapterPrompt, extractChapterSummary,
  streamGenerate, resolveApiConfig, countTokens,
  completeOnce,
  MAX_GENERATION_TOKENS,
  extractProviderMaxTokens,
  humanizeRewrite,
  getFriendlyErrorMessage,  // 友好错误提示
  normalizeBaseUrl,         // 接口地址容错（剥掉用户误填的 /chat/completions）
  describeConfigError,      // 配置/额度类错误的可读提示（命中则不重试）
};
