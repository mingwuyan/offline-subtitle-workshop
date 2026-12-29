// 语音 + 画面 OCR 联合校准（听看互校）：ASR 定时、OCR 定字形、过滤无语音对应的广告/水印。
// 思路参考开源项目：
//   ChenChen913/asr-transcription-skill（merge_sources.py 听看互校 + QC）
//   caojingzhi1015-bit/video-script-extractor（ASR/OCR 按时间轴匹配合并）
//   Chenfan2/dsh-bilibili-subtitles（广告/水印过滤与质量报告）
// 纯本地确定性后融合，不上传音视频，也不依赖额外模型。

import { levenshteinRatio } from './subtitle.js';

export const FUSION_DEFAULTS = {
  tolerance: 0.8,      // 两路时间轴的最大可匹配间隔（秒）
  textPolicy: 'ocr',   // 同语种：ocr 字形优先（纠同音/多音字）；asr 语音优先；both 差异过大时两路都留
  dropAds: true,       // 丢弃无语音对应的孤立 OCR 文案（广告/水印/角标）
  keepAsrOnly: false,  // 是否保留没有画面字幕的纯语音（默认只输出硬字幕）
  minDuration: 0.15,   // 融合后单条最短显示时长（保持 ASR 词级时间的精度，不强行拉长）
  crossLingual: false, // 跨语种（如日文音频 + 中文硬字幕）：只做时间轴校准，文字永远取 OCR
  timeSource: 'asr',   // 跨语种时间来源：asr 精确语音时间 / ocr 字幕时间 / union 两者并集
  mergeSimilar: true,  // 跨语种：合并相邻相似/重复的 OCR 字幕
  mergeThreshold: 0.78,
  translatedAsr: null, // 可选：AI 翻译后的 ASR 文本（仅辅助语义配对，不输出、不改最终文字）
};

const AD_RE = /(广告|推广|赞助|关注|点赞|订阅|扫码|二维码|微信|QQ群|淘宝|店铺|链接|免责|字幕组|转载|敬请期待|下集|福利|免费领取|立即购买|加群|热线|客服|https?:\/\/|www\.|\.com|\.cn)/i;
const CJK_RE = /[\u3040-\u30ff\u3400-\u9fff\uf900-\ufaff]/;
const LATIN_RE = /[a-z]/i;
const KANA_RE = /[\u3040-\u30ff]/g;
const HAN_RE = /[\u3400-\u9fff\uf900-\ufaff]/g;
const LATIN_ALL_RE = /[a-z]/gi;

export const isAdText = s => AD_RE.test(String(s || ''));

// 根据 OCR 文本粗略判断画面字幕语种：ja（含假名）/ zh（汉字为主）/ en（拉丁为主）/ unknown。
export function guessSubtitleLang(texts) {
  const s = (Array.isArray(texts) ? texts.filter(Boolean).join(' ') : String(texts || '')).normalize('NFKC');
  const kana = (s.match(KANA_RE) || []).length;
  const han = (s.match(HAN_RE) || []).length;
  const latin = (s.match(LATIN_ALL_RE) || []).length;
  if (kana >= 2 || (kana > 0 && kana / Math.max(1, kana + han) > 0.15)) return 'ja';
  if (han >= 2 && han >= latin) return 'zh';
  if (latin >= 2) return 'en';
  return 'unknown';
}

export function normText(s) {
  return String(s || '').normalize('NFKC')
    .replace(/[\s\p{P}\p{S}]+/gu, '')
    .toLowerCase();
}

const sameScript = (a, b) => (CJK_RE.test(a) && CJK_RE.test(b)) || (!CJK_RE.test(a) && !CJK_RE.test(b) && LATIN_RE.test(a) && LATIN_RE.test(b));

// 时间吻合度：0~1，-1 表示超过容差不能配对。
export function timeScore(a, b, tol) {
  const ov = Math.max(0, Math.min(a.end, b.end) - Math.max(a.start, b.start));
  const gap = Math.max(0, Math.max(a.start, b.start) - Math.min(a.end, b.end));
  if (gap > tol) return -1;
  const minLen = Math.max(0.15, Math.min(a.end - a.start, b.end - b.start));
  return Math.max(0, Math.min(1, ov / minLen - gap / (2 * tol)));
}

// 文本相似度：同音字/多音字会给出 0.25~0.4 的保底分（同语种 + 长度相近 + 时间吻合）。
export function textScore(a, b, tScore) {
  const na = normText(a.text), nb = normText(b.text);
  if (!na || !nb) return 0;
  if (na === nb) return 1;
  const lev = levenshteinRatio(na, nb);
  const lr = Math.min(na.length, nb.length) / Math.max(na.length, nb.length);
  const same = sameScript(na, nb) && lr >= 0.45 && tScore >= 0.3;
  return Math.max(lev, same ? 0.35 : 0);
}

// 合并相邻、时间接近且文字高度相似（或互相包含）的 OCR 条目，消除 OCR 抖动切碎与重复行。
export function mergeOcrDuplicates(list, { threshold = 0.78, maxGap = 0.9 } = {}) {
  const src = list.map(s => ({ ...s })).sort((a, b) => a.start - b.start);
  const out = [];
  for (const s of src) {
    const prev = out[out.length - 1];
    if (prev) {
      const gap = Math.max(0, s.start - prev.end);
      const ov = Math.max(0, Math.min(prev.end, s.end) - Math.max(prev.start, s.start));
      const na = normText(prev.text), nb = normText(s.text);
      const sim = na === nb ? 1 : levenshteinRatio(na, nb);
      const contained = na && nb && Math.min(na.length, nb.length) >= 2 && (na.includes(nb) || nb.includes(na));
      if (gap <= maxGap && (ov > 0 || gap <= 0.4) && (sim >= threshold || contained)) {
        prev.start = Math.min(prev.start, s.start);
        prev.end = Math.max(prev.end, s.end);
        if (s.text.length > prev.text.length) prev.text = s.text;
        continue;
      }
    }
    out.push(s);
  }
  return out;
}

// 语音覆盖带：把所有 ASR 区间按间隔合并后向两侧扩展容差，用来判断画面文字是否「有台词」。
function speechBands(asr, tol) {
  const bands = [];
  for (const s of asr.slice().sort((a, b) => a.start - b.start)) {
    const a = s.start - tol, b = s.end + tol;
    if (bands.length && a <= bands[bands.length - 1][1]) bands[bands.length - 1][1] = Math.max(bands[bands.length - 1][1], b);
    else bands.push([a, b]);
  }
  return bands;
}

const inBands = (bands, s) => bands.some(([a, b]) => s.start < b && s.end > a);

function nearestAsr(asr, s) {
  let best = null, bestGap = Infinity;
  for (const item of asr) {
    const gap = Math.max(0, Math.max(item.start - s.end, s.start - item.end));
    if (gap < bestGap) { bestGap = gap; best = item; }
  }
  return best ? { item: best, gap: bestGap } : null;
}

function timeBounds(A, O, mode) {
  if (mode === 'ocr') return [O.start, O.end];
  if (mode === 'union') return [Math.min(A.start, O.start), Math.max(A.end, O.end)];
  return [A.start, A.end]; // 默认：ASR 精确语音时间
}

// 跨语种时间轴校准：音频语言 ≠ 画面字幕语言（如日漫日语对白 + 中文字幕）。
// 不做字符级互校（不同语种无法比字），只用 ASR 语音时间给 OCR 字幕定时、去广告、合并相似；
// 若提供 translatedAsr（AI 把语音译成画面语言后的文本），仅用于语义级配对，最终文字仍取 OCR。
function fuseCrossLingual(ocr, asr, o) {
  const merged = o.mergeSimilar ? mergeOcrDuplicates(ocr, { threshold: o.mergeThreshold }) : ocr;
  const alignAsr = Array.isArray(o.translatedAsr) && o.translatedAsr.length === asr.length ? o.translatedAsr : null;
  const edges = [];
  for (let i = 0; i < asr.length; i++) {
    for (let j = 0; j < merged.length; j++) {
      const t = timeScore(asr[i], merged[j], o.tolerance);
      if (t < 0) continue;
      const x = alignAsr && alignAsr[i] ? textScore({ text: alignAsr[i] }, merged[j], t) : 0;
      edges.push({ i, j, score: t + 0.35 * x, t, x });
    }
  }
  edges.sort((a, b) => b.score - a.score);
  const usedAsr = new Set(), usedOcr = new Set(), pairs = [];
  for (const e of edges) {
    if (usedAsr.has(e.i) || usedOcr.has(e.j)) continue;
    usedAsr.add(e.i); usedOcr.add(e.j);
    pairs.push(e);
  }
  pairs.sort((a, b) => asr[a.i].start - asr[b.i].start);

  const out = [];
  let timeAligned = 0, adFiltered = 0, unmatchedOcr = 0;
  const push = (start, end, text) => {
    const clean = String(text || '').replace(/\s+/g, ' ').trim();
    if (!clean) return;
    let s = Math.max(0, start), e = Math.max(s + o.minDuration, end);
    if (out.length && out[out.length - 1].end > s) {
      const prev = out[out.length - 1];
      if (prev.end - s > 0.05) prev.end = Math.max(prev.start + 0.08, s - 0.01);
    }
    out.push({ start: s, end: e, text: clean });
  };

  for (const p of pairs) {
    const [s, e] = timeBounds(asr[p.i], merged[p.j], o.timeSource);
    push(s, e, merged[p.j].text); // 文字永远取画面 OCR
    timeAligned++;
  }
  const bands = speechBands(asr, o.tolerance);
  for (let j = 0; j < merged.length; j++) {
    if (usedOcr.has(j)) continue;
    const O = merged[j];
    if (!o.dropAds) { push(O.start, O.end, O.text); continue; }
    if (inBands(bands, O)) {
      // 落在语音覆盖带内，说明是有台词的字幕，只是未能一对一配对（字幕切分与语音分句不同）
      const near = nearestAsr(asr, O);
      const [s, e] = near && o.timeSource !== 'ocr' ? timeBounds(near.item, O, o.timeSource) : [O.start, O.end];
      push(s, e, O.text);
      timeAligned++;
    } else {
      // 完全落在语音带外：广告、水印、角标、静止文案
      adFiltered++;
    }
  }
  unmatchedOcr = merged.length - usedOcr.size;
  const asrOnly = asr.length - usedAsr.size;
  if (o.keepAsrOnly) {
    const translated = alignAsr || asr;
    for (let i = 0; i < asr.length; i++) if (!usedAsr.has(i)) push(asr[i].start, asr[i].end, translated[i].text);
  }
  out.sort((a, b) => a.start - b.start);
  return {
    subtitles: out.map((s, i) => ({ index: i + 1, start: s.start, end: s.end, text: s.text })),
    stats: {
      crossLingual: true, matched: pairs.length, timeAligned,
      ocrMerged: Math.max(0, ocr.length - merged.length), adFiltered, unmatchedOcr, asrOnly,
      ocrCorrected: 0, disagreement: 0, semanticAligned: !!alignAsr,
      totalOcr: ocr.length, totalAsr: asr.length,
    },
  };
}

// 主入口：ocrSubs / asrSubs 均为 [{ start, end, text }]，返回 { subtitles, stats }。
export function fuseSubtitles(ocrSubs = [], asrSubs = [], opts = {}) {
  const o = { ...FUSION_DEFAULTS, ...opts };
  const ocr = ocrSubs.filter(s => s && s.text && isFinite(s.start) && isFinite(s.end)).map(s => ({ ...s }));
  const asr = asrSubs.filter(s => s && s.text && isFinite(s.start) && isFinite(s.end)).map(s => ({ ...s }));
  if (o.crossLingual) return fuseCrossLingual(ocr, asr, o);
  const edges = [];
  for (let i = 0; i < asr.length; i++) {
    for (let j = 0; j < ocr.length; j++) {
      const t = timeScore(asr[i], ocr[j], o.tolerance);
      if (t < 0) continue;
      const x = textScore(asr[i], ocr[j], t);
      edges.push({ i, j, score: 0.55 * t + 0.45 * x, t, x });
    }
  }
  edges.sort((a, b) => b.score - a.score);
  const usedAsr = new Set(), usedOcr = new Set(), pairs = [];
  for (const e of edges) {
    if (usedAsr.has(e.i) || usedOcr.has(e.j)) continue;
    usedAsr.add(e.i); usedOcr.add(e.j);
    pairs.push(e);
  }
  pairs.sort((a, b) => asr[a.i].start - asr[b.i].start);

  const out = [];
  let ocrCorrected = 0, adFiltered = 0, disagreement = 0;
  const push = (start, end, text) => {
    const clean = String(text || '').replace(/\s+/g, ' ').trim();
    if (!clean) return;
    let s = Math.max(0, start), e = Math.max(s + o.minDuration, end);
    if (out.length && out[out.length - 1].end > s) {
      // 避免相邻两条时间轴重叠；保证与下一条衔接
      const prev = out[out.length - 1];
      if (prev.end - s > 0.05) prev.end = Math.max(prev.start + 0.08, s - 0.01);
    }
    out.push({ start: s, end: e, text: clean });
  };

  for (const p of pairs) {
    const A = asr[p.i], O = ocr[p.j];
    const na = normText(A.text), no = normText(O.text);
    const start = A.start, end = A.end; // ASR 时间戳为准
    if (na === no) {
      push(start, end, O.text);
    } else if (p.x >= 0.35) {
      // 同一句：OCR 字形为准，解决同音字/多音字、专名误识
      if (o.textPolicy === 'asr') push(start, end, A.text);
      else { push(start, end, O.text); ocrCorrected++; }
    } else {
      // 两路文字差异很大：画面可能是广告/水印/特效字，优先采信语音
      disagreement++;
      if (isAdText(O.text)) push(start, end, A.text);
      else if (o.textPolicy === 'both') { push(start, end, O.text); push(start, end, A.text); }
      else push(start, end, A.text);
    }
  }

  // 未配对的 OCR：没有对应语音，属于画面广告、水印、角标或静止文案
  for (let j = 0; j < ocr.length; j++) {
    if (usedOcr.has(j)) continue;
    if (!o.dropAds) push(ocr[j].start, ocr[j].end, ocr[j].text);
    else if (isAdText(ocr[j].text) || ocr[j].end - ocr[j].start > 2.2) adFiltered++;
  }
  const asrOnly = asr.length - usedAsr.size;
  if (o.keepAsrOnly) {
    for (let i = 0; i < asr.length; i++) if (!usedAsr.has(i)) push(asr[i].start, asr[i].end, asr[i].text);
  }

  out.sort((a, b) => a.start - b.start);
  const subtitles = out.map((s, i) => ({ index: i + 1, start: s.start, end: s.end, text: s.text }));
  return {
    subtitles,
    stats: {
      crossLingual: false, matched: pairs.length, ocrCorrected, disagreement,
      ocrMerged: 0, timeAligned: 0, semanticAligned: false,
      adFiltered, asrOnly, totalOcr: ocr.length, totalAsr: asr.length,
    },
  };
}
