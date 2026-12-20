const PHASES = {
  preparing: '检查创作设置',
  saving_novel: '保存新作品',
  starting_job: '初始化生成任务',
  research: '联网取材',
  outline: '保存或生成大纲',
  blueprint: '初始化故事蓝图',
  chapter_plan: '制定章节计划',
  creative_state: '初始化章节执行计划',
};

function redactError(value) {
  return String(value || '')
    .replace(/\bsk[-_][A-Za-z0-9_-]+/g, '[REDACTED]')
    .replace(/Bearer\s+\S+/gi, 'Bearer [REDACTED]')
    .replace(/((?:["']?(?:api[_-]?key|password|authorization)["']?)\s*[=:]\s*["']?)[^\s,;"']+/gi, '$1[REDACTED]')
    .replace(/([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+:[^\s/@]+@/gi, '$1[REDACTED]@');
}

function describeProviderFailure(error, fallback = '模型服务请求失败') {
  const status = Number(error?.statusCode) || 0;
  if (error?.failureSource === 'provider_network') {
    return `当前模型线路连接超时或中断（${redactError(error.message || '网络连接失败')}）。这通常由模型服务商线路、代理或网络波动引起，不代表 MirrorNovel 平台服务故障。系统已保留当前章节草稿，请检查模型线路后继续。`;
  }
  if (status === 429) return `模型服务商触发了频率限制（HTTP 429）。请稍后重试或调整模型线路。${error?.message ? `服务商信息：${redactError(error.message)}` : ''}`;
  if (status >= 500) return `模型服务商返回服务器错误（HTTP ${status}），这表示当前模型线路上游暂时异常。${error?.message ? redactError(error.message) : '请稍后重试。'}`;
  if (status === 401 || status === 403) return `模型服务商拒绝了认证（HTTP ${status}），请检查该模型线路的 API Key 和权限。`;
  if (status === 402 || error?.code === 'AI_PROVIDER_QUOTA') return `模型服务商额度不足，请检查该线路的账户余额或调用额度。${error?.message ? `服务商信息：${redactError(error.message)}` : ''}`;
  return redactError(error?.message || fallback);
}

function describeGenerationFailure(error, phase, errorId) {
  const busy = error?.code === 'GENERATION_LEASE_BUSY';
  const database = /^(Mongo|Mongoose)/.test(error?.name || '');
  const validation = error?.name === 'ValidationError' || error?.name === 'CastError';
  const reason = busy ? '这部小说正在另一项任务中生成，请先暂停或稍后再试'
    : error?.isApiError ? describeProviderFailure(error)
      : validation ? '创作设置无法保存，请检查所选类型和写作风格'
        : database ? '作品数据库暂时不可用，请稍后重试'
          : '服务端处理失败，需要查看对应错误日志';
  return {
    status: busy ? 409 : error?.isApiError ? 503 : validation ? 400 : 500,
    message: `${PHASES[phase] || PHASES.preparing}失败：${reason}（错误编号：${errorId}）`,
    phase,
    errorId,
  };
}

function describeChapterFailure(error, fallback) {
  if (error?.code === 'SEMANTIC_MEMORY_REQUIRED') {
    return '剧情语义记忆更新未成功，生成已暂停。已写章节与上一版记忆已保留，稍后继续会从记忆更新处重试。';
  }
  if (error?.code === 'CHAPTER_ENDING_REPEATED') {
    return `检测到章末与第${Number(error.repetition?.chapterNumber) || '?'}章大段重复，自动修订未通过，已暂停生成。已完成章节保持不变，草稿已保留，可重新编辑或继续生成重试`;
  }
  if (error?.code === 'CHAPTER_OPENING_REPEATED') {
    return `检测到开头与第${Number(error.repetition?.chapterNumber) || '?'}章大段重复，自动修订未通过。生成已暂停，草稿已保留。`;
  }
  if (['ENDING_HOOKS_UNRESOLVED', 'CHAPTER_PROGRESS_BLOCKED'].includes(error?.code)) return redactError(error.message);
  if (error?.code === 'CHAPTER_CONTRACT_BLOCKED') {
    return `章节校验未通过：${redactError((error.commitAudit?.blockers || []).join('；') || error.message)}。草稿已保留，可调整设置后继续`;
  }
  return error?.isApiError ? describeProviderFailure(error, fallback) : fallback;
}

module.exports = { describeGenerationFailure, describeChapterFailure, describeProviderFailure, redactError };
