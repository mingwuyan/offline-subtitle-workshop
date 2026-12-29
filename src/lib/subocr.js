// 硬字幕 OCR 引擎：PP-OCRv6 det.onnx (DBNet) + rec.onnx (CTC) + keys.yml 中日英字典。
// 由 IndexLettering/android_index_lettering 的 MangaRecognition.kt 核心算法移植为 JS，
// 运行于 onnxruntime-web WASM，全程离线。模型权重 PP-OCRv6 版权归百度所有。

let ortP = null;
async function loadOrt() {
  if (!ortP) ortP = import('onnxruntime-web/wasm').then(ort => {
    ort.env.wasm.numThreads = self.crossOriginIsolated ? Math.min(4, navigator.hardwareConcurrency || 2) : 1;
    return ort;
  });
  return ortP;
}

const assetUrl = name => new URL(`./models/subtitle/${name}`, document.baseURI).href;

export function parseKeys(text) {
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/);
  const start = lines.findIndex(l => l.trim() === 'character_dict:');
  if (start < 0) throw new Error('OCR 字典格式错误：缺少 character_dict');
  const out = [];
  for (let i = start + 1; i < lines.length; i++) {
    const line = lines[i];
    if (!line.startsWith('  - ')) break;
    let raw = line.slice(4).trim();
    if (raw.startsWith("'") && raw.endsWith("'")) raw = raw.slice(1, -1).replace(/''/g, "'");
    else if (raw.startsWith('"') && raw.endsWith('"')) raw = raw.slice(1, -1);
    out.push(raw);
  }
  if (!out.length) throw new Error('OCR 字典为空');
  return out;
}

export class SubOcrEngine {
  static async create(onStatus = () => {}) {
    const ort = await loadOrt();
    onStatus('正在加载文字识别模型…');
    const [detBuf, recBuf, keysText] = await Promise.all([
      fetch(assetUrl('det.onnx')).then(r => { if (!r.ok) throw new Error('无法加载 det.onnx'); return r.arrayBuffer(); }),
      fetch(assetUrl('rec.onnx')).then(r => { if (!r.ok) throw new Error('无法加载 rec.onnx'); return r.arrayBuffer(); }),
      fetch(assetUrl('keys.yml')).then(r => { if (!r.ok) throw new Error('无法加载 keys.yml'); return r.text(); }),
    ]);
    const opts = { executionProviders: ['wasm'], graphOptimizationLevel: 'all' };
    const det = await ort.InferenceSession.create(detBuf, opts);
    const rec = await ort.InferenceSession.create(recBuf, opts);
    return new SubOcrEngine(ort, det, rec, parseKeys(keysText));
  }

  constructor(ort, det, rec, keys) {
    this.ort = ort;
    this.det = det;
    this.rec = rec;
    this.keys = keys;
    this.detInput = det.inputNames[0];
    this.recInput = rec.inputNames[0];
  }

  dispose() {
    try { this.det.release(); } catch { /* 已释放 */ }
    try { this.rec.release(); } catch { /* 已释放 */ }
  }

  // 在 canvas 的指定 ROI（[x,y,w,h]）内识别文字行；返回 [{ text, score, box:[x0,y0,x1,y1] }]。
  // box 为相对原 canvas 的左上角坐标，按 y 中心排序。
  async recognize(canvas, roi) {
    let sx = roi ? Math.round(roi[0]) : 0;
    let sy = roi ? Math.round(roi[1]) : 0;
    let sw = roi ? Math.round(roi[2]) : canvas.width;
    let sh = roi ? Math.round(roi[3]) : canvas.height;
    if (roi) {
      // 选区可拖到画面边缘之外，这里与画面求交，避免 drawImage 把越界区域拉伸。
      const x0 = Math.max(0, sx), y0 = Math.max(0, sy);
      const x1 = Math.min(canvas.width, sx + sw), y1 = Math.min(canvas.height, sy + sh);
      sx = x0; sy = y0; sw = x1 - x0; sh = y1 - y0;
    }
    if (sw < 16 || sh < 16) return [];
    const work = document.createElement('canvas');
    work.width = sw; work.height = sh;
    work.getContext('2d', { willReadFrequently: true }).drawImage(canvas, sx, sy, sw, sh, 0, 0, sw, sh);
    const src = work.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, sw, sh);
    const quads = await this.detect(src);
    const out = [];
    for (const q of quads.slice(0, 64)) {
      const fitted = fitRecognitionCropQuad(q, sw, sh);
      if (!fitted) continue;
      const crop = cropLine(src, fitted);
      const r = await this.recognizeLine(crop);
      if (!r) continue;
      const xs = [fitted.p0.x, fitted.p1.x, fitted.p2.x, fitted.p3.x];
      const ys = [fitted.p0.y, fitted.p1.y, fitted.p2.y, fitted.p3.y];
      out.push({
        text: r.text, score: r.score,
        box: [sx + Math.round(Math.min(...xs)), sy + Math.round(Math.min(...ys)),
              sx + Math.round(Math.max(...xs)), sy + Math.round(Math.max(...ys))],
      });
    }
    return out;
  }

  // DBNet 检测，返回原 ROI 坐标系下的文本行四边形。
  detect(src) {
    const ratio = Math.min(1, 960 / Math.max(src.width, src.height));
    const w = Math.max(32, Math.round(src.width * ratio / 32) * 32);
    const h = Math.max(32, Math.round(src.height * ratio / 32) * 32);
    let px;
    if (w === src.width && h === src.height) px = src.data;
    else {
      // src 是 ImageData，不能直接传给 drawImage；先放回临时画布再缩放。
      const tmp = document.createElement('canvas');
      tmp.width = src.width; tmp.height = src.height;
      tmp.getContext('2d', { willReadFrequently: true }).putImageData(src, 0, 0);
      const scaled = document.createElement('canvas');
      scaled.width = w; scaled.height = h;
      const ctx = scaled.getContext('2d', { willReadFrequently: true });
      ctx.drawImage(tmp, 0, 0, src.width, src.height, 0, 0, w, h);
      px = ctx.getImageData(0, 0, w, h).data;
    }
    const plane = w * h;
    const data = new Float32Array(3 * plane);
    const mean = [0.485, 0.456, 0.406], std = [0.229, 0.224, 0.225];
    for (let c = 0; c < 3; c++) {
      const dst = c * plane;
      for (let i = 0; i < plane; i++) data[dst + i] = (px[i * 4 + c] / 255 - mean[c]) / std[c];
    }
    return this.det.run({ [this.detInput]: new this.ort.Tensor('float32', data, [1, 3, h, w]) })
      .then(res => {
        const out = res[this.det.outputNames[0]];
        const raw = out.data;
        const pw = out.dims[3], ph = out.dims[2];
        const prob = new Float32Array(ph * pw);
        for (let y = 0; y < ph; y++) for (let x = 0; x < pw; x++) prob[y * pw + x] = raw[y * pw + x];
        out.dispose && out.dispose();
        return extractQuads(prob, pw, ph, src.width / pw, src.height / ph, 0.2, 0.45, 1.4);
      });
  }

  // 单行识别：透视裁剪后的 RGBA 48px 高行图 → 文本与平均置信度。
  recognizeLine(crop) {
    const targetW = Math.max(320, crop.width), H = 48;
    const plane = targetW * H;
    const data = new Float32Array(3 * plane);
    for (let y = 0; y < H; y++) for (let x = 0; x < targetW; x++) {
      const i = y * targetW + x;
      const s = (x < crop.width) ? (y * crop.width + x) * 4 : -1;
      const r = s >= 0 ? crop.data[s] : 127, g = s >= 0 ? crop.data[s + 1] : 127, b = s >= 0 ? crop.data[s + 2] : 127;
      data[i] = (r / 255 - 0.5) / 0.5;
      data[plane + i] = (g / 255 - 0.5) / 0.5;
      data[2 * plane + i] = (b / 255 - 0.5) / 0.5;
    }
    return this.rec.run({ [this.recInput]: new this.ort.Tensor('float32', data, [1, 3, H, targetW]) })
      .then(res => {
        const out = res[this.rec.outputNames[0]];
        const r = ctc(out.data, out.dims[2], this.keys);
        out.dispose && out.dispose();
        return r;
      });
  }
}

// CTC greedy 解码：blank = keys.length，space = keys.length + 1。
export function ctc(steps, T, keys) {
  const nCls = keys.length + 2;
  let sb = '', prev = -1, score = 0, n = 0;
  for (let t = 0; t < T; t++) {
    const off = t * nCls;
    if (off + nCls > steps.length) break;
    let best = 0;
    for (let i = 1; i < nCls; i++) if (steps[off + i] > steps[off + best]) best = i;
    if (best > 0 && best !== prev) {
      sb += best === keys.length + 1 ? ' ' : keys[best - 1];
      score += steps[off + best]; n++;
    }
    prev = best;
  }
  return n > 0 && score / n >= 0.5 ? { text: sb.trim(), score: score / n } : null;
}

const P = (x, y) => ({ x, y });
const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);

function quadCenter(q) { return P((q.p0.x + q.p1.x + q.p2.x + q.p3.x) / 4, (q.p0.y + q.p1.y + q.p2.y + q.p3.y) / 4); }
function quadSize(q) { return { w: dist(q.p0, q.p1), h: dist(q.p0, q.p3) }; }

function convexHull(points) {
  const sorted = points.slice().sort((a, b) => a.x - b.x || a.y - b.y);
  const uniq = sorted.filter((p, i) => i === 0 || p.x !== sorted[i - 1].x || p.y !== sorted[i - 1].y);
  if (uniq.length <= 2) return uniq;
  const cross = (o, a, b) => (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x);
  const hull = [];
  for (const p of uniq) {
    while (hull.length >= 2 && cross(hull[hull.length - 2], hull[hull.length - 1], p) <= 0) hull.pop();
    hull.push(p);
  }
  const lower = hull.length + 1;
  for (let i = uniq.length - 2; i >= 0; i--) {
    const p = uniq[i];
    while (hull.length >= lower && cross(hull[hull.length - 2], hull[hull.length - 1], p) <= 0) hull.pop();
    hull.push(p);
  }
  hull.pop();
  return hull;
}

function minAreaRect(hull) {
  if (hull.length < 3) return null;
  let best = Infinity, result = null;
  for (let i = 0; i < hull.length; i++) {
    const a = hull[i], b = hull[(i + 1) % hull.length];
    const dx = b.x - a.x, dy = b.y - a.y, len = Math.hypot(dx, dy);
    if (len < 1e-6) continue;
    const ux = dx / len, uy = dy / len, vx = -uy, vy = ux;
    let minU = Infinity, maxU = -Infinity, minV = Infinity, maxV = -Infinity;
    for (const p of hull) {
      const u = p.x * ux + p.y * uy, v = p.x * vx + p.y * vy;
      if (u < minU) minU = u; if (u > maxU) maxU = u;
      if (v < minV) minV = v; if (v > maxV) maxV = v;
    }
    const w = maxU - minU, hh = maxV - minV, area = w * hh;
    if (area < best && w > 1 && hh > 1) {
      best = area;
      const pt = (u, v) => P(u * ux + v * vx, u * uy + v * vy);
      const list = [pt(minU, minV), pt(maxU, minV), pt(maxU, maxV), pt(minU, maxV)].sort((a, b) => a.x - b.x);
      const left = list.slice(0, 2).sort((a, b) => a.y - b.y);
      const right = list.slice(2).sort((a, b) => a.y - b.y);
      result = { p0: left[0], p1: right[0], p2: right[1], p3: left[1] };
    }
  }
  return result;
}

function boxScore(prob, pw, ph, q) {
  const xs = [q.p0.x, q.p1.x, q.p2.x, q.p3.x], ys = [q.p0.y, q.p1.y, q.p2.y, q.p3.y];
  const x0 = Math.max(0, Math.floor(Math.min(...xs))), x1 = Math.min(pw - 1, Math.ceil(Math.max(...xs)));
  const y0 = Math.max(0, Math.floor(Math.min(...ys))), y1 = Math.min(ph - 1, Math.ceil(Math.max(...ys)));
  let sum = 0, count = 0;
  for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) { sum += prob[y * pw + x]; count++; }
  return count ? sum / count : 0;
}

function unclip(q, ratio) {
  const { w, h } = quadSize(q);
  if (w <= 1 || h <= 1) return q;
  const d = w * h * ratio / (2 * (w + h));
  const ux = (q.p1.x - q.p0.x) / w, uy = (q.p1.y - q.p0.y) / w;
  const vx = (q.p3.x - q.p0.x) / h, vy = (q.p3.y - q.p0.y) / h;
  const shift = (p, du, dv) => P(p.x + du * ux + dv * vx, p.y + du * uy + dv * vy);
  return {
    p0: shift(q.p0, -d, -d), p1: shift(q.p1, d, -d),
    p2: shift(q.p2, d, d), p3: shift(q.p3, -d, d),
  };
}

export function extractQuads(prob, pw, ph, sx, sy, binThresh, scoreThresh, unclipRatio) {
  const visited = new Uint8Array(ph * pw);
  const out = [];
  for (let y0 = 0; y0 < ph; y0++) for (let x0 = 0; x0 < pw; x0++) {
    const idx0 = y0 * pw + x0;
    if (visited[idx0] || prob[idx0] < binThresh) continue;
    const stack = [[x0, y0]];
    visited[idx0] = 1;
    const comp = [];
    while (stack.length) {
      const [x, y] = stack.pop();
      comp.push(P(x, y));
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        if (dx === 0 && dy === 0) continue;
        const nx = x + dx, ny = y + dy;
        if (nx < 0 || nx >= pw || ny < 0 || ny >= ph) continue;
        const ni = ny * pw + nx;
        if (!visited[ni] && prob[ni] >= binThresh) { visited[ni] = 1; stack.push([nx, ny]); }
      }
    }
    if (comp.length < 12) continue;
    const quad = minAreaRect(convexHull(comp));
    if (!quad) continue;
    const { w, h } = quadSize(quad);
    if (Math.min(w, h) < 3 || boxScore(prob, pw, ph, quad) < scoreThresh) continue;
    const un = unclip(quad, unclipRatio);
    const scale = p => P(p.x * sx, p.y * sy);
    out.push({ p0: scale(un.p0), p1: scale(un.p1), p2: scale(un.p2), p3: scale(un.p3) });
  }
  return out.sort((a, b) => {
    const ca = quadCenter(a), cb = quadCenter(b);
    return ca.y - cb.y || ca.x - cb.x;
  });
}

export function fitRecognitionCropQuad(q, imageW, imageH) {
  const clamp = (v, hi) => Math.max(0, Math.min(hi, Math.round(v)));
  const pts = [q.p0, q.p1, q.p2, q.p3].map(p => P(clamp(p.x, imageW), clamp(p.y, imageH)));
  return minAreaRect(convexHull(pts));
}

function corners(q) { return [q.p0, q.p1, q.p2, q.p3].flatMap(p => [p.x, p.y]); }

// 透视变换 + 双三次采样，输出 48px 高的 RGBA 行图（与 MangaRecognition.kt 一致）。
export function cropLine(src, quad) {
  const VERTICAL_RATIO = 1.2;
  const c = corners(quad);
  const vertical = quadSize(quad).h > quadSize(quad).w * VERTICAL_RATIO;
  const o = vertical ? Float64Array.from({ length: 8 }, (_, i) => c[(i + 2) % 8]) : Float64Array.from(c);
  const orientedW = Math.hypot(o[2] - o[0], o[3] - o[1]);
  const orientedH = Math.hypot(o[6] - o[0], o[7] - o[1]);
  const targetW = Math.max(32, Math.min(3200, Math.ceil(48 * orientedW / Math.max(1, orientedH))));
  const xs = [o[0], o[2], o[4], o[6]], ys = [o[1], o[3], o[5], o[7]];
  const ox = Math.max(0, Math.floor(Math.min(...xs)) - 3), oy = Math.max(0, Math.floor(Math.min(...ys)) - 3);
  const ex = Math.min(src.width, Math.ceil(Math.max(...xs)) + 4), ey = Math.min(src.height, Math.ceil(Math.max(...ys)) + 4);
  const rw = ex - ox, rh = ey - oy;
  const out = new Uint8ClampedArray(targetW * 48 * 4);
  if (rw <= 0 || rh <= 0) return { data: out, width: targetW, height: 48 };
  const roi = src.data;
  const sw = src.width;
  const m = perspective([0, 0, targetW, 0, targetW, 48, 0, 48], Array.from(o));
  const wx = new Float64Array(4), wy = new Float64Array(4);
  const TAB = 32, A = -0.75;
  for (let y = 0; y < 48; y++) for (let x = 0; x < targetW; x++) {
    const den = m[6] * x + m[7] * y + m[8];
    const scale = den !== 0 ? TAB / den : 0;
    const qx = Math.round((m[0] * x + m[1] * y + m[2]) * scale) - ox * TAB;
    const qy = Math.round((m[3] * x + m[4] * y + m[5]) * scale) - oy * TAB;
    const ix = Math.floor(qx / TAB), iy = Math.floor(qy / TAB);
    cubic(((qx % TAB) + TAB) % TAB / TAB, wx);
    cubic(((qy % TAB) + TAB) % TAB / TAB, wy);
    let r = 0, g = 0, b = 0;
    for (let j = 0; j < 4; j++) {
      const yy = Math.max(0, Math.min(rh - 1, iy - 1 + j));
      for (let i = 0; i < 4; i++) {
        const xx = Math.max(0, Math.min(rw - 1, ix - 1 + i));
        const wgt = wx[i] * wy[j], si = ((oy + yy) * sw + ox + xx) * 4;
        r += wgt * roi[si]; g += wgt * roi[si + 1]; b += wgt * roi[si + 2];
      }
    }
    const di = (y * targetW + x) * 4;
    out[di] = Math.max(0, Math.min(255, Math.round(r)));
    out[di + 1] = Math.max(0, Math.min(255, Math.round(g)));
    out[di + 2] = Math.max(0, Math.min(255, Math.round(b)));
    out[di + 3] = 255;
  }
  return { data: out, width: targetW, height: 48 };
}

const A_C = -0.75;
function cubic(t, out) {
  out[0] = ((A_C * (t + 1) - 5 * A_C) * (t + 1) + 8 * A_C) * (t + 1) - 4 * A_C;
  out[1] = ((A_C + 2) * t - (A_C + 3)) * t * t + 1;
  out[2] = ((A_C + 2) * (1 - t) - (A_C + 3)) * (1 - t) * (1 - t) + 1;
  out[3] = 1 - out[0] - out[1] - out[2];
}

function perspective(from, to) {
  const a = Array.from({ length: 8 }, () => new Float64Array(9));
  for (let i = 0; i < 4; i++) {
    const x = from[i * 2], y = from[i * 2 + 1], u = to[i * 2], v = to[i * 2 + 1];
    a[i].set([x, y, 1, 0, 0, 0, -x * u, -y * u, u]);
    a[i + 4].set([0, 0, 0, x, y, 1, -x * v, -y * v, v]);
  }
  for (let col = 0; col < 8; col++) {
    let pivot = col;
    for (let row = col; row < 8; row++) if (Math.abs(a[row][col]) > Math.abs(a[pivot][col])) pivot = row;
    [a[col], a[pivot]] = [a[pivot], a[col]];
    for (let row = 0; row < 8; row++) {
      if (row === col) continue;
      const f = a[row][col] / a[col][col];
      for (let k = col; k < 9; k++) a[row][k] -= f * a[col][k];
    }
  }
  return Float64Array.from({ length: 9 }, (_, i) => i === 8 ? 1 : a[i][8] / a[i][i]);
}
