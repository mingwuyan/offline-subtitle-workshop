// 语音识别字幕引擎：TinyASR（INT4 量化 Zapformer，单语种模型 + 内置 Silero VAD）。
// 官方 Rust/WASM 构建仅 0.9 MB，随 APK 打包；中日 .tzf.gz 语言包按需下载并缓存，
// 自带标点、词级时间戳与分句，全程离线推理，音频不出设备。
// 项目主页与许可：https://github.com/dkaraush/tinyasr （GPL-3.0 + 应用商店附加许可）
import { streamAudio16k, ASR_SAMPLE_RATE } from './audio.js';

const CACHE_NAME = 'subtitleworkshop-tinyasr-v4';
// 中/日/英三个语言包的国内魔搭镜像（公开仓库，支持跨域，无需令牌），优先下载；HF 作为备用源。
const MS = 'https://www.modelscope.cn/models/mingwuyan/TinyASR-ZH-JA-EN/resolve/master/';
const HF = 'https://huggingface.co/TelegramMessenger/TinyASR/resolve/main/models/';
const MIRROR = 'https://hf-mirror.com/TelegramMessenger/TinyASR/resolve/main/models/';
export const MODEL_SOURCES = [
  { label: '魔搭 ModelScope', file: f => MS + f },
  { label: 'Hugging Face', file: f => HF + f },
  { label: 'HF Mirror', file: f => MIRROR + f },
];
const runtimeUrl = (f) => new URL('./models/asr/runtime/' + f, document.baseURI).href;

// 一语种一模型：简体/繁体中文共用 zh.tzf，日文（汉字+假名）用 ja.tzf，英文用 en-fa 包中的 en。
export const ASR_LANGS = {
  zh: {
    label: '中文',
    size: '约 36 MB',
    license: 'GPL-3.0（TinyASR · Telegram）',
    code: 'zh-Hans',
    file: 'zh.tzf.gz',
    repoFile: 'zh.tzf.gz',
    bytes: 37248441,
  },
  ja: {
    label: '日文',
    size: '约 38 MB',
    license: 'GPL-3.0（TinyASR · Telegram）',
    code: 'ja',
    file: 'ja.tzf.gz',
    repoFile: 'ja.tzf.gz',
    bytes: 38764152,
  },
  en: {
    label: '英文',
    size: '约 30 MB',
    license: 'GPL-3.0（TinyASR · Telegram）',
    code: 'en',
    file: 'en.tzf.gz',
    repoFile: 'en-fa.tzf.gz',
    msFile: 'en.tzf.gz',
    bytes: 30111631,
  },
};

// 官方自带 tinylid（4-bit Whisper-tiny 编码器，仅 3.9 MB，78 种语言）用于自动语种判断。
const LID_FILE = 'tinylid.bin.gz';
const LID_BYTES = 3877996;
const LID_CANDIDATES = 'zh,ja,en';
const LID_MAX_SEC = 25;
let lidCache = null;

let runtimePromise = null;
const modelCache = new Map(); // lang -> wasm 模型指针

// 实例化官方无 Emscripten 依赖的 WASM：仅需向 env.now 提供单调时钟。
async function loadRuntime() {
  if (runtimePromise) return runtimePromise;
  runtimePromise = (async () => {
    let wasm;
    try {
      const relaxed = await fetch(runtimeUrl('tinyasr-relaxed.wasm')).then(r => {
        if (!r.ok) throw new Error('HTTP ' + r.status);
        return r.arrayBuffer();
      });
      if (WebAssembly.validate(relaxed)) wasm = relaxed;
    } catch (_) { /* 浏览器不支持 relaxed SIMD，回退基础 SIMD128 版 */ }
    if (!wasm) {
      wasm = await fetch(runtimeUrl('tinyasr.wasm')).then(r => {
        if (!r.ok) throw new Error('无法加载 tinyasr.wasm（HTTP ' + r.status + '）');
        return r.arrayBuffer();
      });
    }
    const ex = new WebAssembly.Instance(new WebAssembly.Module(wasm), {
      env: { now: () => performance.now() / 1000 },
    }).exports;
    const MEM = ex.memory;
    // WASM 内存可能增长，每次访问都必须重新取 MEM.buffer 上的视图
    const mem = () => new Uint8Array(MEM.buffer);
    const str = (p) => {
      if (!p) return null;
      const m = mem(); let e = p;
      while (m[e]) e++;
      return new TextDecoder().decode(m.slice(p, e));
    };
    const put = (b) => {
      const p = ex.tinyasr_alloc(b.length);
      mem().set(b, p);
      return [p, b.length];
    };
    const free = ([p, n]) => ex.tinyasr_dealloc(p, n);
    const cstr = (s) => put(new TextEncoder().encode(s + '\0'));

    // Android 打包 assets 时会自动解压 .gz 并去掉后缀，因此 APK 内是 silero_vad.onnx；
    // 浏览器预览则使用压缩版 silero_vad.onnx.gz。两种命名都兼容，gunzip 会按 magic bytes 判断。
    let vad = null, vadErr = '';
    for (const name of ['silero_vad.onnx.gz', 'silero_vad.onnx']) {
      try {
        const r = await fetch(runtimeUrl(name));
        if (!r.ok) { vadErr = name + ' HTTP ' + r.status; continue; }
        const raw = await gunzip(await r.arrayBuffer());
        if (raw.byteLength < 100000) { vadErr = name + ' 内容不完整'; continue; }
        vad = new Uint8Array(raw);
        break;
      } catch (e) { vadErr = name + ' ' + e.message; }
    }
    if (!vad) throw new Error('无法加载 Silero VAD 模型（' + (vadErr || '文件缺失') + '）');
    return { ex, mem, str, put, free, cstr, vad };
  })().catch(e => { runtimePromise = null; throw e; });
  return runtimePromise;
}

async function gunzip(buf) {
  const b = new Uint8Array(buf, 0, Math.min(2, buf.byteLength));
  if (b[0] !== 0x1f || b[1] !== 0x8b) return buf; // 已是未压缩的 .tzf 或服务端已解压
  if (typeof DecompressionStream === 'undefined') {
    throw new Error('当前 Android System WebView 过旧，不支持解压模型，请更新 WebView 后重试。');
  }
  return new Response(new Blob([buf]).stream().pipeThrough(new DecompressionStream('gzip'))).arrayBuffer();
}

// 读取模型缓存，或下载后流式缓存。全程使用 WebView 的 Cache API，不把大文件转成
// base64 经 Capacitor 原生桥传输（37 MB 模型会产生 50 MB 字符串，易导致 WebView OOM 闪退）。
async function getModelResponse(url, onProgress, signal) {
  let cache = null;
  if (typeof caches !== 'undefined') {
    try {
      cache = await caches.open(CACHE_NAME);
      const hit = await cache.match(url);
      if (hit && hit.ok && hit.body) {
        if (onProgress) onProgress(+hit.headers.get('Content-Length') || 1, +hit.headers.get('Content-Length') || 1);
        return hit;
      }
    } catch (_) { /* 读取缓存失败则重新下载 */ }
  }

  const resp = await fetch(url, { signal });
  if (!resp.ok) throw new Error('模型下载失败（HTTP ' + resp.status + '）');
  const total = +resp.headers.get('Content-Length') || 0;
  let body = resp.body;
  if (body && body.getReader) {
    let got = 0;
    body = body.pipeThrough(new TransformStream({
      transform(chunk, ctrl) {
        got += chunk.byteLength;
        if (onProgress) onProgress(got, total);
        ctrl.enqueue(chunk);
      },
    }));
  }
  let forDecode = body;
  if (cache) {
    if (body && body.tee) {
      const [forCache, forApp] = body.tee();
      cache.put(url, new Response(forCache)).catch(() => {});
      forDecode = forApp;
    } else {
      cache.put(url, resp.clone()).catch(() => {});
    }
  }
  return new Response(forDecode, { status: 200 });
}

// 流式解压并直接写入 WASM 内存，避免同时驻留 37 MB 压缩包 + 50 MB 解压数据。
async function decodeToWasm(resp, rt, estBytes) {
  if (typeof DecompressionStream === 'undefined') {
    throw new Error('当前 Android System WebView 过旧，不支持解压模型，请更新 WebView 后重试。');
  }
  const outer = resp.body.getReader();
  const first = await outer.read();
  if (first.done) throw new Error('模型文件为空');
  const isGz = first.value[0] === 0x1f && first.value[1] === 0x8b;
  const raw = new ReadableStream({
    start(c) { c.enqueue(first.value); },
    async pull(c) {
      const { value, done } = await outer.read();
      if (done) c.close(); else c.enqueue(value);
    },
    cancel(r) { return outer.cancel(r); },
  });
  const reader = (isGz ? raw.pipeThrough(new DecompressionStream('gzip')) : raw).getReader();
  let cap = estBytes, oldCap = cap;
  let p = rt.ex.tinyasr_alloc(cap);
  let off = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (off + value.length > cap) {
        const nextCap = Math.max(off + value.length, Math.ceil(cap * 1.4));
        const np = rt.ex.tinyasr_alloc(nextCap);
        new Uint8Array(rt.mem().buffer, np, off).set(new Uint8Array(rt.mem().buffer, p, off));
        rt.ex.tinyasr_dealloc(p, oldCap);
        p = np; oldCap = nextCap; cap = nextCap;
      }
      new Uint8Array(rt.mem().buffer, p + off, value.length).set(value);
      off += value.length;
    }
    return { p, len: off, cap: oldCap };
  } catch (e) {
    rt.ex.tinyasr_dealloc(p, oldCap);
    throw e;
  }
}

// 加载并初始化指定语言的模型指针（带缓存）。
export async function getRecognizer(lang, { onProgress, signal } = {}) {
  const cfg = ASR_LANGS[lang];
  if (!cfg) throw new Error('不支持的语言：' + lang);
  if (modelCache.has(lang)) return { lang, cfg, rt: await loadRuntime(), M: modelCache.get(lang) };
  const rt = await loadRuntime();
  const local = new URL('./models/asr/' + lang + '/' + cfg.file, document.baseURI).href;

  let resp = null;
  // VITE_BUNDLE_ASR_MODELS=1 时模型随包内置，优先零流量读取
  try {
    const head = await fetch(local, { method: 'HEAD', signal });
    const len = +head.headers.get('Content-Length') || 0;
    if (head.ok && Math.abs(len - cfg.bytes) < 100000) {
      const r = await fetch(local, { signal });
      if (r.ok) resp = r;
    }
  } catch (_) { /* 回退到按需下载 */ }

  const loadFrom = async (r) => {
    if (onProgress) onProgress(cfg.bytes, cfg.bytes, { phase: 'loading' });
    let a = null, v = null, err = null;
    try {
      a = await decodeToWasm(r, rt, Math.ceil(cfg.bytes * 1.45));
      v = rt.put(rt.vad);
      err = rt.ex.tinyasr_alloc(256);
      const M = rt.ex.tinyasr_load(a.p, a.len, v[0], v[1], err, 256);
      const e = rt.str(err); rt.ex.tinyasr_dealloc(err, 256); err = null;
      if (!M) throw new Error('语音模型加载失败：' + (e || cfg.file));
      modelCache.set(lang, M);
      return { lang, cfg, rt, M };
    } finally {
      if (err) rt.ex.tinyasr_dealloc(err, 256);
      if (a) rt.ex.tinyasr_dealloc(a.p, a.cap);
      if (v) rt.free(v);
    }
  };

  if (resp) return loadFrom(resp);

  let lastErr = null;
  for (const src of MODEL_SOURCES) {
    const url = src.file(src.label === '魔搭 ModelScope' ? (cfg.msFile || cfg.repoFile) : cfg.repoFile);
    try {
      resp = await getModelResponse(url, onProgress, signal);
      return await loadFrom(resp);
    } catch (e) { lastErr = e; if (signal && signal.aborted) throw e; }
  }
  throw new Error('模型下载或加载失败：' + cfg.file + '（' + (lastErr ? lastErr.message : '网络不可用') + '）');
}

export async function releaseRecognizer() {
  modelCache.clear();
  if (lidCache) {
    try { lidCache.rt.ex.tinylid_free(lidCache.lid); } catch (_) { /* 忽略 */ }
    lidCache = null;
  }
}

// 自动语言检测：先加载约 3.9 MB 的 tinylid 模型，对前 25 秒语音（经 Silero VAD 过滤）
// 在 zh / ja / en 中判断语种，再决定下载哪个单语种 ASR 模型；全程本地推理。
// 返回 { lang: 'zh'|'ja'|'en'|null, confidence: 0..1, speechSec }。
export async function detectLanguage(v, { signal, onProgress, candidates = LID_CANDIDATES } = {}) {
  const rt = await loadRuntime();
  // tinylid 与 tinyasr 在 WASM 中使用各自的分配器，传给 tinylid_* 的缓冲必须用 tinylid_alloc。
  const lidPut = (b) => {
    const p = rt.ex.tinylid_alloc(b.length);
    if (!p) throw new Error('语言检测模型内存分配失败');
    rt.mem().set(b, p);
    return [p, b.length];
  };
  let lid = lidCache && lidCache.rt === rt ? lidCache.lid : null;
  if (!lid) {
    const resp = await getModelResponse(
      MODEL_SOURCES[0].file(LID_FILE),
      (loaded, total) => onProgress && onProgress(loaded, total || LID_BYTES, { phase: 'lid' }),
      signal,
    );
    if (onProgress) onProgress(LID_BYTES, LID_BYTES, { phase: 'lid' });
    const bin = new Uint8Array(await gunzip(await resp.arrayBuffer()));
    const mp = lidPut(bin);
    lid = rt.ex.tinylid_load(mp[0], mp[1]);
    rt.ex.tinylid_dealloc(mp[0], mp[1]);
    if (!lid) throw new Error('语言检测模型加载失败（' + LID_FILE + '）');
    const vp = lidPut(rt.vad);
    const vr = rt.ex.tinylid_set_vad(lid, vp[0], vp[1]);
    rt.ex.tinylid_dealloc(vp[0], vp[1]);
    if (vr !== 0) { rt.ex.tinylid_free(lid); throw new Error('语言检测模型无法初始化 Silero VAD'); }
    lidCache = { rt, lid };
  }

  const cap = Math.round(ASR_SAMPLE_RATE * LID_MAX_SEC);
  const pcm = new Float32Array(cap);
  let got = 0;
  const ENOUGH = Symbol('lid-enough');
  try {
    await streamAudio16k(v, { chunkSec: 2, signal }, async (chunk) => {
      const take = Math.min(chunk.length, cap - got);
      pcm.set(chunk.subarray(0, take), got);
      got += take;
      if (onProgress) onProgress(Math.min(got / ASR_SAMPLE_RATE, LID_MAX_SEC), LID_MAX_SEC, { phase: 'lid-audio' });
      if (got >= cap) throw ENOUGH;
    });
  } catch (e) { if (e !== ENOUGH) throw e; }
  if (signal && signal.aborted) throw new DOMException('已取消', 'AbortError');

  let sp = null, op = null, cand = null, lo = null, po = null, poLen = 0;
  try {
    sp = rt.ex.tinylid_alloc(got * 4);
    new Float32Array(rt.mem().buffer, sp, got).set(pcm.subarray(0, got));
    op = rt.ex.tinylid_alloc(got * 4);
    const speechLen = Number(rt.ex.tinylid_speech(lid, sp, got, op));
    if (speechLen < ASR_SAMPLE_RATE * 0.8) {
      return { lang: null, confidence: 0, speechSec: Math.max(0, speechLen / ASR_SAMPLE_RATE) };
    }
    cand = lidPut(new TextEncoder().encode(candidates + '\0'));
    lo = rt.ex.tinylid_alloc(64);
    // tinylid_detect 内部先写全类别概率再按候选限制，p_out 必须容纳 num_languages 个 float
    poLen = Math.max(64, rt.ex.tinylid_num_languages(lid)) * 4;
    po = rt.ex.tinylid_alloc(poLen);
    const ret = rt.ex.tinylid_detect(lid, op, speechLen, cand[0], lo, 64, po);
    const code = ret === 1 ? rt.str(lo) : '';
    const confidence = ret === 1 ? new Float32Array(rt.mem().buffer, po, 1)[0] : 0;
    const allow = candidates.split(',');
    const lang = code && allow.includes(code) ? code : null;
    return { lang, confidence, speechSec: speechLen / ASR_SAMPLE_RATE };
  } finally {
    if (sp) rt.ex.tinylid_dealloc(sp, got * 4);
    if (op) rt.ex.tinylid_dealloc(op, got * 4);
    if (cand) rt.ex.tinylid_dealloc(cand[0], cand[1]);
    if (lo) rt.ex.tinylid_dealloc(lo, 64);
    if (po) rt.ex.tinylid_dealloc(po, poLen);
  }
}

// 把一次 commit 的词级时间戳数组转为字幕条目；按换行拆多条，保留 TinyASR 输出的标点。
export function wordsToSubtitles(words, minDuration, first) {
  const out = [];
  let buf = [], text = '', start = null, end = 0;
  const flush = () => {
    const t = text.normalize('NFKC').trim();
    if (t && start !== null) out.push({ start: first + start, end: first + Math.max(end, start + minDuration), text: t });
    buf = []; text = ''; start = null; end = 0;
  };
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    const piece = (i && !w.join ? ' ' : '') + (w.text || '');
    if (w.text === '\n' || w.text === '\n\n') { flush(); continue; }
    if (start === null) start = w.start;
    end = Math.max(end, w.end || w.start || 0);
    buf.push(w); text += piece;
  }
  flush();
  return out;
}

// 从视频音轨识别语音并生成字幕条目 [{index,start,end,text}]。
// onProgress(loadedSec, totalSec, { phase: 'model'|'audio' }) 供 UI 显示进度。
export async function transcribeVideo(v, { lang = 'zh', signal, onProgress, minDuration = 1.0 } = {}) {
  if (lang === 'auto') {
    const d = await detectLanguage(v, { signal, onProgress });
    if (onProgress) onProgress(0, 0, { phase: 'detected', lang: d.lang, confidence: d.confidence });
    lang = d.lang || 'zh'; // 静音或置信度不足时回退中文，用户可手动指定
  }
  const rec = await getRecognizer(lang, { onProgress, signal });
  const { rt, M, cfg } = rec;
  const l = rt.cstr(cfg.code), err = rt.ex.tinyasr_alloc(512);
  rt.mem()[err] = 0;
  const f = rt.ex.tinyasr_file_new(M, l[0], 0, err, 512); // beam=0：库默认 4，准确优先
  rt.free(l);
  const e = rt.str(err); rt.ex.tinyasr_dealloc(err, 512);
  if (!f) throw new Error('无法启动语音识别：' + (e || '未知错误'));

  const raw = [];
  const duration = v.info.duration || 0;
  let audioOffset = 0, gotOffset = false, audioDur = 0;
  const drain = () => {
    for (let r; (r = rt.ex.tinyasr_file_next(f));) {
      try {
        const words = JSON.parse(rt.str(r));
        if (Array.isArray(words) && words.length) raw.push(...wordsToSubtitles(words, minDuration, audioOffset));
      } catch (_) { /* 忽略损坏事件 */ }
    }
  };
  const push = (pcm) => {
    for (let off = 0; off < pcm.length; off += 80000) {
      const ch = pcm.subarray(off, Math.min(off + 80000, pcm.length));
      const p = rt.ex.tinyasr_alloc(ch.length * 4);
      new Float32Array(rt.mem().buffer, p, ch.length).set(ch);
      rt.ex.tinyasr_file_push(f, p, ch.length);
      rt.ex.tinyasr_dealloc(p, ch.length * 4);
      drain();
      if (signal && signal.aborted) return;
    }
  };

  try {
    await streamAudio16k(v, { chunkSec: 15, signal }, async (pcm, startSec) => {
      if (signal && signal.aborted) return;
      if (!gotOffset) { audioOffset = startSec; gotOffset = true; }
      audioDur = startSec + pcm.length / ASR_SAMPLE_RATE;
      push(pcm);
      if (onProgress) onProgress(audioDur, duration, { phase: 'audio' });
    });
    if (signal && signal.aborted) throw new DOMException('已取消', 'AbortError');
    rt.ex.tinyasr_file_finish(f);
    drain();
  } finally {
    rt.ex.tinyasr_file_free(f);
  }

  // 补足最短显示时长，且下一条起点之前钳制，保证时间轴不重叠
  const out = [];
  for (let i = 0; i < raw.length; i++) {
    const r = raw[i];
    let end = Math.max(r.end, r.start + minDuration);
    if (i + 1 < raw.length) end = Math.min(end, raw[i + 1].start);
    if (end <= r.start) continue;
    out.push({ index: out.length + 1, start: r.start, end, text: r.text });
  }
  return out;
}
