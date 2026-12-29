// OpenAI 兼容 API 通用客户端：移植 IndexLettering（comic_translate_core/translation.py、
// translation_format.py、translation_context.py）的严格校验、降级协商、截断续传、脱敏与取消机制。
// 供字幕「AI 安全校正」与「AI 翻译」共用，避免两套调用逻辑各自出错。
// 默认完全离线；只有用户主动开启并填写自己的 API Key 才会发起网络请求。

export const API_DEFAULTS = {
  baseUrl: '',
  apiKey: '',
  model: '',
  batchSize: 20,
  maxBatchChars: 1200,
  maxContextEntries: 12,
  maxContextChars: 2400,
  timeoutMs: 90000,
  maxAttempts: 3,
};

export class LlmApiError extends Error {
  constructor(message, { fatal = false, status = 0 } = {}) {
    super(message);
    this.name = 'LlmApiError';
    this.fatal = fatal;
    this.status = status;
  }
}

// 与 translation.py 一致：日志与报错中绝不回显完整密钥。
export function safeKey(key) {
  const s = String(key || '');
  return s.length > 8 ? `${s.slice(0, 4)}...${s.slice(-4)}` : '***';
}

export function classifyHttpError(status, detail = '', service = 'AI') {
  if (status === 401 || status === 403) return '鉴权失败，请检查 API Key 是否有该模型权限';
  if (status === 402) return '账户余额不足，请充值或更换有额度的 API Key';
  if (status === 404) return '接口或模型不存在，请检查 Base URL 和模型名称';
  if (status === 429) return '请求过于频繁或额度不足，请稍后重试';
  if (status >= 500) return `${service}服务暂时不可用，原文已保留`;
  return detail ? `请求失败（HTTP ${status}）` : '请检查网络、Base URL 和模型名称';
}

// 移植 translation_format.py 的 object_pairs_hook：拒绝任何含重复键的 JSON。
// JSON.parse 的 reviver 无法区分重复键，因此先做一次轻量词法扫描。
export function assertNoDuplicateKeys(text) {
  const stack = [];
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    if (c === '"') {
      const start = i;
      i++;
      while (i < text.length) {
        if (text[i] === '\\') { i += 2; continue; }
        if (text[i] === '"') { i++; break; }
        i++;
      }
      let j = i;
      while (j < text.length && /\s/.test(text[j])) j++;
      const top = stack[stack.length - 1];
      if (top && top.obj && text[j] === ':') {
        const key = JSON.parse(text.slice(start, i));
        if (top.keys.has(key)) throw new LlmApiError(`JSON 包含重复字段 ${key}`);
        top.keys.add(key);
      }
      continue;
    }
    if (c === '{') { stack.push({ obj: true, keys: new Set() }); i++; continue; }
    if (c === '[') { stack.push({ obj: false, keys: null }); i++; continue; }
    if (c === '}' || c === ']') { stack.pop(); i++; continue; }
    i++;
  }
}

export function validateStringArray(items, field, expectedCount = null) {
  if (!Array.isArray(items) || items.some(x => typeof x !== 'string')) {
    throw new LlmApiError(`${field} 必须是字符串数组，不能包含 null、数字或对象`);
  }
  if (expectedCount !== null && items.length !== expectedCount) {
    throw new LlmApiError(`结果数量不匹配，需要 ${expectedCount} 条，实际 ${items.length} 条`);
  }
  return items;
}

// 从指定位置解析一个 JSON 字符串字面量，返回 [值, 结束下标]；遇到未闭合字符串返回 null。
function nextJsonString(s, start) {
  let i = start;
  if (s[i] !== '"') return null;
  i++;
  for (; i < s.length; i++) {
    const c = s[i];
    if (c === '\\') {
      if (i + 1 >= s.length) return null;
      i++;
    } else if (c === '"') {
      try { return [JSON.parse(s.slice(start, i + 1)), i + 1]; }
      catch { return null; }
    }
  }
  return null; // Unterminated string：响应被截断
}

// 严格 JSON 解析，仅抢救语法合法的截断前缀（供续传使用）。
export function parsePayloadResponse(content, field, { allowPartial = true } = {}) {
  if (typeof content !== 'string' || !content.trim()) throw new LlmApiError('响应为空');
  let cleaned = content.trim().replace(/^\ufeff/, '').trim();
  const fenced = cleaned.match(/^```(?:json)?\s*\n?([\s\S]*?)\n?```$/i);
  if (fenced) cleaned = fenced[1].trim();

  try {
    assertNoDuplicateKeys(cleaned);
    const data = JSON.parse(cleaned);
    if (!data || typeof data !== 'object' || Array.isArray(data) ||
        Object.keys(data).length !== 1 || !Object.prototype.hasOwnProperty.call(data, field)) {
      throw new LlmApiError(`JSON 顶层只能包含 ${field} 字段`);
    }
    return { items: validateStringArray(data[field], field), complete: true };
  } catch (e) {
    if (e instanceof LlmApiError) throw e;
    if (!allowPartial) throw new LlmApiError('响应不是合法 JSON');
  }

  const match = cleaned.match(new RegExp(`^\\{\\s*"${field}"\\s*:\\s*\\[`));
  if (!match) throw new LlmApiError('响应不是合法 JSON');
  let cursor = match[0].length, recovered = [];
  while (true) {
    while (cursor < cleaned.length && /\s/.test(cleaned[cursor])) cursor++;
    if (cursor >= cleaned.length) return { items: validateStringArray(recovered, field), complete: false };
    if (cleaned[cursor] !== '"') throw new LlmApiError('截断 JSON 的数组元素或分隔符无效');
    const parsed = nextJsonString(cleaned, cursor);
    if (!parsed) return { items: validateStringArray(recovered, field), complete: false };
    recovered.push(parsed[0]);
    cursor = parsed[1];
    while (cursor < cleaned.length && /\s/.test(cleaned[cursor])) cursor++;
    if (cursor >= cleaned.length) return { items: validateStringArray(recovered, field), complete: false };
    const sep = cleaned[cursor];
    if (sep === ']' && !cleaned.slice(cursor + 1).trim()) {
      return { items: validateStringArray(recovered, field), complete: false };
    }
    if (sep !== ',') throw new LlmApiError('截断 JSON 的数组元素或分隔符无效');
    cursor++;
  }
}

// 移植 translation_format.py 的响应格式协商：json_schema → json_object → prompt。
export const RESPONSE_MODES = ['json_schema', 'json_object', 'prompt'];

export function responseFormat(mode, count, field = 'corrections') {
  if (mode === 'prompt') return {};
  if (mode === 'json_object') return { response_format: { type: 'json_object' } };
  return {
    response_format: {
      type: 'json_schema',
      json_schema: {
        name: 'subtitle_result',
        strict: true,
        schema: {
          type: 'object',
          properties: { [field]: { type: 'array', items: { type: 'string' }, minItems: count, maxItems: count } },
          required: [field],
          additionalProperties: false,
        },
      },
    },
  };
}

export function unsupportedOption(error, ...names) {
  const status = error && error.status;
  if (typeof status === 'number' && status !== 400 && status !== 422) return false;
  const msg = String(error && (error.message || error)).toLowerCase();
  return names.some(n => msg.includes(n)) &&
    ['unsupported', 'not support', 'unknown', 'unrecognized', 'invalid', 'not allowed', '不支持', '不允许']
      .some(w => msg.includes(w));
}

export class ResponseFormatCapabilities {
  constructor() { this.levels = new Map(); }
  mode(endpoint, model) { return RESPONSE_MODES[this.levels.get(`${endpoint}|${model}`) || 0]; }
  downgrade(endpoint, model, rejected) {
    const key = `${endpoint}|${model}`;
    const level = Math.max(this.levels.get(key) || 0, RESPONSE_MODES.indexOf(rejected) + 1);
    this.levels.set(key, Math.min(level, RESPONSE_MODES.length - 1));
    return this.mode(endpoint, model);
  }
}

export function splitBatches(subs, { batchSize, maxBatchChars }) {
  const batches = [];
  let cur = [], chars = 0;
  for (let i = 0; i < subs.length; i++) {
    const len = String(subs[i].text || '').length;
    if (cur.length && (cur.length >= batchSize || chars + len > maxBatchChars)) {
      batches.push(cur); cur = []; chars = 0;
    }
    cur.push({ index: i, text: String(subs[i].text || '').trim() });
    chars += len;
  }
  if (cur.length) batches.push(cur);
  return batches;
}

// 组合外部取消信号与单次请求超时。
export function withTimeout(signal, ms, label = 'AI 请求超时') {
  const ac = new AbortController();
  const onAbort = () => ac.abort(signal.reason);
  if (signal) {
    if (signal.aborted) ac.abort(signal.reason);
    else signal.addEventListener('abort', onAbort, { once: true });
  }
  const timer = setTimeout(() => ac.abort(new LlmApiError(label)), ms);
  return {
    signal: ac.signal,
    cleanup() { clearTimeout(timer); if (signal) signal.removeEventListener('abort', onAbort); },
  };
}

// 单次请求：支持参数协商降级、严格 JSON 校验与截断前缀抢救。
export async function requestBatch(batch, cfg, {
  field, action, service, systemPrompt, contextPrompt, signal, capabilities,
}) {
  const base = cfg.baseUrl.replace(/\/+$/, '');
  const url = /\/chat\/completions$/i.test(base) ? base : `${base}/chat/completions`;
  let formatMode = capabilities.mode(base, cfg.model);
  let sendMaxTokens = true, sendThinkingDisabled = true;
  let lastError = null;

  for (let attempt = 0; attempt < 6; attempt++) {
    if (signal && signal.aborted) throw signal.reason || new LlmApiError('已取消');
    const numbered = batch.map((b, i) => `[${i}] ${b.text}`).join('\n');
    const userPrompt = `请严格按顺序${action}以下 ${batch.length} 条字幕，返回 {"${field}": [...]}，数组只能包含本次列出的 ${batch.length} 条结果：\n${numbered}` +
      (contextPrompt ? `\n\n${contextPrompt}` : `\n（本次未提供前文参考，请仅依据当前列表${action}）`);

    const body = {
      model: cfg.model,
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt },
      ],
      ...responseFormat(formatMode, batch.length, field),
    };
    if (sendMaxTokens) body.max_tokens = 4096;
    if (sendThinkingDisabled) body.extra_body = { thinking: { type: 'disabled' } };

    const timed = withTimeout(signal, cfg.timeoutMs, `${service}请求超时`);
    let res;
    try {
      res = await fetch(url, {
        method: 'POST',
        signal: timed.signal,
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cfg.apiKey}` },
        body: JSON.stringify(body),
      });
    } catch (e) {
      timed.cleanup();
      if (signal && signal.aborted) throw signal.reason || new LlmApiError('已取消');
      lastError = new LlmApiError(`${service}服务连接失败：${e.message || e}（若安卓端失败，请确认该接口允许跨域 CORS）`);
      continue;
    }
    let payload = null;
    try { payload = await res.json(); }
    catch { /* 非 JSON 响应 */ }
    timed.cleanup();

    if (!res.ok) {
      const detail = (payload && ((payload.error && (payload.error.message || payload.error)) || payload.message)) || '';
      const err = new LlmApiError(`${classifyHttpError(res.status, String(detail).slice(0, 200), service)}${String(detail).slice(0, 160)}`,
        { status: res.status, fatal: [401, 402, 403, 404].includes(res.status) });
      if (unsupportedOption(err, 'response_format', 'json_schema', 'json_object', 'minitems', 'maxitems')) {
        formatMode = capabilities.downgrade(base, cfg.model, formatMode);
        lastError = err;
        continue;
      }
      if (sendMaxTokens && unsupportedOption(err, 'max_tokens')) { sendMaxTokens = false; lastError = err; continue; }
      if (sendThinkingDisabled && unsupportedOption(err, 'thinking', 'extra_body')) { sendThinkingDisabled = false; lastError = err; continue; }
      throw err;
    }

    const choice = payload && Array.isArray(payload.choices) && payload.choices[0];
    if (!choice) throw new LlmApiError(`${service}接口未返回 choices`);
    const finishReason = String(choice.finish_reason || '');
    if (finishReason === 'content_filter') throw new LlmApiError(`${service}响应被服务端内容过滤，原文已保留`);
    if (choice.message && choice.message.refusal) throw new LlmApiError(`${service}模型拒绝了本次请求，原文已保留`);
    const text = choice.message && choice.message.content;
    try {
      const { items, complete } = parsePayloadResponse(text, field, { allowPartial: finishReason === 'length' });
      if (complete) {
        validateStringArray(items, field, batch.length);
        return items;
      }
      // 仅接受语法合法的截断前缀，剩余条目在下一轮请求中续处理。
      if (items.length > 0 && items.length < batch.length) return { partial: items };
    } catch (e) {
      if (e instanceof LlmApiError) lastError = e;
      else throw e;
    }
    const safePreview = String(text || '').replace(cfg.apiKey, '***').replace(/\s+/g, ' ').slice(0, 160);
    lastError = new LlmApiError(`${service}响应格式不合法：${(lastError && lastError.message) || 'JSON 校验失败'}（${safePreview || '空响应'}）`);
  }
  throw lastError || new LlmApiError(`${service}响应连续校验失败`);
}

// 分批执行：滚动上下文、截断续传、逐条安全校验、取消与进度回调。
// onItem(original, candidate) 必须返回 { text, accepted, reason }，由调用方实现安全阀门。
export async function runBatches(subs, cfg, {
  field, action, service, buildSystemPrompt, buildContextPrompt, onItem,
  ignoreReasons = [], signal, onProgress,
}) {
  const t0 = performance.now();
  if (!subs || !subs.length) return { subtitles: subs, stats: { changed: 0, rejected: 0, batches: 0, seconds: 0 } };
  if (!cfg.baseUrl.trim() || !cfg.apiKey.trim() || !cfg.model.trim()) {
    throw new LlmApiError(`${service} API 配置不完整：需要填写 Base URL、API Key 和模型名称`);
  }
  const capabilities = new ResponseFormatCapabilities();
  const batches = splitBatches(subs, cfg);
  const out = subs.map(s => ({ ...s }));
  const systemPrompt = buildSystemPrompt(cfg);
  let changed = 0, rejected = 0;
  const confirmed = []; // 已确认的前文，用于滚动上下文

  for (let bi = 0; bi < batches.length; bi++) {
    if (signal && signal.aborted) throw signal.reason || new LlmApiError('已取消');
    const batch = batches[bi];
    let remaining = batch, guard = 0;

    while (remaining.length && guard++ < cfg.maxAttempts) {
      // 续处理时也要刷新上下文，确保已确认的前文进入下一次请求。
      const contextPrompt = buildContextPrompt(confirmed, cfg);
      const result = await requestBatch(remaining, cfg, {
        field, action, service, systemPrompt, contextPrompt, signal, capabilities,
      });
      const used = result && result.partial ? result.partial : result;
      for (let i = 0; i < used.length; i++) {
        const target = out[remaining[i].index];
        const originalText = target.text;
        const check = onItem(originalText, used[i], cfg);
        target.text = check.text;
        if (check.accepted) changed++;
        else if (!ignoreReasons.includes(check.reason)) rejected++;
        // 上下文同时保留原文与已确认结果，供翻译生成 [原文, 译文] 对照。
        confirmed.push({ index: target.index, original: originalText, text: target.text });
      }
      remaining = remaining.slice(used.length);
      if (result && result.partial && onProgress) {
        onProgress(bi, batches.length, `响应被截断，正在续处理剩余条目…`);
      }
    }
    if (remaining.length) {
      // 续处理仍失败：保留原文，不阻塞整条字幕产出。
      for (const r of remaining) confirmed.push({ index: r.index, original: out[r.index].text, text: out[r.index].text });
      rejected += remaining.length;
    }
    if (onProgress) onProgress(bi + 1, batches.length);
  }
  return {
    subtitles: out,
    stats: { changed, rejected, batches: batches.length, seconds: (performance.now() - t0) / 1000 },
  };
}
