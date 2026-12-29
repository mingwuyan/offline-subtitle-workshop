// 字幕选区交互：四边把手拉伸、框内移动、框外新增、超出画面边界钳制。
// 坐标单位为 canvas 源像素；[x, y, w, h] 允许为负或超过画面尺寸，识别时再做交集钳制。

export const SIDES = ['n', 's', 'w', 'e'];

export function normalizeRect(x0, y0, x1, y1) {
  return [Math.min(x0, x1), Math.min(y0, y1), Math.abs(x1 - x0), Math.abs(y1 - y0)];
}

// 把手绘制与命中共用同一个半径：所见即所得，避免点框内被放大后的热区误判成拉伸。
// scale = canvas 源宽 / CSS 显示宽；返回 canvas 源像素半径，屏幕上约 4~11 CSS px。
export function handleRadius(roi, scale) {
  return Math.min(11 * scale, Math.max(4 * scale, Math.min(roi[2], roi[3]) / 2.4));
}

// 把手显示在对应边的中点；把中点钳制在可视范围内，保证框拖到画面边缘甚至超出时把手仍可点。
export function handlePoints(roi, radius, cw, ch) {
  const [x, y, w, h] = roi;
  const lim = (v, hi) => Math.max(radius, Math.min(hi - radius, v));
  const cx = lim(x + w / 2, cw), cy = lim(y + h / 2, ch);
  // 把手略微外移，让框内几乎是纯移动区，避免手指点框内时误触发拉伸。
  const off = radius * 0.35;
  return [
    { side: 'n', x: cx, y: lim(y - off, ch) },
    { side: 's', x: cx, y: lim(y + h + off, ch) },
    { side: 'w', x: lim(x - off, cw), y: cy },
    { side: 'e', x: lim(x + w + off, cw), y: cy },
  ];
}

// 后画的框优先命中；先判把手再判框内。radius 可为数字或 (roi, idx) => 半径函数。
export function hitHandle(rois, x, y, radius, cw, ch) {
  for (let i = rois.length - 1; i >= 0; i--) {
    const r = typeof radius === 'function' ? radius(rois[i], i) : radius;
    for (const p of handlePoints(rois[i], r, cw, ch)) {
      if (Math.hypot(x - p.x, y - p.y) <= r) return { idx: i, side: p.side };
    }
  }
  return null;
}

export function hitInterior(rois, x, y) {
  for (let i = rois.length - 1; i >= 0; i--) {
    const [rx, ry, rw, rh] = rois[i];
    if (x >= rx && x <= rx + rw && y >= ry && y <= ry + rh) return i;
  }
  return -1;
}

// 按拖动类型计算新选区；minW/minH 防止拉翻或压扁，除此之外不限制超出画面。
export function applyDrag(orig, kind, dx, dy, minW = 16, minH = 12) {
  const [x, y, w, h] = orig;
  if (kind === 'move') return [x + dx, y + dy, w, h];
  if (kind === 'n') {
    const bottom = y + h;
    const top = Math.min(y + dy, bottom - minH);
    const nh = bottom - top;
    return [x, top, w, nh];
  }
  if (kind === 's') {
    const bottom = y + h + dy;
    return [x, y, w, Math.max(minH, bottom - y)];
  }
  if (kind === 'w') {
    const right = x + w;
    const left = Math.min(x + dx, right - minW);
    return [left, y, right - left, h];
  }
  if (kind === 'e') {
    const right = x + w + dx;
    return [x, y, Math.max(minW, right - x), h];
  }
  return orig.slice();
}

// 与画面求交，供 OCR 与静止帧签名使用；返回 null 表示完全在画面外。
export function clampRoiToCanvas(roi, cw, ch) {
  const [x, y, w, h] = roi;
  const x0 = Math.max(0, Math.round(x)), y0 = Math.max(0, Math.round(y));
  const x1 = Math.min(cw, Math.round(x + w)), y1 = Math.min(ch, Math.round(y + h));
  if (x1 - x0 < 4 || y1 - y0 < 4) return null;
  return [x0, y0, x1 - x0, y1 - y0];
}
