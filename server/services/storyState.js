/**
 * Structured story-state helpers for long-form generation.
 * They deliberately tolerate legacy novels that do not yet have these fields.
 */

const { TONES, ELEMENTS, CHARACTERS, CP_RELATIONS, CATEGORY_TREE } = require('../config/novelTypeSku');
const { readOutlineForeshadowing } = require('./outlineForeshadowing');
const { readOutlineCharacterVoices, stripOutlineCharacterVoices } = require('./outlineCharacterVoices');
const { getFixedChapterCount } = require('./bookChapterCount');
const { hash } = require('./semanticMemory');
const { findRepeatedEndingScene, findEndingContinuityConflict } = require('./endingGuard');

const MODEL_ROLLING_PLAN = '模型分批细化计划';

function toArray(value) {
  return Array.isArray(value) ? value : [];
}

function splitItems(value) {
  if (Array.isArray(value)) return value.map(String).map((item) => item.trim()).filter(Boolean);
  return String(value || '').split(/[、,，；;]/).map((item) => item.trim()).filter(Boolean);
}

// A directive is a sentence, not a list of tags. Commas and enumeration marks
// inside it must survive normalization (e.g. “日系校园、轻松日常” in one rule).
function uniqueDriftRules(value, limit = 16) {
  const items = Array.isArray(value) ? value : [value];
  return Array.from(new Set(items.flatMap((item) => String(item || '').split(/[\r\n]/))
    .map((item) => item.trim()).filter(Boolean))).slice(0, limit);
}

function normalizePlanChapter(chapter) {
  chapter = chapter || {};
  const rawTension = Number(chapter.tension);
  return {
    chapterNumber: Number(chapter.chapterNumber || chapter.number || chapter.chapter || 0),
    wordTarget: Number(chapter.wordTarget || chapter.targetWords || chapter.wordCount || 0),
    title: normalizeChapterTitle(chapter.title || chapter.chapterTitle || chapter.shortTitle || ''),
    coreEvent: String(chapter.coreEvent || chapter.event || chapter.theme || '').trim(),
    setHooks: splitItems(chapter.setHooks || chapter.foreshadowing || chapter.plantHooks),
    ...(Array.isArray(chapter.modelHookProposals) ? { modelHookProposals: splitItems(chapter.modelHookProposals) } : {}),
    resolveHooks: splitItems(chapter.resolveHooks || chapter.revealHooks || chapter.collectHooks),
    characters: splitItems(chapter.characters || chapter.keyCharacters),
    chapterRole: String(chapter.chapterRole || '').trim(),
    subplotFocus: String(chapter.subplotFocus || chapter.subplot || '').trim(),
    relationshipBeat: String(chapter.relationshipBeat || chapter.relationship || '').trim(),
    breathingPurpose: String(chapter.breathingPurpose || '').trim(),
    tagCommitments: splitItems(chapter.tagCommitments || chapter.tags),
    characterBeat: String(chapter.characterBeat || chapter.characterVoice || '').trim(),
    requiredScenes: splitItems(chapter.requiredScenes || chapter.scenes),
    forbiddenDrift: uniqueDriftRules(chapter.forbiddenDrift || chapter.driftGuards),
    // Keep an omitted tension as 0 so buildEmotionPlan can apply the story-level
    // rhythm instead of treating every incomplete legacy plan as low pressure.
    tension: Number.isFinite(rawTension) && rawTension > 0 ? Math.max(1, Math.min(10, rawTension)) : 0,
    phase: String(chapter.phase || '').trim(),
    raw: String(chapter.raw || ''),
  };
}

function normalizeChapterTitle(value) {
  return String(value || '')
    .replace(/^\s*第\s*\d+\s*章\s*[-:：·、.．]?\s*/i, '')
    .replace(/[\r\n]+/g, ' ')
    .replace(/[。！？!?；;]+$/g, '')
    .replace(/[“”"'《》【】]/g, '')
    .trim()
    .slice(0, 24);
}

function deriveChapterTitle(planChapter) {
  const explicit = normalizeChapterTitle(planChapter?.title);
  if (explicit) return explicit;
  const event = String(planChapter?.coreEvent || '')
    .replace(/^(本章|主角|故事)?(?:需要|将|要)?/i, '')
    .replace(/（[^）]*）|\([^)]*\)/g, '')
    .trim();
  if (!event) return '故事未尽';
  const candidate = event.split(/[，。；：:！!?]/)[0].trim();
  return normalizeChapterTitle(candidate) || '故事未尽';
}

function isPlaceholderChapterTitle(value) {
  const title = normalizeChapterTitle(value);
  return !title || /^(?:(?:开端|发展|转折|高潮|收束)之变|尘埃落定|故事未尽|第\d+章执行卡)$/.test(title)
    || /·第\d+章$/.test(title);
}

function resolveChapterTitle({ novel, planChapter = {}, chapterNumber, content = '' } = {}) {
  const explicit = normalizeChapterTitle(planChapter.title);
  const localFallback = planChapter.raw === '本地兜底计划';
  // Authored plan titles are authoritative. Only our own placeholders yield
  // to a confirmed rolling card or to the chapter's actual prose.
  if (explicit && (!localFallback || !isPlaceholderChapterTitle(explicit))) return explicit;
  const blueprint = collectBlueprintChapterRequirements(novel, chapterNumber);
  if (!isPlaceholderChapterTitle(blueprint.chapterTitle)) return normalizeChapterTitle(blueprint.chapterTitle);
  const event = blueprint.purpose || (!localFallback ? planChapter.coreEvent : '');
  if (event && !/（第\d+章，严格承接前章结果）|^依据大纲完成主线收束/.test(event)) {
    const title = deriveChapterTitle({ coreEvent: event });
    if (!isPlaceholderChapterTitle(title)) return title;
  }
  const firstEvent = String(content || '').replace(/^\s*第\s*\d+\s*章[^\n]*\n/, '')
    .split(/[。！？!?\n]/).map((item) => item.trim()).find((item) => item.length >= 4);
  return firstEvent ? normalizeChapterTitle(firstEvent) : '';
}

/** Parse both legacy one-line plans and a JSON-shaped plan object. */
function parseChapterPlan(rawPlan) {
  if (!rawPlan) return { version: 1, chapters: [], phases: [] };
  if (typeof rawPlan === 'object' && Array.isArray(rawPlan.chapters)) {
    return {
      version: rawPlan.version || 1,
      phases: toArray(rawPlan.phases),
      chapters: rawPlan.chapters.map((chapter) => Array.isArray(chapter)
        ? normalizePlanChapter({
          chapterNumber: chapter[0], wordTarget: chapter[1], coreEvent: chapter[2],
          setHooks: chapter[3], resolveHooks: chapter[4], characters: chapter[5],
          chapterRole: chapter[6], tension: chapter[7], title: chapter[8],
          phase: chapter[9], subplotFocus: chapter[10], relationshipBeat: chapter[11], breathingPurpose: chapter[12],
          tagCommitments: chapter[13], characterBeat: chapter[14], requiredScenes: chapter[15], forbiddenDrift: chapter[16],
        })
        : normalizePlanChapter(chapter)).filter((item) => item.chapterNumber > 0),
    };
  }

  // 新版计划要求 JSON；这里同时容忍模型把 JSON 包在 markdown 代码块中。
  const rawText = String(rawPlan).trim();
  const cleanText = rawText.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();
  const jsonCandidate = cleanText.match(/\{[\s\S]*\}/) || cleanText.match(/\[[\s\S]*\]/);
  if (jsonCandidate) {
    try {
      const parsed = JSON.parse(jsonCandidate[0]);
      const value = Array.isArray(parsed) ? { chapters: parsed } : parsed;
      if (value && Array.isArray(value.chapters)) {
        return {
          version: value.version || 1,
          phases: toArray(value.phases),
          chapters: value.chapters.map((chapter) => Array.isArray(chapter)
            ? normalizePlanChapter({
              chapterNumber: chapter[0], wordTarget: chapter[1], coreEvent: chapter[2],
              setHooks: chapter[3], resolveHooks: chapter[4], characters: chapter[5],
              chapterRole: chapter[6], tension: chapter[7], title: chapter[8],
              phase: chapter[9], subplotFocus: chapter[10], relationshipBeat: chapter[11], breathingPurpose: chapter[12],
              tagCommitments: chapter[13], characterBeat: chapter[14], requiredScenes: chapter[15], forbiddenDrift: chapter[16],
            })
            : normalizePlanChapter(chapter)).filter((item) => item.chapterNumber > 0),
        };
      }
    } catch (_) {
      // 计划文本不是合法 JSON 时继续使用兼容的逐行解析。
    }
  }

  const chapters = [];
  const phases = [];
  let phase = '';
  for (const rawLine of String(rawPlan).split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (/^[*#\s]*(阶段\s*\d+|Phase\s*\d+)\s*[:：]?/i.test(line) && !/第\s*\d+\s*章/.test(line)) {
      phase = line;
      phases.push(line);
      continue;
    }
    // 兼容多种常见格式: `第1章`, `第1章：xxx`, `第1章(3000字) xxx`, `**第1章** xxx`, `## 第1章 xxx`
    // 先剥掉前导的 markdown 符号 (#, **, *) 方便后续匹配
    const stripped = line.replace(/^[#*\s]+/, '').replace(/^\*\*+|\*\*+$/g, '');
    const match = stripped.match(/第\s*(\d+)\s*章\s*(?:[（(]([^）)]*)[）)])?\s*[:：]?\s*(.*)$/);
    if (!match) continue;
    const fields = (match[3] || '').split('|').map((item) => item.trim()).filter(Boolean);
    const findField = (labels) => {
      const item = fields.find((value) => new RegExp('(?:' + labels + ')\\s*[:：]', 'i').test(value));
      return item ? item.replace(new RegExp('^.*?(?:' + labels + ')\\s*[:：]', 'i'), '').trim() : '';
    };
    chapters.push(normalizePlanChapter({
      chapterNumber: Number(match[1]),
      wordTarget: Number(((match[2] || '').match(/\d{3,6}/) || [])[0] || 0),
      title: findField('标题|章节名|章名'),
      coreEvent: (fields[0] || match[3] || '').replace(/^本章(?:核心事件|主题)?\s*[:：]?/i, ''),
      setHooks: splitItems(findField('埋伏笔|设置伏笔')),
      resolveHooks: splitItems(findField('回收伏笔|回收')),
      characters: splitItems(findField('关键角色|角色')),
      chapterRole: /喘息|缓冲|休整|日常/.test(line) ? '喘息推进' : (/大结局|收束/.test(line) ? '收束' : ''),
      phase,
      raw: line,
    }));
  }
  return { version: 1, chapters, phases };
}

/**
 * 为已有大纲但缺少可解析计划的作品建立保守的本地兜底计划。
 * 它不伪造具体剧情，正文仍以大纲和章节契约为准；作用是让长篇任务
 * 能安全恢复，并避免超长 JSON 计划被截断后把整本生成永久卡死。
 */
function buildFallbackChapterPlan(novel, options = {}) {
  const targetWords = Math.max(3000, Number(options.targetWords || novel?.targetWordCount || 50000));
  const startChapter = Math.max(1, Number(options.startChapter || 1));
  // 每章字数随作品设定（用户在生成页选择的每章字数，福尔摩斯式大章可到 1 万+）。
  const chapterWords = Math.max(1200, Math.min(20000, Number(options.chapterWordTarget || novel?.chapterWordTarget || 3000)));
  const requestedTotal = Number(options.totalChapters);
  const totalChapters = Number.isSafeInteger(requestedTotal) && requestedTotal > 0
    ? requestedTotal
    : Math.max(startChapter, Math.ceil(targetWords / chapterWords));
  const outline = stripOutlineCharacterVoices(String(novel?.outline || '')).replace(/\s+/g, ' ').trim();
  const phases = [
    { until: 0.18, name: '开端', goal: '建立人物处境、核心目标与第一个明确阻力' },
    { until: 0.48, name: '发展', goal: '沿主线调查、行动或关系推进，逐步扩大代价' },
    { until: 0.72, name: '转折', goal: '揭示关键真相或迫使主角改变原有选择' },
    { until: 0.9, name: '高潮', goal: '让主角承担代价，集中推进主要冲突与伏笔' },
    { until: 1, name: '收束', goal: '回收主线与关键关系，给出具体后果和余波' },
  ];
  const chapters = [];
  for (let number = startChapter; number <= totalChapters; number++) {
    const ratio = number / totalChapters;
    const phase = phases.find((item) => ratio <= item.until) || phases.at(-1);
    const finalChapter = number === totalChapters;
    const breathing = !finalChapter && number > 3 && number % 7 === 0;
    const blueprint = collectBlueprintChapterRequirements(novel, number);
    const sku = collectSkuCommitments(novel, number);
    const fallbackTags = uniqueText([
      ...blueprint.tagCommitments,
      ...sku.persistent,
      ...(sku.rotating.length ? [sku.rotating[(number - 1) % sku.rotating.length]] : []),
    ], 16);
    chapters.push(normalizePlanChapter({
      chapterNumber: number,
      wordTarget: chapterWords,
      phase: phase.name,
      coreEvent: blueprint.purpose || (finalChapter
        ? `依据大纲完成主线收束：${outline.slice(0, 120) || '给出主角目标的具体结果'}`
        : `${phase.goal}（第${number}章，严格承接前章结果）`),
      title: isPlaceholderChapterTitle(blueprint.chapterTitle) ? '' : blueprint.chapterTitle,
      setHooks: [],
      resolveHooks: [],
      characters: [],
      chapterRole: finalChapter ? '收束' : (breathing ? '喘息推进' : '主线推进'),
      tension: finalChapter ? 8 : (breathing ? 4 : (ratio > 0.72 ? 8 : 6)),
      tagCommitments: fallbackTags,
      characterBeat: blueprint.characterBeats.map(renderCharacterBeat).filter(Boolean).join('；') || '沿用人物声音表：不同角色必须保留各自目标、盲点、句式、礼貌程度与失控反应',
      requiredScenes: blueprint.requiredScenes,
      forbiddenDrift: uniqueDriftRules([
        ...blueprint.forbiddenDrift,
        sku.all.length ? `禁止把所选标签“${sku.all.join('、')}”稀释成通用网文套路` : '',
        '禁止全员冷静、完整、讲逻辑；禁止人物共享同一种反应和对白句式',
      ], 12),
      raw: '本地兜底计划',
    }));
  }
  return {
    version: 1,
    phases: phases.map((item) => `${item.name}：${item.goal}`),
    chapters,
    fallback: true,
  };
}

function renderPlanForContext(planData, currentChapter) {
  const plan = parseChapterPlan(planData);
  const current = Number(currentChapter || 1);
  return plan.chapters
    .filter((item) => item.chapterNumber >= current)
    .slice(0, 12)
    .map((item) => {
      const pieces = [
        '第' + item.chapterNumber + '章《' + deriveChapterTitle(item) + '》(' + (item.wordTarget || '按节奏') + '字): ' + (item.coreEvent || '推进主线'),
        item.setHooks.length ? '埋伏笔: ' + item.setHooks.join('、') : '',
        item.resolveHooks.length ? '回收伏笔: ' + item.resolveHooks.join('、') : '',
        item.characters.length ? '关键角色: ' + item.characters.join('、') : '',
        item.subplotFocus ? '支线焦点: ' + item.subplotFocus : '',
        item.relationshipBeat ? '关系变化: ' + item.relationshipBeat : '',
        item.breathingPurpose ? '缓冲功能: ' + item.breathingPurpose : '',
        item.tagCommitments.length ? '标签兑现: ' + item.tagCommitments.join('、') : '',
        item.characterBeat ? '人物/声线: ' + item.characterBeat : '',
        item.requiredScenes.length ? '必备场景: ' + item.requiredScenes.join('、') : '',
        item.forbiddenDrift.length ? '禁止漂移: ' + item.forbiddenDrift.join('、') : '',
      ].filter(Boolean);
      return pieces.join(' | ');
    })
    .join('\n');
}

function ensureCreativeState(novel) {
  if (!novel.storyBible) novel.storyBible = {};
  if (!Array.isArray(novel.characterStates)) novel.characterStates = [];
  if (!Array.isArray(novel.characterBible)) novel.characterBible = [];
  if (!Array.isArray(novel.tagLedger)) novel.tagLedger = [];
  if (!Array.isArray(novel.plotThreads)) novel.plotThreads = [];
  if (!Array.isArray(novel.foreshadowingLedger)) novel.foreshadowingLedger = [];
  if (!Array.isArray(novel.emotionCurve)) novel.emotionCurve = [];
  if (!Array.isArray(novel.recentEventSignatures)) novel.recentEventSignatures = [];
  return novel;
}

function normalizeCharacterProfile(raw) {
  raw = raw || {};
  const list = (value, limit = 10) => textList(value, limit);
  return {
    name: shortText(raw.name || raw.character, 80),
    background: shortText(raw.background || raw.history || raw.growth, 360),
    socialContext: shortText(raw.socialContext || raw.workEnvironment || raw.classContext, 240),
    knowledgeBoundary: shortText(raw.knowledgeBoundary || raw.knowledge || raw.knows, 360),
    unknownFacts: list(raw.unknownFacts || raw.doesNotKnow || raw.blindSpots, 10),
    desires: list(raw.desires || raw.wants || raw.goals, 8),
    fears: list(raw.fears || raw.shame || raw.avoidances, 8),
    values: list(raw.values || raw.valueOrder || raw.principles, 8),
    biases: list(raw.biases || raw.cognitiveBiases, 8),
    conflictStyle: shortText(raw.conflictStyle || raw.conflictResponse || raw.conflict, 240),
    stressResponse: shortText(raw.stressResponse || raw.stress, 240),
    publicPersona: shortText(raw.publicPersona || raw.publicFace, 240),
    privatePersona: shortText(raw.privatePersona || raw.privateFace, 240),
    voiceRules: list(raw.voiceRules || raw.voice || raw.speechPattern || (raw.voiceGuard ? [raw.voiceGuard] : []), 10),
    arcMilestones: list(raw.arcMilestones || raw.arc || raw.beats || (raw.change ? [raw.change] : []), 10),
    currentGoal: shortText(raw.currentGoal || raw.goal, 240),
    relationships: list(raw.relationships, 12),
    knownFacts: list(raw.knownFacts, 12),
    lastChapter: Math.max(0, Number(raw.lastChapter || 0)),
  };
}

// A free-text writing direction belongs in the prompt, not in the cast list.
function parsePlanCharacterBeats(value) {
  const text = String(value || '').trim();
  const fieldNames = { 目标: 'goal', 冲突: 'conflict', 变化: 'change', 声线: 'voiceGuard', 语言: 'voiceGuard', 说话: 'voiceGuard' };
  return [...text.matchAll(/(?:^|[；;\r\n])\s*([^\[\]；;：:=\r\n]+)\[([^\]]+)\]/g)].flatMap(([, name, detail]) => {
    const fields = [...detail.matchAll(/(?:^|[；;，,])\s*(目标|冲突|变化|声线|语言|说话)\s*[=＝:：]\s*/g)];
    if (!fields.length) return [];
    const beat = { character: name.trim() };
    fields.forEach((field, index) => {
      beat[fieldNames[field[1]]] = detail.slice(field.index + field[0].length, fields[index + 1]?.index).trim();
    });
    return [normalizeCharacterBeat(beat)];
  });
}

function upsertCharacterProfile(novel, raw, chapterNumber = 0) {
  ensureCreativeState(novel);
  const profile = normalizeCharacterProfile(typeof raw === 'string' ? parsePlanCharacterBeats(raw)[0] : raw);
  if (!profile.name) return null;
  let bible = novel.characterBible.find((item) => String(item?.name || '') === profile.name);
  if (!bible) {
    bible = { ...profile };
    novel.characterBible.push(bible);
  } else {
    for (const key of Object.keys(profile)) {
      const value = profile[key];
      if (Array.isArray(value) ? value.length : value) {
        bible[key] = Array.isArray(value)
          ? Array.from(new Set([...(bible[key] || []), ...value])).slice(0, 16)
          : value;
      }
    }
  }
  bible.lastChapter = Math.max(Number(bible.lastChapter || 0), Number(chapterNumber || 0));
  let state = novel.characterStates.find((item) => String(item?.name || '') === profile.name);
  if (!state) {
    state = { name: profile.name, goal: profile.currentGoal || '', relationships: profile.relationships || [], knownFacts: profile.knownFacts || [], unknownFacts: profile.unknownFacts || [], knowledgeBoundary: profile.knowledgeBoundary || '', voiceRules: profile.voiceRules || [], background: profile.background || '', stressResponse: profile.stressResponse || '', location: '', emotionalState: '', lastChapter: 0 };
    novel.characterStates.push(state);
  } else {
    if (profile.currentGoal) state.goal = profile.currentGoal;
    if (profile.relationships.length) state.relationships = Array.from(new Set([...(state.relationships || []), ...profile.relationships])).slice(0, 16);
    if (profile.knownFacts.length) state.knownFacts = Array.from(new Set([...(state.knownFacts || []), ...profile.knownFacts])).slice(0, 24);
    if (profile.unknownFacts.length) state.unknownFacts = Array.from(new Set([...(state.unknownFacts || []), ...profile.unknownFacts])).slice(0, 16);
    if (profile.knowledgeBoundary) state.knowledgeBoundary = profile.knowledgeBoundary;
    if (profile.voiceRules.length) state.voiceRules = Array.from(new Set([...(state.voiceRules || []), ...profile.voiceRules])).slice(0, 16);
    if (profile.background) state.background = profile.background;
    if (profile.stressResponse) state.stressResponse = profile.stressResponse;
  }
  if (chapterNumber) state.lastChapter = Math.max(Number(state.lastChapter || 0), Number(chapterNumber));
  return bible;
}

function voiceRulesForPrompt(voiceRules) {
  return voiceRules.flatMap(rule => {
    const label = /^([^：:]+)[：:]/.exec(rule)?.[1];
    if (!label || /称呼/.test(label)) return [rule];
    if (/^(?:常用)?词汇(?:范围)?$/.test(label)) return [];
    // Retain the speaking habit around example quotes. Reusing the example
    // itself in every prompt can turn it into a recurring catchphrase.
    const description = rule.replace(/"[^"\r\n]*"|“[^”\r\n]*”|「[^」\r\n]*」/g, '')
      .replace(/[（(]\s*[）)]/g, '').replace(/([，、；])[，、；]+/g, '$1');
    const value = description.slice(label.length + 1);
    return /[\p{L}\p{N}]/u.test(value) ? [description] : [];
  }).slice(0, 6);
}

function buildCharacterContinuity(novel, names = []) {
  ensureCreativeState(novel);
  const wanted = uniqueText(names, 12);
  return wanted.map((name) => {
    const bible = novel.characterBible.find((item) => String(item?.name || '') === name) || {};
    const state = novel.characterStates.find((item) => String(item?.name || '') === name) || {};
    const voice = voiceRulesForPrompt(toArray(bible.voiceRules).length ? bible.voiceRules : toArray(state.voiceRules));
    const pieces = [
      bible.background ? `经历=${bible.background}` : (state.background ? `经历=${state.background}` : ''),
      bible.currentGoal || state.goal ? `当前目标=${bible.currentGoal || state.goal}` : '',
      bible.knowledgeBoundary || state.knowledgeBoundary ? `知识边界=${bible.knowledgeBoundary || state.knowledgeBoundary}` : '',
      (bible.unknownFacts || state.unknownFacts || []).length ? `明确不知道=${(bible.unknownFacts || state.unknownFacts).join('、')}` : '',
      bible.conflictStyle ? `冲突方式=${bible.conflictStyle}` : '',
      bible.stressResponse || state.stressResponse ? `压力反应=${bible.stressResponse || state.stressResponse}` : '',
      voice.length ? `说话方式=${voice.join('；')}` : '',
      state.location ? `上一章位置=${state.location}` : '',
      state.emotionalState ? `上一章情绪=${state.emotionalState}` : '',
    ].filter(Boolean);
    return `${name}：${pieces.length ? pieces.join('；') : '保持既定目标、认知范围与独立说话方式，不替其他人物共享信息'}`;
  });
}

function normalizeTagLabel(value) {
  return String(value || '').split(/[：:|]/)[0].replace(/[“”"'「」【】]/g, '').trim().slice(0, 80);
}

/** Track tag commitments as evidence and debt rather than counting keyword mentions as fulfillment. */
function auditTagCommitments(novel, chapterNumber, contract, content, evidence = []) {
  ensureCreativeState(novel);
  const text = String(content || '').replace(/\s/g, '');
  const commitments = uniqueText([...(contract?.styleCommitments || []), ...(contract?.tagCommitments || [])], 24);
  const evidenceItems = toArray(evidence).map((item) => typeof item === 'string' ? { tag: item, evidence: item } : item || {});
  const results = [];
  for (const commitment of commitments) {
    const label = normalizeTagLabel(commitment) || commitment;
    if (!label) continue;
    let entry = novel.tagLedger.find((item) => String(item?.tag || '') === label);
    if (!entry) {
      entry = { tag: label, commitment, plannedChapters: [], coveredChapters: [], debt: 0, status: 'planned', evidence: [] };
      novel.tagLedger.push(entry);
    }
    if (!entry.plannedChapters.includes(Number(chapterNumber))) entry.plannedChapters.push(Number(chapterNumber));
    const explicit = evidenceItems.find((item) => normalizeTagLabel(item.tag || item.commitment) === label && item.evidence);
    const explicitEvidence = String(explicit?.evidence || '').replace(/\s/g, '');
    // 模型给出的证据必须能在本章正文中找到相当的 2-gram 覆盖；否则
    // 只把它当作未兑现声明，避免凭空填写证据直接冲掉标签债务。
    const explicitValid = Boolean(explicit && text && explicitEvidence && (
      text.includes(explicitEvidence.slice(0, 12)) || hookMatchScore(explicitEvidence, text) >= 0.25
    ));
    const words = label.split(/[\s、，,\/·]+/).filter((word) => word.length >= 2);
    const lexical = words.length > 0 && words.some((word) => text.includes(word));
    if (explicitValid || lexical) {
      if (!entry.coveredChapters.includes(Number(chapterNumber))) entry.coveredChapters.push(Number(chapterNumber));
      entry.status = 'covered';
      entry.lastEvidence = String(explicitValid ? explicit.evidence : text.slice(0, 160)).slice(0, 240);
      entry.evidence = Array.from(new Set([...(entry.evidence || []), entry.lastEvidence])).slice(-8);
      results.push({ tag: label, covered: true, evidence: entry.lastEvidence });
    } else {
      entry.debt = Number(entry.debt || 0) + 1;
      entry.status = entry.debt >= 2 ? 'due' : 'planned';
      results.push({ tag: label, covered: false, debt: entry.debt });
    }
  }
  if (typeof novel.markModified === 'function') novel.markModified('tagLedger');
  return { results, missing: results.filter((item) => !item.covered).map((item) => item.tag), covered: results.filter((item) => item.covered).map((item) => item.tag) };
}

function auditChapterForCommit(content, contract) {
  const text = String(content || '').trim();
  const blockers = [];
  const warnings = [];
  // 这是提交前的截断保护，不是要求模型完成整章目标。测试、短章和
  // 章节计划中的喘息章可能只有几百字；把阈值封顶后仍能拦住空输出，
  // 也不会把合理的短章误判成生成失败。
  const target = Math.max(80, Math.min(800, Math.floor(Number(contract?.wordTarget || 0) * 0.15) || 80));
  if (text.length < target) blockers.push(`正文长度 ${text.length} 低于本章最低提交阈值 ${Math.round(target)}`);
  for (const rule of (contract?.forbiddenDrift || [])) {
    // Natural-language guards require semantic review. Finding a word such as
    // “校园” says nothing about whether its genre has been diluted or changed.
    // Only explicit literal word bans can be checked with substring matching.
    // This also tolerates legacy plans whose generic tag guard was split up.
    const match = String(rule).trim().match(/^(?:禁用词(?:语)?|禁用短语|禁止使用(?:词语|短语))\s*[：:]\s*(.+)$/);
    if (!match) continue;
    const terms = match[1].replace(/[。.]$/, '').split(/[、,，；;]/)
      .map((term) => term.trim().replace(/^[“「"']|[”」"']$/g, '')).filter(Boolean);
    for (const term of terms) {
      if (text.includes(term)) blockers.push(`正文包含明确禁用词：${term}`);
    }
  }
  if (contract?.coreEvent) {
    const terms = String(contract.coreEvent).split(/[，。；、：:（）()\s]/).filter((item) => item.length >= 2).slice(0, 4);
    if (terms.length >= 2 && terms.every((term) => !text.includes(term))) warnings.push('正文未明显执行本章核心事件');
  }
  return { passed: blockers.length === 0, blockers, warnings };
}

function initializeCreativeState(novel) {
  ensureCreativeState(novel);
  if (!novel.storyBible.theme) novel.storyBible.theme = stripOutlineCharacterVoices(String(novel.outline || '')).trim().slice(0, 160);
  if (!novel.storyBible.tone) novel.storyBible.tone = novel.novelTypeName || '由故事场景自然决定';
  if (!novel.storyBible.narrativeView) novel.storyBible.narrativeView = '与主角贴近的有限视角';
  for (const voice of readOutlineCharacterVoices(novel.outline)) {
    const profile = upsertCharacterProfile(novel, voice);
    profile.voiceRules = [...new Set([...voice.voiceRules, ...profile.voiceRules])].slice(0, 16);
  }
  // 迁移旧作品的浅层 characterStates，逐步形成可持续的人物圣经。
  for (const state of novel.characterStates) {
    if (!state?.name) continue;
    upsertCharacterProfile(novel, {
      name: state.name,
      currentGoal: state.goal,
      relationships: state.relationships,
      knownFacts: state.knownFacts,
      unknownFacts: state.unknownFacts,
      knowledgeBoundary: state.knowledgeBoundary,
      voiceRules: state.voiceRules,
      background: state.background,
      stressResponse: state.stressResponse,
      lastChapter: state.lastChapter,
    }, state.lastChapter);
  }
  if (!novel.plotThreads.length) {
    novel.plotThreads.push({
      id: 'main',
      title: '主线',
      type: 'main',
      status: 'active',
      nextMilestone: '按照大纲推进主角的核心目标',
      lastChapter: 0,
    });
  }
  return novel;
}

function textList(value, limit = 12) {
  return splitItems(value).slice(0, limit).map((item) => item.slice(0, 180));
}

function shortText(value, limit = 420) {
  return String(value || '').trim().slice(0, limit);
}

function normalizeCharacterBeat(beat) {
  if (typeof beat === 'string') {
    return { character: '', goal: shortText(beat, 240), conflict: '', change: '', voiceGuard: '' };
  }
  beat = beat || {};
  return {
    character: shortText(beat.character || beat.name, 80),
    goal: shortText(beat.goal || beat.objective, 240),
    conflict: shortText(beat.conflict, 240),
    change: shortText(beat.change || beat.arc, 240),
    voiceGuard: shortText(beat.voiceGuard || beat.voice || beat.speechConstraint, 300),
  };
}

function normalizeForeshadowing(item) {
  if (typeof item === 'string') {
    return { name: shortText(item, 160), setupChapter: 0, progressChapters: [], payoffChapter: 0, plan: '' };
  }
  item = item || {};
  return {
    name: shortText(item.name || item.thread || item.hook, 160),
    setupChapter: Math.max(0, Number(item.setupChapter || item.setChapter || 0)),
    progressChapters: toArray(item.progressChapters || item.developmentChapters)
      .map(Number).filter((chapter) => Number.isFinite(chapter) && chapter > 0).slice(0, 12),
    payoffChapter: Math.max(0, Number(item.payoffChapter || item.resolveChapter || item.targetChapter || 0)),
    plan: shortText(item.plan || item.progression || item.meaning, 360),
  };
}

function firstPopulatedValue(...values) {
  return values.find((value) => {
    if (Array.isArray(value)) return value.length > 0;
    if (value === null || value === undefined) return false;
    return String(value).trim().length > 0;
  }) || '';
}

function cloneBlueprintItems(items) {
  return toArray(items).map((item) => (
    item && typeof item === 'object' ? { ...item } : item
  ));
}

function inheritBlueprintSubphaseConstraints(parent, subphase) {
  const inherited = { ...subphase };
  for (const field of ['tagCommitments', 'characterBeats', 'requiredScenes', 'forbiddenDrift', 'foreshadowing', 'unresolvedQuestions']) {
    if (!Array.isArray(inherited[field]) || !inherited[field].length) {
      inherited[field] = cloneBlueprintItems(parent[field]);
    }
  }
  if (!inherited.entryCondition) inherited.entryCondition = parent.entryCondition || '';
  if (!inherited.exitCondition) inherited.exitCondition = parent.exitCondition || '';
  if (!inherited.goal) inherited.goal = parent.goal || '';
  if (!inherited.obstacle) inherited.obstacle = parent.obstacle || '';
  if (!inherited.reversal) inherited.reversal = parent.reversal || '';
  if (!inherited.threads?.length) inherited.threads = cloneBlueprintItems(parent.threads);
  return inherited;
}

function mergeCharacterBeats(beats, limit = 16) {
  const seen = new Set();
  return toArray(beats).filter((beat) => {
    const key = JSON.stringify(beat || {});
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  }).slice(0, limit).map(normalizeCharacterBeat);
}

function mergeForeshadowing(items, limit = 16) {
  const seen = new Set();
  return toArray(items).filter((item) => {
    const key = `${item?.name || ''}\u0000${item?.plan || ''}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  }).slice(0, limit).map(normalizeForeshadowing)
    .filter((item) => item.name || item.plan);
}

function mergeBlueprintText(left, right, limit = 420) {
  const values = [String(left || '').trim(), String(right || '').trim()].filter(Boolean);
  return Array.from(new Set(values)).join('；').slice(0, limit);
}

function mergeBlueprintPhases(left, right) {
  const merged = {
    ...((left.planText || right.planText) ? { planText: mergeBlueprintText(left.planText, right.planText, 24000) } : {}),
    title: mergeBlueprintText(left.title, right.title, 80),
    startChapter: left.startChapter,
    endChapter: right.endChapter,
    goal: mergeBlueprintText(left.goal, right.goal),
    obstacle: mergeBlueprintText(left.obstacle, right.obstacle),
    reversal: mergeBlueprintText(left.reversal, right.reversal),
    threads: uniqueText([...toArray(left.threads), ...toArray(right.threads)], 8),
    tagCommitments: uniqueText([...toArray(left.tagCommitments), ...toArray(right.tagCommitments)], 16),
    characterBeats: mergeCharacterBeats([...toArray(left.characterBeats), ...toArray(right.characterBeats)]),
    requiredScenes: uniqueText([...toArray(left.requiredScenes), ...toArray(right.requiredScenes)], 12),
    forbiddenDrift: uniqueDriftRules([...toArray(left.forbiddenDrift), ...toArray(right.forbiddenDrift)], 12),
    entryCondition: left.entryCondition || right.entryCondition || '',
    exitCondition: right.exitCondition || left.exitCondition || '',
    foreshadowing: mergeForeshadowing([...toArray(left.foreshadowing), ...toArray(right.foreshadowing)]),
    unresolvedQuestions: uniqueText([...toArray(left.unresolvedQuestions), ...toArray(right.unresolvedQuestions)], 12),
    subphases: [...toArray(left.subphases), ...toArray(right.subphases)],
  };
  merged.subphases = merged.subphases.map((subphase) => inheritBlueprintSubphaseConstraints(merged, subphase));
  return merged;
}

function mergeExcessBlueprintPhases(phases, expectedCount) {
  if (phases.length <= expectedCount) return phases;
  const groups = [];
  for (let index = 0; index < expectedCount; index += 1) {
    const groupStart = Math.floor(index * phases.length / expectedCount);
    const groupEnd = Math.max(groupStart + 1, Math.floor((index + 1) * phases.length / expectedCount));
    const group = phases.slice(groupStart, groupEnd);
    groups.push(group.slice(1).reduce((merged, phase) => mergeBlueprintPhases(merged, phase), group[0]));
  }
  return groups;
}

function normalizeBlueprintStage(stage, fallbackStart, fallbackEnd, includeSubphases = false) {
  stage = stage || {};
  const start = Math.max(1, Math.round(Number(stage.startChapter || fallbackStart || 1)));
  const end = Math.max(start, Math.round(Number(stage.endChapter || fallbackEnd || start)));
  const normalized = {
    ...(stage.planText ? { planText: String(stage.planText).trim().slice(0, 12000) } : {}),
    title: shortText(stage.title || '剧情阶段', 80),
    startChapter: start,
    endChapter: end,
    goal: shortText(stage.goal, 420),
    obstacle: shortText(stage.obstacle, 420),
    reversal: shortText(stage.reversal || stage.turningPoint, 420),
    threads: textList(firstPopulatedValue(stage.threads, stage.plotThreads), 8),
    tagCommitments: textList(firstPopulatedValue(stage.tagCommitments, stage.tags, stage.tagCommitment), 16),
    characterBeats: toArray(firstPopulatedValue(stage.characterBeats, stage.characters, stage.characterProgress)).slice(0, 16).map(normalizeCharacterBeat)
      .filter((beat) => beat.character || beat.goal || beat.conflict || beat.change || beat.voiceGuard),
    requiredScenes: textList(firstPopulatedValue(stage.requiredScenes, stage.scenes), 12),
    forbiddenDrift: uniqueDriftRules(firstPopulatedValue(stage.forbiddenDrift, stage.driftGuards), 12),
    entryCondition: shortText(firstPopulatedValue(stage.entryCondition, stage.entry), 360),
    exitCondition: shortText(firstPopulatedValue(stage.exitCondition, stage.exit), 360),
    foreshadowing: toArray(firstPopulatedValue(stage.foreshadowing, stage.hooks, stage.foreshadowingPlan)).slice(0, 16).map(normalizeForeshadowing)
      .filter((item) => item.name || item.plan),
    unresolvedQuestions: textList(firstPopulatedValue(stage.unresolvedQuestions, stage.openQuestions, stage.unresolved), 12),
  };
  if (includeSubphases) {
    const source = toArray(stage.subphases);
    const subphaseSource = source.length ? source : [stage];
    normalized.subphases = [];
    for (let index = 0; index < Math.min(subphaseSource.length, 8); index += 1) {
      const subphase = subphaseSource[index];
      const fallbackSubphaseStart = index ? normalized.subphases[index - 1].endChapter + 1 : start;
      const normalizedSubphase = normalizeBlueprintStage(subphase, fallbackSubphaseStart, end, false);
      normalized.subphases.push(inheritBlueprintSubphaseConstraints(normalized, normalizedSubphase));
    }
  }
  return normalized;
}

function normalizeBlueprintPhase(phase, fallbackStart, fallbackEnd) {
  return normalizeBlueprintStage(phase, fallbackStart, fallbackEnd, true);
}

function normalizeRollingChapter(chapter, fallbackNumber) {
  chapter = chapter || {};
  return {
    ...(chapter.planText ? { planText: String(chapter.planText).trim().slice(0, 8000) } : {}),
    chapterNumber: Math.max(1, Math.round(Number(chapter.chapterNumber || fallbackNumber || 1))),
    title: shortText(chapter.title, 80),
    purpose: shortText(chapter.purpose || chapter.goal, 360),
    tagCommitments: textList(chapter.tagCommitments, 8),
    characterBeats: toArray(chapter.characterBeats).slice(0, 10).map(normalizeCharacterBeat)
      .filter((beat) => beat.character || beat.goal || beat.conflict || beat.change || beat.voiceGuard),
    requiredScenes: textList(chapter.requiredScenes || chapter.scenes, 8),
    relationshipChange: shortText(chapter.relationshipChange, 300),
    foreshadowingActions: textList(chapter.foreshadowingActions, 8),
    exitHook: shortText(chapter.exitHook || chapter.hook, 300),
  };
}

function normalizeRollingPlan(rawPlan, totalChapters) {
  rawPlan = rawPlan || {};
  const total = Math.max(1, Number(totalChapters || 1));
  const start = Math.max(1, Math.min(total, Math.round(Number(rawPlan.startChapter || 1))));
  const end = Math.max(start, Math.min(total, Math.round(Number(rawPlan.endChapter || Math.min(total, start + 19)))));
  return {
    startChapter: start,
    endChapter: end,
    calibratedAtChapter: Math.max(0, Math.round(Number(rawPlan.calibratedAtChapter || 0))),
    objective: shortText(rawPlan.objective || rawPlan.goal, 420),
    tagCommitments: textList(rawPlan.tagCommitments, 16),
    forbiddenDrift: uniqueDriftRules(rawPlan.forbiddenDrift, 12),
    // Filter the requested window before applying the 20-card cap. Review
    // proposals commonly carry the old window before the new one; slicing
    // first would discard every future card and silently shrink the plan.
    chapters: toArray(rawPlan.chapters).map((chapter, index) => normalizeRollingChapter(chapter, start + index))
      .filter((chapter) => chapter.chapterNumber >= start && chapter.chapterNumber <= end)
      .slice(0, 20),
  };
}

/** Keep a concrete execution window ahead of the writer. Missing cards are
 * derived from the approved phase/subphase constraints, never from a generic
 * plot template, so automatic plan extension cannot erase the book's identity.
 */
function ensureRollingPlanCoverage(novel, currentChapter = 1, totalChapters, chapterPlan) {
  initializeCreativeState(novel);
  const total = Math.max(1, Number(totalChapters || novel.targetWordCount && Math.ceil(Number(novel.targetWordCount) / 3000) || 1));
  const start = Math.max(1, Math.min(total, Number(currentChapter) || 1));
  const end = Math.min(total, start + 19);
  const existing = novel.storyBlueprint?.rollingPlan && typeof novel.storyBlueprint.rollingPlan === 'object'
    ? novel.storyBlueprint.rollingPlan : {};
  const existingCards = toArray(existing.chapters).map((item, index) => normalizeRollingChapter(item, Number(item?.chapterNumber) || start + index));
  const sourcePlan = chapterPlan && Array.isArray(chapterPlan.chapters)
    ? chapterPlan
    : parseChapterPlan(chapterPlan || novel.chapterPlanData || novel.chapterPlan || '');
  const planByNumber = new Map(toArray(sourcePlan.chapters).map((item) => [Number(item.chapterNumber), item]));
  // Keep authored rolling titles in the durable per-chapter plan before the
  // window advances and removes old cards. Otherwise old titles are lost.
  let retainedTitles = false;
  for (const card of existingCards) {
    const planned = planByNumber.get(Number(card.chapterNumber));
    if (planned?.raw === '本地兜底计划' && isPlaceholderChapterTitle(planned.title)
        && !isPlaceholderChapterTitle(card.title)) {
      planned.title = normalizeChapterTitle(card.title);
      if (card.purpose) planned.coreEvent = card.purpose;
      retainedTitles = true;
    }
  }
  if (retainedTitles) {
    novel.chapterPlanData = sourcePlan;
    novel.chapterPlan = JSON.stringify(sourcePlan);
    if (typeof novel.markModified === 'function') {
      novel.markModified('chapterPlanData');
      novel.markModified('chapterPlan');
    }
  }
  const cards = [];
  for (let chapterNumber = start; chapterNumber <= end; chapterNumber++) {
    const current = existingCards.find((item) => Number(item.chapterNumber) === chapterNumber);
    if (current) { cards.push(current); continue; }
    const requirements = collectBlueprintChapterRequirements(novel, chapterNumber);
    const planChapter = planByNumber.get(chapterNumber) || {};
    cards.push(normalizeRollingChapter({
      chapterNumber,
      title: planChapter.title || (requirements.stageTitle ? `${requirements.stageTitle}·第${chapterNumber}章` : `第${chapterNumber}章执行卡`),
      purpose: planChapter.coreEvent || requirements.purpose || requirements.stageGoal || '承接上一章结果并造成可验证的状态变化',
      tagCommitments: uniqueText([...requirements.tagCommitments, ...toArray(planChapter.tagCommitments)], 8),
      characterBeats: requirements.characterBeats,
      requiredScenes: uniqueText([...requirements.requiredScenes, ...toArray(planChapter.requiredScenes)], 8),
      relationshipChange: planChapter.relationshipBeat || requirements.relationshipChange,
      foreshadowingActions: uniqueText([
        ...requirements.foreshadowing,
        ...toArray(planChapter.setHooks),
        ...toArray(planChapter.resolveHooks),
      ], 8),
      exitHook: planChapter.resolveHooks?.[0] || requirements.exitHook || requirements.exitCondition,
    }, chapterNumber));
  }
  const stage = collectBlueprintChapterRequirements(novel, start);
  novel.storyBlueprint.rollingPlan = normalizeRollingPlan({
    ...existing,
    startChapter: start,
    endChapter: end,
    calibratedAtChapter: start - 1,
    objective: existing.objective || stage.stageGoal || '落实当前篇章与小阶段约束',
    tagCommitments: uniqueText([...(existing.tagCommitments || []), ...stage.tagCommitments], 16),
    forbiddenDrift: uniqueDriftRules([...(existing.forbiddenDrift || []), ...stage.forbiddenDrift], 12),
    chapters: cards,
  }, total);
  if (typeof novel.markModified === 'function') novel.markModified('storyBlueprint');
  return novel.storyBlueprint.rollingPlan;
}

function blueprintRequirements(totalChapters) {
  const total = Math.max(1, Number(totalChapters || 1));
  return {
    arcCount: Math.min(total, Math.max(10, Math.min(16, Math.ceil(total / 24)))),
    rollingChapterCount: Math.min(total, 20),
  };
}

function validateStoryBlueprint(blueprint, totalChapters, options = {}) {
  const total = Math.max(1, Number(totalChapters || 1));
  const requirements = blueprintRequirements(total);
  const errors = [];
  const warnings = [];
  const phases = toArray(blueprint?.phases);
  const expectedArcCount = Number(options.expectedArcCount || requirements.arcCount);
  // 未选任何标签时标签兑现无从填写，生成阶段已允许省略；最终校验需保持一致。
  const requiredTags = textList(options.requiredTags, 24);
  const tagsRequired = requiredTags.length > 0;
  if (!blueprint?.mainArc || !String(blueprint.mainArc).trim()) errors.push('缺少全书主线');
  if (phases.length !== expectedArcCount) errors.push(`全书级蓝图应包含 ${expectedArcCount} 个大篇章，当前为 ${phases.length} 个`);
  phases.forEach((phase, index) => {
    const label = `篇章${index + 1}`;
    const previous = phases[index - 1];
    if (index === 0 && Number(phase.startChapter) !== 1) errors.push(`${label}必须从第1章开始`);
    if (previous && Number(phase.startChapter) !== Number(previous.endChapter) + 1) errors.push(`${label}与上一篇章存在章节空档或重叠`);
    if (index === phases.length - 1 && Number(phase.endChapter) !== total) errors.push(`最后一个篇章必须覆盖到第${total}章`);
    const prose = typeof phase.planText === 'string' && phase.planText.trim().length >= 40;
    if (phase.planText && !prose) errors.push(`${label}剧情规划内容过短`);
    if (!prose && /^(?:暂无|无|待补充|待定|未填写|None)?[。.\s]*$/i.test(String(phase.goal || ''))
      && ['characterBeats', 'requiredScenes', 'forbiddenDrift', 'foreshadowing', 'unresolvedQuestions'].every(field => !phase[field]?.length)) {
      errors.push(`${label}没有具体剧情规划，请重新生成蓝图或补充本篇章的事件、人物选择与结果`);
      return;
    }
    for (const [field, name] of [['tagCommitments', '标签兑现'], ['characterBeats', '人物推进'], ['requiredScenes', '必备场景'], ['forbiddenDrift', '禁止漂移'], ['foreshadowing', '伏笔计划'], ['unresolvedQuestions', '未决问题'], ['subphases', '篇章级小阶段']]) {
      if (prose && field !== 'subphases') continue;
      if (field === 'tagCommitments' && !tagsRequired) continue;
      if (field === 'unresolvedQuestions' && index === phases.length - 1 && Number(phase.endChapter) === total) continue;
      if (!Array.isArray(phase[field]) || !phase[field].length) errors.push(`${label}缺少${name}`);
    }
    if (!prose && !phase.entryCondition) errors.push(`${label}缺少进入条件`);
    if (!prose && !phase.exitCondition) errors.push(`${label}缺少离开条件`);
    const subphases = toArray(phase.subphases);
    subphases.forEach((subphase, subIndex) => {
      const subLabel = `${label}的小阶段${subIndex + 1}`;
      if (subIndex === 0 && Number(subphase.startChapter) !== Number(phase.startChapter)) errors.push(`${subLabel}没有从篇章起点开始`);
      if (subIndex > 0 && Number(subphase.startChapter) !== Number(subphases[subIndex - 1].endChapter) + 1) errors.push(`${subLabel}存在章节空档或重叠`);
      if (subIndex === subphases.length - 1 && Number(subphase.endChapter) !== Number(phase.endChapter)) errors.push(`${subLabel}没有覆盖到篇章终点`);
      if (prose && subphase.planText?.trim().length >= 40) return;
      if (tagsRequired && !subphase.tagCommitments?.length) errors.push(`${subLabel}缺少标签兑现`);
      if (!subphase.characterBeats?.length) errors.push(`${subLabel}缺少人物推进`);
      if (!subphase.requiredScenes?.length) errors.push(`${subLabel}缺少必备场景`);
      if (!subphase.forbiddenDrift?.length) errors.push(`${subLabel}缺少禁止漂移`);
      if (!subphase.foreshadowing?.length) errors.push(`${subLabel}缺少伏笔计划`);
      if (Number(subphase.endChapter) !== total && !subphase.unresolvedQuestions?.length) errors.push(`${subLabel}缺少未决问题`);
      if (!subphase.entryCondition || !subphase.exitCondition) errors.push(`${subLabel}缺少进入/离开条件`);
    });
  });
  const rolling = blueprint?.rollingPlan;
  if (!rolling || typeof rolling !== 'object') errors.push('缺少滚动执行蓝图');
  else {
    const expectedRollingEnd = Math.min(total, requirements.rollingChapterCount);
    if (Number(rolling.startChapter) !== 1) errors.push('初始滚动执行蓝图必须从第1章开始');
    if (Number(rolling.endChapter) !== expectedRollingEnd) errors.push(`初始滚动执行蓝图必须覆盖第1-${expectedRollingEnd}章`);
    const chapters = toArray(rolling.chapters);
    if (chapters.length !== expectedRollingEnd) errors.push(`滚动执行蓝图应逐章规划 ${expectedRollingEnd} 章，当前为 ${chapters.length} 章`);
    chapters.forEach((chapter, index) => {
      if (Number(chapter.chapterNumber) !== index + 1) errors.push(`滚动执行蓝图缺少第${index + 1}章或章节顺序错误`);
      if (!chapter.purpose) errors.push(`滚动执行蓝图第${index + 1}章缺少章节目的`);
      if (chapter.planText?.trim().length >= 30) return;
      if (tagsRequired && !chapter.tagCommitments?.length) errors.push(`滚动执行蓝图第${index + 1}章缺少标签兑现`);
      if (!chapter.characterBeats?.length) errors.push(`滚动执行蓝图第${index + 1}章缺少人物推进`);
    });
  }
  if (requiredTags.length) {
    const commitments = phases.flatMap((phase) => [
      ...toArray(phase.tagCommitments),
      ...toArray(phase.subphases).flatMap((subphase) => toArray(subphase.tagCommitments)),
      phase.planText || '',
    ]).join('、');
    for (const tag of requiredTags) {
      if (!commitments.includes(tag)) errors.push(`所选标签“${tag}”没有落实到任何篇章`);
    }
  }
  if (errors.length > 24) warnings.push(`另有 ${errors.length - 24} 项结构问题未展开`);
  return { valid: errors.length === 0, errors: errors.slice(0, 24), warnings, requirements };
}

/**
 * Seed a conservative live blueprint from the user-approved outline. Detailed
 * reversals are added only by an explicit AI proposal that the user applies.
 */
function ensureStoryBlueprint(novel, totalChapters) {
  initializeCreativeState(novel);
  if (!novel.storyBlueprint) novel.storyBlueprint = {};
  const blueprint = novel.storyBlueprint;
  const total = Math.max(1, Number(totalChapters || Math.ceil(Number(novel.targetWordCount || 50000) / 3000)));
  blueprint.blueprintLevel = 3;
  if (!blueprint.version) blueprint.version = 1;
  if (!blueprint.mainArc) {
    const outline = stripOutlineCharacterVoices(String(novel.outline || '')).trim();
    blueprint.mainArc = String(outline || novel.storyBible.theme || '按既定主线推进').slice(0, 1200);
  }
  if (!Array.isArray(blueprint.lockedFacts)) blueprint.lockedFacts = [];
  if (!Array.isArray(blueprint.tagChecklist)) blueprint.tagChecklist = [];
  if (!blueprint.lockedFacts.length) {
    blueprint.lockedFacts = textList([novel.protagonistName ? `主角：${novel.protagonistName}` : '', novel.worldSetting ? `世界观：${novel.worldSetting}` : ''].filter(Boolean), 8);
  }
  if (!Array.isArray(blueprint.phases) || !blueprint.phases.length) {
    blueprint.phases = [normalizeBlueprintPhase({
      title: '当前主线阶段', startChapter: 1, endChapter: total,
      goal: '依据用户确认的大纲推进主角目标，重要转折必须由用户确认后才可变更。',
      threads: novel.plotThreads.map((thread) => thread.title || thread.id).filter(Boolean),
    }, 1, total)];
  } else {
    blueprint.phases = blueprint.phases.map((phase) => normalizeBlueprintPhase(phase, 1, total));
  }
  blueprint.endingPlan = normalizeEndingPlan(blueprint.endingPlan, blueprint.phases, total);
  blueprint.rollingPlan = normalizeRollingPlan(blueprint.rollingPlan, total);
  if (typeof blueprint.autoReviewEnabled !== 'boolean') blueprint.autoReviewEnabled = false;
  if (typeof blueprint.emailReminderEnabled !== 'boolean') blueprint.emailReminderEnabled = true;
  if (!Number.isFinite(Number(blueprint.lastReviewedChapter))) blueprint.lastReviewedChapter = 0;
  return blueprint;
}

function normalizeEndingPlan(rawPlan, phases, totalChapters) {
  const total = Math.max(1, Number(totalChapters || 1));
  const start = getClosingWindowStart(total);
  const source = toArray(rawPlan?.chapters);
  const stages = toArray(phases).flatMap((phase) => [phase, ...toArray(phase.subphases)]);
  const stageFor = chapter => stages
    .filter(stage => chapter >= Number(stage.startChapter || 1) && chapter <= Number(stage.endChapter || total))
    .sort((a, b) => (Number(a.endChapter || total) - Number(a.startChapter || 1))
      - (Number(b.endChapter || total) - Number(b.startChapter || 1)))[0] || {};
  const textItems = value => splitItems(value).slice(0, 12);
  const formatHook = item => {
    if (typeof item === 'string') return item;
    const name = String(item?.name || item?.hook || item?.thread || '').trim();
    const plan = String(item?.plan || '').trim();
    return name ? `${name}${plan ? `：${plan}` : ''}` : '';
  };
  const planningStart = Math.max(1, start - 2);
  const chapters = [];
  for (let chapterNumber = planningStart; chapterNumber <= total; chapterNumber += 1) {
    const stage = stageFor(chapterNumber);
    const authored = source.find(item => Number(item?.chapterNumber) === chapterNumber) || {};
    const stageHooks = toArray(stage.foreshadowing).filter(item => Number(item?.payoffChapter) === chapterNumber).map(formatHook);
    const setupForNext = toArray(stage.foreshadowing)
      .filter(item => Number(item?.setupChapter) === chapterNumber && Number(item?.payoffChapter) > chapterNumber)
      .map(formatHook);
    chapters.push({
      chapterNumber,
      objective: String(authored.objective || authored.goal || (chapterNumber === total
        ? stage.exitCondition || stage.goal || '呈现核心冲突结果、人物选择造成的后果与最终稳定状态'
        : stage.goal || '')).trim().slice(0, 700),
      result: String(authored.result || authored.outcome || (chapterNumber === total ? stage.exitCondition || '' : '')).trim().slice(0, 700),
      resolveHooks: textItems([...(toArray(authored.resolveHooks || authored.payoffs)), ...stageHooks]),
      requiredScenes: textItems([...(toArray(authored.requiredScenes)), ...toArray(stage.requiredScenes)]),
      setupForNext: textItems([...(toArray(authored.setupForNext)), ...setupForNext]),
      prepareForEnding: textItems(authored.prepareForEnding),
      relationshipChange: String(authored.relationshipChange || authored.relationship || stage.relationshipChange || '').trim().slice(0, 500),
      finalState: chapterNumber === total
        ? String(authored.finalState || authored.settledState || stage.exitCondition || '').trim().slice(0, 700)
        : '',
    });
  }
  const firstEnding = chapters.find(item => Number(item.chapterNumber) >= start);
  if (firstEnding) {
    const endingObligations = chapters.filter(item => Number(item.chapterNumber) >= start)
      .flatMap(item => [...toArray(item.resolveHooks), ...toArray(item.requiredScenes)])
      .filter(Boolean).slice(0, 4);
    for (const chapter of chapters.filter(item => Number(item.chapterNumber) < start)) {
      chapter.prepareForEnding = chapter.prepareForEnding.length
        ? chapter.prepareForEnding
        : [`提前建立与“${endingObligations.join('、') || firstEnding.objective || '终局收束'}”相关的行动、线索或关系变化`];
    }
  }
  return { startChapter: start, planningStartChapter: planningStart, endChapter: total, chapters };
}

function normalizeProposedBlueprint(rawBlueprint, novel, totalChapters) {
  const current = ensureStoryBlueprint(novel, totalChapters);
  rawBlueprint = rawBlueprint || {};
  const total = Math.max(1, Number(totalChapters || 1));
  const lockedFacts = Array.from(new Set([
    ...textList(current.lockedFacts, 16),
    ...textList(rawBlueprint.lockedFacts, 16),
  ])).slice(0, 16);
  const rawPhases = Array.isArray(rawBlueprint.phases) ? rawBlueprint.phases : current.phases;
  const normalizedPhases = [];
  // Keep enough source phases to preserve the requested endChapter before the
  // deterministic merge below reduces an over-complete model response.
  const phaseSource = rawPhases.slice(0, 64);
  for (let index = 0; index < phaseSource.length; index += 1) {
    const phase = phaseSource[index];
    const fallbackStart = index ? normalizedPhases[index - 1].endChapter + 1 : 1;
    const nextStart = Number(phaseSource[index + 1]?.startChapter);
    const fallbackEnd = Number.isFinite(nextStart) && nextStart > fallbackStart ? nextStart - 1 : total;
    normalizedPhases.push(normalizeBlueprintPhase(phase, fallbackStart, fallbackEnd));
  }
  const phases = mergeExcessBlueprintPhases(
    normalizedPhases,
    blueprintRequirements(total).arcCount
  );
  return {
    blueprintLevel: 3,
    version: Number(current.version || 1) + 1,
    mainArc: String(rawBlueprint.mainArc || current.mainArc || '').trim().slice(0, 1200),
    outlineForeshadowingImported: Boolean(rawBlueprint.outlineForeshadowingImported || current.outlineForeshadowingImported),
    lockedFacts,
    tagChecklist: textList(rawBlueprint.tagChecklist?.length ? rawBlueprint.tagChecklist : current.tagChecklist, 24),
    phases: phases.length ? phases : current.phases,
    endingPlan: normalizeEndingPlan(rawBlueprint.endingPlan || current.endingPlan, phases.length ? phases : current.phases, total),
    rollingPlan: normalizeRollingPlan(rawBlueprint.rollingPlan || current.rollingPlan, total),
    autoReviewEnabled: Boolean(current.autoReviewEnabled),
    emailReminderEnabled: current.emailReminderEnabled !== false,
    lastReviewedChapter: Number(current.lastReviewedChapter || 0),
  };
}

function importOutlineForeshadowing(blueprint, outline, totalChapters) {
  if (blueprint.outlineForeshadowingImported || !String(outline || '').trim()) return false;
  const phases = toArray(blueprint.phases);
  const stages = phases.flatMap(phase => [phase, ...toArray(phase.subphases)]);
  for (const hook of readOutlineForeshadowing(outline, totalChapters)) {
    const key = hookContentKey(hook.name);
    const phase = phases.find(item => hook.setupChapter >= Number(item.startChapter) && hook.setupChapter <= Number(item.endChapter));
    if (!phase) continue;
    for (const stage of stages) {
      if (!Array.isArray(stage.foreshadowing)) continue;
      stage.foreshadowing = stage.foreshadowing.filter(item => {
        const { name, setupChapter } = normalizeForeshadowing(item);
        return hookContentKey(name) !== key || (setupChapter > 0 && setupChapter !== hook.setupChapter);
      });
    }
    phase.foreshadowing = [...toArray(phase.foreshadowing), normalizeForeshadowing(hook)];
  }
  blueprint.outlineForeshadowingImported = true;
  return true;
}

function applyStoryBlueprint(novel, rawBlueprint, totalChapters) {
  const blueprint = normalizeProposedBlueprint(rawBlueprint, novel, totalChapters);
  novel.storyBlueprint = blueprint;
  initializeCreativeState(novel);
  const existingTitles = new Set(novel.plotThreads.map((thread) => String(thread.title || '').trim()).filter(Boolean));
  for (const phase of blueprint.phases) {
    const threadTitles = [
      ...(phase.threads || []),
      ...(phase.subphases || []).flatMap((subphase) => subphase.threads || []),
    ];
    for (const title of threadTitles) {
      if (!title || existingTitles.has(title)) continue;
      novel.plotThreads.push({
        id: `blueprint_${String(title).replace(/[^a-zA-Z0-9\u4e00-\u9fff]/g, '').slice(0, 24) || novel.plotThreads.length + 1}`,
        title,
        type: 'subplot',
        status: 'planned',
        nextMilestone: phase.goal || '在合适阶段与主线交叉推进',
        lastChapter: Math.max(0, Number(phase.startChapter || 1) - 1),
      });
      existingTitles.add(title);
    }
  }
  return blueprint;
}

function renderStoryBlueprintForContext(novel, chapterNumber, totalChapters) {
  const blueprint = ensureStoryBlueprint(novel, totalChapters);
  const chapter = Math.max(1, Number(chapterNumber || 1));
  const closing = chapter === Number(totalChapters);
  const relevantPhases = blueprint.phases
    .filter((phase) => Number(phase.endChapter || 0) >= chapter)
    .slice(0, 2);
  const renderStage = (phase, prefix = '') => [
    `${prefix}第${phase.startChapter}-${phase.endChapter}章 ${phase.title}`,
    phase.goal ? `目标：${phase.goal}` : '',
    phase.planText ? `剧情规划：${phase.planText}` : '',
    phase.obstacle ? `阻力：${phase.obstacle}` : '',
    phase.reversal ? `反转：${phase.reversal}` : '',
    phase.entryCondition ? `进入条件：${phase.entryCondition}` : '',
    phase.exitCondition ? `离开条件：${phase.exitCondition}` : '',
    phase.tagCommitments?.length ? `必须兑现标签：${phase.tagCommitments.join('、')}` : '',
    phase.characterBeats?.length ? `人物推进：${phase.characterBeats.map((beat) => `${beat.character || '相关人物'}[目标=${beat.goal || '未写'}；冲突=${beat.conflict || '未写'}；变化=${beat.change || '未写'}；声线=${beat.voiceGuard || '未写'}]`).join('；')}` : '',
    phase.requiredScenes?.length ? `必备场景：${phase.requiredScenes.join('、')}` : '',
    phase.forbiddenDrift?.length ? `禁止漂移：${phase.forbiddenDrift.join('、')}` : '',
    phase.foreshadowing?.length ? `伏笔：${phase.foreshadowing.map((item) => `${item.name || '未命名'}(埋设${item.setupChapter || '?'}→回收${item.payoffChapter || '?'})`).join('、')}` : '',
    !closing && phase.unresolvedQuestions?.length ? `阶段后保留问题：${phase.unresolvedQuestions.join('、')}` : '',
    phase.threads?.length ? `关联线：${phase.threads.join('、')}` : '',
  ].filter(Boolean).join('；');
  const phaseText = relevantPhases.map((phase) => {
    const activeSubphase = (phase.subphases || []).find((item) => chapter >= Number(item.startChapter) && chapter <= Number(item.endChapter));
    return [renderStage(phase, '全书篇章：'), activeSubphase ? renderStage(activeSubphase, '当前小阶段：') : ''].filter(Boolean).join('\n');
  }).join('\n');
  const rolling = blueprint.rollingPlan || {};
  const rollingChapter = toArray(rolling.chapters).find((item) => Number(item.chapterNumber) === chapter);
  const endingChapter = toArray(blueprint.endingPlan?.chapters).find((item) => Number(item.chapterNumber) === chapter);
  const chapterCard = closing && rollingChapter
    ? { ...normalizeRollingChapter(rollingChapter, chapter), exitHook: '给出本书既有冲突的后果和最终局面，避免新增需要后续章节解释的问题' }
    : rollingChapter;
  const rollingText = chapter >= Number(rolling.startChapter || 0) && chapter <= Number(rolling.endChapter || 0)
    ? [
      `滚动执行窗口：第${rolling.startChapter}-${rolling.endChapter}章；目标：${rolling.objective || '落实当前小阶段'}`,
      rolling.tagCommitments?.length ? `窗口标签：${rolling.tagCommitments.join('、')}` : '',
      rolling.forbiddenDrift?.length ? `窗口禁止漂移：${rolling.forbiddenDrift.join('、')}` : '',
      chapterCard ? `本章执行卡：${JSON.stringify(chapterCard)}` : '',
    ].filter(Boolean).join('\n')
    : '';
  return [
    `【三级动态故事蓝图｜已确认版本 ${blueprint.version}】`,
    `主线：${blueprint.mainArc || '按已确认大纲推进'}`,
    blueprint.tagChecklist?.length ? `全书标签清单：${blueprint.tagChecklist.join('、')}` : '',
    blueprint.lockedFacts.length ? `不可改写事实：${blueprint.lockedFacts.join('；')}` : '',
    phaseText,
    endingChapter ? `【终局收束表｜第${chapter}章】${endingChapter.prepareForEnding?.length ? `提前布置：${endingChapter.prepareForEnding.join('、')}；` : ''}目标：${endingChapter.objective || '推进既有冲突的可见结果'}；${endingChapter.resolveHooks?.length ? `本章回收：${endingChapter.resolveHooks.join('、')}；` : ''}${endingChapter.requiredScenes?.length ? `必备场景：${endingChapter.requiredScenes.join('、')}；` : ''}${endingChapter.setupForNext?.length ? `为后续收束准备：${endingChapter.setupForNext.join('、')}；` : ''}${endingChapter.relationshipChange ? `关系落点：${endingChapter.relationshipChange}；` : ''}${endingChapter.finalState ? `最终状态：${endingChapter.finalState}` : ''}` : '',
    rollingText,
    '只有用户应用剧情蓝图提案后，才能改变上述方向；不得自行改写终局、人物核心动机或已经发生的事实。',
  ].filter(Boolean).join('\n');
}

/**
 * 全书情绪权重（heavy/light/balanced）：决定喘息章与张力基线。
 *
 * 除了类型名/大纲/世界观文本，还要读用户在多选 SKU 里真正勾选的标签——
 * 风格基调（搞笑/甜宠/治愈/暗黑…）与题材名。此前只扫 novelTypeName 字符串，
 * 于是"选了搞笑/治愈"这类基调进不了情绪规划（tag 在节奏层面失效）。
 */
function inferStoryWeight(novel) {
  const skuText = skuSignalText(novel);
  const text = [novel.novelTypeName, novel.outline, novel.worldSetting, skuText].filter(Boolean).join(' ');
  if (/悲剧|虐|黑暗|悬疑|惊悚|末日|战争|犯罪|沉重|复仇|暗黑|致郁|压抑/.test(text)) return 'heavy';
  if (/轻松|喜剧|搞笑|甜|治愈|温情|日常|沙雕|谐趣|小确幸/.test(text)) return 'light';
  return 'balanced';
}

/** 把 novel.typeSku 里的标签翻成可判定的中文文本（基调名 + 大类/题材名 + 情节/人设标签名）。 */
function skuSignalText(novel) {
  const sku = novel && novel.typeSku;
  if (!sku || typeof sku !== 'object') return '';
  try {
    const parts = [];
    const cat = (CATEGORY_TREE[sku.channel] || []).find((c) => c.id === sku.category);
    if (cat) {
      parts.push(cat.name);
      const theme = (cat.themes || []).find((t) => t.id === sku.theme);
      if (theme) parts.push(theme.name);
    }
    for (const id of sku.tones || []) if (TONES[id]) parts.push(TONES[id].name);
    for (const id of sku.elements || []) if (ELEMENTS[id]) parts.push(ELEMENTS[id][0]);
    for (const id of sku.personas || []) if (CHARACTERS[id]) parts.push(CHARACTERS[id][0]);
    return parts.join(' ');
  } catch {
    return '';
  }
}

function uniqueText(items, limit = 24) {
  return Array.from(new Set(toArray(items).flatMap((item) => splitItems(item)).map((item) => String(item || '').trim()).filter(Boolean))).slice(0, limit);
}

function uniqueHookText(items) {
  const labels = new Map();
  for (const item of items) {
    const label = String(item || '').trim();
    const key = hookContentKey(label);
    if (key && !labels.has(key)) labels.set(key, label);
  }
  return [...labels.values()];
}

/** Exact selected SKU tags, split into always-on identity and rotating plot/persona commitments. */
function collectSkuCommitments(novel, chapterNumber = 1) {
  const sku = novel && novel.typeSku;
  if (!sku || typeof sku !== 'object') return { persistent: [], rotating: [], all: [] };
  const persistent = [];
  const rotating = [];
  try {
    const cat = (CATEGORY_TREE[sku.channel] || []).find((item) => item.id === sku.category);
    const theme = cat && (cat.themes || []).find((item) => item.id === sku.theme);
    if (theme?.name) persistent.push(theme.name);
    else if (cat?.name) persistent.push(cat.name);
    for (const id of sku.tones || []) if (TONES[id]) persistent.push(TONES[id].name);
    if (sku.cp && CP_RELATIONS[sku.cp]) persistent.push(CP_RELATIONS[sku.cp].name);
    for (const id of sku.elements || []) if (ELEMENTS[id]) rotating.push(ELEMENTS[id][0]);
    for (const id of sku.personas || []) if (CHARACTERS[id]) rotating.push(CHARACTERS[id][0]);
  } catch {}
  const stable = uniqueText(persistent, 12);
  const variable = uniqueText(rotating, 16);
  return { persistent: stable, rotating: variable, all: uniqueText([...stable, ...variable], 24), chapterNumber: Number(chapterNumber) || 1 };
}

function renderCharacterBeat(beat) {
  if (!beat) return '';
  if (typeof beat === 'string') return beat.trim();
  const details = [
    beat.goal ? `目标=${beat.goal}` : '',
    beat.conflict ? `冲突=${beat.conflict}` : '',
    beat.change ? `变化=${beat.change}` : '',
    beat.voiceGuard ? `声线=${beat.voiceGuard}` : '',
  ].filter(Boolean).join('；');
  return `${beat.character || '相关人物'}${details ? `[${details}]` : ''}`;
}

/**
 * Merge current arc/subphase/rolling-card requirements without changing
 * approved plot facts. Keep the source fields separate from the compact
 * arrays used by the chapter prompt: a rolling card's purpose and exit hook
 * are constraints in their own right, not merely another tag or scene.
 */
function collectBlueprintChapterRequirements(novel, chapterNumber) {
  const blueprint = novel?.storyBlueprint || {};
  const chapter = Math.max(1, Number(chapterNumber) || 1);
  const phase = toArray(blueprint.phases).find((item) => chapter >= Number(item.startChapter || 1) && chapter <= Number(item.endChapter || 0));
  const subphase = phase && toArray(phase.subphases).find((item) => chapter >= Number(item.startChapter || 1) && chapter <= Number(item.endChapter || 0));
  const rolling = blueprint.rollingPlan || {};
  const rollingActive = chapter >= Number(rolling.startChapter || 0) && chapter <= Number(rolling.endChapter || 0);
  const rollingChapter = rollingActive && toArray(rolling.chapters).find((item) => Number(item.chapterNumber) === chapter);
  const endingChapter = toArray(blueprint.endingPlan?.chapters).find((item) => Number(item.chapterNumber) === chapter);
  const stages = [phase, subphase, rollingActive ? rolling : null, rollingChapter].filter(Boolean);
  const formatForeshadowing = (item) => {
    if (!item) return '';
    if (typeof item === 'string') return item;
    const name = String(item.name || item.thread || item.hook || '').trim();
    if (!name) return '';
    const setup = Number(item.setupChapter || 0) > 0 ? `埋设第${item.setupChapter}章` : '';
    const progress = toArray(item.progressChapters).filter((value) => Number(value) > 0).length
      ? `推进第${toArray(item.progressChapters).filter((value) => Number(value) > 0).join('、')}章` : '';
    const payoff = Number(item.payoffChapter || 0) > 0 ? `回收第${item.payoffChapter}章` : '';
    const plan = String(item.plan || '').trim();
    return `${name}${[setup, progress, payoff, plan].filter(Boolean).length ? `（${[setup, progress, payoff, plan].filter(Boolean).join('；')}）` : ''}`;
  };
  const stage = subphase || phase || null;
  return {
    phase,
    // tagChecklist is a book-level commitment and must remain visible even
    // when the active stage forgot to repeat a tag.
    planText: [...new Set([phase?.planText, subphase?.planText, rollingChapter?.planText].filter(Boolean))].join('\n\n'),
    tagCommitments: uniqueText([
      ...toArray(blueprint.tagChecklist),
      ...stages.flatMap((item) => toArray(item.tagCommitments)),
    ], 24),
    characterBeats: mergeCharacterBeats(stages.flatMap((item) => toArray(item.characterBeats)), 20),
    requiredScenes: uniqueText(stages.flatMap((item) => toArray(item.requiredScenes)), 16),
    forbiddenDrift: uniqueDriftRules(stages.flatMap((item) => toArray(item.forbiddenDrift)), 16),
    stageTitle: String(stage?.title || '').trim(),
    stageGoal: String(stage?.goal || '').trim(),
    stageObstacle: String(stage?.obstacle || '').trim(),
    stageReversal: String(stage?.reversal || '').trim(),
    entryCondition: String(stage?.entryCondition || '').trim(),
    exitCondition: String(stage?.exitCondition || '').trim(),
    threads: uniqueText(stages.flatMap((item) => toArray(item.threads)), 12),
    foreshadowing: uniqueText([
      ...stages.flatMap((item) => toArray(item.foreshadowing).map(formatForeshadowing)),
      ...toArray(rollingChapter?.foreshadowingActions),
    ], 20),
    unresolvedQuestions: uniqueText(stages.flatMap((item) => toArray(item.unresolvedQuestions)), 16),
    purpose: String(rollingChapter?.purpose || '').trim(),
    chapterPlanText: String(rollingChapter?.planText || '').trim(),
    chapterTitle: normalizeChapterTitle(rollingChapter?.title),
    relationshipChange: String(rollingChapter?.relationshipChange || '').trim(),
    exitHook: String(rollingChapter?.exitHook || '').trim(),
    rollingObjective: String(rollingActive ? rolling.objective || '' : '').trim(),
    rollingForbiddenDrift: uniqueDriftRules(rollingActive ? toArray(rolling.forbiddenDrift) : [], 12),
    lockedFacts: uniqueText(blueprint.lockedFacts, 16),
    endingChapter,
  };
}

/**
 * Schedule a breathing chapter after sustained pressure.  The final 15% keeps
 * only a short emotional release instead of a full detour from the resolution.
 */
function buildEmotionPlan(novel, chapterNumber, totalChapters, planChapter) {
  initializeCreativeState(novel);
  planChapter = planChapter || {};
  const history = novel.emotionCurve.slice(-4);
  const highPressure = history.length >= 3 && history.slice(-3).every((item) => Number(item.tension) >= 7);
  const average = history.length ? history.reduce((sum, item) => sum + Number(item.tension || 5), 0) / history.length : 5;
  const nearEnding = chapterNumber > Math.ceil(totalChapters * 0.85);
  const requestedBreath = /喘息|缓冲|休整|日常|breath|relief/i.test(String(planChapter.chapterRole || ''));
  const isBreath = !nearEnding && (requestedBreath || highPressure || average >= 7.2);
  const baseTension = chapterNumber <= totalChapters * 0.2 ? 5 : chapterNumber <= totalChapters * 0.65 ? 6 : nearEnding ? 8 : 7;
  const plannedTension = Number(planChapter.tension) || (isBreath ? 4 : baseTension);
  const tension = isBreath
    ? Math.max(2, Math.min(5, plannedTension))
    : Math.max(2, Math.min(10, plannedTension));
  const weight = inferStoryWeight(novel);
  return {
    tension,
    isBreath,
    chapterRole: isBreath ? '喘息推进' : (planChapter.chapterRole || (nearEnding ? '收束' : '主线推进')),
    tone: isBreath
      ? (weight === 'heavy' ? '压抑中的短暂温情、生活细节或黑色幽默，不破坏题材重量' : '轻松，但必须带来关系、信息或伏笔推进')
      : (weight === 'heavy' ? '克制具体，避免连续高强度煽情' : '随场景自然变化，避免整章同一情绪'),
  };
}

/**
 * Rebalance the remaining manuscript budget for each planned chapter.  Plans
 * produced by a model often contain an inaccurate total, so the relative
 * chapter weights are preserved while the absolute target follows the book.
 */
function getAdaptiveChapterWordTarget(options) {
  options = options || {};
  const plan = options.planData && options.planData.chapters
    ? options.planData
    : parseChapterPlan(options.planData || '');
  const chapterNumber = Number(options.chapterNumber || 1);
  const targetWords = Math.max(1, Number(options.targetWords || 50000));
  const currentWords = Math.max(0, Number(options.currentWords || 0));
  const remainingPlan = plan.chapters.filter((item) => Number(item.chapterNumber) >= chapterNumber);
  const currentPlan = remainingPlan.find((item) => Number(item.chapterNumber) === chapterNumber) || {};
  const remainingChapters = Math.max(1, remainingPlan.length || Number(options.totalChapters || 1) - chapterNumber + 1);
  const remainingWords = targetWords - currentWords;

  // Once the requested length has been reached, still reserve enough room to
  // execute unvisited plan chapters and land the ending instead of stopping in
  // the middle of the plot.
  if (remainingWords <= 0) {
    return Math.max(1200, Math.min(2400, Number(currentPlan.wordTarget) || 1800));
  }

  // A legacy plan may contain only the active final chapter. In that case
  // there is no remaining distribution to rebalance, so honor its explicit
  // budget instead of inflating it against the whole-book target.
  if (remainingPlan.length <= 1 && Number(currentPlan.wordTarget) > 0) {
    return Number(currentPlan.wordTarget);
  }

  const fallbackWeight = Math.max(1200, Math.floor(remainingWords / remainingChapters));
  const weights = remainingPlan.map((item) => Number(item.wordTarget) || fallbackWeight);
  const totalWeight = weights.reduce((sum, value) => sum + value, 0) || remainingChapters * fallbackWeight;
  const currentWeight = Number(currentPlan.wordTarget) || fallbackWeight;
  const weightedTarget = Math.round(remainingWords * currentWeight / totalWeight);
  // 字数带宽要尊重计划自身的尺度：大章计划（如每章 1 万字的长篇悬疑）
  // 不能被压回 5200 上限，否则每章都会被截短。默认计划维持旧口径。
  const plannedAverage = Math.round(totalWeight / Math.max(1, remainingPlan.length));
  const bandCeiling = Math.max(5200, Math.ceil(plannedAverage * 1.4));
  const minTarget = Math.max(500, Math.min(1800, Math.floor(remainingWords / remainingChapters * 0.6)));
  const maxTarget = Math.max(2600, Math.min(bandCeiling, Math.ceil(remainingWords / remainingChapters * 1.75)));
  return Math.max(minTarget, Math.min(maxTarget, weightedTarget));
}

function getChapterOutputTokenLimit(wordTarget) {
  // Chinese prose normally consumes more tokens than characters on the
  // configured providers. This cap prevents one abnormal chapter from using a
  // large share of a long-book budget while leaving reasonable headroom.
  // 大章（如每章 1 万+ 字的长篇悬疑）需要按比例抬高的输出预算，否则正文
  // 会在中途被 max_tokens 截断；24000 token 约对应 1.7 万字，覆盖上限。
  const target = Math.max(1, Number(wordTarget) || 1800);
  // 下限跟随比例（不再固定 2200）：旧下限对 1100-1200 字的小章节给了约 2 倍的
  // 输出空间，模型写满预算不收尾时，单章就能超字数 2-3 倍。收紧后预算仍然
  // 覆盖 1.35 倍 token 余量，只是不再额外放水。
  return Math.max(1400, Math.min(24000, Math.ceil(target * 1.35)));
}

function openStoryHooks(ledger, throughChapter) {
  return toArray(ledger).filter(hook => {
    if (!hook) return false;
    if (hook.setupStatus === 'unconfirmed') return false;
    if (['resolved', 'paid_off', 'abandoned'].includes(hook.status) || hook.stage === 'paid_off') return false;
    return hook.status !== 'planned' || Number(hook.setChapter || 0) < throughChapter;
  });
}

function unconfirmedStoryHooks(ledger, chapterNumber) {
  return toArray(ledger).filter(hook => hook?.setupStatus === 'unconfirmed'
    && Number(hook.setChapter) === Number(chapterNumber)
    && !['resolved', 'paid_off', 'abandoned'].includes(hook.status) && hook.stage !== 'paid_off');
}

function getClosingWindowStart(totalChapters) {
  const total = Math.max(1, Number(totalChapters) || 1);
  return Math.max(1, total - Math.min(20, Math.ceil(total * 0.15)) + 1);
}

function endingReopenExcerpt(content) {
  const text = String(content || '');
  const marker = /(?:^|\n)\s*[【（(「“]?未完待续[】）)」”。…]*\s*(?=\n|$)/m.exec(text);
  if (marker) return marker[0].trim();
  const suspense = /[^。！？!?\r\n]{0,24}这场[^。！？!?\r\n]{0,24}(?:危机|博弈|冲突|争斗|战斗|战争)[^。！？!?\r\n]{0,15}才刚(?:刚)?(?:开始|进入最危险的阶段)[^。！？!?\r\n]{0,18}[。！？!?]?/g;
  for (const match of text.matchAll(suspense)) {
    if (!/(?:回想|回忆|当时|那时|曾经|过去|旧档案)/.test(match[0])) return match[0].trim();
  }
  return '';
}

/** Return the concrete blockers that prevent a planned long-form work ending. */
function assessStoryCompletion(novel, planData, targetWords, options = {}) {
  const plan = planData && planData.chapters ? planData : parseChapterPlan(planData || novel.chapterPlan || '');
  const fixedCount = Number(options.fixedChapterCount || 0);
  const fixed = Number.isSafeInteger(fixedCount) && fixedCount > 0;
  const plannedNumbers = fixed ? Array.from({ length: fixedCount }, (_, index) => index + 1)
    : plan.chapters.map((chapter) => Number(chapter.chapterNumber)).filter(Boolean);
  const chapters = toArray(novel.chapters);
  const writtenNumbers = new Set();
  const unexpectedChapters = new Set();
  for (const chapter of chapters) {
    const number = Number(chapter.chapterNumber);
    if (fixed && (number < 1 || number > fixedCount || !Number.isInteger(number) || writtenNumbers.has(number))) {
      unexpectedChapters.add(number);
    }
    writtenNumbers.add(number);
  }
  const missingChapters = plannedNumbers.filter((number) => !writtenNumbers.has(number));
  const finalPlannedChapter = fixed ? fixedCount : plannedNumbers.reduce((max, number) => Math.max(max, number), 0);
  const unresolvedHooks = openStoryHooks(novel.foreshadowingLedger, finalPlannedChapter + (fixed ? 1 : 0))
    .map((hook) => String(hook.content || hook.id || '未命名伏笔'));
  const finalChapter = chapters.find(chapter => Number(chapter.chapterNumber) === finalPlannedChapter);
  const endingVerified = !endingReopenExcerpt(finalChapter?.content)
    && Boolean(matchStoryEndingEvidence(finalChapter?.content, finalChapter?.qualityReport?.endingVerification))
    && (!options.requireEndingVerification || (!findRepeatedEndingScene(finalChapter.content)
      && !findEndingContinuityConflict(finalChapter.content, chapters.filter(chapter => Number(chapter.chapterNumber) < finalPlannedChapter))));
  const currentWords = chapters.reduce((sum, chapter) => sum + Number(chapter.wordCount || 0), 0);
  const wordTarget = Math.max(1, Number(targetWords || novel.targetWordCount || 50000));
  const wordTargetReached = currentWords >= wordTarget;

  return {
    complete: Boolean(plannedNumbers.length) && missingChapters.length === 0 && unexpectedChapters.size === 0
      && (fixed || wordTargetReached),
    currentWords,
    wordTarget,
    wordTargetReached,
    missingChapters,
    unexpectedChapters: [...unexpectedChapters],
    unresolvedHooks,
    endingVerified,
  };
}

/**
 * Close planned hooks that reached the end of an approved chapter plan without
 * an explicit resolution. This is only for a completed work: unfinished
 * mid-story hooks must continue to block completion so the user can revise or
 * extend the plan.
 */
function closeUnresolvedHooksAtEnding(novel, planData, reason = '计划已执行完毕，正文未明确回收该伏笔', options = {}) {
  // 未回收伏笔不能被系统静默“结案”。只有作者明确传入 allowAbandon
  // 才允许记录 abandoned；生成流程默认保持阻塞并要求继续规划/修订。
  if (!options.allowAbandon) return 0;
  const plan = planData && planData.chapters ? planData : parseChapterPlan(planData || novel.chapterPlan || '');
  const finalChapter = plan.chapters.reduce((max, chapter) => Math.max(max, Number(chapter.chapterNumber) || 0), 0);
  if (!finalChapter || !Array.isArray(novel.foreshadowingLedger)) return 0;
  let changed = 0;
  novel.foreshadowingLedger.forEach((hook) => {
    const targetChapter = Number(hook.targetChapter || 0);
    if (targetChapter > 0 && targetChapter <= finalChapter && ['planned', 'pending'].includes(hook.status)) {
      hook.status = 'abandoned';
      hook.resolvedChapter = finalChapter;
      hook.resolution = reason;
      changed++;
    }
  });
  if (changed && typeof novel.markModified === 'function') novel.markModified('foreshadowingLedger');
  return changed;
}

/**
 * 压缩上一章为"承接摘要"：开端 + 关键转折 + 章末，而不是只取末尾 260 字。
 * 上一章末尾可能是回忆/插叙，单看结尾容易错位；摘要把场景起点和转折也带上。
 */
function compressPreviousChapter(content) {
  const text = String(content || '').replace(/\s+/g, ' ').trim();
  if (!text) return '';
  if (text.length <= 620) return text;
  const head = text.slice(0, 170);
  const sentences = text.split(/[。！？]/).map((item) => item.trim()).filter((item) => item.length >= 12);
  const keyLine = (sentences.find((item) => /但是|然而|突然|没想到|竟然|终于|发现|原来|决定|答应|拒绝|失去/.test(item)) || '').slice(0, 130);
  const tail = text.slice(-300);
  return [
    '本章开端：' + head + '…',
    keyLine ? '关键转折：' + keyLine : '',
    '章末（必须无缝衔接）：…' + tail,
  ].filter(Boolean).join('\n');
}

// ===== 章末收尾形式库（源头防同构）=====
// 每章收尾指令如果逐字恒定，模型在几百章尺度上会收敛到同一种收尾模板；
// 把收尾形式按章轮换，并把近几章实际收尾作为负面清单注入，才是触及根源的改法。
const ENDING_STYLES = [
  { key: 'action-cut', label: '动作中断', hint: '在动作或危机推进到一半处收束，不写出这个动作的后果' },
  { key: 'reveal', label: '信息揭示', hint: '抛出一个改变局面认知的具体事实或线索，不解释它的全部含义' },
  { key: 'relation-shift', label: '关系反转', hint: '落在一次立场、态度或关系的变化上，用人物言行而非叙述总结呈现' },
  { key: 'object-closeup', label: '物件特写', hint: '收在一个具体物件、痕迹或感官细节上，让它携带本章的未解之处' },
  { key: 'dialogue', label: '对话收束', hint: '以一句有分量的人物台词收尾，话里带着未说尽的意图' },
  { key: 'emotion-after', label: '情绪余波', hint: '不写新事件，让本章后果落在某个具体人物的情绪反应上' },
];
const BREATH_ENDING_KEYS = ['object-closeup', 'emotion-after', 'relation-shift', 'dialogue'];

// 确定性轮换：章号为主轴、张力做偏移；喘息章限定温和形式。不引入随机，保证同章号重试时提示稳定（利前缀缓存）。
function pickEndingStyle(chapterNumber, tension, isBreath) {
  const pool = isBreath ? ENDING_STYLES.filter((style) => BREATH_ENDING_KEYS.includes(style.key)) : ENDING_STYLES;
  const index = (Number(chapterNumber || 1) + Math.round(Number(tension) || 0)) % pool.length;
  return pool[index] || pool[0];
}

function collectRecentEndings(novel, count = 3) {
  const chapters = Array.isArray(novel.chapters) ? novel.chapters : [];
  return chapters.slice(-count)
    .map((chapter) => ({
      chapterNumber: Number(chapter.chapterNumber) || 0,
      ending: String(chapter.content || '').replace(/\s+/g, ' ').trim().slice(-70),
    }))
    .filter((item) => item.ending.length >= 20);
}

function selectPayoffSuggestions({ novel, openHooks, chapterNumber, remainingChapters, nearEnding, dueNow, context }) {
  const saved = new Set(toArray(novel.chapters).map(chapter => Number(chapter.chapterNumber)));
  const candidates = openHooks.filter(hook => {
    const target = Number(hook.targetChapter || 0);
    if (target) return target < chapterNumber || (nearEnding && !hook.payoffPlan
      && target === chapterNumber + remainingChapters - 1);
    if (nearEnding) return Number(hook.setChapter || 0) < chapterNumber;
    const setup = Number(hook.setChapter);
    return setup >= 1 && setup <= chapterNumber - 3 && saved.has(setup)
      && Boolean(hook.setupEvidence || hook.setupStatus === 'confirmed');
  }).map(hook => ({ hook, match: hookMatchScore(hook.content, context) }));
  const cap = nearEnding ? 4 : 2;
  const count = Math.max(0, Math.min(cap, Math.ceil(candidates.length / Math.max(1, remainingChapters - 1))) - dueNow.length);
  return candidates.sort((a, b) => b.match - a.match
    || Number(b.hook.stage === 'reinforced') - Number(a.hook.stage === 'reinforced')
    || Number(a.hook.setChapter || 0) - Number(b.hook.setChapter || 0))
    .slice(0, count).map(({ hook }) => hook);
}

function buildChapterContract(options) {
  options = options || {};
  const novel = initializeCreativeState(options.novel || {});
  const chapterNumber = Number(options.chapterNumber || 1);
  const totalChapters = Number(options.totalChapters || chapterNumber);
  const plan = options.planData && options.planData.chapters ? options.planData : parseChapterPlan(options.planData || novel.chapterPlan || '');
  const planChapter = plan.chapters.find((item) => item.chapterNumber === chapterNumber) || {};
  const blueprintRequirements = collectBlueprintChapterRequirements(novel, chapterNumber);
  const skuCommitments = collectSkuCommitments(novel, chapterNumber);
  const plannedTags = uniqueText([...toArray(planChapter.tagCommitments), ...blueprintRequirements.tagCommitments], 20);
  const plannedBeatText = planChapter.raw === '本地兜底计划' && blueprintRequirements.characterBeats.length
    ? '' : planChapter.characterBeat;
  const characterBeats = mergeCharacterBeats([...blueprintRequirements.characterBeats, ...parsePlanCharacterBeats(plannedBeatText)], 20);
  characterBeats.forEach((beat) => upsertCharacterProfile(novel, beat, chapterNumber - 1));
  const plannedCharacters = uniqueText([
    ...toArray(planChapter.characters),
    ...characterBeats.map(beat => beat.character),
  ], 12);
  const chapterContext = [planChapter.coreEvent, blueprintRequirements.purpose, blueprintRequirements.chapterPlanText,
    ...toArray(planChapter.requiredScenes), String(options.previousChapter?.content || '').slice(-1500)].filter(Boolean).join('\n');
  const knownVoices = novel.characterBible.filter(profile => profile?.name && toArray(profile.voiceRules).length).map(profile => profile.name);
  const presentVoices = knownVoices.filter(name => chapterContext.includes(name));
  const fallbackVoices = plannedCharacters.length || presentVoices.length ? [] : knownVoices.slice(0, 4);
  const characterNames = uniqueText([...plannedCharacters, ...presentVoices, novel.protagonistName, ...fallbackVoices], 12);
  const rotatingSkuTag = skuCommitments.rotating.length
    ? skuCommitments.rotating[(chapterNumber - 1) % skuCommitments.rotating.length]
    : '';
  const emotion = buildEmotionPlan(novel, chapterNumber, totalChapters, planChapter);
  const endingChapter = blueprintRequirements.endingChapter;
  const previous = options.previousChapter;
  // Do not show future planned hooks as if they were already present in the
  // narrative. The current chapter receives its own setHooks separately.
  const closing = options.closingBook === true && chapterNumber === totalChapters;
  const strictBookEnding = options.closingBook === true && options.requireEndingVerification === true;
  const nearEnding = options.closingBook === true && chapterNumber >= (strictBookEnding
    ? getClosingWindowStart(totalChapters) : totalChapters - 2);
  const openHooks = openStoryHooks(novel.foreshadowingLedger, chapterNumber + (closing && strictBookEnding ? 1 : 0));
  const dueHooks = openHooks.filter(item => Number(item.targetChapter) > 0 && Number(item.targetChapter) <= chapterNumber);
  const pendingHooks = [...new Set([...dueHooks, ...openHooks])].slice(0, 8);
  const scheduledHooks = nearEnding && !strictBookEnding
    ? openHooks.filter(item => !Number(item.targetChapter) || Number(item.targetChapter) <= chapterNumber).slice(0, 4)
    : dueHooks.slice(0, 4);
  const remainingChapters = Math.max(1, totalChapters - chapterNumber + 1);
  const dueNow = dueHooks.filter(item => Number(item.targetChapter) === chapterNumber);
  const mandatoryResolutionHooks = closing ? openHooks : strictBookEnding ? dueNow : [];
  const suggestedResolutionHooks = strictBookEnding && !closing ? selectPayoffSuggestions({ novel, openHooks,
    chapterNumber, remainingChapters, nearEnding, dueNow, context: chapterContext }) : [];
  const futurePayoffKeys = new Set(strictBookEnding ? novel.foreshadowingLedger
    .filter(item => item.payoffPlan && Number(item.targetChapter) > chapterNumber)
    .map(item => hookContentKey(item.content)) : []);
  const plannedResolutions = uniqueHookText([
    ...toArray(planChapter.resolveHooks),
    ...toArray(endingChapter?.resolveHooks),
  ]).filter(item => !futurePayoffKeys.has(hookContentKey(item)));
  const setups = novel.foreshadowingLedger.filter(item => item.status === 'planned' && Number(item.setChapter) === chapterNumber);
  const mustAdvance = novel.plotThreads.filter((item) => ['active', 'planned'].includes(item.status) && item.nextMilestone).slice(0, 3);
  const mustNot = ['不要复述上一章已经完成的核心事件'];
  if (nearEnding) mustNot.push('避免新增需要后文解释的悬念，优先兑现已经铺设的线索');
  else mustNot.push('不要在一章内同时解决所有主线和伏笔');
  novel.recentEventSignatures.slice(-5).forEach((event) => mustNot.push('不要重复事件：' + String(event).slice(0, 80)));
  if (emotion.isBreath) mustNot.push('不要用突兀搞笑抵消题材基调，也不要写成没有信息增量的纯日常');
  // 章末防同构（源头修复）：把近几章的实际收尾作为负面清单注入，
  // 否则模型在恒定的收尾指令下会收敛到同一种收尾模板。
  const recentEndings = collectRecentEndings(novel, 3);
  if (recentEndings.length) mustNot.push('已有收尾只供核对，本章不得复用该句式或同构套路');
  if (endingChapter?.prepareForEnding?.length) {
    mustNot.push(`本章必须为后续收束提前布置：${endingChapter.prepareForEnding.join('、')}`);
  } else if (nearEnding && endingChapter?.setupForNext?.length) {
    mustNot.push(`本章必须为后续收束提前布置：${endingChapter.setupForNext.join('、')}`);
  }
  const endingStyle = closing
    ? { label: '终局收束', hint: '兑现旧伏笔，写明人物选择造成的结果与新的稳定局面，避免留下需要后续章节回答的新悬念' }
    : strictBookEnding && nearEnding
      ? { label: '兑现阶段后果', hint: '给出本章已揭晓的答案和人物选择造成的具体后果，只承接尚未收束的既有冲突' }
      : pickEndingStyle(chapterNumber, emotion.tension, emotion.isBreath);
  const plannedOutcome = String(planChapter.coreEvent || '');
  const activePhase = blueprintRequirements.phase;
  const phaseEnd = Number(activePhase?.endChapter || totalChapters);
  const explicitExit = String(activePhase?.exitCondition || '').trim();
  const phasePlan = (/^(?:暂无|无|待补充|待定|未填写|None)?[。.\s]*$/i.test(explicitExit)
    ? String(activePhase?.planText || '').trim() : explicitExit).slice(0, 2400);
  const hasConcretePlan = phasePlan && planChapter.raw !== '本地兜底计划';
  const chapterGoal = (planChapter.raw === MODEL_ROLLING_PLAN ? plannedOutcome
    : blueprintRequirements.chapterPlanText || (hasConcretePlan ? plannedOutcome : '')).slice(0, 900);
  const phaseGoal = chapterNumber === phaseEnd ? phasePlan : '';
  const progressCheckpoint = strictBookEnding && !closing && (chapterGoal || phaseGoal) ? {
    title: activePhase?.title || '',
    startChapter: Number(activePhase?.startChapter || chapterNumber),
    endChapter: phaseEnd,
    chapterGoal,
    phaseGoal,
  } : null;
  // Once the last chapter has a detailed plan, earlier beats from the
  // containing phase are context. They must not become final-chapter tasks.
  const hasDetailedEnding = closing && planChapter.raw === MODEL_ROLLING_PLAN && Boolean(plannedOutcome);
  const finalState = hasDetailedEnding ? plannedOutcome
    : endingChapter?.finalState || endingChapter?.result || blueprintRequirements.exitCondition || blueprintRequirements.planText.slice(-1200);
  const wordTarget = Number(options.wordTarget) || getAdaptiveChapterWordTarget({
    planData: plan,
    chapterNumber,
    totalChapters,
    currentWords: options.currentWords,
    targetWords: options.targetWords || novel.targetWordCount,
  });
  return {
    chapterNumber,
    totalChapters,
    wordTarget,
    title: resolveChapterTitle({ novel, planChapter, chapterNumber }),
    coreEvent: planChapter.coreEvent || '承接上一章造成的新问题，做出一个不可逆的选择并留下下一步行动',
    phase: planChapter.phase || '',
    characters: planChapter.characters || [],
    characterContinuity: buildCharacterContinuity(novel, characterNames),
    subplotFocus: planChapter.subplotFocus || '',
    relationshipBeat: planChapter.relationshipBeat || '',
    breathingPurpose: planChapter.breathingPurpose || '',
    // Keep the active blueprint's execution details as first-class contract
    // fields. This prevents stage conditions and rolling-card outcomes from
    // being lost when a chapter plan is synthesized locally.
    blueprintStageTitle: blueprintRequirements.stageTitle,
    blueprintPlanText: blueprintRequirements.planText,
    blueprintStageGoal: blueprintRequirements.stageGoal,
    blueprintStageObstacle: blueprintRequirements.stageObstacle,
    blueprintStageReversal: blueprintRequirements.stageReversal,
    blueprintEntryCondition: blueprintRequirements.entryCondition,
    blueprintExitCondition: hasDetailedEnding ? '' : blueprintRequirements.exitCondition,
    blueprintThreads: blueprintRequirements.threads,
    blueprintPurpose: blueprintRequirements.purpose,
    blueprintRelationshipChange: blueprintRequirements.relationshipChange,
    blueprintForeshadowing: blueprintRequirements.foreshadowing,
    blueprintUnresolvedQuestions: closing ? [] : blueprintRequirements.unresolvedQuestions,
    blueprintExitHook: closing ? finalState : blueprintRequirements.exitHook,
    endingPlanChapter: endingChapter || null,
    rollingObjective: blueprintRequirements.rollingObjective,
    lockedFacts: blueprintRequirements.lockedFacts,
    styleCommitments: skuCommitments.all,
    tagCommitments: uniqueText([
      ...plannedTags,
      ...(plannedTags.length ? [] : skuCommitments.persistent),
      ...(plannedTags.length || !rotatingSkuTag ? [] : [rotatingSkuTag]),
    ], 20),
    characterBeats,
    characterBeat: [...new Set([plannedBeatText, ...blueprintRequirements.characterBeats.map(renderCharacterBeat)].filter(Boolean))].join('；'),
    requiredScenes: uniqueText([...toArray(planChapter.requiredScenes), ...blueprintRequirements.requiredScenes], 16),
    forbiddenDrift: uniqueDriftRules([
      ...toArray(planChapter.forbiddenDrift),
      ...blueprintRequirements.forbiddenDrift,
      ...blueprintRequirements.rollingForbiddenDrift,
      skuCommitments.all.length ? `禁止把所选标签“${skuCommitments.all.join('、')}”稀释成通用网文套路` : '',
    ], 16),
    setHooks: closing ? [] : uniqueHookText([...setups.map(item => item.content), ...toArray(planChapter.setHooks)]),
    resolveHooks: uniqueHookText([...mandatoryResolutionHooks.map(item => item.content), ...plannedResolutions,
      ...suggestedResolutionHooks.map(item => item.content), ...scheduledHooks.map(item => item.content)]),
    mandatoryResolutionHooks,
    suggestedResolutionHooks,
    progressCheckpoint,
    closing,
    closingWindow: nearEnding,
    requireEndingVerification: closing && strictBookEnding,
    endingRequirements: closing ? {
      mainConflict: String(novel.storyBlueprint?.mainArc || novel.storyBible.theme || ''),
      plannedOutcome: hasDetailedEnding ? undefined : (endingChapter?.objective || plannedOutcome),
      finalState,
    } : null,
    verifyHookResolution: options.closingBook === true,
    pendingHooks,
    mustAdvance,
    previousEnd: previous ? String(previous.content || '').trim().slice(-220) : '故事开场，建立人物的当下处境。',
    mustNot,
    endingStyle,
    recentEndings,
    emotion,
    tagAudit: { required: uniqueText([...skuCommitments.all, ...plannedTags], 24) },
    progress: String(options.currentWords || 0) + '/' + String(options.targetWords || novel.targetWordCount || 50000),
  };
}

function renderChapterContract(contract) {
  if (!contract) return '';
  const list = (items) => items && items.length ? items.join('；') : '无';
  const pending = (contract.pendingHooks || []).map((item) => (item.id || '伏笔') + '：' + item.content).join('；') || '无';
  const advance = (contract.mustAdvance || []).map((item) => (item.title || item.id) + ' → ' + item.nextMilestone).join('；') || '至少推进一条主线或关系线';
  const suggestions = toArray(contract.suggestedResolutionHooks).map(item => item.content);
  const optionalKeys = new Set(suggestions.map(hookContentKey));
  return [
    '【本章契约｜第' + contract.chapterNumber + '章】',
    '章节短标题：' + (contract.title || '故事未尽') + '（仅用于目录，不要输出到正文）',
    '唯一核心事件：' + contract.coreEvent,
    '章节功能：' + contract.emotion.chapterRole + (contract.phase ? '（' + contract.phase + '）' : ''),
    '情绪目标：压力 ' + contract.emotion.tension + '/10；' + contract.emotion.tone,
    '上一章已发生的末尾（仅供确定时点）：' + contract.previousEnd,
    '开头从上一章最后一个动作或信息的直接后果写起，首段就发生新的动作、反应或选择。跳过已写过的场景、对话和前情回顾。',
    '必须推进的剧情线：' + advance,
    '本章角色：' + list(contract.characters),
    contract.characterContinuity?.length
      ? '人物档案（只在本人出场时参考。沿用各自的说话习惯，并随听者和处境变化；引句只供辨认语气。人物只知道自己已知的事实）：\n' + contract.characterContinuity.join('\n')
      : '人物圣经与知识边界：暂无结构化档案；先保持角色目标、认知范围和说话方式彼此不同',
    '本章支线焦点：' + (contract.subplotFocus || '无；若有已建立关系线，选择一条自然带入'),
    '本章关系变化：' + (contract.relationshipBeat || '由场景中的选择和反应自然体现'),
    '本章缓冲功能：' + (contract.breathingPurpose || '无；不要为了凑字数插入无关日常'),
    contract.blueprintStageTitle ? '当前蓝图阶段：' + contract.blueprintStageTitle : '',
    contract.blueprintPlanText ? '已确认的篇章方向（按本章执行范围取材）：\n' + contract.blueprintPlanText : '',
    contract.blueprintStageGoal ? '阶段目标：' + contract.blueprintStageGoal : '',
    contract.blueprintStageObstacle ? '阶段阻力：' + contract.blueprintStageObstacle : '',
    contract.blueprintStageReversal ? '阶段反转：' + contract.blueprintStageReversal : '',
    contract.blueprintEntryCondition ? '阶段进入条件：' + contract.blueprintEntryCondition : '',
    contract.blueprintExitCondition ? '阶段离开条件：' + contract.blueprintExitCondition : '',
    contract.progressCheckpoint?.chapterGoal ? '本章提交前将核实实际发生的剧情变化：' + contract.progressCheckpoint.chapterGoal : '',
    contract.progressCheckpoint?.phaseGoal ? '本篇章到本章结束。补齐尚未落地的篇章结果；前文已经发生的行动只承接其后果。' : '',
    contract.blueprintThreads?.length ? '阶段关联线：' + list(contract.blueprintThreads) : '',
    contract.rollingObjective ? '滚动窗口目标：' + contract.rollingObjective : '',
    contract.blueprintPurpose ? '本章执行卡目的：' + contract.blueprintPurpose : '',
    contract.blueprintRelationshipChange ? '执行卡关系变化：' + contract.blueprintRelationshipChange : '',
    contract.blueprintForeshadowing?.length ? '蓝图伏笔动作：' + list(contract.blueprintForeshadowing) : '',
    contract.endingPlanChapter ? '终局收束计划：' + [
      contract.endingPlanChapter.objective ? `本章目标=${contract.endingPlanChapter.objective}` : '',
      contract.endingPlanChapter.prepareForEnding?.length ? `提前布置=${contract.endingPlanChapter.prepareForEnding.join('、')}` : '',
      contract.endingPlanChapter.resolveHooks?.length ? `本章回收=${contract.endingPlanChapter.resolveHooks.join('、')}` : '',
      contract.endingPlanChapter.requiredScenes?.length ? `必备场景=${contract.endingPlanChapter.requiredScenes.join('、')}` : '',
      contract.endingPlanChapter.setupForNext?.length ? `提前布置=${contract.endingPlanChapter.setupForNext.join('、')}` : '',
      contract.endingPlanChapter.relationshipChange ? `关系落点=${contract.endingPlanChapter.relationshipChange}` : '',
      contract.endingPlanChapter.finalState ? `最终状态=${contract.endingPlanChapter.finalState}` : '',
    ].filter(Boolean).join('；') : '',
    contract.blueprintUnresolvedQuestions?.length ? '阶段结束仍保留的问题：' + list(contract.blueprintUnresolvedQuestions) : '',
    contract.blueprintExitHook ? (contract.closing ? '蓝图规定的最终局面：' : '执行卡章末钩子：') + contract.blueprintExitHook : '',
    contract.lockedFacts?.length ? '不可改写事实：' + list(contract.lockedFacts) : '',
    '全书风格/题材标签（每章持续生效）：' + list(contract.styleCommitments),
    '本章必须兑现的标签：' + list(contract.tagCommitments),
    '本章人物推进与声线：' + (contract.characterBeat || '依据人物声音表保持差异，不得全员冷静、完整、讲逻辑'),
    '本章必备场景：' + list(contract.requiredScenes),
    '本章埋设伏笔：' + list(contract.setHooks),
    '本章应回收伏笔：' + list(toArray(contract.resolveHooks).filter(item => !optionalKeys.has(hookContentKey(item)))),
    contract.mandatoryResolutionHooks?.length ? '提交前必须逐条核实正文回收：' + list(contract.mandatoryResolutionHooks.map(item => item.payoffPlan ? `${item.content}（${item.payoffPlan}）` : item.content)) : '',
    suggestions.length ? '本章若有自然衔接的场景，可顺势回收：' + list(suggestions) : '',
    contract.endingRequirements?.mainConflict ? '全书主线：' + contract.endingRequirements.mainConflict : '',
    contract.endingRequirements?.finalState ? '终局须落到的局面：' + contract.endingRequirements.finalState : '',
    '已存在的待回收伏笔：' + pending,
    '明确禁止：' + [...contract.mustNot, ...(contract.forbiddenDrift || [])].join('；'),
    '本章目标字数：约' + contract.wordTarget + '字；全书进度：' + contract.progress,
    contract.emotion.isBreath
      ? '喘息章规则：让读者缓一口气，但必须通过对话、物件、关系变化或新信息推进故事。'
      : '节奏规则：保留情绪落差，收尾执行下方收尾要求，不用抽象总结。',
    renderEndingRequirement(contract),
  ].join('\n');
}

function renderEndingRequirement(contract) {
  const style = contract.endingStyle || { label: '信息揭示', hint: '抛出一个改变局面认知的具体事实' };
  const history = (contract.recentEndings || [])
    .map((item) => `第${item.chapterNumber}章「…${item.ending}」`)
    .join('；');
  return '收尾要求：本章以【' + style.label + '】收尾——' + style.hint
    + '。开头可衔接上一章末尾，但收尾不得与之一致。'
    + (history ? '已用过的收尾（禁止同构）：' + history : '');
}

function extractEventSignature(content) {
  const sentences = String(content || '').split(/[。！？!?\n]/).map((item) => item.trim()).filter((item) => item.length >= 12);
  const candidates = sentences.filter((item) => /决定|答应|拒绝|发现|进入|离开|追|救|杀|签|拿到|失去|冲突|秘密|选择|面对|返回|逃/.test(item));
  return (candidates[0] || sentences[0] || '').replace(/\s/g, '').slice(0, 120);
}

function similarityByChunks(leftText, rightText) {
  const makeSet = (value) => new Set(String(value || '').replace(/\s/g, '').match(/[\u4e00-\u9fffA-Za-z0-9]{4}/g) || []);
  const left = makeSet(leftText);
  const right = makeSet(rightText);
  if (!left.size || !right.size) return 0;
  let common = 0;
  for (const chunk of left) if (right.has(chunk)) common++;
  return common / Math.max(left.size, right.size);
}

/**
 * 伏笔内容在正文中的"措辞无关覆盖率"：把伏笔内容切成 2-gram，
 * 统计有多少比例出现在正文里。模型回收伏笔时几乎必然改写措辞
 * （"铜钥匙的下落" → "那把黄铜钥匙终于有了着落"），字面 includes
 * 抓不到；2-gram 覆盖率对语序重排稳健。0.7 以上视为高置信命中。
 */
function hookMatchScore(hookContent, text) {
  const source = String(hookContent || '').replace(/\s/g, '');
  const grams = new Set();
  for (let i = 0; i < source.length - 1; i++) grams.add(source.slice(i, i + 2));
  if (!grams.size) return 0;
  let hit = 0;
  const target = String(text || '').replace(/\s/g, '');
  for (const gram of grams) if (target.includes(gram)) hit++;
  return hit / grams.size;
}

function checkChapterContinuity(content, previousChapter, contract) {
  const issues = [];
  const text = String(content || '').trim();
  if (text.length < Math.max(500, ((contract && contract.wordTarget) || 1600) * 0.35)) issues.push('章节明显短于目标，可能未完成契约');
  if (previousChapter && similarityByChunks(text, previousChapter.content) > 0.42) issues.push('与上一章存在较高事件或措辞重复风险');
  if (contract && contract.coreEvent) {
    const terms = contract.coreEvent.split(/[，。；、：:（）()\s]/).filter((item) => item.length >= 2).slice(0, 4);
    if (terms.length >= 2 && terms.every((term) => !text.includes(term))) issues.push('正文未明显执行本章核心事件');
  }
  if ((text.match(/仿佛|好像|不禁|微微|一丝|眼中闪过|嘴角勾起|心中一动/g) || []).length >= 6) issues.push('高频模板化修辞偏多');
  return { score: Math.max(0, 100 - issues.length * 20), issues, eventSignature: extractEventSignature(text) };
}

function updateCreativeState(novel, chapterNumber, content, contract, continuity) {
  initializeCreativeState(novel);
  continuity = continuity || {};
  const signature = continuity.eventSignature || extractEventSignature(content);
  novel.recentEventSignatures = novel.recentEventSignatures.filter((item) => item !== signature).concat(signature).filter(Boolean).slice(-8);
  const emotion = (contract && contract.emotion) || buildEmotionPlan(novel, chapterNumber, (contract && contract.totalChapters) || chapterNumber, {});
  const record = novel.emotionCurve.find((item) => item.chapterNumber === chapterNumber);
  if (record) Object.assign(record, { tension: emotion.tension, tone: emotion.tone, chapterRole: emotion.chapterRole });
  else novel.emotionCurve.push({ chapterNumber, tension: emotion.tension, tone: emotion.tone, chapterRole: emotion.chapterRole });
  const addHook = (hook) => {
    const value = String(hook || '').trim();
    if (!value) return;
    const existing = novel.foreshadowingLedger.find(item => hookContentKey(item.content) === hookContentKey(value));
    if (existing) {
      if (existing.setupStatus === 'unconfirmed') return;
      // A hook planned from the outline becomes pending only when its setup chapter is written.
      if (existing.status === 'planned' && Number(existing.setChapter) === Number(chapterNumber)) {
        existing.status = 'pending';
        existing.stage = 'seeded';
        existing.setupEvidence = extractEventSignature(content).slice(0, 160);
      }
    } else {
      const id = unusedHookId(novel.foreshadowingLedger, 'FH', chapterNumber, value);
      novel.foreshadowingLedger.push({ id, content: value, setChapter: chapterNumber, targetChapter: 0, status: 'pending', stage: 'seeded', setupEvidence: extractEventSignature(content).slice(0, 160), progressEvidence: [] });
    }
  };
  ((contract && contract.setHooks) || []).forEach(addHook);
  for (const beat of (contract?.characterBeats || parsePlanCharacterBeats(contract?.characterBeat))) {
    upsertCharacterProfile(novel, beat, chapterNumber);
  }
  const compact = String(content || '').replace(/\s/g, '');
  const resolvedByContract = ((contract && contract.resolveHooks) || []).map((item) => String(item || '').replace(/\s/g, '')).filter(Boolean);
  novel.foreshadowingLedger.forEach((hook) => {
    if (hook.setupStatus === 'unconfirmed') return;
    if (!['pending', 'planned', 'seeded', 'reinforced', 'due'].includes(hook.status)) return;
    const targetChapter = Number(hook.targetChapter || 0);
    if (targetChapter > 0 && Number(chapterNumber) < targetChapter) return;
    const key = String(hook.content || '').replace(/\s/g, '').slice(0, 12);
    const scheduled = resolvedByContract.some((item) => item.includes(key) || key.includes(item.slice(0, 12)));
    // 命中：字面包含（快速路径），或 2-gram 覆盖率达标（措辞被改写也能识别）；
    // 计划回收的条目降低门槛（6 字覆盖率），因为契约已声明本章应收。
    const coverage = hookMatchScore(hook.content, compact);
    const literalHit = key.length >= 6 && compact.includes(key);
    const scheduledHit = scheduled && coverage >= 0.6;
    const looseHit = coverage >= 0.7;
    if (!contract?.verifyHookResolution && chapterNumber > Number(hook.setChapter || 0) && (literalHit || scheduledHit || looseHit)) {
      hook.status = 'resolved';
      hook.stage = 'paid_off';
      hook.resolvedChapter = chapterNumber;
      hook.resolution = extractEventSignature(content).slice(0, 120);
      hook.resolutionEvidence = hook.resolution;
      hook.resolutionVerificationKey = undefined;
    } else if (chapterNumber > Number(hook.setChapter || 0) && coverage >= 0.18) {
      hook.stage = 'reinforced';
      hook.status = hook.status === 'planned' ? 'pending' : hook.status;
      hook.progressEvidence = Array.from(new Set([...(hook.progressEvidence || []), extractEventSignature(content).slice(0, 120)])).slice(-6);
    } else if (targetChapter > 0 && chapterNumber >= targetChapter) {
      hook.stage = 'due';
      hook.status = hook.status === 'planned' ? 'pending' : hook.status;
    }
  });
  novel._lastTagAudit = auditTagCommitments(novel, chapterNumber, contract, content);
  return novel;
}

function matchHookResolutionEvidence(sourceContent, evidence) {
  if (typeof evidence !== 'string') return '';
  const quote = evidence.replace(/\s+/g, ' ').trim();
  const comparable = String(sourceContent || '').replace(/\s/g, '');
  if (quote.length > 300 || quote.replace(/[\s。！？!?]/g, '').length < 10) return '';
  if (comparable.includes(quote.replace(/\s/g, ''))) return quote;

  // Revalidate the stored excerpt separator as well as the original sentence
  // punctuation. Each fragment must occur verbatim and in manuscript order.
  const excerpts = quote.split(/[。！？!?]+| … /)
    .map(part => part.trim().replace(/^[“”"「」]+|[“”"「」]+$/g, '').trim()).filter(Boolean);
  if (excerpts.length < 2 || excerpts.length > 4) return '';
  let offset = 0;
  for (const excerpt of excerpts) {
    const fragment = excerpt.replace(/\s/g, '');
    const position = comparable.indexOf(fragment, offset);
    if (position === -1) return '';
    offset = position + fragment.length;
  }
  return excerpts.join(' … ');
}

function matchStoryEndingEvidence(content, audit) {
  const { conclusionEvidence, settledStateEvidence } = audit || {};
  if (!matchHookResolutionEvidence(content, conclusionEvidence) || !matchHookResolutionEvidence(content, settledStateEvidence)) return null;
  return { conclusionEvidence: conclusionEvidence.trim(), settledStateEvidence: settledStateEvidence.trim() };
}

function hookResolutionVerificationKey(hook, chapterNumber, evidence, source) {
  const chapter = Number(chapterNumber);
  const quote = matchHookResolutionEvidence(source, evidence);
  if (!hook?.id || !Number.isSafeInteger(chapter) || chapter < 1 || !quote) return '';
  return hash(JSON.stringify([hook.id, hookContentKey(hook.content), Number(hook.setChapter || 0),
    Number(hook.targetChapter || 0), String(hook.payoffPlan || ''), chapter, quote, hash(source)]));
}

/**
 * 把模型章末自评（结构化 JSON）回填到账本与角色状态。
 * 自评失败时调用方直接跳过，本章保留启发式判定结果——这里只做"修正与补漏"：
 * - hooksResolved：模型识别出的回收。启发式漏掉的（措辞改写、隐式回收）在这里补标；
 *   启发式已标 resolved 的不动（双通道不冲突）。
 * - hooksSet：模型发现本章实际埋了但契约没计划的伏笔 → 补录 pending。
 * - characterUpdates：按名字 upsert 角色状态（位置/情绪/目标），供下一章契约与记忆检查点使用。
 */
function applyHookAudit(novel, chapterNumber, audit, sourceContent = '', { verified = false } = {}) {
  if (!novel || !audit || typeof audit !== 'object') return { resolved: 0, added: 0, characters: 0 };
  initializeCreativeState(novel);
  let resolvedCount = 0;
  let addedCount = 0;
  let characterCount = 0;

  const findHook = (raw) => {
    const id = String(raw && raw.id || '').trim();
    if (id) return novel.foreshadowingLedger.find(item => item.id === id);
    const text = hookContentKey(raw && (raw.content || raw.text || raw));
    if (!text) return undefined;
    const exact = novel.foreshadowingLedger.filter(item => hookContentKey(item.content) === text);
    if (exact.length) return exact.length === 1 ? exact[0] : undefined;
    const similar = novel.foreshadowingLedger.filter((item) => {
      const content = hookContentKey(item.content);
      if (!content) return false;
      return text.includes(content.slice(0, 8)) || content.includes(text.slice(0, 8));
    });
    return similar.length === 1 ? similar[0] : undefined;
  };

  for (const raw of (Array.isArray(audit.hooksResolved) ? audit.hooksResolved : [])) {
    const hook = findHook(raw);
    const openStage = hook && ['planned', 'seeded', 'reinforced', 'due'].includes(hook.stage);
    if (!hook || hook.setupStatus === 'unconfirmed' || ['resolved', 'paid_off', 'abandoned'].includes(hook.status)
      || (!['pending', 'planned', 'seeded', 'reinforced', 'due'].includes(hook.status) && !openStage)) continue;
    if (hook.payoffPlan && getFixedChapterCount(novel) && Number(hook.targetChapter) > Number(chapterNumber)) continue;
    const evidence = sourceContent ? matchHookResolutionEvidence(sourceContent, raw?.evidence) : '';
    if (sourceContent && !evidence) continue;
    hook.status = 'resolved';
    hook.stage = 'paid_off';
    hook.resolvedChapter = Number(chapterNumber) || hook.resolvedChapter;
    hook.resolution = (evidence || compactAuditText(raw?.evidence || raw?.reason || hook.content)).slice(0, 120);
    hook.resolutionEvidence = evidence || hook.resolution;
    hook.resolutionVerificationKey = verified
      ? hookResolutionVerificationKey(hook, chapterNumber, evidence, sourceContent) || undefined : undefined;
    resolvedCount++;
  }

  for (const raw of (Array.isArray(audit.hooksSet) ? audit.hooksSet : [])) {
    const value = compactAuditText(typeof raw === 'string' ? raw : (raw && (raw.content || raw.text) || ''));
    if (!value) continue;
    const setupEvidence = sourceContent && getFixedChapterCount(novel) ? matchHookResolutionEvidence(sourceContent, raw?.evidence) : value;
    if (!setupEvidence) continue;
    const proposal = novel.foreshadowingLedger.find(item => item.setupStatus === 'unconfirmed'
      && Number(item.setChapter) <= Number(chapterNumber)
      && (raw?.id ? item.id === raw.id : hookContentKey(item.content) === hookContentKey(value)));
    if (proposal) {
      if (!sourceContent || ['resolved', 'paid_off', 'abandoned'].includes(proposal.status) || proposal.stage === 'paid_off') continue;
      proposal.setupStatus = 'confirmed';
      proposal.setupEvidence = setupEvidence;
      proposal.setChapter = Number(chapterNumber);
      proposal.status = 'pending';
      proposal.stage = 'seeded';
      addedCount++;
      continue;
    }
    const existing = novel.foreshadowingLedger.find((item) => {
      if (item.setupStatus === 'unconfirmed') return false;
      const content = hookContentKey(item.content);
      const key = hookContentKey(value);
      return content && key && (key.includes(content.slice(0, 8)) || content.includes(key.slice(0, 8)));
    });
    if (existing) continue;
    const id = unusedHookId(novel.foreshadowingLedger, 'FH', chapterNumber, value);
    novel.foreshadowingLedger.push({ id, content: value, setChapter: Number(chapterNumber) || 0, targetChapter: 0, status: 'pending', stage: 'seeded', setupEvidence, progressEvidence: [] });
    addedCount++;
  }

  if (Array.isArray(novel.characterStates)) {
    for (const raw of (Array.isArray(audit.characterUpdates) ? audit.characterUpdates : [])) {
      const name = compactAuditText(raw && raw.name, 20);
      if (!name) continue;
      let state = novel.characterStates.find((item) => item.name === name);
      if (!state) { state = { name, location: '', emotionalState: '', goal: '', relationships: [], knownFacts: [], unknownFacts: [], knowledgeBoundary: '', voiceRules: [], background: '', stressResponse: '', lastChapter: 0 }; novel.characterStates.push(state); }
      if (raw.location) state.location = compactAuditText(raw.location, 50);
      if (raw.emotionalState) state.emotionalState = compactAuditText(raw.emotionalState, 70);
      if (raw.goal) state.goal = compactAuditText(raw.goal, 90);
      if (raw.knownFacts) state.knownFacts = Array.from(new Set([...(state.knownFacts || []), ...textList(raw.knownFacts, 8)])).slice(0, 24);
      if (raw.unknownFacts || raw.doesNotKnow) state.unknownFacts = Array.from(new Set([...(state.unknownFacts || []), ...textList(raw.unknownFacts || raw.doesNotKnow, 8)])).slice(0, 16);
      if (raw.knowledgeBoundary) state.knowledgeBoundary = compactAuditText(raw.knowledgeBoundary, 180);
      if (raw.voiceRules || raw.voice) state.voiceRules = Array.from(new Set([...(state.voiceRules || []), ...textList(raw.voiceRules || raw.voice, 8)])).slice(0, 16);
      if (raw.background || raw.history) state.background = compactAuditText(raw.background || raw.history, 220);
      if (raw.stressResponse || raw.stress) state.stressResponse = compactAuditText(raw.stressResponse || raw.stress, 180);
      state.lastChapter = Number(chapterNumber) || state.lastChapter;
      upsertCharacterProfile(novel, {
        name,
        currentGoal: state.goal,
        knownFacts: state.knownFacts,
        unknownFacts: state.unknownFacts,
        knowledgeBoundary: state.knowledgeBoundary,
        voiceRules: state.voiceRules,
        background: state.background,
        stressResponse: state.stressResponse,
        lastChapter: state.lastChapter,
      }, chapterNumber);
      characterCount++;
    }
  }

  if (resolvedCount || addedCount || characterCount) {
    if (typeof novel.markModified === 'function') {
      novel.markModified('foreshadowingLedger');
      if (characterCount) {
        novel.markModified('characterStates');
        novel.markModified('characterBible');
      }
    }
  }
  if (Array.isArray(audit.tagEvidence)) {
    const tags = audit.tagEvidence.filter(Boolean).map((item) => item.tag || item.commitment).filter(Boolean);
    if (tags.length) auditTagCommitments(novel, chapterNumber, { tagCommitments: tags }, sourceContent, audit.tagEvidence);
  }
  return { resolved: resolvedCount, added: addedCount, characters: characterCount };
}

function compactAuditText(value, maxLength = 200) {
  return String(value == null ? '' : value).replace(/\s+/g, ' ').trim().slice(0, maxLength);
}

function hookContentKey(text) {
  return String(text || '').replace(/[\s“”"‘’'「」『』＂＇]/g, '');
}

function unusedHookId(ledger, prefix, chapterNumber, name) {
  const base = `${prefix}_${chapterNumber}_${name.slice(0, 18).replace(/[^a-zA-Z0-9\u4e00-\u9fff]/g, '')}`;
  let id = base;
  for (let suffix = 2; ledger.some(item => item.id === id); suffix++) id = `${base}_${suffix}`;
  return id;
}

function isPaidHook(hook) {
  return ['resolved', 'paid_off'].includes(hook.status) || hook.stage === 'paid_off';
}

function reconcilePlannedHook(novel, hook, matching, written, fixedCount) {
  const sameSetup = matching.filter(item => Number(item.setChapter) === hook.setChapter);
  const canonical = sameSetup.find(item => item.payoffPlan && Number(item.targetChapter) === hook.targetChapter);
  const existing = canonical || sameSetup.find(item => item.payoffPlan)
    || sameSetup.find(item => item.content === hook.content) || sameSetup[0] || matching.at(-1);
  if (!existing) return existing;

  const aliases = sameSetup.filter(item => item !== existing);
  for (const alias of aliases) {
    if (alias.setupEvidence && (!existing.setupEvidence
      || (existing.setupStatus === 'unconfirmed' && alias.setupStatus === 'confirmed'))) {
      existing.setupEvidence = alias.setupEvidence;
      existing.setupStatus = alias.setupStatus;
    }
    existing.progressEvidence = [...new Set([...toArray(alias.progressEvidence), ...toArray(existing.progressEvidence)])].slice(-6);
    if (hook.payoffPlan && alias.payoffPlan && Number(alias.targetChapter) === hook.targetChapter
      && !isPaidHook(existing) && isPaidHook(alias) && Number(alias.resolvedChapter) >= hook.targetChapter
      && matchHookResolutionEvidence(written.get(Number(alias.resolvedChapter))?.content, alias.resolutionEvidence)) {
      for (const field of ['status', 'stage', 'resolvedChapter', 'resolution', 'resolutionEvidence']) existing[field] = alias[field];
      existing.resolutionVerificationKey = undefined;
    }
    const index = novel.foreshadowingLedger.indexOf(alias);
    if (index >= 0) novel.foreshadowingLedger.splice(index, 1);
  }

  if (aliases.length && existing.status === 'planned' && written.has(Number(existing.setChapter)) && existing.setupEvidence) {
    existing.status = 'pending';
    existing.stage = existing.progressEvidence.length ? 'reinforced' : 'seeded';
  }

  if (fixedCount && hook.payoffPlan && hook.targetChapter > 0 && isPaidHook(existing)
    && (!existing.payoffPlan || Number(existing.targetChapter) !== hook.targetChapter
      || Number(existing.resolvedChapter) < hook.targetChapter)) {
    // A generic legacy label could be credited for a mention before the
    // approved payoff existed. Preserve its setup, then require the real payoff.
    const planted = Boolean(existing.setupEvidence || written.has(Number(existing.setChapter)));
    Object.assign(existing, { status: planted ? 'pending' : 'planned', stage: planted ? 'seeded' : 'planned',
      resolvedChapter: 0, resolution: '', resolutionEvidence: '', resolutionVerificationKey: undefined });
  }
  if (hook.payoffPlan) existing.content = hook.content;
  return existing;
}

function seedPlannedHooks(novel, planData) {
  initializeCreativeState(novel);
  const chapters = planData && Array.isArray(planData.chapters) ? planData.chapters : [];
  const fixedCount = getFixedChapterCount(novel);
  const written = new Map(toArray(novel.chapters).map(chapter => [Number(chapter.chapterNumber), chapter]));
  const setupSignatures = new Map();
  const setupSignature = chapterNumber => {
    if (!setupSignatures.has(chapterNumber)) {
      setupSignatures.set(chapterNumber, extractEventSignature(written.get(chapterNumber)?.content || '').slice(0, 160));
    }
    return setupSignatures.get(chapterNumber);
  };
  const resolutionsByHook = new Map();
  for (const chapter of chapters) {
    const chapterNumber = Number(chapter.chapterNumber);
    for (const resolution of toArray(chapter.resolveHooks)) {
      const key = hookContentKey(resolution);
      if (!resolutionsByHook.has(key)) resolutionsByHook.set(key, []);
      resolutionsByHook.get(key).push(chapterNumber);
    }
  }
  const planned = new Map();
  for (const plan of chapters) {
    const setChapter = Number(plan.chapterNumber);
    if (!Number.isSafeInteger(setChapter) || setChapter < 1) continue;
    const modelProposals = Array.isArray(plan.modelHookProposals)
      ? new Set(plan.modelHookProposals.map(hookContentKey)) : null;
    for (const hook of toArray(plan.setHooks)) {
      const content = String(hook || '').trim();
      const key = hookContentKey(content);
      if (!key) continue;
      const targetChapter = (resolutionsByHook.get(key) || []).reduce((first, number) => (
        number > setChapter && (!first || number < first) ? number : first
      ), 0);
      const rollingCandidate = Boolean(fixedCount && plan.raw === MODEL_ROLLING_PLAN && !targetChapter
        && (!modelProposals || modelProposals.has(key)));
      const prior = planned.get(key);
      if (prior && (!prior.rollingCandidate || rollingCandidate)) continue;
      planned.set(key, { content, setChapter, targetChapter, rollingCandidate });
    }
  }
  const phases = toArray(novel.storyBlueprint?.phases);
  const blueprintHooks = new Map();
  for (const stage of phases.flatMap(phase => [phase, ...toArray(phase.subphases)])) {
    for (const raw of toArray(stage.foreshadowing)) {
      const { name: content, setupChapter: setChapter, payoffChapter, plan: payoffPlan } = normalizeForeshadowing(raw);
      if (!content || !Number.isSafeInteger(setChapter) || setChapter < 1) continue;
      const key = hookContentKey(content);
      const targetChapter = Number.isSafeInteger(payoffChapter) && payoffChapter >= setChapter ? payoffChapter : 0;
      const explicit = blueprintHooks.get(key);
      if (!explicit || (payoffPlan && !explicit.payoffPlan)
        || (Boolean(payoffPlan) === Boolean(explicit.payoffPlan) && targetChapter > explicit.targetChapter)) {
        blueprintHooks.set(key, { content, setChapter, targetChapter, payoffPlan });
      }
    }
  }
  if (fixedCount) for (const hook of readOutlineForeshadowing(novel.outline, fixedCount)) {
    const { name: content, setupChapter: setChapter, payoffChapter: targetChapter, plan: payoffPlan } = normalizeForeshadowing(hook);
    blueprintHooks.set(hookContentKey(content), { content, setChapter, targetChapter, payoffPlan });
  }
  for (const [key, hook] of blueprintHooks) {
    const chapterPlanHook = planned.get(key);
    planned.set(key, { ...hook, targetChapter: hook.targetChapter || chapterPlanHook?.targetChapter || 0 });
  }
  const ledgerByHook = new Map();
  for (const item of novel.foreshadowingLedger) {
    const key = hookContentKey(item.content);
    if (!ledgerByHook.has(key)) ledgerByHook.set(key, []);
    ledgerByHook.get(key).push(item);
  }
  for (const [key, { rollingCandidate, ...hook }] of planned) {
    const existing = reconcilePlannedHook(novel, hook, ledgerByHook.get(key) || [], written, fixedCount);
    if (!existing) {
      const id = unusedHookId(novel.foreshadowingLedger, 'PLAN', hook.setChapter, hook.content);
      novel.foreshadowingLedger.push({ id, ...hook, ...(rollingCandidate ? { setupStatus: 'unconfirmed' } : {}), status: 'planned', stage: 'planned', progressEvidence: [] });
    } else if (!['resolved', 'paid_off', 'abandoned'].includes(existing.status) && existing.stage !== 'paid_off') {
      if (rollingCandidate && (existing.payoffPlan || Number(existing.targetChapter) > 0)) continue;
      if (existing.status === 'planned' && !written.has(Number(existing.setChapter))) {
        existing.setChapter = hook.setChapter;
      }
      existing.targetChapter = hook.targetChapter;
      if (hook.payoffPlan) existing.payoffPlan = hook.payoffPlan;
      if (!rollingCandidate && existing.setupStatus === 'unconfirmed') existing.setupStatus = undefined;
      if (rollingCandidate && !existing.setupStatus && String(existing.id || '').startsWith('PLAN_')) {
        // Older rolling plans copied the chapter signature onto every setup.
        // Keep the entry visible for review until it has its own source quote.
        if (!existing.setupEvidence || existing.setupEvidence === setupSignature(Number(existing.setChapter))) {
          existing.setupStatus = 'unconfirmed';
        }
      }
    }
  }

  if (fixedCount) {
    const fragmentsByChapter = new Map();
    for (const plan of chapters) {
      if (plan.raw !== MODEL_ROLLING_PLAN) continue;
      const fragments = new Set();
      const proposals = Array.isArray(plan.modelHookProposals) ? plan.modelHookProposals : toArray(plan.setHooks);
      for (const proposal of proposals) {
        for (const fragment of splitItems(proposal)) {
          if (fragment !== proposal && !planned.has(hookContentKey(fragment))) fragments.add(fragment);
        }
      }
      if (fragments.size) fragmentsByChapter.set(Number(plan.chapterNumber), fragments);
    }
    // Older contracts split intact rolling-plan labels at commas. Keep such
    // fragments for review when their only setup was the synthetic signature.
    for (const hook of novel.foreshadowingLedger) {
      if (hook.setupStatus || hook.payoffPlan || Number(hook.targetChapter) > 0 || !String(hook.id || '').startsWith('FH_')
        || ['resolved', 'paid_off', 'abandoned'].includes(hook.status) || hook.stage === 'paid_off') continue;
      const chapterNumber = Number(hook.setChapter);
      if (fragmentsByChapter.get(chapterNumber)?.has(hook.content) && hook.setupEvidence
        && hook.setupEvidence === setupSignature(chapterNumber)) hook.setupStatus = 'unconfirmed';
    }
  }
  return novel;
}

module.exports = {
  MODEL_ROLLING_PLAN,
  normalizePlanChapter,
  normalizeChapterTitle,
  deriveChapterTitle,
  resolveChapterTitle,
  isPlaceholderChapterTitle,
  parseChapterPlan,
  buildFallbackChapterPlan,
  renderPlanForContext,
  ensureCreativeState,
  initializeCreativeState,
  ensureStoryBlueprint,
  normalizeEndingPlan,
  ensureRollingPlanCoverage,
  blueprintRequirements,
  validateStoryBlueprint,
  normalizeProposedBlueprint,
  importOutlineForeshadowing,
  applyStoryBlueprint,
  renderStoryBlueprintForContext,
  buildEmotionPlan,
  getAdaptiveChapterWordTarget,
  getChapterOutputTokenLimit,
  getClosingWindowStart,
  assessStoryCompletion,
  endingReopenExcerpt,
  openStoryHooks,
  unconfirmedStoryHooks,
  closeUnresolvedHooksAtEnding,
  buildChapterContract,
  renderChapterContract,
  extractEventSignature,
  checkChapterContinuity,
  updateCreativeState,
  seedPlannedHooks,
  compressPreviousChapter,
  hookMatchScore,
  applyHookAudit,
  matchHookResolutionEvidence,
  hookResolutionVerificationKey,
  matchStoryEndingEvidence,
  normalizeCharacterProfile,
  upsertCharacterProfile,
  buildCharacterContinuity,
  auditTagCommitments,
  auditChapterForCommit,
};
