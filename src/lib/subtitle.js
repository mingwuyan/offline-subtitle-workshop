// 字幕后处理：移植 YaoFANGUK/video-subtitle-extractor 的「帧级 OCR → 相似度判同条 → 合并时间轴 → SRT」算法。
// Levenshtein ratio 与合并策略参考 backend/main.py 的 _remove_duplicate_subtitle / generate_subtitle_file。

export const DEFAULTS = {
  similarity: 0.80,      // VSE thresholdTextSimilarity = 80%
  minDuration: 1.0,      // 字幕最短显示秒数
  confidence: 0.55,      // 单行识别置信度下限
  sampleInterval: 1 / 3, // 采样间隔，用于补齐结束时间
  maxGap: 1.5,           // 超过此秒数无字幕视为断开，避免重复台词被误合并
};

// python-Levenshtein.ratio 定义：(lenA + lenB - editDistance) / (lenA + lenB)
export function levenshteinRatio(a, b) {
  if (a === b) return 1;
  const la = a.length, lb = b.length, sum = la + lb;
  if (!sum) return 1;
  if (!la || !lb) return 0;
  let prev = new Uint16Array(lb + 1), cur = new Uint16Array(lb + 1);
  for (let j = 0; j <= lb; j++) prev[j] = j;
  for (let i = 1; i <= la; i++) {
    cur[0] = i;
    const ca = a.charCodeAt(i - 1);
    for (let j = 1; j <= lb; j++) {
      const cost = ca === b.charCodeAt(j - 1) ? 0 : 1;
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost);
    }
    [prev, cur] = [cur, prev];
  }
  return (sum - prev[lb]) / sum;
}

// NFKC 归一化 + 去空格（全角空格会先被 NFKC 转成普通空格）
export function normalizeText(s) {
  return String(s || '').normalize('NFKC').replace(/\s+/g, '');
}

// 动态阈值：仅对 ≤2 字的极短文本放宽到 0.5（如「人民 / 入民」单字形近误识），
// ≥3 字一律使用完整阈值，避免「早上好 / 晚上好」这类不同短句被误合并。
// 对应 VSE config.py 注释：「对于短文本要求较低的阈值，对于长文本要求较高的阈值」
export function effectiveThreshold(base, len) {
  return len <= 2 ? Math.min(base, 0.5) : base;
}

// 将逐帧 OCR 记录合并为字幕条目。
// records: [{ time: 秒, text: 字符串, score?: 数字 }]，按 time 升序。
// 返回 [{ index, start, end, text }]。
export function mergeSubtitleFrames(records, opts = {}) {
  const o = { ...DEFAULTS, ...opts };
  const items = [];
  // 同时间戳合并多行（VSE _concat_content_with_same_frameno）
  const byTime = new Map();
  for (const r of records) {
    if (!r || !r.text || !isFinite(r.time)) continue;
    const t = Math.round(r.time * 1000) / 1000;
    const clean = String(r.text).normalize('NFKC').replace(/\s+/g, ' ').trim();
    if (!clean) continue;
    const key = String(t);
    if (!byTime.has(key)) byTime.set(key, { time: t, parts: [] });
    byTime.get(key).parts.push(clean);
  }
  for (const { time, parts } of byTime.values()) {
    items.push({ time, text: parts.join(' ') });
  }
  items.sort((a, b) => a.time - b.time);
  if (!items.length) return [];

  const out = [];
  let i = 0;
  while (i < items.length) {
    const start = items[i].time;
    const firstNorm = normalizeText(items[i].text);
    let j = i;
    while (j + 1 < items.length) {
      const next = items[j + 1];
      const nextNorm = normalizeText(next.text);
      // 空白间隔过长 → 强制断开（VSE 未处理此场景，移动端采样下必须补）
      if (next.time - items[j].time > o.maxGap) break;
      const thr = effectiveThreshold(o.similarity, Math.min(firstNorm.length, nextNorm.length));
      if (levenshteinRatio(firstNorm, nextNorm) < thr) break;
      j++;
    }
    // 取该段内去空格后最长的文本（VSE：淡入淡出/模糊时取最完整的一条）
    let best = items[i].text, bestLen = normalizeText(items[i].text).length;
    for (let k = i + 1; k <= j; k++) {
      const len = normalizeText(items[k].text).length;
      if (len > bestLen) { bestLen = len; best = items[k].text; }
    }
    // 结束时间：最后一条相似帧 + 一个采样间隔，且不超过下一条字幕起点（避免相邻字幕重叠）
    const nextStart = j + 1 < items.length ? items[j + 1].time : Infinity;
    let end = Math.min(items[j].time + o.sampleInterval, nextStart);
    if (end - start < o.minDuration) end = Math.min(start + o.minDuration, nextStart);
    out.push({ index: out.length + 1, start, end, text: best });
    i = j + 1;
  }
  return out;
}

export function formatSrtTime(sec) {
  const ms = Math.max(0, Math.round(sec * 1000));
  const h = Math.floor(ms / 3600000), m = Math.floor(ms / 60000) % 60,
        s = Math.floor(ms / 1000) % 60, r = ms % 1000;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')},${String(r).padStart(3, '0')}`;
}

export function toSrt(subs) {
  return subs.map((s, i) => `${i + 1}\n${formatSrtTime(s.start)} --> ${formatSrtTime(s.end)}\n${s.text}\n`).join('\n');
}

export function toTxt(subs) {
  return subs.map(s => s.text).join('\n') + (subs.length ? '\n' : '');
}

// 解析 SRT 文本回字幕列表，供用户手动微调后导出。
export function parseSrt(text) {
  const blocks = String(text || '').replace(/\r\n/g, '\n').trim().split(/\n\s*\n/);
  const out = [];
  const re = /^(\d+)\s*\n(\d{2}):(\d{2}):(\d{2}),(\d{3})\s*-->\s*(\d{2}):(\d{2}):(\d{2}),(\d{3})\s*\n([\s\S]*)$/;
  for (const b of blocks) {
    const m = b.match(re);
    if (!m) continue;
    const sec = (h, mi, s, ms) => +h * 3600 + +mi * 60 + +s + +ms / 1000;
    out.push({
      index: out.length + 1,
      start: sec(m[2], m[3], m[4], m[5]),
      end: sec(m[6], m[7], m[8], m[9]),
      text: m[10].trim(),
    });
  }
  return out;
}

// ROI 灰度缩略图（64×24），用于帧间差分跳过静止画面的 OCR。
// 多个 ROI 框：把每个框的灰度缩略图签名顺序拼接，任一框变化都会触发重新 OCR。
// 空列表表示全画面检测。
export function frameSignatures(canvas, rois) {
  const parts = rois.length ? rois.map(r => frameSignature(canvas, r)) : [frameSignature(canvas, null)];
  const size = parts.reduce((n, p) => n + (p ? p.length : 0), 0);
  const out = new Uint8Array(size || 1);
  let off = 0;
  for (const p of parts) if (p) { out.set(p, off); off += p.length; }
  return out;
}

export function frameSignature(canvas, roi) {
  let sx = roi ? Math.round(roi[0]) : 0, sy = roi ? Math.round(roi[1]) : 0;
  let sw = roi ? Math.round(roi[2]) : canvas.width, sh = roi ? Math.round(roi[3]) : canvas.height;
  if (roi) {
    // 选区允许拖到画面边缘之外，这里与画面求交，避免 drawImage 拉伸变形。
    const x0 = Math.max(0, sx), y0 = Math.max(0, sy);
    const x1 = Math.min(canvas.width, sx + sw), y1 = Math.min(canvas.height, sy + sh);
    sx = x0; sy = y0; sw = x1 - x0; sh = y1 - y0;
  }
  if (sw < 4 || sh < 4) return null;
  const W = 64, H = 24;
  const c = document.createElement('canvas');
  c.width = W; c.height = H;
  const ctx = c.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(canvas, sx, sy, sw, sh, 0, 0, W, H);
  const d = ctx.getImageData(0, 0, W, H).data;
  const out = new Uint8Array(W * H);
  for (let i = 0, j = 0; i < out.length; i++, j += 4) out[i] = (d[j] * 77 + d[j + 1] * 150 + d[j + 2] * 29) >> 8;
  return out;
}

// 归一化平均绝对差，0 = 完全相同，1 = 完全相反。
export function signatureDiff(a, b) {
  if (!a || !b || a.length !== b.length) return 1;
  let sum = 0;
  for (let i = 0; i < a.length; i++) sum += Math.abs(a[i] - b[i]);
  return sum / (a.length * 255);
}
