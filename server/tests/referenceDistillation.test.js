const test = require('node:test');
const assert = require('node:assert/strict');
const {
  extractStyleProfile, parseStyleOutput, parseJsonOutput, normalizeProfile, validateProfile,
  filterVerifiedExcerpts, splitChapterBlocks, selectRepresentativeBlocks, LN_FIELDS, LN_FLAVORS, MAX_PATCH_ROUNDS,
} = require('../services/referenceDistillation');
const { prepareReferenceContext, buildReferencePrompt, lightNovelLines } = require('../services/referenceContext');

const SENTENCE = '雨还没有停，他把那封信折好放回抽屉，关门的时候又停了一会儿，像是想起了什么没有说完的话，终究没有开口。';
const SENTENCE_B = '灶膛里的火苗矮下去，她添了一把柴，顺手把锅盖挪开一条缝，让白汽慢慢散出去，屋里就有了米香，还有柴烟的味道。';
const SENTENCE_C = '巷口的自行车铃响了两声，他没有回头，只是把肩上的书包往上提了提，脚步比刚才快了一点，仿佛身后有人追着他。';
const EXCERPTS = [SENTENCE, SENTENCE_B, SENTENCE_C];

function chapter(title, times = 6) {
  return `${title}\n` + Array.from({ length: times }, (_, i) => `${[SENTENCE, SENTENCE_B, SENTENCE_C][i % 3]}${'。'.repeat(0)}`).join('\n');
}
const SOURCE = [chapter('序章 起风'), chapter('第一章 旧信'), chapter('幕间 灯下'), chapter('终章 回信')].join('\n\n');

function validProfile(overrides = {}) {
  return {
    styleProfile: '声线'.repeat(120),
    writingCharacteristics: '技法'.repeat(60),
    chapterStructure: '结构'.repeat(30),
    vocabularyBank: ['折信', '添柴', '白汽', '车铃', '书包'],
    keyExcerpts: EXCERPTS,
    qualityScore: 82,
    ...overrides,
  };
}
function lnProfile(overrides = {}) {
  return validProfile({ lightNovel: {
    flavor: 'jp_translation', narrator: '第一人称，紧贴主角', monologue: '吐槽独立成段',
    dialogueRatio: '对话约占六成', paragraphRhythm: '单句成段频繁', addressSystem: '先輩/くん',
    onomatopoeia: '少量效果音', chapterTitlePattern: '序章/幕间/终章', volumeArc: '日常—事件—收束',
    comedyRhythm: '吐槽来自处境', emotionExpression: '以动作与潜台词外化', ...overrides,
  } });
}
function stubGenerate(responses) {
  const calls = [];
  const generate = async (system, prompt, onChunk, signal, apiConfig, retries, temperature, maxTokens, timeoutMs, onReasoning, options) => {
    calls.push({ system, prompt, options, temperature });
    const next = typeof responses === 'function' ? responses(calls.length - 1, prompt) : responses[Math.min(calls.length - 1, responses.length - 1)];
    return { content: next };
  };
  return { generate, calls };
}

test('parseJsonOutput accepts plain, fenced and prose-wrapped JSON and rejects non-JSON', () => {
  assert.deepEqual(parseJsonOutput('{"a":1}'), { a: 1 });
  assert.deepEqual(parseJsonOutput('```json\n{"a":1}\n```'), { a: 1 });
  assert.deepEqual(parseJsonOutput('好的，结果如下：\n{"a":1}\n以上。'), { a: 1 });
  assert.equal(parseJsonOutput('【风格描述】不是 JSON'), null);
  assert.equal(parseJsonOutput(''), null);
  assert.equal(parseJsonOutput('{broken'), null);
});

test('legacy free-text parsing survives CRLF and Markdown decoration', () => {
  const raw = ['【风格描述】', '克制的白描声线。', '', '【片段1】', SENTENCE, '', '【写作特点】', '以动作承载情绪。',
    '【特色词汇】', '折信、添柴、白汽', '【章节结构】', '序章—日常—收束', '【质量评分】', '78'].join('\r\n');
  const parsed = parseStyleOutput(raw);
  assert.equal(parsed.styleProfile, '克制的白描声线。');
  assert.deepEqual(parsed.keyExcerpts, [SENTENCE]);
  assert.deepEqual(parsed.vocabularyBank, ['折信', '添柴', '白汽']);
  assert.equal(parsed.qualityScore, 78);
});

test('excerpts must exist verbatim in the source; hallucinations, duplicates and out-of-range text are dropped', () => {
  const hallucinated = '他忽然想起多年以前那个雪夜，母亲把最后一枚硬币塞进他的掌心。';
  const kept = filterVerifiedExcerpts([SENTENCE, hallucinated, SENTENCE, '太短', SENTENCE_B], SOURCE);
  assert.deepEqual(kept, [SENTENCE, SENTENCE_B]);
  // 标点与空白差异不影响证据判定，改写正文则不行
  assert.deepEqual(filterVerifiedExcerpts([SENTENCE.replace(/，/g, ' ， ')], SOURCE), [SENTENCE.replace(/，/g, ' ， ')]);
  assert.deepEqual(filterVerifiedExcerpts([SENTENCE.replace('抽屉', '木箱')], SOURCE), []);
  assert.deepEqual(filterVerifiedExcerpts([SENTENCE.repeat(12)], SOURCE), []);
});

test('normalizeProfile clamps lengths and keeps only known light-novel fields', () => {
  const profile = normalizeProfile({ ...validProfile(), styleProfile: 'x'.repeat(9000), qualityScore: 400,
    lightNovel: { flavor: 'kawaii', narrator: '第一人称', bogus: '不应保留' } }, true);
  assert.equal(profile.styleProfile.length, 6000);
  assert.equal(profile.qualityScore, 100);
  assert.equal(profile.lightNovel.flavor, '');
  assert.equal(profile.lightNovel.narrator, '第一人称');
  assert.equal(Object.hasOwn(profile.lightNovel, 'bogus'), false);
  assert.deepEqual(Object.keys(profile.lightNovel).sort(), ['flavor', ...LN_FIELDS].sort());
  assert.equal(Object.hasOwn(normalizeProfile(validProfile(), false), 'lightNovel'), false);
});

test('validateProfile reports every missing field and enforces the light-novel contract', () => {
  const problems = validateProfile(normalizeProfile({}, true), SOURCE, true);
  const fields = problems.map(problem => problem.field);
  for (const field of ['styleProfile', 'writingCharacteristics', 'chapterStructure', 'vocabularyBank', 'keyExcerpts', 'qualityScore', 'lightNovel.flavor']) {
    assert.ok(fields.includes(field), `缺少 ${field} 的问题项`);
  }
  for (const field of ['narrator', 'dialogueRatio', 'paragraphRhythm', 'chapterTitlePattern']) {
    assert.ok(fields.includes(`lightNovel.${field}`));
  }
  assert.deepEqual(validateProfile(normalizeProfile(validProfile(), false), SOURCE, false), []);
  assert.deepEqual(validateProfile(normalizeProfile(lnProfile(), true), SOURCE, true), []);
  const badFlavor = validateProfile(normalizeProfile(lnProfile({ flavor: 'jp' }), true), SOURCE, true);
  assert.deepEqual(badFlavor.map(problem => problem.field), ['lightNovel.flavor']);
  assert.ok(LN_FLAVORS.includes('cn_light'));
});

test('chunking follows chapter boundaries and falls back to fixed slices without headings', () => {
  const blocks = splitChapterBlocks(SOURCE);
  assert.ok(blocks.length >= 1);
  assert.equal(blocks.map(block => block.text).join(''), SOURCE);
  assert.match(blocks[0].text, /^序章 起风/);
  const plain = '无标题正文。'.repeat(6000);
  const sliced = splitChapterBlocks(plain);
  assert.ok(sliced.length > 1);
  assert.ok(sliced.every(block => block.text.length <= 20000));
  assert.equal(sliced.map(block => block.text).join(''), plain);
  // CRLF 不得让章标题识别失效
  const crlf = splitChapterBlocks(SOURCE.replace(/\n/g, '\r\n'));
  assert.match(crlf[0].text, /^序章 起风/);
});

test('over-budget texts keep the first, last and evenly spaced middle chunks', () => {
  const blocks = Array.from({ length: 57 }, (_, index) => ({ start: index, end: index + 1, text: `b${index}` }));
  const picked = selectRepresentativeBlocks(blocks);
  assert.equal(picked.length, 20);
  assert.equal(picked[0].text, 'b0');
  assert.equal(picked[picked.length - 1].text, 'b56');
  assert.deepEqual(picked.map(block => block.text), [...new Set(picked.map(block => block.text))]);
  assert.deepEqual(selectRepresentativeBlocks(blocks.slice(0, 4)), blocks.slice(0, 4));
});

test('extractStyleProfile runs in JSON mode and returns a validated profile with coverage', async () => {
  const { generate, calls } = stubGenerate([JSON.stringify(validProfile())]);
  const progress = [];
  const { profile, coverage } = await extractStyleProfile(SOURCE, '年代文', '种田', 'normal', {}, (index, count, stats) => progress.push([index, count, stats]), null, { generate });
  assert.equal(profile.parseMode, 'json');
  assert.equal(profile.qualityScore, 82);
  assert.deepEqual(profile.keyExcerpts, EXCERPTS);
  assert.equal(coverage.totalChars, SOURCE.length);
  assert.equal(coverage.truncated, false);
  assert.equal(coverage.analyzedChars, SOURCE.length);
  assert.ok(progress.length >= 1);
  assert.equal(progress[0][2].totalChars, SOURCE.length);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].options.jsonMode, true);
  assert.equal(calls[0].options.taskType, 'reference_distill');
  assert.ok(calls[0].temperature <= 0.4);
});

test('missing fields trigger a targeted patch round instead of a full re-distillation', async () => {
  const broken = validProfile({ chapterStructure: '', keyExcerpts: ['他忽然想起多年以前那个雪夜，母亲把最后一枚硬币塞进他的掌心。'] });
  const { generate, calls } = stubGenerate([JSON.stringify(broken), JSON.stringify({ chapterStructure: '结构'.repeat(30), keyExcerpts: EXCERPTS })]);
  const { profile } = await extractStyleProfile(SOURCE, '年代文', '', 'normal', {}, () => {}, null, { generate });
  assert.equal(calls.length, 2);
  assert.match(calls[1].prompt, /chapterStructure/);
  assert.match(calls[1].prompt, /keyExcerpts/);
  assert.doesNotMatch(calls[1].prompt, /styleProfile/);
  assert.match(calls[1].prompt, /【窗口1】/);
  assert.deepEqual(profile.keyExcerpts, EXCERPTS);
  assert.ok(profile.chapterStructure.length >= 40);
});

test('patch rounds are capped and an unusable profile fails loudly rather than being saved', async () => {
  const { generate, calls } = stubGenerate(() => JSON.stringify(validProfile({ chapterStructure: '' })));
  await assert.rejects(() => extractStyleProfile(SOURCE, '年代文', '', 'normal', {}, () => {}, null, { generate }),
    error => error.code === 'REFERENCE_DISTILL_INVALID' && /chapterStructure/.test(error.message));
  assert.equal(calls.length, 1 + MAX_PATCH_ROUNDS);
  const empty = stubGenerate(() => '');
  await assert.rejects(() => extractStyleProfile(SOURCE, '年代文', '', 'normal', {}, () => {}, null, { generate: empty.generate }),
    error => error.code === 'REFERENCE_DISTILL_EMPTY');
});

test('a model that refuses JSON falls back to the legacy text format', async () => {
  const raw = ['【风格描述】', '声线'.repeat(120), '【片段1】', SENTENCE, '【片段2】', SENTENCE_B, '【片段3】', SENTENCE_C,
    '【写作特点】', '技法'.repeat(60), '【特色词汇】', '折信、添柴、白汽、车铃、书包', '【章节结构】', '结构'.repeat(30), '【质量评分】', '82'].join('\r\n');
  const { generate } = stubGenerate([raw]);
  const { profile } = await extractStyleProfile(SOURCE, '年代文', '', 'normal', {}, () => {}, null, { generate });
  assert.equal(profile.parseMode, 'text');
  assert.deepEqual(profile.keyExcerpts, EXCERPTS);
});

test('light-novel distillation asks for executable prose features, never moe-attribute label lists', async () => {
  const { generate, calls } = stubGenerate([JSON.stringify(lnProfile())]);
  const { profile } = await extractStyleProfile(SOURCE, '轻小说', '校园', 'lightnovel', {}, () => {}, null, { generate });
  assert.equal(profile.lightNovel.flavor, 'jp_translation');
  assert.equal(profile.lightNovel.addressSystem, '先輩/くん');
  const prompt = calls[0].prompt;
  for (const field of LN_FIELDS) assert.match(prompt, new RegExp(`"${field}"`));
  assert.match(prompt, /不要罗列/);
  assert.match(prompt, /jp_translation/);
  assert.match(prompt, /cn_light/);
  assert.match(prompt, /序章/);
});

test('multi-chunk sources are synthesized once and report sampled coverage', async () => {
  const long = Array.from({ length: 25 }, (_, index) => chapter(`第${index + 1}章 试写`, 340)).join('\n\n');
  const { generate, calls } = stubGenerate(() => JSON.stringify(validProfile()));
  const { coverage } = await extractStyleProfile(long, '年代文', '', 'normal', {}, () => {}, null, { generate });
  assert.ok(coverage.totalBlocks > 20);
  assert.equal(coverage.blocks, 20);
  assert.equal(coverage.truncated, true);
  assert.ok(coverage.analyzedChars < coverage.totalChars);
  assert.equal(calls.length, 21);
  assert.match(calls[calls.length - 1].prompt, /综合/);
});

test('a failed synthesis round falls back to the first chunk profile', async () => {
  const two = [chapter('第一章 起', 340), chapter('第二章 承', 340)].join('\n\n');
  const { generate, calls } = stubGenerate(index => index === 2 ? '综合调用没有返回可用结果' : JSON.stringify(validProfile()));
  const { profile, coverage } = await extractStyleProfile(two, '年代文', '', 'normal', {}, () => {}, null, { generate });
  assert.equal(coverage.blocks, 2);
  assert.equal(calls.length, 3);
  assert.equal(profile.parseMode, 'json');
  assert.deepEqual(profile.keyExcerpts, EXCERPTS);
});

test('referenceContext carries light-novel fields and renders them as executable lines', async () => {
  const id = 'a'.repeat(24);
  const rows = [
    { _id: id, title: '日系参考', novelType: 'lightnovel', styleProfile: '声线', lightNovel: lnProfile().lightNovel },
    { _id: 'b'.repeat(24), title: '国产参考', novelType: 'lightnovel', styleProfile: '声线', lightNovel: { ...lnProfile().lightNovel, flavor: 'cn_light', addressSystem: '学长/同学' } },
    { _id: 'c'.repeat(24), title: '网文参考', novelType: 'normal', styleProfile: '声线', lightNovel: lnProfile().lightNovel },
  ];
  const fakeModel = { find: () => ({ lean: async () => rows }) };
  const snapshot = await prepareReferenceContext('owner', { referenceIds: rows.map(row => row._id) }, fakeModel);
  assert.equal(snapshot.referenceStyleSnapshot[0].lightNovel.flavor, 'jp_translation');
  assert.equal(Object.hasOwn(snapshot.referenceStyleSnapshot[2], 'lightNovel'), false);

  const prompt = buildReferencePrompt(snapshot);
  assert.match(prompt, /【轻小说文体执行项】/);
  assert.match(prompt, /取向：日系翻译腔/);
  assert.match(prompt, /取向：国产轻文/);
  assert.match(prompt, /称呼体系：先輩\/くん/);
  assert.match(prompt, /角色用中文名/);
  assert.match(prompt, /此条优先于题材默认的命名要求/);
  // 结构化字段已渲染成执行项，不应再把同一份 JSON 丢给模型猜
  assert.doesNotMatch(prompt, /"lightNovel"/);
  assert.equal((prompt.match(/【轻小说文体执行项】/g) || []).length, 2);
  assert.equal(lightNovelLines({ title: '旧参考', lightNovel: { flavor: 'mixed' } }), '');
  assert.equal(lightNovelLines({ title: '网文参考' }), '');
  assert.equal(buildReferencePrompt({ referenceStyleSnapshot: [] }), '');
});