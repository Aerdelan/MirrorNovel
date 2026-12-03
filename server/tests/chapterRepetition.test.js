const test = require('node:test');
const assert = require('node:assert/strict');
const { detectRepeatedOpening, detectRepeatedEnding, assertDistinctEnding, repairRepeatedEnding, buildEndingHistory } = require('../services/chapterRepetition');

const ending = [
  '他终于把那封信放回抽屉，窗外的雨仍旧没有停。楼下传来清洁车的声音，车轮碾过井盖，发出一声短促的碰撞。他伸手按住抽屉边沿，想起信封上没有寄件人的地址。',
  '走廊的灯忽然熄了，门缝里最后一点光也暗下去。他没有起身，只将桌上的录音机拨回起点。磁带转动起来，里面的人先咳了一声，随即准确说出了他此刻坐着的位置。',
  '他拔掉插头。声音却没有停。那不是从录音机里传来的，而是隔着一扇门，有人在等他答话。',
].join('\n\n');

test('minor edits to a copied transition do not evade the chapter boundary check', () => {
  const old = '广播响过第三遍时，沈青仍站在封闭车站的闸机旁，手里捏着一张没有日期的车票，检票员把油灯放上桌面，低头对照那本停在昨晚的登记簿，等她亲口报出一位已经没人记得的乘客。';
  const rewritten = old.replace('沈青', '许眠').replace('捏着', '握着').replace('低头', '俯身').replace('一位', '那个');
  const chapters = [{ chapterNumber: 1, content: '车站已经停运。\n' + old }];
  assert.equal(detectRepeatedOpening(rewritten + '\n车铃响了。', chapters, 2)?.approximate, true);
  assert.equal(detectRepeatedEnding('她迈上月台。\n' + rewritten, chapters, 2)?.approximate, true);
});
const fresh = '林舟把值班表递给老周，指着签名下方新添的两笔。老周没有接，先把门带上，才从口袋里摸出一张车票。票面上的日期比失踪案早了三天，他说那晚的末班车根本没有进站。林舟抬起头，候车室的广播正在重复报出那趟车的班次。老周攥着车票的手慢慢收紧，纸上的折痕压过那个被墨水涂去的站名。';
const chapters = [{ chapterNumber: 1, content: '首章独有正文。'.repeat(400) + ending }];
const workplaceEnding = require('./fixtures/repeatedWorkplaceEnding');

test('reproduces the reported workplace novel: several hundred copied characters at chapter end', () => {
  const previous = { chapterNumber: 10, content: '仓库昨天发生了另一件事。'.repeat(400) + workplaceEnding };
  const content = '今天的调查有完全不同的进展。'.repeat(400) + workplaceEnding;
  const match = detectRepeatedEnding(content, [previous], 11);
  assert.equal(match.chapterNumber, 10);
  assert.ok(match.matchedChars >= 350);
  assert.match(match.excerpt, /日子还长，慢慢熬吧/);
});

test('detects a small copied ending inside otherwise different long chapters', () => {
  const content = '完全不同的新章内容。'.repeat(500) + ending;
  const match = detectRepeatedEnding(content, chapters, 2);
  assert.equal(match.chapterNumber, 1);
  assert.ok(match.matchedChars >= 150);
  assert.equal(content.slice(match.start, match.end), match.excerpt);
  assert.throws(() => assertDistinctEnding(content, chapters, 2), { code: 'CHAPTER_ENDING_REPEATED' });
});

test('ignores punctuation/paragraph changes and detects copied text before a new closing line', () => {
  const changed = ending.replace(/[，。]/g, ' ').replace(/\n/g, '');
  assert.ok(detectRepeatedEnding('独有内容。'.repeat(300) + changed + '\n忽然，一辆汽车停在楼下。', chapters, 2));
});

test('checks nonadjacent chapters but never compares against self or future chapters', () => {
  const history = [...chapters, { chapterNumber: 2, content: fresh.repeat(4) }, { chapterNumber: 3, content: ending }];
  assert.equal(detectRepeatedEnding(ending, history, 3).chapterNumber, 1);
  assert.equal(detectRepeatedEnding(fresh.repeat(4), history, 2), null);
  assert.equal(detectRepeatedEnding(ending, history, 1), null);
});

test('short recurring dialogue and shared names alone do not block a chapter', () => {
  assert.equal(detectRepeatedEnding(fresh + '\n“明天见。”', [{ chapterNumber: 1, content: ending + '\n“明天见。”' }], 2), null);
  assert.equal(detectRepeatedEnding('林舟。'.repeat(20), chapters, 2), null);
});

test('clean chapters do not call the model; ending history has a fixed input budget', async () => {
  const result = await repairRepeatedEnding({ content: fresh, chapters, chapterNumber: 2, generate() { assert.fail('unexpected model call'); } });
  assert.equal(result.content, fresh);
  assert.equal(result.report, null);
  const history = buildEndingHistory(Array.from({ length: 200 }, (_, index) => ({ chapterNumber: index + 1, content: ending.repeat(20) })), 200);
  assert.ok(history.length < 2600);
  assert.match(history, /第199章/);
  assert.match(history, /第195章/);
  assert.doesNotMatch(history, /第200章/);
});

test('one bounded repair replaces only the tail and preserves the prefix byte-for-byte', async () => {
  const prefix = '本章独有的前部正文。'.repeat(250) + '保留本行序号甲。\n\n';
  let calls = 0;
  const result = await repairRepeatedEnding({ content: prefix + ending, chapters, chapterNumber: 2,
    generate: async prompt => { calls++; assert.match(prompt, /禁止复用/); return { content: fresh }; } });
  assert.equal(calls, 1);
  assert.equal(result.content, prefix + fresh);
  assert.equal(result.report.sourceChapter, 1);
});

test('a failed repair gets one feedback-informed retry before giving up; API errors never retry', async t => {
  for (const [label, expectedCalls, generate] of [
    ['repeated', 2, async () => ({ content: ending })],
    ['truncated', 2, async () => ({ content: fresh, finishReason: 'length' })],
    ['empty', 2, async () => ({ content: '' })],
    ['failed', 1, async () => { throw new Error('provider unavailable'); }],
  ]) {
    await t.test(label, async () => {
      let calls = 0;
      const prompts = [];
      let caught;
      try {
        await repairRepeatedEnding({ content: ending, chapters, chapterNumber: 2,
          generate: async (prompt) => { calls++; prompts.push(prompt); return generate(prompt); } });
      } catch (error) { caught = error; }
      assert.equal(caught?.code, 'CHAPTER_ENDING_REPEATED');
      assert.equal(calls, expectedCalls);
      if (expectedCalls === 2) {
        assert.match(prompts[1], /上次修订未通过/);
        assert.ok(caught.repairDiagnostics, 'failure diagnostics must be attached');
        assert.equal(caught.repairDiagnostics.attempts, 2);
        assert.ok(caught.repairDiagnostics.lastFailure);
      }
    });
  }
});

test('the feedback retry succeeds when the second attempt produces a distinct ending', async () => {
  const prefix = '本章独有的前部正文。'.repeat(250) + '保留本行序号甲。\n\n';
  const calls = [];
  const result = await repairRepeatedEnding({ content: prefix + ending, chapters, chapterNumber: 2,
    generate: async prompt => {
      calls.push(prompt);
      return calls.length === 1 ? { content: ending } : { content: fresh };
    } });
  assert.equal(calls.length, 2);
  assert.match(calls[1], /上次修订未通过/);
  assert.match(calls[1], /仍与第1章重复/);
  assert.equal(result.content, prefix + fresh);
  assert.equal(result.report.attempts, 2);
});

test('a still-repeated retry surfaces the duplicated excerpt in the feedback prompt', async () => {
  const prompts = [];
  await assert.rejects(repairRepeatedEnding({ content: ending, chapters, chapterNumber: 2,
    generate: async prompt => { prompts.push(prompt); return { content: ending }; } }),
    error => error.repairDiagnostics?.lastFailure?.reason === 'still_repeated');
  assert.match(prompts[1], /不得再次出现/);
});

test('repairing a continuation cannot rewrite already published prose', async () => {
  const original = fresh + '\n';
  const result = await repairRepeatedEnding({ content: original + ending, chapters, chapterNumber: 2,
    minRewriteStart: original.length, generate: async () => ({ content: fresh }) });
  assert.ok(result.content.startsWith(original));
});

test('cancellation during a repair stays a pause rather than a repetition error', async () => {
  const controller = new AbortController();
  await assert.rejects(repairRepeatedEnding({ content: ending, chapters, chapterNumber: 2, signal: controller.signal,
    generate: async () => { controller.abort(); return { content: fresh }; } }), { name: 'AbortError' });
});

test('a clean addition can extend an old chapter whose published ending already repeats', async () => {
  const original = ending + '\n';
  const result = await repairRepeatedEnding({ content: original + fresh, chapters, chapterNumber: 2,
    minRewriteStart: original.length, generate() { assert.fail('must not rewrite published prose'); } });
  assert.equal(result.content, original + fresh);
  assert.equal(result.report, null);
});

// 构造"远端重复"场景：20 章历史，只有第 1 章的收尾是长句收尾，其余章内容
// 互不相同（每章用独特标记循环填充，避免章节之间相互近似干扰检测）。
const farEnding = '广播响过第三遍时，沈青仍站在封闭车站的闸机旁，手里捏着一张没有日期的车票，检票员把油灯放上桌面，低头对照那本停在昨晚的登记簿，等她亲口报出一位已经没人记得的乘客。';
const farParaphrased = farEnding.replace('沈青', '许眠').replace('捏着', '握着').replace('低头', '俯身').replace('一位', '那个');
function buildFarHistory() {
  return [{ chapterNumber: 1, content: '首章独有正文。'.repeat(400) + farEnding }]
    .concat(Array.from({ length: 18 }, (_, index) => ({
      chapterNumber: index + 2,
      content: `第${index + 2}章无关剧情推进，人物各自行动。`.repeat(220),
    })));
}

test('focus chapters extend the near-repeat detection beyond the fixed window', () => {
  const farHistory = buildFarHistory();
  const newChapter = fresh.repeat(60) + farParaphrased;
  // 默认窗口只看最近 5 章（16-19 章），远端第 1 章的近似复用不命中。
  assert.equal(detectRepeatedEnding(newChapter, farHistory, 20), null);
  // 本章回收了第 1 章埋设的伏笔（focus=[1]）后，近似检测覆盖第 1 章。
  const match = detectRepeatedEnding(newChapter, farHistory, 20, 0, [1]);
  assert.equal(match?.chapterNumber, 1);
  assert.equal(match?.approximate, true);
  assert.throws(() => assertDistinctEnding(newChapter, farHistory, 20, 0, [1]), { code: 'CHAPTER_ENDING_REPEATED' });
});

test('focus chapters enter the writer-facing ending history without duplicating the window', () => {
  const farHistory = buildFarHistory();
  const history = buildEndingHistory(farHistory, 20, [1]);
  assert.match(history, /第1章已用收尾（本章回收了它埋设的伏笔，其收尾尤其禁止复用）/);
  assert.match(history, /第19章已用收尾/);
  // 每章只出现一次：第 16-19 章来自固定窗口，第 1 章来自 focus。
  assert.equal(history.match(/第1章已用收尾/g)?.length, 1);
  const inWindowHistory = buildEndingHistory(farHistory, 20, [16, 17, 18, 19]);
  assert.equal(inWindowHistory.match(/第17章已用收尾/g)?.length, 1);
  // focus 上限 8 章，输入再多也不会让提示无限膨胀。
  const capped = buildEndingHistory(farHistory, 20, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  assert.ok(capped.length < 4000);
});

test('repair detection and recheck follow the focus chapters too', async () => {
  const farHistory = buildFarHistory();
  const prefix = '本章独有的前部正文。'.repeat(250) + '保留本行序号甲。\n\n';
  const calls = [];
  const result = await repairRepeatedEnding({ content: prefix + farParaphrased, chapters: farHistory, chapterNumber: 20,
    focusChapterNumbers: [1],
    generate: async prompt => { calls.push(prompt); return { content: fresh }; } });
  assert.equal(calls.length, 1);
  assert.equal(result.report.sourceChapter, 1);
  assert.match(calls[0], /禁止复用/);
  assert.equal(result.content, prefix + fresh);
});
