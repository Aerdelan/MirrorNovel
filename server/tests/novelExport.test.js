const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const express = require('express');
const jwt = require('jsonwebtoken');

const serverRoot = path.join(__dirname, '..');
process.env.JWT_SECRET = process.env.JWT_SECRET || 'export-test-secret';

function mockModule(relativePath, exports) {
  const filename = require.resolve(path.join(serverRoot, relativePath));
  require.cache[filename] = { id: filename, filename, loaded: true, exports, children: [], paths: [] };
}

const state = { novels: [] };
mockModule('models/Novel.js', {
  find: async query => state.novels.filter(novel => query._id.$in.includes(String(novel._id)) && String(novel.userId) === String(query.userId)),
});
mockModule('models/User.js', { findById: () => ({ select: async () => ({ _id: 'user-1', nickname: '导出测试' }) }) });
mockModule('middleware/auth.js', (req, _res, next) => { req.userId = 'user-1'; req.user = { nickname: '导出测试' }; next(); });

const router = require('../routes/novel.js');
const app = express();
app.use(express.json());
app.use('/api/novel', router);

let server, base;
test.before(async () => {
  await new Promise(resolve => { server = app.listen(0, () => resolve()); });
  base = `http://127.0.0.1:${server.address().port}`;
});
test.after(() => new Promise(resolve => server.close(resolve)));

const token = () => jwt.sign({ userId: 'user-1' }, process.env.JWT_SECRET, { expiresIn: '1h' });
const novelRow = () => ({
  _id: 'n1', userId: 'user-1', title: '导出测试书', novelTypeName: '玄幻', protagonistName: '甲',
  worldSetting: '', currentWordCount: 4, targetWordCount: 100, status: 'completed',
  chapters: [{ chapterNumber: 1, title: '第一章', content: '正文内容', wordCount: 4 }],
  toObject() { return { ...this, chapters: this.chapters.map(ch => ({ ...ch })) }; },
});

test('GET export rejects anonymous requests', async () => {
  const response = await fetch(`${base}/api/novel/export?ids=n1`);
  assert.equal(response.status, 401);
  assert.equal((await response.json()).message, '未登录');
});

test('GET export accepts the Authorization header used by the desktop and web shelf', async () => {
  state.novels = [];
  const response = await fetch(`${base}/api/novel/export?ids=n1`, { headers: { Authorization: `Bearer ${token()}` } });
  assert.equal(response.status, 404);
  assert.equal((await response.json()).message, '未找到可导出的书籍');
});

test('GET export still accepts the query token used by mobile browsers', async () => {
  state.novels = [];
  const response = await fetch(`${base}/api/novel/export?ids=n1&token=${encodeURIComponent(token())}`);
  assert.equal(response.status, 404);
});

test('GET export reports expired credentials instead of exporting', async () => {
  const expired = jwt.sign({ userId: 'user-1' }, process.env.JWT_SECRET, { expiresIn: '-1h' });
  const response = await fetch(`${base}/api/novel/export?ids=n1`, { headers: { Authorization: `Bearer ${expired}` } });
  assert.equal(response.status, 401);
  assert.equal((await response.json()).message, '登录已过期');
});

test('POST export streams a zip for a completed book', async () => {
  state.novels = [novelRow()];
  const response = await fetch(`${base}/api/novel/export`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token()}` },
    body: JSON.stringify({ novelIds: ['n1'] }),
  });
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /application\/zip/);
  const bytes = Buffer.from(await response.arrayBuffer());
  assert.equal(bytes.subarray(0, 2).toString(), 'PK');
  assert.ok(bytes.length > 200);
});

test('POST export without ids is a 400, not an empty archive', async () => {
  state.novels = [novelRow()];
  const response = await fetch(`${base}/api/novel/export`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({}),
  });
  assert.equal(response.status, 400);
});