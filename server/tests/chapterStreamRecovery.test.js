const test = require('node:test');
const assert = require('node:assert/strict');
const { recoverChapterStream, createChapterContinuationWriter } = require('../services/chapterStreamRecovery');
const interrupted = () => Object.assign(new Error('connection reset'), { resumable: true });

test('a dropped provider stream checkpoints and continues the exact prefix, without restarting the chapter', async () => {
  let draft = '恢复前已保存的开头。';
  const prefixes = [], saved = [], notices = [];
  const result = await recoverChapterStream({
    readDraft: () => draft,
    generate: async prefix => {
      prefixes.push(prefix);
      if (prefixes.length === 1) { draft += '掉线前的新正文。'; throw interrupted(); }
      draft += '恢复后的后文。'; return { content: '恢复后的后文。' };
    },
    checkpoint: async phase => saved.push([phase, draft]),
    onRetry: event => notices.push(event), wait: async () => {},
  });
  assert.deepEqual(prefixes, ['恢复前已保存的开头。', '恢复前已保存的开头。掉线前的新正文。']);
  assert.equal(draft, '恢复前已保存的开头。掉线前的新正文。恢复后的后文。');
  assert.equal(result.content, '恢复后的后文。');
  assert.deepEqual(saved, [['writing_interrupted', prefixes[1]]]);
  assert.equal(notices.length, 1);
});

test('repeated interruptions have a bounded retry budget and preserve the last draft', async () => {
  let draft = '', calls = 0, writes = 0;
  await assert.rejects(recoverChapterStream({ readDraft: () => draft,
    generate: async () => { calls++; draft += '新正文。'; throw interrupted(); },
    checkpoint: async () => writes++, wait: async () => {},
  }), /connection reset/);
  assert.equal(calls, 3); assert.equal(writes, 3); assert.equal(draft, '新正文。'.repeat(3));
});

test('empty progress, permanent errors and lost leases never initiate another generation', async () => {
  for (const kind of ['empty', 'permanent', 'lease']) {
    let calls = 0, draft = '已有草稿。';
    await assert.rejects(recoverChapterStream({ readDraft: () => draft,
      generate: async () => { calls++; if (kind !== 'empty') draft += '新片段。'; throw kind === 'permanent' ? new Error('invalid API key') : interrupted(); },
      checkpoint: async () => { if (kind === 'lease') throw new Error('stale lease'); }, wait: async () => {},
    }), kind === 'lease' ? /stale lease/ : kind === 'permanent' ? /invalid API key/ : /connection reset/);
    assert.equal(calls, 1);
  }
});

test('Pause interrupts the recovery backoff instead of resubmitting a chapter', async () => {
  const controller = new AbortController(); let draft = '', calls = 0;
  const promise = recoverChapterStream({ signal: controller.signal, readDraft: () => draft,
    generate: async () => { calls++; draft += '已生成内容。'; throw interrupted(); },
    checkpoint: async () => {}, onRetry: () => controller.abort(),
  });
  await assert.rejects(promise, error => error.name === 'AbortError');
  assert.equal(calls, 1); assert.equal(draft, '已生成内容。');
});

test('a resumed stream that re-narrates older prose drops replayed sentences and keeps new ones', () => {
  // 草稿 > 6000 字,让早期句子落在尾匹配窗口之外——复述这些句子时
  // 精确尾匹配必然失败,必须由句级抑制兜底。
  const filler = Array.from({ length: 400 }, (_, i) => `第${i + 1}号占位句子内容,重复填充以增加草稿长度。`).join('');
  const draft = `老魏翻开本子记录编号。老魏从账本里抬起头来。他把卡片塞回了口袋,顺手合上本子。${filler}`;
  assert.ok(draft.length > 6000);
  const out = [];
  const writer = createChapterContinuationWriter(draft, c => out.push(c));
  // 精确尾匹配失败(开头 32 字在尾 6000 中不存在)→ 进入句级抑制
  writer.write('他把卡片塞回了口袋,顺手合上本子。老魏从账本里抬起头来。');
  writer.write('这是一句全新推进的剧情。');
  writer.finish();
  const text = out.join('');
  assert.equal(text, '这是一句全新推进的剧情。');
});

test('replay suppression forwards everything once real new prose starts flowing', () => {
  const filler = Array.from({ length: 400 }, (_, i) => `第${i + 1}号占位句子内容,重复填充以增加草稿长度。`).join('');
  const draft = `开头铺垫。${filler}结尾落点。`;
  const out = [];
  const writer = createChapterContinuationWriter(draft, c => out.push(c));
  writer.write('全新的开场。');
  writer.write('后续全部是新剧情,不存在任何复述,不能被误杀。');
  writer.finish();
  assert.equal(out.join(''), '全新的开场。后续全部是新剧情,不存在任何复述,不能被误杀。');
});

test('exact byte-identical replay is still consumed by the suffix matcher, not the sentence filter', () => {
  const head = '已保存的前半段正文。';
  const replayed = '掉线前的最后几句,保持逐字一致以便重放匹配。';
  const draft = head + replayed;
  const out = [];
  const writer = createChapterContinuationWriter(draft, c => out.push(c));
  writer.write(replayed);
  writer.write('恢复后的新正文。');
  writer.finish();
  assert.equal(out.join(''), '恢复后的新正文。');
});
