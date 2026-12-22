const mongoose = require('mongoose')

const referenceNovelSchema = new mongoose.Schema({
  userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  title: { type: String, required: true },
  novelType: { type: String, enum: ['normal', 'lightnovel'], default: 'normal' }, // normal=国产网文, lightnovel=轻小说
  // 分类路径：gender → mainCategory → subCategory → tags
  gender: { type: String, enum: ['male', 'female', 'unisex'], default: 'male' },
  mainCategory: { type: String, default: '' },
  subCategory: { type: String, default: '' },
  tags: [String],

  // AI 提取的风格信息
  styleProfile: { type: String, default: '' },        // 800-1000 字风格描述
  keyExcerpts: [{ type: String }],                      // 8-10 段精选片段
  writingCharacteristics: { type: String, default: '' }, // 写作特点分析
  vocabularyBank: [String],                             // 特色词汇
  chapterStructure: { type: String, default: '' },     // 章节结构描述

  // 轻小说文体维度：可执行的写法特征，与生成端轻小说契约同源（不含角色萌属性标签）
  lightNovel: {
    flavor: { type: String, enum: ['', 'jp_translation', 'cn_light', 'mixed'], default: '' },
    narrator: { type: String, default: '' },            // 人称与视点
    monologue: { type: String, default: '' },           // 内心独白与吐槽
    dialogueRatio: { type: String, default: '' },       // 对话与叙述比例
    paragraphRhythm: { type: String, default: '' },     // 段落与换行节奏
    addressSystem: { type: String, default: '' },       // 称呼体系
    onomatopoeia: { type: String, default: '' },        // 拟声拟态
    chapterTitlePattern: { type: String, default: '' }, // 章标题体例
    volumeArc: { type: String, default: '' },           // 卷弧线
    comedyRhythm: { type: String, default: '' },        // 吐槽与装傻节奏
    emotionExpression: { type: String, default: '' },   // 情绪外化方式
  },
  parseMode: { type: String, enum: ['json', 'text'], default: 'json' },
  distillCoverage: {
    totalChars: { type: Number, default: 0 },
    analyzedChars: { type: Number, default: 0 },
    blocks: { type: Number, default: 0 },
    totalBlocks: { type: Number, default: 0 },
    truncated: { type: Boolean, default: false },
  },

  // 原始文件信息
  originalFileName: { type: String, default: '' },
  originalLength: { type: Number, default: 0 },        // 原始文件字数
  aiProcessed: { type: Boolean, default: false },
  content: { type: String, default: '', select: false },
  status: { type: String, enum: ['uploaded', 'processing', 'ready', 'failed'], default: 'uploaded' },
  progress: { type: String, default: '' },
  error: { type: String, default: '' },
  tokenUsage: { type: mongoose.Schema.Types.Mixed, default: () => ({}) },
  qualityScore: { type: Number, default: 0, min: 0, max: 100 },

  // 下载统计（番茄导入专用）
  downloadStats: {
    totalChapters: { type: Number, default: 0 },     // 总章节数
    downloadedChapters: { type: Number, default: 0 }, // 成功下载数
    failedChapters: { type: Number, default: 0 },     // 失败数
    avgChapterLength: { type: Number, default: 0 },   // 平均每章字数
  },
}, { timestamps: true })

referenceNovelSchema.index({ userId: 1, title: 1, mainCategory: 1 }, { unique: true });
module.exports = mongoose.model('ReferenceNovel', referenceNovelSchema)
