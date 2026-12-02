// 张安的传奇:各章重复段统计(只读)
const NID = '6b0fc48c52e93ffcf9353ed8';
const doc = db.novels.findOne({ _id: ObjectId(NID) }, { chapters: 1 });
(doc.chapters || []).forEach(ch => {
  const text = ch.content || '';
  const paras = text.split(/\n+/).map(p => p.trim()).filter(p => p.length > 0);
  const seen = new Set();
  let dup = 0;
  paras.forEach(p => {
    const key = p.replace(/\s+/g, '');
    if (key.length >= 6 && seen.has(key)) dup++;
    if (key.length >= 6) seen.add(key);
  });
  const norm = text.replace(/\s+/g, '');
  const counts = new Map();
  for (let i = 0; i + 24 <= norm.length; i++) {
    const g = norm.slice(i, i + 24);
    counts.set(g, (counts.get(g) || 0) + 1);
  }
  let repeated = 0;
  counts.forEach(n => { if (n > 1) repeated += n - 1 });
  printjson({ ch: ch.chapterNumber, words: ch.wordCount, paras: paras.length, dupParas: dup, repetitionRatio: norm.length ? Number((repeated / norm.length).toFixed(3)) : 0 });
});
