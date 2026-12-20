// Retry only a provider stream that explicitly returned a recoverable prefix.
// Never restart a chapter, retry a failed commit, or turn Pause into new work.
function waitForRetry(ms, signal) {
  return new Promise((resolve, reject) => {
    const abort = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      const error = new Error('生成已暂停');
      error.name = 'AbortError';
      reject(error);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', abort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
  });
}

// Normalize prose for replay matching: whitespace and quote marks are dropped
// so a re-narrated passage with re-flowed punctuation still compares equal.
function normalizeProse(text) {
  return String(text || '').replace(/[\s“”‘’「」『』"]/g, '');
}

function splitSentences(buffer) {
  // lookbehind split 在字符串末尾不产生空串:若最后一项以句末标点结尾,
  // 它本身就是完整句子,不能当成残句留在缓冲里(否则收尾时会被静默吞掉)。
  const parts = String(buffer).split(/(?<=[。！？!?…])/);
  if (!parts.length) return { sentences: [], rest: '' };
  const last = parts[parts.length - 1];
  if (last === '') return { sentences: parts.slice(0, -1).filter(Boolean), rest: '' };
  if (/[。！？!?…]$/.test(last)) return { sentences: parts.filter(Boolean), rest: '' };
  return { sentences: parts.slice(0, -1).filter(Boolean), rest: last };
}

function isRetryableProviderFailure(error) {
  const status = Number(error?.statusCode) || 0;
  if (error?.code === 'AI_PROVIDER_QUOTA' || [400, 401, 403, 404, 402].includes(status)) return false;
  if ([408, 409, 425, 429].includes(status) || status >= 500) return true;
  return /timeout|timed\s*out|超时|fetch failed|network (?:error|request failed)|connection (?:reset|closed|refused)|ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|socket hang up|terminated|stream (?:error|reset|closed)/i
    .test(String(error?.message || ''));
}

// A resumed stream can replay the end of the existing draft. Two layers:
// 1) exact suffix match consumes a byte-identical replay (preferred, precise);
// 2) when exact matching fails, a resumed model may still re-narrate prose
//    already in the draft with slightly different wording. Sentence-level
//    suppression then drops those replayed sentences for a bounded head of
//    the continuation instead of appending them as duplicated paragraphs.
function createChapterContinuationWriter(draft, onChunk) {
  const source = String(draft || '');
  const tail = source.slice(-6000);
  const minimum = 32;
  let prefix = '';
  let pending = tail.length >= minimum;
  let candidates;
  let overlap = 0;
  let added = '';

  // Replay-suppression state (layer 2)
  const REPLAY_SCAN_LIMIT = 3000;
  const REPLAY_SENTENCE_MIN = 10;
  let suppress = false;
  let suppressBuf = '';
  let suppressScanned = 0;
  let sourceNorm = null;
  // 断点若切在句子中间(草稿尾不是句末标点),重放残留的第一段是上一句的
  // 延续——即使它逐字存在于草稿其他位置(相同句式的公共后缀),也必须透传,
  // 否则会吞掉残句补齐。
  let suppressSkipFirstSegment = false;

  function ensureSourceNorm() {
    if (sourceNorm === null) sourceNorm = normalizeProse(source);
    return sourceNorm;
  }

  function forward(text) {
    if (!text) return;
    onChunk?.(text);
    added += text;
  }

  function flushSuppression(text) {
    suppress = false;
    suppressBuf = '';
    if (text) forward(text);
  }

  function handleSuppressed(chunk) {
    suppressBuf += chunk;
    if (suppressScanned + suppressBuf.length > REPLAY_SCAN_LIMIT) {
      flushSuppression(suppressBuf);
      return;
    }
    const { sentences, rest } = splitSentences(suppressBuf);
    if (!sentences.length) return;
    const source = ensureSourceNorm();
    let index = 0;
    if (suppressSkipFirstSegment) {
      // 残句延续:第一段不判重,直接透传,从第二句开始抑制。
      suppressSkipFirstSegment = false;
      index = 1;
      forward(sentences[0]);
    }
    for (let i = index; i < sentences.length; i++) {
      const norm = normalizeProse(sentences[i]);
      suppressScanned += sentences[i].length;
      if (norm.length >= REPLAY_SENTENCE_MIN && source.includes(norm)) continue;
      // First genuinely new sentence: forward everything not yet dropped
      // (this sentence, later sentences and the unfinished tail) in one go.
      const pending = sentences.slice(i).join('') + rest;
      suppressBuf = '';
      suppress = false;
      if (pending) forward(pending);
      return;
    }
    suppressBuf = rest;
  }

  function finish(interrupted = false) {
    if (pending) {
      pending = false;
      // On a second interruption the stream may end in the middle of a replay,
      // before we have reached the end of the saved draft.
      const replayOnly = interrupted && prefix.length >= minimum && candidates?.length;
      const rest = prefix.slice(replayOnly ? prefix.length : overlap);
      prefix = '';
      if (!interrupted && rest) {
        // Exact replay never matched: switch to sentence-level suppression
        // instead of blind forwarding (the real-world duplicate-paragraph bug).
        suppress = true;
        // 断点切在句子中间时,重放残留的第一段是上一句的延续,不能判重。
        suppressSkipFirstSegment = !/[。！？!?…”』」]$/.test(source.trimEnd());
        handleSuppressed(rest);
      } else if (rest) {
        forward(rest);
      }
      return added;
    }
    if (suppress && interrupted) {
      // Interrupted mid-suppression: forward whatever has not been judged yet.
      flushSuppression(suppressBuf);
    }
    return added;
  }

  return {
    write(chunk) {
      if (!pending) {
        if (suppress) handleSuppressed(chunk);
        else forward(chunk);
        return;
      }
      prefix += chunk;
      if (prefix.length < minimum) return;
      if (!candidates) {
        candidates = [];
        const anchor = prefix.slice(0, minimum);
        for (let at = tail.indexOf(anchor); at !== -1; at = tail.indexOf(anchor, at + 1)) {
          candidates.push(at);
        }
      }
      candidates = candidates.filter(at => {
        const suffix = tail.slice(at);
        if (prefix.length < suffix.length) return suffix.startsWith(prefix);
        if (prefix.startsWith(suffix)) overlap = Math.max(overlap, suffix.length);
        return false;
      });
      if (!candidates.length) finish();
    },
    finish,
  };
}

async function recoverChapterStream({ generate, readDraft, checkpoint, signal, onRetry,
  maxResumes = 2, retryTransientUntilSignal = false, wait = waitForRetry }) {
  for (let attempt = 0; ; attempt++) {
    if (signal?.aborted) {
      const error = new Error('生成已暂停');
      error.name = 'AbortError';
      throw error;
    }
    const prefix = String(readDraft() || '');
    try {
      return await generate(prefix);
    } catch (error) {
      // A failed checkpoint/lease must stop this writer, even if the provider
      // error itself could be retried. No second writer can race a lost lease.
      await checkpoint('writing_interrupted');
      const draft = String(readDraft() || '');
      const hasProgress = draft.length > prefix.length && draft.startsWith(prefix);
      const resumablePrefix = error?.resumable === true && hasProgress;
      // 没有任何新正文的传输错误重试只会重复同一请求（empty progress 不得
      // 再次发起生成）；传输错误重试与 resumable 前缀一样要求草稿确实增长。
      const retryableTransport = isRetryableProviderFailure(error) && hasProgress;
      const overBudget = attempt >= maxResumes && !(retryTransientUntilSignal && isRetryableProviderFailure(error));
      if (signal?.aborted || (!resumablePrefix && !retryableTransport) || overBudget
        || !draft.startsWith(prefix)) throw error;
      onRetry?.({ attempt: attempt + 1, maxResumes, draftLength: draft.length });
      await wait(Math.min(30000, 1000 * (2 ** attempt)), signal);
    }
  }
}

module.exports = { recoverChapterStream, createChapterContinuationWriter };
