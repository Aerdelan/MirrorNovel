// 张安的传奇:各章 writing 调用统计(只读)
const NID = '6b0fc48c52e93ffcf9353ed8';
const doc = db.novels.findOne({ _id: ObjectId(NID) }, { chapters: 1 });
(doc.chapters || []).forEach(ch => {
  const t = ch.qualityReport && ch.qualityReport.tokens;
  const w = t && t.byRole ? t.byRole.writing : null;
  printjson({
    ch: ch.chapterNumber,
    words: ch.wordCount,
    writingCalls: w ? w.calls : null,
    logicalCalls: w ? w.logicalCalls : null,
    failedCalls: w ? w.failedCalls : null,
    writingInput: w ? w.inputTokens : null,
    writingOutput: w ? w.outputTokens : null,
    totalReasoningChars: t ? t.reasoningChars : null,
  });
});
