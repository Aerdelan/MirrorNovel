// Local, model-independent check. Compare endings separately: a copied 200-character
// ending in a 5,000-character chapter is almost invisible to whole-chapter scores.
const ENDING_CHARS = 1800;
// 精确匹配阈值。历史真复读案例（第9章128字、第20章544字、workplace 350+字）全部
// ≥128 字；55-80 字区间实测只有"收尾意象句复用"（如固定的水/灰沙氛围句组合）——
// 这类句子是本书的节奏性收尾手法而非剧情复读，模型重写结尾时也会自然再用，
// 修复根本躲不开，形成"修复永远失败"的死循环。阈值定 80：真复读全拦，意象句放行。
const MIN_MATCH = 80;
const ANCHOR = 24;

function normalizeWithOffsets(value) {
  const source = String(value || '');
  let text = '';
  const offsets = [];
  for (let i = 0; i < source.length; i++) {
    if (/[\p{L}\p{N}]/u.test(source[i])) {
      text += source[i].toLowerCase();
      offsets.push(i);
    }
  }
  return { text, offsets };
}

function edgeSentences(text, opening) {
  const sentences = Array.from(text.matchAll(/[^。！？!?\r\n]+[。！？!?]?/g));
  return (opening ? sentences.slice(0, 4) : sentences.slice(-5))
    .map(match => ({ start: match.index, raw: match[0], normalized: normalizeWithOffsets(match[0]).text }))
    .filter(sentence => sentence.normalized.length >= 64);
}

function trigrams(text) {
  return new Set(Array.from({ length: text.length - 2 }, (_, index) => text.slice(index, index + 3)));
}

function detectNearRepeatedEdge(source, chapters, chapterNumber, minStart, opening, focusChapterNumbers = []) {
  const offset = opening ? 0 : Math.max(minStart, source.length - 650);
  const candidates = edgeSentences(opening ? source.slice(0, 650) : source.slice(offset), opening);
  if (!candidates.length) return null;
  // 近似检测窗口 = 最近 5 章 ∪ 素材来源章（focus）。第 100 章回收第 1 章的伏笔时，
  // 第 1 章自动进入检测集合——窗口跟随素材相关性，而不是固定距离。
  const focusSet = new Set((focusChapterNumbers || []).map(Number).filter(n => n > 0 && n < chapterNumber));
  const prior = chapters.filter(chapter => Number(chapter.chapterNumber) < chapterNumber);
  const recent = prior.slice(-5);
  if (focusSet.size) {
    const inWindow = new Set(recent.map(chapter => Number(chapter.chapterNumber)));
    for (const chapter of prior) {
      if (focusSet.has(Number(chapter.chapterNumber)) && !inWindow.has(Number(chapter.chapterNumber))) recent.push(chapter);
    }
  }
  for (const candidate of candidates) {
    const grams = trigrams(candidate.normalized);
    if (grams.size < 42) continue;
    for (const chapter of recent) {
      const old = String(chapter.content || '');
      const samples = edgeSentences(old.slice(-650), false);
      if (opening) samples.push(...edgeSentences(old.slice(0, 650), true));
      for (const sample of samples) {
        if (Math.abs(candidate.normalized.length - sample.normalized.length) > candidate.normalized.length * 0.2) continue;
        const other = trigrams(sample.normalized);
        const shared = Array.from(grams).filter(gram => other.has(gram)).length;
        if (2 * shared / (grams.size + other.size) < 0.75) continue;
        const start = offset + candidate.start;
        return { chapterNumber: Number(chapter.chapterNumber), matchedChars: candidate.normalized.length,
          start, end: start + candidate.raw.length, excerpt: sample.raw, approximate: true };
      }
    }
  }
  return null;
}

function detectRepeatedEdge(content, chapters, chapterNumber, minStart, opening, focusChapterNumbers = []) {
  const source = String(content || '');
  const offset = opening ? 0 : Math.max(0, source.length - ENDING_CHARS, minStart);
  const current = normalizeWithOffsets(opening ? source.slice(0, 650) : source.slice(offset));
  const minimum = MIN_MATCH;
  let best = null;
  // 边界归一化文本不足阈值时只跳过精确扫描，不阻断近似 fallback：近似路径按
  // 单句（≥64 字）过滤，粒度更细。opening 的窗口只有 650 字，开头多带几个短句
  // 就可能把总长度压到阈值之下——直接 return null 会让近似检测失去机会。
  if (current.text.length >= minimum) {
  for (const chapter of chapters) {
    // Never compare a revision with itself or with chapters that follow it.
    if (Number(chapter.chapterNumber) >= chapterNumber) continue;
    const oldText = String(chapter.content || '');
    const samples = opening ? [oldText.slice(0, 650), oldText.slice(-ENDING_CHARS)] : [oldText.slice(-ENDING_CHARS)];
    for (const sample of samples) {
      const previous = normalizeWithOffsets(sample).text;
      if (previous.length < minimum) continue;
      const anchors = new Map();
      const coveredUntil = new Map();
      for (let i = 0; i <= previous.length - ANCHOR; i++) {
        const key = previous.slice(i, i + ANCHOR);
        if (!anchors.has(key)) anchors.set(key, []);
        anchors.get(key).push(i);
      }
      // Sampling every 24 characters still leaves an anchor within a match.
      for (let i = 0; i <= current.text.length - ANCHOR; i += ANCHOR) {
        const positions = anchors.get(current.text.slice(i, i + ANCHOR)) || [];
        for (const j of positions) {
          const diagonal = i - j;
          if (i < (coveredUntil.get(diagonal) || 0)) continue;
          let left = 0, right = ANCHOR;
          while (i - left > 0 && j - left > 0 && current.text[i - left - 1] === previous[j - left - 1]) left++;
          while (i + right < current.text.length && j + right < previous.length && current.text[i + right] === previous[j + right]) right++;
          const matchedChars = left + right;
          // A diagonal can have separate matches; skip anchors inside the
          // segment just visited, not later unrelated passages on that diagonal.
          coveredUntil.set(diagonal, i + right);
          if (matchedChars < minimum || (best && best.matchedChars >= matchedChars)) continue;
          const start = offset + current.offsets[i - left];
          const end = offset + current.offsets[i + right - 1] + 1;
          best = { chapterNumber: Number(chapter.chapterNumber), matchedChars, start, end, excerpt: source.slice(start, end) };
          if (matchedChars === current.text.length) return best;
        }
      }
    }
  }
  }
  return best || detectNearRepeatedEdge(source, chapters, chapterNumber, minStart, opening, focusChapterNumbers);
}
function detectRepeatedEnding(content, chapters = [], chapterNumber = Infinity, minStart = 0, focusChapterNumbers = []) {
  return detectRepeatedEdge(content, chapters, chapterNumber, minStart, false, focusChapterNumbers);
}

function detectRepeatedOpening(content, chapters = [], chapterNumber = Infinity, focusChapterNumbers = []) {
  // 开头检测的范围与章末一致：最近 5 章 ∪ 素材来源章，不能在进入
  // detectRepeatedEdge 之前就把窗口外的 focus 章过滤掉。
  const focusSet = new Set((focusChapterNumbers || []).map(Number).filter(n => n > 0 && n < chapterNumber));
  const prior = chapters.filter(chapter => Number(chapter.chapterNumber) < chapterNumber);
  const scoped = prior.slice(-5);
  if (focusSet.size) {
    const inWindow = new Set(scoped.map(chapter => Number(chapter.chapterNumber)));
    for (const chapter of prior) {
      if (focusSet.has(Number(chapter.chapterNumber)) && !inWindow.has(Number(chapter.chapterNumber))) scoped.push(chapter);
    }
  }
  return detectRepeatedEdge(content, scoped, chapterNumber, 0, true, focusChapterNumbers);
}

function repetitionError(match, cause, opening = false) {
  const error = new Error(`${opening ? '开头' : '章末'}与第${match.chapterNumber}章重复${match.matchedChars}字，已阻止写入正式章节`);
  error.code = opening ? 'CHAPTER_OPENING_REPEATED' : 'CHAPTER_ENDING_REPEATED';
  error.repetition = match;
  if (cause) error.cause = cause;
  // 可恢复暂停：完整草稿已随 checkpoint 持久化（draftPhase=commit_ready），
  // "继续生成"恢复草稿后会自动重跑定点修订——只重写重复段，不浪费已生成的正文。
  // 没有 resumable 标志时 run 会落为 failed，用户只能整章重掷，重复反而可能固化。
  error.resumable = true;
  return error;
}

function assertDistinctOpening(content, chapters, chapterNumber, focusChapterNumbers = []) {
  const match = detectRepeatedOpening(content, chapters, chapterNumber, focusChapterNumbers);
  if (match) throw repetitionError(match, null, true);
}

// 一次带失败反馈的重试上限：第一次输出仍重复/不合格时，把具体失败原因回灌给模型
// 再试一次；两次都失败才判定修订失败。API 层错误（generate 抛错）不重试——那是
// 上游线路的重试职责。
const REPAIR_MAX_ATTEMPTS = 2;

function describeRepairFailure(failure) {
  if (!failure) return '原因未知';
  if (failure.reason === 'still_repeated') {
    return `输出仍与第${failure.chapterNumber ?? '?'}章重复${failure.matchedChars ?? '?'}字`;
  }
  if (failure.reason === 'truncated') return '输出被截断';
  if (failure.reason === 'too_short') return `输出过短（${failure.outputChars ?? 0}字）`;
  if (failure.reason === 'too_long') return `输出过长（${failure.outputChars ?? 0}字）`;
  return failure.reason;
}

function feedbackBlock(failure) {
  if (!failure) return '';
  const lines = [
    `【上次修订未通过】${describeRepairFailure(failure)}。输出会经程序复查：与已发表章节的边界连续80字以上相同，或改写后仍高度相似（仅替换人名、标点、同义词、句序）都会被再次拒绝。`,
  ];
  if (failure.reason === 'still_repeated' && failure.excerpt) {
    lines.push(`【上次输出中被判重复的片段（不得再次出现）】\n${String(failure.excerpt).slice(0, 160)}`);
  }
  lines.push('本次必须实质性重写：用新的动作、对话和细节推进，不得沿用上次输出的任何句子。');
  return lines.join('\n');
}

function repairStillRepeated(error) {
  return {
    reason: 'still_repeated',
    chapterNumber: error?.repetition?.chapterNumber,
    matchedChars: error?.repetition?.matchedChars,
    excerpt: error?.repetition?.excerpt || '',
  };
}

async function repairRepeatedOpening({ content, chapters, chapterNumber, generate, onStatus, signal, focusChapterNumbers = [] }) {
  const match = detectRepeatedOpening(content, chapters, chapterNumber, focusChapterNumbers);
  if (!match) return { content, report: null };
  const boundary = content.slice(match.end).search(/[。！？\n]/);
  const end = /[。！？!?\n]/.test(content[match.end - 1]) ? match.end
    : boundary < 0 ? content.length : match.end + boundary + 1;
  if (end > 1500) throw repetitionError(match, null, true);
  const suffix = content.slice(end);
  const diagnostics = { kind: 'opening', sourceChapter: match.chapterNumber, matchedChars: match.matchedChars, attempts: 0, lastFailure: null };
  let failure = null;
  for (let attempt = 1; attempt <= REPAIR_MAX_ATTEMPTS; attempt++) {
    diagnostics.attempts = attempt;
    onStatus?.(attempt === 1
      ? `检测到第${chapterNumber}章开头与第${match.chapterNumber}章重复，正在修订衔接...`
      : `开头修订未通过（${describeRepairFailure(failure)}），正在带反馈重试...`);
    const prompt = `只替换本章开头，从前一章结尾发生后的第一个新动作写起。保留本章已经出现的事实和因果，不复演上一章，不输出标题。
${feedbackBlock(failure)}
【待替换开头】
${content.slice(0, end)}
【本章后文，仅供衔接】
${content.slice(end, end + 900)}
【旧章重复片段，禁止复用】
${match.excerpt}`;
    let result;
    try {
      result = await generate(prompt, end);
    } catch (error) {
      if (signal?.aborted || error?.name === 'AbortError') throw error;
      const err = repetitionError(match, error, true);
      err.repairDiagnostics = { ...diagnostics, lastFailure: { reason: 'generate_failed', message: String(error?.message || error) } };
      throw err;
    }
    signal?.throwIfAborted();
    const replacement = String(result?.content || '').trim();
    if (result?.finishReason === 'length') { failure = { reason: 'truncated', outputChars: replacement.length }; continue; }
    if (!replacement || replacement.length < 30) { failure = { reason: 'too_short', outputChars: replacement.length }; continue; }
    if (replacement.length > end * 2 + 100) { failure = { reason: 'too_long', outputChars: replacement.length }; continue; }
    const revised = replacement + (suffix && !/^\s/.test(suffix) ? '\n\n' : '') + suffix;
    try {
      assertDistinctOpening(revised, chapters, chapterNumber, focusChapterNumbers);
    } catch (error) {
      failure = repairStillRepeated(error);
      continue;
    }
    return { content: revised, report: { repaired: true, sourceChapter: match.chapterNumber, matchedChars: match.matchedChars, attempts: attempt } };
  }
  const err = repetitionError(match, null, true);
  err.repairDiagnostics = { ...diagnostics, lastFailure: failure };
  throw err;
}

function assertDistinctEnding(content, chapters, chapterNumber, minStart = 0, focusChapterNumbers = []) {
  const match = detectRepeatedEnding(content, chapters, chapterNumber, minStart, focusChapterNumbers);
  if (match) throw repetitionError(match);
}

function buildEndingHistory(chapters = [], chapterNumber = Infinity, focusChapterNumbers = []) {
  // 防重复提示窗口 = 最近 5 章 ∪ 素材来源章（focus）。detectNearRepeatedEdge 的
  // 近似检测对 focus 章不受窗口限制，这里必须覆盖同一集合，否则写手看不到第 4-5
  // 近章以外、但本章素材真正来源的旧章收尾（如第 100 章回收第 1 章伏笔的场景）。
  const focusSet = new Set((focusChapterNumbers || []).map(Number).filter(n => n > 0 && n < chapterNumber));
  const prior = chapters.filter(chapter => Number(chapter.chapterNumber) < chapterNumber);
  const history = prior.slice(-5);
  if (!history.length) return '';
  const focusBlocks = [];
  if (focusSet.size) {
    const inWindow = new Set(history.map(chapter => Number(chapter.chapterNumber)));
    for (const chapter of prior) {
      if (!focusSet.has(Number(chapter.chapterNumber)) || inWindow.has(Number(chapter.chapterNumber))) continue;
      focusBlocks.push(`第${chapter.chapterNumber}章已用收尾（本章回收了它埋设的伏笔，其收尾尤其禁止复用）：\n${String(chapter.content || '').slice(-160)}`);
      if (focusBlocks.length >= 8) break;
    }
  }
  const blocks = history.map(chapter => `第${chapter.chapterNumber}章已用收尾：\n${String(chapter.content || '').slice(-160)}`).concat(focusBlocks);
  return '\n【章末防重复】以下是已经发表的收尾，仅供核对事实，禁止复制进本章。'
    + '衔接是从其后果继续推进，不是重演这些段落；本章结尾须落在本章新发生的动作、信息或选择上。\n'
    + blocks.join('\n');
}

async function repairRepeatedEnding({ content, chapters, chapterNumber, generate, onStatus, minRewriteStart = 0, signal, focusChapterNumbers = [] }) {
  const original = String(content || '');
  const match = detectRepeatedEnding(original, chapters, chapterNumber, minRewriteStart, focusChapterNumbers);
  if (!match) return { content: original, report: null };
  // Rewrite from a sentence/paragraph boundary before the copied passage, keeping
  // the chapter's earlier prose byte-for-byte. Appending to a published chapter
  // may only change the newly generated addition.
  let start = Math.max(minRewriteStart, original.lastIndexOf('\n', match.start - 1) + 1);
  if (start < original.length - 2400) {
    const boundary = original.lastIndexOf('。', match.start - 1);
    start = Math.max(minRewriteStart, boundary >= 0 ? boundary + 1 : match.start);
  }
  const prefix = original.slice(0, start);
  const tail = original.slice(start);
  if (tail.length > 3600 || match.start < minRewriteStart) throw repetitionError(match);
  const minChars = Math.max(60, Math.floor(tail.length * 0.55));
  const maxChars = Math.ceil(tail.length * 1.6) + 100;
  const diagnostics = { kind: 'ending', sourceChapter: match.chapterNumber, matchedChars: match.matchedChars, attempts: 0, lastFailure: null };
  let failure = null;
  for (let attempt = 1; attempt <= REPAIR_MAX_ATTEMPTS; attempt++) {
    diagnostics.attempts = attempt;
    onStatus?.(attempt === 1
      ? `检测到第${chapterNumber}章结尾与第${match.chapterNumber}章重复，正在定点修订...`
      : `结尾修订未通过（${describeRepairFailure(failure)}），正在带反馈重试...`);
    const prompt = `本章末尾复制了已经发表的章节。请只修订下方“待修订结尾”，输出替换它的正文。
保留本章已经成立的人物、事实、线索、视角、声线和因果，不新增无依据的事件或设定。
依据本章实际进展重新组织结尾，删除旧章的重演和总结套话；不能只替换人名、标点或同义词。
保留必要信息和自然衔接，篇幅约${tail.length}字，不输出标题、解释或前部正文。
${feedbackBlock(failure)}
【本章前部末段（固定正文，只供衔接，禁止输出）】
${prefix.slice(-1200) || '（无）'}
【待修订结尾】
${tail}
【检测到的旧章重复片段（禁止复用）】
${match.excerpt.slice(0, 1800)}`;
    let result;
    try {
      result = await generate(prompt, tail.length);
    } catch (error) {
      if (signal?.aborted || error?.name === 'AbortError') throw error;
      const err = repetitionError(match, error);
      err.repairDiagnostics = { ...diagnostics, lastFailure: { reason: 'generate_failed', message: String(error?.message || error) } };
      throw err;
    }
    if (signal?.aborted) { const error = new Error('aborted'); error.name = 'AbortError'; throw error; }
    // A failed/truncated repair must not erase the ending or replace it with a summary.
    const replacement = String(result?.content || '').trim();
    if (result?.finishReason === 'length') { failure = { reason: 'truncated', outputChars: replacement.length }; continue; }
    if (replacement.length < minChars) { failure = { reason: 'too_short', outputChars: replacement.length, minChars }; continue; }
    if (replacement.length > maxChars) { failure = { reason: 'too_long', outputChars: replacement.length, maxChars }; continue; }
    const revised = prefix + replacement;
    try {
      assertDistinctEnding(revised, chapters, chapterNumber, minRewriteStart, focusChapterNumbers);
    } catch (error) {
      failure = repairStillRepeated(error);
      continue;
    }
    return { content: revised, report: { repaired: true, sourceChapter: match.chapterNumber, matchedChars: match.matchedChars, attempts: attempt } };
  }
  // 定点修订两轮仍失败：复读多源于上文语境污染（衔接段被旧章带偏）。
  // 把重写起点往前扩最多 1600 字（落在段落边界），带更长前文整体重写一轮；
  // 这轮也失败才判定修订失败。保留硬边界（扩围后仍 >5200 字不尝试），防止失控。
  if (start > minRewriteStart && failure) {
    const widenedStart = Math.max(minRewriteStart,
      original.lastIndexOf('\n', Math.max(minRewriteStart, start - 1600) - 1) + 1);
    const wideTail = original.slice(widenedStart);
    if (widenedStart < start && wideTail.length <= 5200) {
      const widePrefix = original.slice(0, widenedStart);
      diagnostics.attempts += 1;
      onStatus?.(`定点修订未通过（${describeRepairFailure(failure)}），扩大重写范围（前推 ${start - widenedStart} 字）再试...`);
      const widePrompt = `本章后段与已经发表的章节重复，此前小范围修订未成功。请重写下方“待修订正文”，输出替换它的完整正文。
保留本章已经成立的人物、事实、线索、视角、声线和因果，不新增无依据的事件或设定。
从段落起点连贯叙述，删除与旧章重复的重演与总结套话；不能只替换人名、标点或同义词。
篇幅约${wideTail.length}字，不输出标题、解释或前部正文。
${feedbackBlock(failure)}
【本章前部（固定正文，只供衔接，禁止输出）】
${widePrefix.slice(-1200) || '（无）'}
【待修订正文】
${wideTail}
【检测到的旧章重复片段（禁止复用）】
${match.excerpt.slice(0, 1800)}`;
      let wideResult;
      try {
        wideResult = await generate(widePrompt, wideTail.length);
      } catch (error) {
        if (signal?.aborted || error?.name === 'AbortError') throw error;
        diagnostics.lastFailure = { reason: 'generate_failed', message: String(error?.message || error) };
      }
      if (wideResult && !signal?.aborted) {
        const replacement = String(wideResult?.content || '').trim();
        const wideMin = Math.max(60, Math.floor(wideTail.length * 0.4));
        if (wideResult?.finishReason !== 'length' && replacement.length >= wideMin) {
          const revised = widePrefix + replacement;
          try {
            assertDistinctEnding(revised, chapters, chapterNumber, minRewriteStart, focusChapterNumbers);
            return { content: revised, report: { repaired: true, widened: true, sourceChapter: match.chapterNumber, matchedChars: match.matchedChars, attempts: diagnostics.attempts } };
          } catch (error) { /* 扩围仍未通过：走下方统一抛错，诊断里保留原因 */ }
        } else {
          diagnostics.lastFailure = wideResult?.finishReason === 'length'
            ? { reason: 'truncated', outputChars: replacement.length }
            : { reason: 'too_short', outputChars: replacement.length };
        }
      }
    }
  }
  const err = repetitionError(match);
  err.repairDiagnostics = { ...diagnostics, lastFailure: failure };
  throw err;
}

module.exports = { detectRepeatedOpening, assertDistinctOpening, repairRepeatedOpening,
  detectRepeatedEnding, assertDistinctEnding, repairRepeatedEnding, buildEndingHistory };
