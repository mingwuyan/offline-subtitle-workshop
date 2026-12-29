// 字幕提取工作台：两种离线模式
//  1) 画面 OCR：默认底部推荐 ROI（可多框/全画面）→ 按时间戳抽帧 → DBNet+CTC 识别 → Levenshtein 相似度合并 → SRT
//  2) 语音识别：抽取音轨 → TinyASR（内置 Silero VAD + 词级时间戳）→ 单语种 INT4 模型 → SRT
import { $, h, esc, dropzone, metaLine, progress, outName, keepAwake, unsupportedNote, isNative, saveTextFile, shareTextFile, toast } from './common.js';
import { frameAt, scanFrames } from '../lib/video.js';
import { SubOcrEngine } from '../lib/subocr.js';
import { ASR_LANGS, transcribeVideo } from '../lib/asr.js';
import { mergeSubtitleFrames, formatSrtTime, toSrt, toTxt, frameSignatures, signatureDiff } from '../lib/subtitle.js';
import { handlePoints, handleRadius, hitHandle, hitInterior, applyDrag, normalizeRect, clampRoiToCanvas } from '../lib/roi.js';
import { correctSubtitles, CORRECTION_DEFAULTS } from '../lib/correction.js';
import { translateSubtitles, TRANSLATION_DEFAULTS, LANG_NAMES } from '../lib/translation.js';
import { fuseSubtitles, FUSION_DEFAULTS, guessSubtitleLang } from '../lib/fusion.js';

const COL = { roi: '#7928ca' };

export function renderSubtitle(root) {
  root.innerHTML = `
  <section class="page-head"><div class="wrap">
    <p class="eyebrow">工具三 · 字幕提取</p>
    <h1>从画面文字或人声生成 SRT 字幕</h1>
    <p>支持两种完全离线的识别方式：逐帧 OCR 读取硬字幕，或识别视频语音并按静音分句生成字幕。全程在本机完成，不上传视频与音频。</p>
  </div></section>
  <div class="wrap app">
    <div class="stack">
      <div class="card"><div id="drop"></div>${unsupportedNote()}<div id="meta" class="meta"></div></div>
      <div class="card"><div class="row tools-row">
        <span class="hint">提取方式</span>
        <button id="modeOcr" class="mode-btn primary" data-mode="ocr">画面文字 OCR</button>
        <button id="modeAsr" class="mode-btn" data-mode="asr">语音识别 ASR</button>
        <button id="modeFusion" class="mode-btn" data-mode="fusion">联合校准</button>
        <span id="modeTip" class="hint">适合内嵌硬字幕，导入后默认已给底部推荐选区</span>
      </div></div>
      <details class="card acc" id="previewCard" open>
        <summary><span class="acc-title">画面与字幕选区</span><span class="acc-hint" id="previewHint">底部推荐框</span></summary>
        <div class="acc-body">
        <div class="viewer draw" id="viewer"><canvas id="cv" width="640" height="360"></canvas></div>
        <div class="row"><span class="hint">时间</span><input id="t" type="range" min="0" max="1" step="0.01" value="0" class="grow" disabled><span id="tl" class="hint">0.0 秒</span></div>
        <div class="row tools-row">
          <button id="resetRoi" disabled>恢复底部推荐框</button>
          <button id="fullRoi" disabled>全画面检测</button>
          <button id="clearRoi" disabled>删除最后一个框</button>
          <span id="roiInfo" class="hint">拖动框内移动 · 拖四边箭头拉伸 · 框外拖动新增（最多 4 个）</span>
        </div>
        </div>
      </details>
      <details class="card acc hidden" id="playCard">
        <summary><span class="acc-title">字幕效果预览</span><span class="acc-hint" id="playHint">导入后可用</span></summary>
        <div class="acc-body">
        <div class="viewer play" id="pvWrap">
          <video id="pv" playsinline preload="metadata"></video>
          <div id="pvSub" class="pv-sub hidden"></div>
        </div>
        <div class="row">
          <button id="pvToggle" disabled>▶ 播放</button>
          <input id="pvSeek" type="range" min="0" max="1" step="0.01" value="0" class="grow" disabled>
          <span id="pvTime" class="hint">0:00 / 0:00</span>
        </div>
        <div class="row tools-row">
          <label class="check"><input id="pvShow" type="checkbox" checked> 显示字幕</label>
          <label class="f" style="margin:0;flex:1">字号 <input id="pvSize" type="range" min="14" max="42" step="2" value="24"><span id="pvSizeL">24</span></label>
          <span class="hint">可播放、暂停、拖动进度条，实时核对字幕时间与文字</span>
        </div>
        </div>
      </details>
      <div class="card hidden" id="resultCard"><h2>识别结果</h2>
        <div id="summary" class="meta"></div>
        <div class="row tools-row" style="margin-top:12px">
          <button id="dlSrt" class="primary">导出 SRT</button>
          <button id="dlTxt">导出 TXT</button>
          <button id="pvJump">播放预览</button>
          <button id="aiCorrect">AI 安全校正</button>
          <button id="aiTranslate">AI 翻译</button>
          <button id="shareSub" class="hidden">分享 SRT…</button>
          <span id="aiStat" class="hint"></span>
          <span id="trStat" class="hint"></span>
        </div>
        <details style="margin-top:12px"><summary class="hint">查看 SRT 原文</summary><pre id="srtPrev" class="sub-pre"></pre></details>
        <div id="subList" class="sub-list"></div>
      </div>
    </div>
    <aside class="stack">
      <details class="card acc" id="paramsCard">
        <summary><span class="acc-title">识别参数</span><span class="acc-hint" id="paramsHint">OCR · 3 fps</span></summary>
        <div class="acc-body">
        <div id="ocrParams">
          <label class="f">抽帧频率<select id="fps"><option value="2">2 fps（更快）</option><option value="3" selected>3 fps（推荐）</option><option value="5">5 fps（更准）</option></select></label>
          <label class="f" style="margin-top:10px">字幕相似度阈值 <input id="sim" type="range" min="60" max="95" step="1" value="80"><span id="simL">80%</span></label>
          <p class="hint" style="margin-top:4px">相邻帧文字相似度高于此值视为同一条字幕并合并；短句会自动放宽阈值。</p>
          <label class="f" style="margin-top:10px">置信度下限 <input id="conf" type="range" min="30" max="85" step="5" value="55"><span id="confL">55%</span></label>
          <label class="check" style="margin-top:10px"><input id="skipStatic" type="checkbox" checked> 跳过画面无变化的帧（显著加速）</label>
        </div>
        <div id="asrParams" class="hidden" style="margin-top:12px">
          <label class="f">语音语言<select id="asrLang"><option value="auto" selected>自动检测（中 / 日 / 英）</option><option value="zh">中文 · TinyASR zh</option><option value="ja">日文 · TinyASR ja</option><option value="en">英文 · TinyASR en</option></select></label>
          <p class="hint" id="asrInfo" style="margin-top:8px"></p>
        </div>
        <div id="fusionParams" class="hidden" style="margin-top:14px;padding-top:12px;border-top:1px solid var(--hairline)">
          <label class="f">画面字幕语言<select id="subLang"><option value="auto" selected>自动判断（按 OCR 文字）</option><option value="zh">中文</option><option value="ja">日文</option><option value="en">英文</option></select></label>
          <p class="hint" id="langModeTip" style="margin-top:6px"></p>
          <div id="sameParams">
            <label class="f" style="margin-top:10px">两路文字分歧时<select id="fusePolicy"><option value="ocr" selected>OCR 字形优先（纠正同音/多音字）</option><option value="asr">语音文本优先</option><option value="both">两路都保留</option></select></label>
          </div>
          <div id="crossParams" class="hidden">
            <label class="f" style="margin-top:10px">校准后时间轴<select id="fuseTimeSource"><option value="asr" selected>语音精确时间（推荐）</option><option value="ocr">保留画面字幕时间</option><option value="union">语音与字幕取并集</option></select></label>
            <label class="check" style="margin-top:10px;white-space:normal"><input id="fuseMerge" type="checkbox" checked> 合并相邻相似/重复的画面字幕</label>
            <label class="f" style="margin-top:8px">相似合并阈值 <input id="fuseMergeSim" type="range" min="60" max="95" step="1" value="78"><span id="fuseMergeSimL">78%</span></label>
            <label class="check" style="margin-top:10px;white-space:normal"><input id="fuseAiAlign" type="checkbox"> 用 AI 把语音译过去后辅助语义配对（可选 · 联网）</label>
            <p class="hint" style="margin-top:4px">译文只用于判断「哪句对哪句」，输出文字始终是画面原文、时间按所选时间轴；不勾选则纯本地按时间对齐。</p>
          </div>
          <label class="f" style="margin-top:10px">时间匹配容差 <input id="fuseTol" type="range" min="0.3" max="2" step="0.1" value="0.8"><span id="fuseTolL">0.8 秒</span></label>
          <label class="check" style="margin-top:10px;white-space:normal"><input id="fuseAds" type="checkbox" checked> 去掉无语音对应的广告/水印/角标</label>
          <label class="check" style="margin-top:8px;white-space:normal"><input id="fuseAsrOnly" type="checkbox"> 保留没有画面字幕的纯语音</label>
          <p class="hint" id="fuseTip" style="margin-top:6px"></p>
        </div>
        <label class="f" style="margin-top:14px">最短显示时长 <input id="minDur" type="range" min="0.5" max="3" step="0.5" value="1"><span id="minDurL">1.0 秒</span></label>
        </div>
      </details>
      <details class="card acc" id="aiCard">
        <summary><span class="acc-title">AI 安全校正（可选 · 联网）</span><span class="acc-hint" id="aiCardHint">未启用</span></summary>
        <div class="acc-body">
        <label class="check" style="white-space:normal;align-items:flex-start;line-height:18px"><input id="aiEnable" type="checkbox"> 识别后自动用大模型校正文字</label>
        <p class="hint" style="margin-top:6px">移植自漫画翻译项目的 API 校正机制：仅把你填写的接口与识别出的文字发送出去，不上传视频或音频。未开启时保持完全离线。</p>
        <label class="f" style="margin-top:10px">API Base URL<input id="aiBase" type="url" placeholder="https://your-endpoint/v1" autocomplete="off"></label>
        <label class="f" style="margin-top:8px">API Key<input id="aiKey" type="password" placeholder="仅保存在本机浏览器" autocomplete="off"></label>
        <label class="f" style="margin-top:8px">模型名称<input id="aiModel" placeholder="例如 gpt-4o-mini、qwen-plus" autocomplete="off"></label>
        <label class="f" style="margin-top:10px">上下文条数 <input id="aiCtx" type="range" min="0" max="30" step="2" value="12"><span id="aiCtxL">12 条</span></label>
        <label class="f" style="margin-top:8px">最大改字比例 <input id="aiRatio" type="range" min="20" max="60" step="5" value="45"><span id="aiRatioL">45%</span></label>
        <label class="f" style="margin-top:8px">背景与术语（可选）<textarea id="aiNote" rows="2" placeholder="人名、专有名词、剧情背景，仅作校正参考"></textarea></label>
        <p class="hint" style="margin-top:8px">校正只改错别字与标点，不改时间轴、不增删字幕；数字、英文与大幅改写会被本地安全阀门拒绝并回退原文。安卓端所选接口需允许跨域（CORS）。</p>
        </div>
      </details>
      <details class="card acc" id="trCard">
        <summary><span class="acc-title">AI 翻译（可选 · 联网）</span><span class="acc-hint" id="trCardHint">未启用</span></summary>
        <div class="acc-body">
        <label class="check" style="white-space:normal;align-items:flex-start;line-height:18px"><input id="trEnable" type="checkbox"> 校正后自动翻译成目标语言</label>
        <p class="hint" style="margin-top:6px">适合日本动漫等外语视频：复用上方 Base URL / API Key / 模型，按时间顺序带前文上下文翻译，人名与术语跨条保持一致，不增删字幕、不改时间轴。</p>
        <div class="row tools-row" style="margin-top:10px">
          <label class="f" style="margin:0;flex:1">源语言<select id="trSource"><option value="auto" selected>自动识别</option><option value="ja">日文</option><option value="zh">中文</option><option value="en">英文</option></select></label>
          <label class="f" style="margin:0;flex:1">目标语言<select id="trTarget"><option value="zh-Hans" selected>简体中文</option><option value="zh-Hant">繁体中文</option><option value="ja">日文</option><option value="en">英文</option></select></label>
        </div>
        <label class="f" style="margin-top:10px">人名与术语对照（可选）<textarea id="trGlossary" rows="2" placeholder="例如：田中=田中；佐藤=佐藤"></textarea></label>
        <label class="f" style="margin-top:8px">背景设定（可选）<textarea id="trBackground" rows="2" placeholder="题材、角色关系等，仅作翻译参考"></textarea></label>
        <p class="hint" style="margin-top:8px">本地安全阀门会拦截漏译、残留大量原文、大幅扩写与 URL 丢失，异常条目回退校正后的文字；翻译结果仍可在列表中逐条编辑。</p>
        </div>
      </details>
      <div class="card"><h2>开始提取</h2>
        <p class="hint" id="goHint">内置 PP-OCRv6 检测 + 识别模型（约 30 MB），首次加载需要几秒；之后逐帧扫描、只处理你选定的区域（默认底部推荐框，无需手动画框）。</p>
        <div class="row tools-row" style="margin-top:14px">
          <button class="primary grow" id="go" disabled>开始提取字幕</button>
          <button id="cancel" disabled>停止</button>
        </div>
        <div class="bar"><div></div></div><div class="status"></div>
        <div id="stat" class="meta" style="margin-top:8px"></div>
        <div class="note" id="goNote">识别结果请自行核对；滚动字幕、特效字、台标水印可能产生误检，可通过缩小选区与调高置信度改善。</div>
      </div>
    </aside>
  </div>`;

  const MAX_ROIS = 4;
  let v = null, frame = null, rois = [], drag = null, active = -1, busy = false, controller = null;
  let subs = [], records = [], stats = null, fusionStats = null, engine = null, mode = 'ocr', pvUrl = null;
  const cv = $('#cv'), ctx = cv.getContext('2d'), prog = progress(root);
  const pv = $('#pv'), pvSub = $('#pvSub'), pvSeek = $('#pvSeek'), pvToggle = $('#pvToggle'), pvTime = $('#pvTime');
  let detectedLang = null, detectedConf = 0, detectedSubLang = null;
  const selectedAsrLang = () => $('#asrLang').value;
  const activeAsrLang = () => selectedAsrLang() === 'auto' ? (detectedLang || 'zh') : selectedAsrLang();
  const asrLangLabel = () => selectedAsrLang() === 'auto'
    ? (detectedLang ? `自动 → ${ASR_LANGS[detectedLang].label}（${Math.round(detectedConf * 100)}%）` : '自动检测')
    : ASR_LANGS[selectedAsrLang()].label;
  const ocrLangValue = () => $('#subLang').value === 'auto' ? (detectedSubLang || 'unknown') : $('#subLang').value;
  const isCrossLingual = () => {
    const l = ocrLangValue();
    return l !== 'unknown' && l !== activeAsrLang();
  };
  const fusionLabel = () => {
    const l = ocrLangValue();
    const ln = l === 'unknown' ? '自动' : (LANG_NAMES[l] || l);
    return isCrossLingual()
      ? `OCR(${ln}) + ASR(${ASR_LANGS[activeAsrLang()].label}) · 时间轴校准`
      : `OCR + ASR · ${asrLangLabel()}`;
  };
  function updateFusionModeUI() {
    const cross = isCrossLingual();
    $('#sameParams').classList.toggle('hidden', cross);
    $('#crossParams').classList.toggle('hidden', !cross);
    $('#langModeTip').textContent = cross
      ? `音频为${ASR_LANGS[activeAsrLang()].label}、画面为${LANG_NAMES[ocrLangValue()]}：不做逐字互校，只按语音时间校准字幕时间、去广告、合并相似字幕，字幕文字保持不变。`
      : '同语种：语音提供精确起止时间，画面 OCR 提供准确字形（解决同音/多音字）；与台词无关的静止画面文字会被剔除。';
    $('#fuseTip').textContent = cross
      ? '完全落在语音覆盖带以外的画面文字（广告、水印、台标）会被剔除；带内字幕按所选时间轴对齐。'
      : '语音提供精确起止时间，画面 OCR 提供准确字形（解决同音字与多音字）；与台词无关的静止画面文字会被剔除。';
  }

  function setMode(m) {
    mode = m;
    const isAsr = m === 'asr', isFusion = m === 'fusion';
    $('#modeOcr').classList.toggle('primary', !isAsr && !isFusion);
    $('#modeAsr').classList.toggle('primary', isAsr);
    $('#modeFusion').classList.toggle('primary', isFusion);
    $('#previewCard').classList.toggle('hidden', isAsr);
    $('#ocrParams').classList.toggle('hidden', isAsr);
    $('#asrParams').classList.toggle('hidden', !(isAsr || isFusion));
    $('#fusionParams').classList.toggle('hidden', !isFusion);
    updateFusionModeUI();
    $('#paramsHint').textContent = isFusion
      ? fusionLabel()
      : isAsr ? `ASR · ${asrLangLabel()}`
        : `OCR · ${$('#fps').value} fps · ${$('#sim').value}%`;
    $('#modeTip').textContent = isFusion
      ? '同语种听看互校；音频与字幕语种不同时自动转为时间轴校准（如日文对白 + 中文字幕）'
      : isAsr ? '按人声自动分句，适合对白、解说、朗读'
        : '适合内嵌硬字幕，导入后默认已给底部推荐选区';
    $('#goHint').textContent = isFusion
      ? '先逐帧 OCR 读取画面字幕，再离线识别语音获取精确起止时间；同语种做听看互校，跨语种（如日文音频 + 中文字幕）则只按语音时间校准字幕时间、去广告、合并相似字幕，不改动字幕文字。'
      : isAsr
        ? 'TinyASR 单语种 INT4 模型全离线识别，自带标点、分句与词级时间戳；模型从你的魔搭仓库下载并缓存，之后离线可用。'
        : '内置 PP-OCRv6 检测 + 识别模型（约 30 MB），首次加载需要几秒；之后逐帧扫描、只处理你选定的区域（默认底部推荐框，无需手动画框）。';
    $('#goNote').textContent = isFusion
      ? '联合校准需要视频含音轨；中/日/英模型从魔搭仓库 mingwuyan/TinyASR-ZH-JA-EN 按需下载（约 30~38 MB），缓存后离线可用。TinyASR 采用 GPL-3.0（含应用商店附加许可）。'
      : isAsr
        ? '识别结果请自行核对；背景音乐、多人抢话与方言会影响准确率。TinyASR 采用 GPL-3.0（含应用商店附加许可），分发本应用须一并开源。'
        : '识别结果请自行核对；字幕在顶部/双语/分屏时可在框外拖动新增选区，或点「全画面检测」；全画面易误检台标与弹幕，可配合调高置信度。';
    const cfg = ASR_LANGS[activeAsrLang()];
    $('#asrInfo').textContent = selectedAsrLang() === 'auto'
      ? '先用约 3.9 MB 的官方 tinylid 语言模型判断中/日/英，再只下载对应识别包（约 30~38 MB）并缓存；全程离线推理。'
      : `模型 ${cfg.size} · ${cfg.license}。从魔搭仓库下载并缓存，后续完全离线。`;
  }
  $('#modeOcr').onclick = () => setMode('ocr');
  $('#modeAsr').onclick = () => setMode('asr');
  $('#modeFusion').onclick = () => setMode('fusion');
  $('#asrLang').onchange = () => { detectedLang = null; detectedConf = 0; setMode(mode); updateAccHints(); };
  $('#subLang').onchange = () => { detectedSubLang = null; setMode(mode); updateAccHints(); };
  setMode('ocr');

  const defaultRoi = () => v ? [Math.round(v.info.width * 0.03), Math.round(v.info.height * 0.78),
                                Math.round(v.info.width * 0.94), Math.round(v.info.height * 0.20)] : null;

  dropzone($('#drop'), async vid => {
    v = vid; frame = null; subs = []; records = []; stats = null; fusionStats = null;
    detectedLang = null; detectedConf = 0; detectedSubLang = null; updateAccHints();
    const def = defaultRoi();
    rois = def ? [def] : [];
    active = rois.length ? 0 : -1;
    $('#meta').textContent = metaLine(v.info);
    $('#t').disabled = false; $('#t').max = Math.max(0, v.info.duration - 0.05);
    $('#t').value = Math.min(1, v.info.duration / 2);
    $('#resetRoi').disabled = $('#fullRoi').disabled = $('#clearRoi').disabled = $('#go').disabled = false;
    $('#resultCard').classList.add('hidden');
    $('#aiStat').textContent = '';
    $('#trStat').textContent = '';
    $('#stat').textContent = '';
    // 播放预览：用本地 blob URL 直接喂给原生 video，不上传也不重新编码
    if (pvUrl) URL.revokeObjectURL(pvUrl);
    pvUrl = URL.createObjectURL(v.file);
    pv.pause(); pv.src = pvUrl; pv.load();
    $('#playCard').classList.remove('hidden'); $('#playCard').open = true;
    $('#pvToggle').disabled = $('#pvSeek').disabled = false;
    pvSeek.value = 0; pvTime.textContent = '0:00 / ' + fmtPvTime(v.info.duration);
    pvSub.classList.add('hidden'); pvSub.textContent = '';
    updateAccHints();
    await loadFrame();
  }, e => prog.error(e));

  async function loadFrame() {
    if (!v) return;
    const t = +$('#t').value; $('#tl').textContent = t.toFixed(1) + ' 秒';
    frame = await frameAt(v, t);
    if (frame) { cv.width = frame.width; cv.height = frame.height; draw(); }
  }
  let tt; $('#t').oninput = () => { $('#tl').textContent = (+$('#t').value).toFixed(1) + ' 秒'; clearTimeout(tt); tt = setTimeout(loadFrame, 120); };

  // 用 CSS 显示尺寸换算源坐标：无论视频是 720p 还是 4K，手指热区与把手视觉大小都保持一致。
  const uiScale = () => {
    const cssW = cv.getBoundingClientRect().width;
    return cssW > 0 ? cv.width / cssW : Math.max(1, cv.width / 360);
  };
  const toSrc = e => {
    const r = cv.getBoundingClientRect();
    return [(e.clientX - r.left) * cv.width / r.width, (e.clientY - r.top) * cv.height / r.height];
  };
  function drawArrow(cx, cy, side, size) {
    const s = size * 0.55;
    ctx.beginPath();
    if (side === 'n') { ctx.moveTo(cx, cy - s); ctx.lineTo(cx - s, cy + s * 0.55); ctx.lineTo(cx + s, cy + s * 0.55); }
    else if (side === 's') { ctx.moveTo(cx, cy + s); ctx.lineTo(cx - s, cy - s * 0.55); ctx.lineTo(cx + s, cy - s * 0.55); }
    else if (side === 'w') { ctx.moveTo(cx - s, cy); ctx.lineTo(cx + s * 0.55, cy - s); ctx.lineTo(cx + s * 0.55, cy + s); }
    else { ctx.moveTo(cx + s, cy); ctx.lineTo(cx - s * 0.55, cy - s); ctx.lineTo(cx - s * 0.55, cy + s); }
    ctx.closePath(); ctx.fill();
  }
  function draw() {
    if (!frame) return;
    ctx.drawImage(frame, 0, 0);
    const scale = uiScale();
    const lw = Math.max(2, 2 * scale);
    const fontPx = Math.max(12, 13 * scale);
    for (let i = 0; i < rois.length; i++) {
      const r = rois[i];
      const selected = i === active;
      ctx.lineWidth = lw * (selected ? 1.5 : 1);
      ctx.strokeStyle = selected ? '#a855f7' : COL.roi;
      ctx.strokeRect(r[0], r[1], r[2], r[3]);
      ctx.fillStyle = COL.roi + '26'; ctx.fillRect(r[0], r[1], r[2], r[3]);
      ctx.fillStyle = selected ? '#a855f7' : COL.roi;
      ctx.font = `bold ${fontPx}px sans-serif`;
      ctx.fillText(String(i + 1), r[0] + lw * 2, Math.min(cv.height - 4, r[1] + fontPx + lw));
      // 四条边各画一个可拖动把手；绘制与命中半径完全一致，所见即所得。
      const hr = handleRadius(r, scale);
      for (const p of handlePoints(r, hr, cv.width, cv.height)) {
        ctx.beginPath(); ctx.arc(p.x, p.y, hr, 0, Math.PI * 2);
        ctx.fillStyle = selected ? '#a855f7' : COL.roi;
        ctx.fill();
        ctx.lineWidth = Math.max(1, scale); ctx.strokeStyle = '#fff'; ctx.stroke();
        ctx.fillStyle = '#fff';
        drawArrow(p.x, p.y, p.side, hr);
      }
    }
    if (drag && drag.kind === 'new') {
      const [x, y, w, hh] = normalizeRect(drag.x0, drag.y0, drag.x1, drag.y1);
      ctx.lineWidth = lw; ctx.strokeStyle = '#a855f7'; ctx.setLineDash([6 * scale, 4 * scale]);
      ctx.strokeRect(x, y, w, hh); ctx.setLineDash([]);
      ctx.fillStyle = COL.roi + '22'; ctx.fillRect(x, y, w, hh);
    }
    $('#roiInfo').textContent = rois.length
      ? `已选 ${rois.length} 个区域 · 拖框内移动，拖四边箭头拉伸，框外拖动新增（最多 ${MAX_ROIS} 个）`
      : '全画面检测：扫描整帧，可能误检台标/弹幕；拖动画面可新增选区';
    $('#previewHint').textContent = rois.length ? `${rois.length} 个选区` : '全画面';
  }
  function finishDrag() {
    if (!drag) return;
    const d = drag; drag = null;
    const minW = Math.max(12, 12 * uiScale()), minH = Math.max(10, 10 * uiScale());
    if (d.kind === 'new') {
      const [x, y, w, hh] = normalizeRect(d.x0, d.y0, d.x1, d.y1).map(Math.round);
      if (w >= minW && hh >= minH) {
        if (rois.length < MAX_ROIS) { rois.push([x, y, w, hh]); active = rois.length - 1; }
        else toast(`最多支持 ${MAX_ROIS} 个选区，可先删除一个再新增。`);
      }
    }
    draw();
  }
  cv.addEventListener('pointerdown', e => {
    if (!v) return;
    e.preventDefault();
    try { cv.setPointerCapture(e.pointerId); } catch { /* 忽略 */ }
    const [x, y] = toSrc(e);
    const scale = uiScale();
    const h = hitHandle(rois, x, y, r => handleRadius(r, scale), cv.width, cv.height);
    if (h) {
      active = h.idx;
      drag = { kind: h.side, idx: h.idx, orig: rois[h.idx].slice(), x0: x, y0: y, x1: x, y1: y };
    } else {
      const idx = hitInterior(rois, x, y);
      active = idx;
      drag = idx >= 0
        ? { kind: 'move', idx, orig: rois[idx].slice(), x0: x, y0: y, x1: x, y1: y }
        : { kind: 'new', idx: -1, orig: null, x0: x, y0: y, x1: x, y1: y };
    }
    draw();
  });
  cv.addEventListener('pointermove', e => {
    if (!drag) return;
    e.preventDefault();
    const [x, y] = toSrc(e);
    drag.x1 = x; drag.y1 = y;
    if (drag.kind !== 'new') {
      const scale = uiScale();
      rois[drag.idx] = applyDrag(drag.orig, drag.kind, x - drag.x0, y - drag.y0,
        Math.max(12, 12 * scale), Math.max(10, 10 * scale));
    }
    draw();
  });
  cv.addEventListener('pointerup', e => {
    try { cv.releasePointerCapture(e.pointerId); } catch { /* 忽略 */ }
    finishDrag();
  });
  cv.addEventListener('pointercancel', finishDrag);
  $('#resetRoi').onclick = () => { const def = defaultRoi(); rois = def ? [def] : []; active = rois.length ? 0 : -1; draw(); };
  $('#fullRoi').onclick = () => { rois = []; active = -1; draw(); };
  $('#clearRoi').onclick = () => { rois.pop(); active = Math.min(active, rois.length - 1); draw(); };

  // 视频播放预览：原生 video 播画面与声音，按 currentTime 把识别出的字幕叠在画面上。
  function fmtPvTime(s) {
    if (!isFinite(s) || s < 0) s = 0;
    const n = Math.floor(s), hh = Math.floor(n / 3600), mm = Math.floor(n % 3600 / 60), ss = n % 60;
    return (hh ? hh + ':' + String(mm).padStart(2, '0') : mm) + ':' + String(ss).padStart(2, '0');
  }
  function updatePvSub() {
    const t = pv.currentTime || 0;
    const on = $('#pvShow').checked && subs.length > 0;
    const cur = on ? subs.filter(s => t >= s.start && t <= s.end) : [];
    if (!cur.length) { pvSub.classList.add('hidden'); pvSub.textContent = ''; return; }
    pvSub.textContent = cur.map(s => s.text).join('\n');
    pvSub.style.fontSize = $('#pvSize').value + 'px';
    pvSub.classList.remove('hidden');
  }
  function syncPvControls() {
    const d = isFinite(pv.duration) && pv.duration > 0 ? pv.duration : (v ? v.info.duration : 0);
    pvSeek.max = Math.max(0.01, d - 0.01);
    pvSeek.value = Math.min(pv.currentTime || 0, d);
    pvTime.textContent = fmtPvTime(pv.currentTime || 0) + ' / ' + fmtPvTime(d);
    pvToggle.textContent = pv.paused ? '▶ 播放' : '❚❚ 暂停';
    updatePvSub();
  }
  for (const ev of ['loadedmetadata', 'timeupdate', 'seeking', 'play', 'pause', 'ended']) pv.addEventListener(ev, syncPvControls);
  pv.addEventListener('error', () => {
    if (pvUrl) toast('播放器无法直接解码此视频（可能编码不受 WebView 支持）；仍可用选区帧和字幕列表核对。', 'error');
  });
  pvToggle.onclick = async () => {
    if (!pv.src) return;
    if (pv.paused) {
      try { await pv.play(); } catch (e) { toast('播放失败：' + (e.message || e), 'error'); }
    } else pv.pause();
  };
  pvSeek.oninput = () => {
    const t = +pvSeek.value;
    try { pv.currentTime = t; } catch { /* 元数据未就绪 */ }
    pvTime.textContent = fmtPvTime(t) + ' / ' + fmtPvTime(isFinite(pv.duration) ? pv.duration : (v ? v.info.duration : 0));
    updatePvSub();
  };
  $('#pvShow').onchange = updatePvSub;
  $('#pvSize').oninput = () => { $('#pvSizeL').textContent = $('#pvSize').value; updatePvSub(); };
  $('#pvJump').onclick = () => {
    if (!v) { toast('请先选择视频。'); return; }
    $('#playCard').classList.remove('hidden'); $('#playCard').open = true;
    $('#playCard').scrollIntoView({ behavior: 'smooth', block: 'start' });
    if (subs.length) {
      const t = Math.min(Math.max(0, subs[0].start), isFinite(pv.duration) ? pv.duration : v.info.duration);
      try { pv.currentTime = Math.max(0, t - 0.15); } catch { /* 忽略 */ }
    }
    pvToggle.onclick();
  };

  const bindRange = (id, label, fmt) => { const el = $(id); el.oninput = () => { $(label).textContent = fmt(el.value); }; };
  bindRange('#sim', '#simL', x => x + '%');
  bindRange('#conf', '#confL', x => x + '%');
  bindRange('#minDur', '#minDurL', x => (+x).toFixed(1) + ' 秒');
  bindRange('#aiCtx', '#aiCtxL', x => x + ' 条');
  bindRange('#aiRatio', '#aiRatioL', x => x + '%');
  bindRange('#fuseTol', '#fuseTolL', x => (+x).toFixed(1) + ' 秒');

  // AI 校正配置只保存在本机 localStorage，不随视频上传。
  const CFG_KEY = 'pw_correction_cfg';
  function loadAiCfg() {
    try { return { ...CORRECTION_DEFAULTS, ...JSON.parse(localStorage.getItem(CFG_KEY) || '{}') }; }
    catch { return { ...CORRECTION_DEFAULTS }; }
  }
  function saveAiCfg() {
    const c = {
      baseUrl: $('#aiBase').value.trim(), apiKey: $('#aiKey').value.trim(), model: $('#aiModel').value.trim(),
      maxContextEntries: +$('#aiCtx').value, maxEditRatio: +$('#aiRatio').value / 100,
      background: $('#aiNote').value.trim(), glossary: '',
    };
    try { localStorage.setItem(CFG_KEY, JSON.stringify(c)); } catch { /* 隐私模式不可写 */ }
    return c;
  }
  const hasAiCfg = c => !!(c.baseUrl && c.apiKey && c.model);
  const savedAi = loadAiCfg();
  $('#aiEnable').checked = !!savedAi.enable;
  $('#aiBase').value = savedAi.baseUrl || '';
  $('#aiKey').value = savedAi.apiKey || '';
  $('#aiModel').value = savedAi.model || '';
  $('#aiCtx').value = savedAi.maxContextEntries ?? 12;
  $('#aiCtxL').textContent = $('#aiCtx').value + ' 条';
  $('#aiRatio').value = Math.round((savedAi.maxEditRatio ?? 0.45) * 100);
  $('#aiRatioL').textContent = $('#aiRatio').value + '%';
  $('#aiNote').value = savedAi.background || '';
  const persistAi = () => {
    const c = saveAiCfg();
    try { localStorage.setItem(CFG_KEY, JSON.stringify({ ...c, enable: $('#aiEnable').checked })); } catch { /* 忽略 */ }
  };
  for (const id of ['#aiEnable', '#aiBase', '#aiKey', '#aiModel', '#aiCtx', '#aiRatio', '#aiNote']) {
    $(id).addEventListener('change', persistAi);
  }

  // AI 翻译配置同样只保存在本机，API 凭据与校正卡片共用。
  const TR_CFG_KEY = 'pw_translation_cfg';
  function loadTrCfg() {
    try { return { ...TRANSLATION_DEFAULTS, ...JSON.parse(localStorage.getItem(TR_CFG_KEY) || '{}') }; }
    catch { return { ...TRANSLATION_DEFAULTS }; }
  }
  function saveTrCfg() {
    const c = {
      sourceLang: $('#trSource').value, targetLang: $('#trTarget').value,
      glossary: $('#trGlossary').value.trim(), background: $('#trBackground').value.trim(),
    };
    try { localStorage.setItem(TR_CFG_KEY, JSON.stringify({ ...c, enable: $('#trEnable').checked })); } catch { /* 忽略 */ }
    return c;
  }
  const savedTr = loadTrCfg();
  $('#trEnable').checked = !!savedTr.enable;
  $('#trSource').value = LANG_NAMES[savedTr.sourceLang] ? savedTr.sourceLang : 'auto';
  $('#trTarget').value = LANG_NAMES[savedTr.targetLang] ? savedTr.targetLang : 'zh-Hans';
  $('#trGlossary').value = savedTr.glossary || '';
  $('#trBackground').value = savedTr.background || '';
  for (const id of ['#trEnable', '#trSource', '#trTarget', '#trGlossary', '#trBackground']) {
    $(id).addEventListener('change', saveTrCfg);
  }

  // 折叠面板右侧的简短摘要：不展开也能看到当前配置，需要调整时再点开对应分组。
  function updateAccHints() {
    $('#paramsHint').textContent = mode === 'fusion'
      ? fusionLabel()
      : mode === 'asr' ? `ASR · ${asrLangLabel()}`
        : `OCR · ${$('#fps').value} fps · ${$('#sim').value}%`;
    $('#aiCardHint').textContent = $('#aiEnable').checked ? '自动校正已开启'
      : (hasAiCfg(saveAiCfg()) ? '已配置 API' : '未启用');
    $('#trCardHint').textContent = $('#trEnable').checked ? LANG_NAMES[$('#trTarget').value] : '未启用';
    $('#previewHint').textContent = rois.length ? `${rois.length} 个选区` : '全画面';
    $('#playHint').textContent = subs.length ? `${subs.length} 条字幕` : (v ? '可播放' : '导入后可用');
  }
  bindRange('#fuseMergeSim', '#fuseMergeSimL', x => x + '%');
  for (const id of ['#fps', '#sim', '#conf', '#asrLang', '#fusePolicy', '#fuseTol', '#subLang', '#fuseTimeSource', '#fuseMerge', '#fuseAiAlign', '#aiEnable', '#aiBase', '#aiKey', '#aiModel', '#trEnable', '#trTarget']) {
    $(id).addEventListener('change', () => { updateFusionModeUI(); updateAccHints(); });
  }
  updateAccHints();

  async function runCorrection({ signal, onProgress } = {}) {
    const cfg = saveAiCfg();
    if (!hasAiCfg(cfg)) throw new Error('AI 校正配置不完整：请填写 Base URL、API Key 和模型名称。');
    if (!subs.length) throw new Error('请先识别字幕，再执行 AI 安全校正。');
    const res = await correctSubtitles(subs, {
      ...cfg,
      lang: mode === 'ocr' ? 'zh'
        : mode === 'fusion' && isCrossLingual() ? (ocrLangValue() === 'ja' ? 'ja' : 'zh')
          : activeAsrLang(),
    }, { signal, onProgress });
    subs = res.subtitles;
    return res.stats;
  }

  async function runTranslation({ signal, onProgress } = {}) {
    const api = saveAiCfg(), tr = saveTrCfg();
    if (!hasAiCfg(api)) throw new Error('AI 翻译配置不完整：请先在「AI 安全校正」中填写 Base URL、API Key 和模型名称。');
    if (!subs.length) throw new Error('请先识别字幕，再执行 AI 翻译。');
    const res = await translateSubtitles(subs, {
      ...api, ...tr,
      maxContextEntries: api.maxContextEntries,
    }, { signal, onProgress });
    subs = res.subtitles;
    return res.stats;
  }

  // 手动执行校正 / 翻译的通用按钮逻辑。
  function bindAiButton(id, label, runner, statId) {
    $(id).onclick = async () => {
      if (busy) return;
      if (!subs.length) { toast(`请先识别字幕，再执行 ${label}。`); return; }
      busy = true; controller = new AbortController();
      $('#go').disabled = true; $('#aiCorrect').disabled = true; $('#aiTranslate').disabled = true; $('#cancel').disabled = false;
      prog.start(`正在 ${label}…`);
      try {
        const st = await runner({
          signal: controller.signal,
          onProgress: (done, total, msg) => prog.set(Math.min(0.99, done / Math.max(1, total)), msg || `${label}中 · 第 ${done}/${total} 批`),
        });
        renderResults();
        $(statId).textContent = `${label}：采纳 ${st.changed} 条，安全回退 ${st.rejected} 条`;
        prog.done(`${label}完成 · 采纳 ${st.changed} 条，安全回退 ${st.rejected} 条`);
      } catch (e) {
        if (controller.signal.aborted) prog.done(`已停止${label} · 原文已保留（${subs.length} 条）`);
        else prog.error(e);
      } finally {
        controller = null; busy = false;
        $('#go').disabled = false; $('#aiCorrect').disabled = false; $('#aiTranslate').disabled = false; $('#cancel').disabled = true;
      }
    };
  }
  bindAiButton('#aiCorrect', 'AI 安全校正', runCorrection, '#aiStat');
  bindAiButton('#aiTranslate', 'AI 翻译', runTranslation, '#trStat');

  // 结果渲染与编辑
  function renderResults() {
    const list = $('#subList'); list.innerHTML = '';
    for (let i = 0; i < subs.length; i++) {
      const s = subs[i];
      const row = h(`<div class="sub-row"><span class="sub-idx">${i + 1}</span>
        <span class="sub-time">${formatSrtTime(s.start)} → ${formatSrtTime(s.end)}</span>
        <input class="sub-text grow" type="text" value="${esc(s.text)}" aria-label="编辑第 ${i + 1} 条字幕">
        <button class="x" title="定位到该字幕" aria-label="定位到该字幕">▶</button>
        <button class="x" title="删除该条" aria-label="删除该条">✕</button></div>`);
      const [jump, del] = row.querySelectorAll('button');
      $('.sub-text', row).oninput = e => { s.text = e.target.value; refreshExport(); };
      jump.onclick = () => {
        const t = Math.min(+$('#t').max, s.start);
        $('#t').value = t; loadFrame();
        try { pv.currentTime = Math.min(t, isFinite(pv.duration) ? pv.duration : v.info.duration); } catch { /* 忽略 */ }
        syncPvControls();
      };
      del.onclick = () => { subs.splice(i, 1); renderResults(); };
      list.appendChild(row);
    }
    $('#summary').innerHTML = mode === 'fusion'
      ? (fusionStats && fusionStats.crossLingual
        ? `跨语种时间轴校准 <b>${subs.length}</b> 条字幕 · 音频 ${ASR_LANGS[activeAsrLang()].label} / 画面 ${LANG_NAMES[ocrLangValue()] || ocrLangValue()} · 匹配 ${fusionStats.matched} 条、合并相似 ${fusionStats.ocrMerged} 条、剔除无语音画面文字 ${fusionStats.adFiltered} 条${fusionStats.semanticAligned ? ' · AI 译文辅助配对' : ''} · 耗时 ${stats ? stats.seconds.toFixed(1) : '0'} 秒`
        : `联合校准 <b>${subs.length}</b> 条字幕 · 语音定时 + OCR 定字形（${asrLangLabel()}）· 匹配 ${fusionStats ? fusionStats.matched : 0} 条、OCR 纠字 ${fusionStats ? fusionStats.ocrCorrected : 0} 条、剔除无语音画面文字 ${fusionStats ? fusionStats.adFiltered : 0} 条 · 耗时 ${stats ? stats.seconds.toFixed(1) : '0'} 秒`)
      : mode === 'asr'
        ? `共识别 <b>${subs.length}</b> 条字幕 · 语音识别（${asrLangLabel()}）· 耗时 ${stats ? stats.seconds.toFixed(1) : '0'} 秒`
        : `共识别 <b>${subs.length}</b> 条字幕 · 扫描 ${stats ? stats.frames : 0} 帧（OCR ${stats ? stats.ocr : 0} 帧，跳过静止 ${stats ? stats.skipped : 0} 帧）· 耗时 ${stats ? stats.seconds.toFixed(1) : '0'} 秒`;
    if ($('#trStat').textContent) $('#summary').innerHTML += ` · 已翻译为 ${LANG_NAMES[$('#trTarget').value]}`;
    refreshExport(); updateAccHints();
  }
  function refreshExport() { $('#srtPrev').textContent = toSrt(subs); updatePvSub(); }
  const subBlob = ext => new Blob([ext === 'srt' ? toSrt(subs) : toTxt(subs)], { type: 'text/plain;charset=utf-8' });
  const subName = ext => outName(v.info, '字幕', ext);

  $('#dlSrt').onclick = async () => {
    try { toast(await saveTextFile(subBlob('srt'), subName('srt')), 'ok'); }
    catch (e) { prog.error(e); }
  };
  $('#dlTxt').onclick = async () => {
    try { toast(await saveTextFile(subBlob('txt'), subName('txt')), 'ok'); }
    catch (e) { prog.error(e); }
  };
  $('#shareSub').onclick = async () => {
    try { await shareTextFile(subBlob('srt'), subName('srt')); }
    catch (e) { if (!/cancel|取消/i.test(e.message || '')) prog.error(e); }
  };
  $('#shareSub').classList.toggle('hidden', !isNative());

  $('#cancel').onclick = () => { if (controller) controller.abort(); };

  // 识别完成后的统一收尾：识别 →（可选）AI 安全校正 →（可选）AI 翻译 → 渲染导出。
  async function finalize(t0) {
    stats.seconds = (performance.now() - t0) / 1000;
    let extra = '';
    const apiReady = hasAiCfg(saveAiCfg());
    const autoStep = (label, flag, runner, statId) => {
      if (!flag || !apiReady || !subs.length) return Promise.resolve();
      prog.set(0.99, `正在 ${label}…`);
      return runner({
        signal: controller.signal,
        onProgress: (done, total, msg) => prog.set(0.99, msg || `${label}中 · 第 ${done}/${total} 批`),
      }).then(st => {
        extra += ` · ${label}采纳 ${st.changed} 条，安全回退 ${st.rejected} 条`;
        $(statId).textContent = `${label}：采纳 ${st.changed} 条，安全回退 ${st.rejected} 条`;
      }).catch(e => {
        if (controller.signal.aborted) throw e;
        $(statId).textContent = `${label}失败，原文已保留：` + (e.message || e);
        toast(`${label}失败，已保留原文：` + (e.message || e), 'error');
      });
    };
    await autoStep('AI 安全校正', $('#aiEnable').checked, runCorrection, '#aiStat');
    await autoStep('AI 翻译', $('#trEnable').checked, runTranslation, '#trStat');
    renderResults();
    $('#resultCard').classList.remove('hidden');
    prog.done(`完成 · 共 ${subs.length} 条字幕${extra}`);
    $('#resultCard').scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  // 画面 OCR 扫描：进度映射到 [p0, p1]，返回合并后的字幕条目。
  async function runOcrScan(opts, { p0 = 0, p1 = 0.99 } = {}) {
    const fps = +$('#fps').value, useSkip = $('#skipStatic').checked;
    records = [];
    stats.frames = 0; stats.ocr = 0; stats.skipped = 0;
    let lastSig = null, lastText = '', prevT = -1;
    prog.start(engine ? '正在扫描视频…' : '正在加载识别模型…');
    if (!engine) engine = await SubOcrEngine.create(m => prog.set(p0 + 0.01, m));
    prog.set(p0, '正在扫描视频');
    await scanFrames(v, { fps, signal: controller.signal }, async (canvas, t) => {
      if (t <= prevT) return;
      prevT = t;
      stats.frames++;
      const clipped = rois.length
        ? rois.map(r => clampRoiToCanvas(r, canvas.width, canvas.height)).filter(Boolean)
        : [];
      const curSig = useSkip ? frameSignatures(canvas, clipped.length ? clipped : (rois.length ? [] : [null])) : null;
      const same = useSkip && lastSig && signatureDiff(lastSig, curSig) < 0.015;
      let text = lastText;
      if (same) {
        stats.skipped++;
      } else {
        const regions = rois.length ? clipped : [null]; // 空选区列表 = 全画面检测；有框但全越界 = 不识别
        const all = [];
        for (const region of regions) all.push(...await engine.recognize(canvas, region));
        stats.ocr++;
        const seen = [];
        const ok = all.filter(l => l.score >= opts.confidence)
          .sort((a, b) => a.box[1] - b.box[1] || a.box[0] - b.box[0])
          .filter(l => {
            // 多框重叠时，同一行可能被重复识别，按文本与位置近似去重。
            const dup = seen.some(o => o.text === l.text && Math.abs(o.box[1] - l.box[1]) < 16 && Math.abs(o.box[0] - l.box[0]) < 80);
            if (!dup) seen.push(l);
            return !dup;
          });
        text = ok.map(l => l.text).join(' ').normalize('NFKC').replace(/\s+/g, ' ').trim();
        lastSig = curSig;
        lastText = text;
      }
      if (text) records.push({ time: t, text });
      const p = p0 + (p1 - p0) * Math.min(0.99, t / Math.max(0.1, v.info.duration));
      prog.set(p, `画面识别中 · ${t.toFixed(1)} / ${v.info.duration.toFixed(1)} 秒`);
    });
    return mergeSubtitleFrames(records, opts);
  }

  // 语音识别：进度映射到 [p0, p1]，从魔搭仓库下载所选语言模型。
  async function runAsr(opts, { p0 = 0, p1 = 0.99 } = {}) {
    prog.start('正在准备语音识别模型…');
    return transcribeVideo(v, {
      lang: selectedAsrLang(),
      signal: controller.signal,
      minDuration: opts.minDuration,
      onProgress: (loaded, total, info) => {
        const ph = info && info.phase;
        if (ph === 'audio') {
          const d = total || v.info.duration;
          prog.set(p0 + (p1 - p0) * Math.min(0.99, loaded / Math.max(0.1, d)),
            `识别语音中 · ${loaded.toFixed(1)} / ${d.toFixed(1)} 秒`);
        } else if (ph === 'lid') {
          prog.set(p0 + (p1 - p0) * Math.min(0.07, total ? loaded / total * 0.07 : 0.01),
            `下载语言检测模型… ${(loaded / 1e6).toFixed(1)}${total ? ' / ' + (total / 1e6).toFixed(1) : ''} MB`);
        } else if (ph === 'lid-audio') {
          prog.set(p0 + (p1 - p0) * 0.08, `检测语音语种… ${loaded.toFixed(1)} / ${total.toFixed(1)} 秒`);
        } else if (ph === 'detected') {
          detectedLang = info.lang; detectedConf = info.confidence || 0;
          updateAccHints();
          prog.set(p0 + (p1 - p0) * 0.1, detectedLang
            ? `检测到 ${ASR_LANGS[detectedLang].label}（${Math.round(detectedConf * 100)}%），正在下载识别模型…`
            : '未检测到清晰语音，将按中文识别…');
        } else if (ph === 'loading') {
          prog.set(p0 + (p1 - p0) * 0.3, '正在初始化语音模型…（首次加载约需十几秒）');
        } else {
          prog.set(p0 + (p1 - p0) * (0.1 + Math.min(0.15, total ? loaded / total * 0.15 : 0.05)),
            `下载语音模型… ${(loaded / 1e6).toFixed(1)}${total ? ' / ' + (total / 1e6).toFixed(1) : ''} MB`);
        }
      },
    });
  }

  $('#go').onclick = async () => {
    if (!v || busy) return;
    if ((mode === 'asr' || mode === 'fusion') && !v.info.audio) {
      prog.error(new Error('该视频没有音轨，无法使用语音识别或联合校准。请切换到「画面文字 OCR」。')); return;
    }
    busy = true; controller = new AbortController();
    $('#go').disabled = true; $('#aiCorrect').disabled = true; $('#aiTranslate').disabled = true; $('#cancel').disabled = false;
    const lock = await keepAwake();
    const t0 = performance.now();
    const opts = {
      similarity: +$('#sim').value / 100,
      confidence: +$('#conf').value / 100,
      minDuration: +$('#minDur').value,
      sampleInterval: 1 / +$('#fps').value,
    };
    fusionStats = null; subs = [];
    stats = { frames: 0, ocr: 0, skipped: 0, seconds: 0 };
    try {
      if (mode === 'asr') {
        subs = await runAsr(opts);
      } else if (mode === 'fusion') {
        const ocrSubs = await runOcrScan(opts, { p0: 0, p1: 0.55 });
        if ($('#subLang').value === 'auto') detectedSubLang = guessSubtitleLang(ocrSubs.map(s => s.text));
        updateFusionModeUI(); updateAccHints();
        const cross = isCrossLingual();
        prog.set(0.56, cross
          ? `画面文字已就绪（${LANG_NAMES[ocrLangValue()]}），正在识别${ASR_LANGS[activeAsrLang()].label}语音…`
          : '画面文字已就绪，正在识别语音…');
        const asrSubs = await runAsr(opts, { p0: 0.56, p1: 0.96 });
        let translatedAsr = null;
        if (cross && $('#fuseAiAlign').checked) {
          const api = saveAiCfg();
          if (!hasAiCfg(api)) throw new Error('已开启「AI 译文辅助配对」，请先填写 Base URL、API Key 和模型名称；或取消该选项以使用纯本地时间轴校准。');
          prog.set(0.965, '正在把语音译文用于语义配对（仅辅助对齐，不改字幕文字）…');
          const trRes = await translateSubtitles(
            asrSubs.map((s, i) => ({ index: i + 1, start: s.start, end: s.end, text: s.text })),
            {
              ...api,
              sourceLang: activeAsrLang(),
              targetLang: ocrLangValue() === 'zh' ? 'zh-Hans' : ocrLangValue(),
              maxContextEntries: api.maxContextEntries,
            },
            { signal: controller.signal, onProgress: (done, total, msg) => prog.set(0.96 + 0.02 * done / Math.max(1, total), msg || '译文辅助配对中…') },
          );
          translatedAsr = asrSubs.map((s, i) => (trRes.subtitles[i] && trRes.subtitles[i].text) || s.text);
        }
        const fused = fuseSubtitles(ocrSubs, asrSubs, {
          ...FUSION_DEFAULTS,
          tolerance: +$('#fuseTol').value,
          textPolicy: $('#fusePolicy').value,
          dropAds: $('#fuseAds').checked,
          keepAsrOnly: $('#fuseAsrOnly').checked,
          crossLingual: cross,
          timeSource: $('#fuseTimeSource').value,
          mergeSimilar: $('#fuseMerge').checked,
          mergeThreshold: +$('#fuseMergeSim').value / 100,
          translatedAsr,
        });
        subs = fused.subtitles; fusionStats = fused.stats;
        $('#stat').textContent = fusionStats.crossLingual
          ? `跨语种时间轴校准：匹配 ${fusionStats.matched} 条 · 合并相似 ${fusionStats.ocrMerged} 条 · 剔除无语音画面文字 ${fusionStats.adFiltered} 条${fusionStats.semanticAligned ? ' · AI 译文辅助配对' : ''}`
          : `联合校准：匹配 ${fusionStats.matched} 条 · OCR 纠字 ${fusionStats.ocrCorrected} 条 · 剔除无语音画面文字 ${fusionStats.adFiltered} 条`;
      } else {
        subs = await runOcrScan(opts);
      }
      await finalize(t0);
    } catch (e) {
      stats.seconds = (performance.now() - t0) / 1000;
      if (controller.signal.aborted) {
        // 停止时保留已经扫出的画面文字，避免白跑一趟
        if (!subs.length && mode !== 'asr' && records.length) subs = mergeSubtitleFrames(records, opts);
        if (subs.length) { renderResults(); $('#resultCard').classList.remove('hidden'); }
        prog.done(`已停止 · 已提取 ${subs.length} 条字幕`);
      } else prog.error(e);
    } finally {
      lock && lock.release && lock.release();
      controller = null; busy = false;
      $('#go').disabled = false; $('#aiCorrect').disabled = false; $('#aiTranslate').disabled = false; $('#cancel').disabled = true;
    }
  };
}
