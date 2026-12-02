const test = require('node:test');
const assert = require('node:assert/strict');
const { removeDuplicateParagraphs } = require('../services/chapterToolchain');

// 两个不同的补足后缀:避免"跨段相同后缀"被重复率统计计入,
// 让每个测试只考察它真正想考察的行为。
function pad(paragraph) {
  return paragraph + '随后两人沿着水库大坝走向废弃的泵房深处,把每一处缝隙都重新检查了一遍才离开,又把沿途的标签逐一核对归档,直到天色完全暗下来才返回营地,顺手把门后的铁栓也重新插好。';
}
function pad2(paragraph) {
  return paragraph + '另一些人留在闸站里清点登记册,把当夜的出入记录逐条誊写到新的表格上,再按编号装订成册送去备份。';
}

test('whole duplicate paragraphs are dropped keeping the first occurrence', () => {
  const text = [
    pad('B-7是种子库墙上的编号,背面还有一行手写的字。'),
    pad('他把卡片塞回了口袋,顺手把本子合上。'),
    pad('他抬头看了老魏一眼,对方没有说话。'),
    pad('B-7是种子库墙上的编号,背面还有一行手写的字。'),
    pad('他把卡片塞回了口袋,顺手把本子合上。'),
    pad('后来发生的新内容,不属于重复,也不会被剔除。'),
  ].join('\n');
  const report = {};
  const { text: cleaned, removed } = removeDuplicateParagraphs(text, report);
  assert.equal(removed, 2);
  assert.equal(report.duplicateParasRemoved, 2);
  assert.equal(cleaned, [
    pad('B-7是种子库墙上的编号,背面还有一行手写的字。'),
    pad('他把卡片塞回了口袋,顺手把本子合上。'),
    pad('他抬头看了老魏一眼,对方没有说话。'),
    pad('后来发生的新内容,不属于重复,也不会被剔除。'),
  ].join('\n'));
});

test('short paragraphs are never treated as duplicates', () => {
  const body = pad('这一段足够长,会被参与去重判断。');
  const text = ['好。', body, '好。', body, '好。'].join('\n');
  const { text: cleaned, removed } = removeDuplicateParagraphs(text, {});
  // "好。" 只有 2 个字,低于 6 字下限,三次出现都保留。
  assert.equal(removed, 1);
  assert.equal(cleaned.split(body).length - 1, 1);
  assert.equal((cleaned.match(/(^|\n)好。/g) || []).length, 3);
});

test('repetition ratio reports near-duplicate coverage without rewriting text', () => {
  const line = pad('他伸手把卡片拿起来凑近窗户,晨光照在卡片背面的坐标字符上清晰可辨。');
  const uniqueTail = pad2('随后两人沿着水库大坝走向废弃的泵房深处查看每一处缝隙。');
  const text = [line, uniqueTail, line].join('\n');
  const report = {};
  const { text: cleaned } = removeDuplicateParagraphs(text, report);
  // 两个 line 段落内容相同,应被整段去重;剩余正文无重复,比率应为 0。
  assert.equal(report.duplicateParasRemoved, 1);
  assert.equal(report.repetitionRatio, 0);
  assert.ok(cleaned.includes(uniqueTail));
  // 措辞近似(非整段相同)不会被改写,只反映在重复率里。
  const paraphrased = [line, uniqueTail, line.replace('凑近窗户', '贴近窗户')].join('\n');
  const nearReport = {};
  removeDuplicateParagraphs(paraphrased, nearReport);
  assert.equal(nearReport.duplicateParasRemoved, 0);
  assert.ok(nearReport.repetitionRatio > 0);
});

test('short inputs skip the cleanup entirely', () => {
  const report = {};
  const { text, removed, repetitionRatio } = removeDuplicateParagraphs('太短。', report);
  assert.equal(text, '太短。');
  assert.equal(removed, 0);
  assert.equal(repetitionRatio, 0);
});
