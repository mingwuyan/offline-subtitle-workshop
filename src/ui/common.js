// 硬字幕提取工具共用的小型界面辅助函数。
import { openVideo, supported } from '../lib/video.js';

export const $ = (s, r = document) => r.querySelector(s);
export function h(html) { const t = document.createElement('template'); t.innerHTML = html.trim(); return t.content.firstElementChild; }
export const fmtBytes = b => b > 1e9 ? (b / 1e9).toFixed(2) + ' GB' : b > 1e6 ? (b / 1e6).toFixed(1) + ' MB' : Math.round(b / 1e3) + ' KB';
export const fmtTime = s => !isFinite(s) ? '–' : s < 60 ? Math.round(s) + ' 秒' : Math.floor(s / 60) + ' 分 ' + String(Math.round(s % 60)).padStart(2, '0') + ' 秒';
export const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
export const isNative = () => !!(window.Capacitor && window.Capacitor.isNativePlatform && window.Capacitor.isNativePlatform());

export function unsupportedNote() {
  if (supported()) return '';
  return `<div class="note warn">当前浏览器无法在设备本地处理视频（需要 WebCodecs 支持）。请使用较新版本的 Chrome、Edge，或安装安卓版应用。</div>`;
}

// 文件选择器 + 拖放区域。选中视频后调用 onVideo(v)。
export function dropzone(root, onVideo, onError) {
  const z = h(`<div class="drop" tabindex="0" role="button" aria-label="选择视频">
      <div class="circle"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 19V5"/><path d="m5 12 7-7 7 7"/></svg></div>
      <strong>选择视频</strong>或将文件拖到这里<div class="hint" style="margin-top:6px">支持 MP4、MOV、WebM · 始终留在本机</div>
      <input type="file" accept="video/*" hidden></div>`);
  const input = $('input', z);
  const open = async f => {
    if (!f) return;
    try { onVideo(await openVideo(f)); } catch (e) { onError(e); }
  };
  z.onclick = () => input.click();
  z.onkeydown = e => (e.key === 'Enter' || e.key === ' ') && input.click();
  input.onchange = () => open(input.files[0]);
  z.ondragover = e => { e.preventDefault(); z.classList.add('over'); };
  z.ondragleave = () => z.classList.remove('over');
  z.ondrop = e => { e.preventDefault(); z.classList.remove('over'); open(e.dataTransfer.files[0]); };
  root.appendChild(z);
  return z;
}

export function metaLine(info) {
  return `${esc(info.name)} · ${info.width}×${info.height} · ${info.fps.toFixed(2)} fps · ${info.duration.toFixed(1)} 秒 · ${fmtBytes(info.size)}${info.audio ? ' · 音频 ' + info.audio : ' · 无音频'}`;
}

// 屏幕顶部浮层提示
let toastBox = null;
export function toast(msg, type = 'info', { ms = 4200, detail = '' } = {}) {
  if (!document.body) return null;
  if (!toastBox || !document.body.contains(toastBox)) {
    toastBox = document.createElement('div');
    toastBox.className = 'pw-toasts';
    document.body.appendChild(toastBox);
  }
  const el = document.createElement('div');
  el.className = 'pw-toast ' + type;
  const text = document.createElement('div');
  text.className = 'pw-toast-text';
  text.textContent = String(msg);
  el.appendChild(text);
  if (detail) {
    const pre = document.createElement('pre');
    pre.className = 'pw-toast-detail';
    pre.textContent = detail;
    if (type !== 'error') pre.style.display = 'none';
    el.appendChild(pre);
    const btn = document.createElement('button');
    btn.className = 'pw-toast-btn';
    btn.textContent = pre.style.display === 'none' ? '详情' : '收起';
    btn.onclick = () => {
      const open = pre.style.display === 'none';
      pre.style.display = open ? 'block' : 'none';
      btn.textContent = open ? '收起' : '详情';
    };
    el.appendChild(btn);
  }
  const close = document.createElement('button');
  close.className = 'pw-toast-close';
  close.textContent = '×';
  close.setAttribute('aria-label', '关闭提示');
  close.onclick = () => el.remove();
  el.appendChild(close);
  toastBox.appendChild(el);
  const life = type === 'error' ? Math.max(ms, 12000) : ms;
  const timer = setTimeout(() => el.remove(), life);
  el.addEventListener('pointerenter', () => clearTimeout(timer));
  return el;
}

export function errDetail(e) {
  if (!e) return '';
  const msg = e.message || String(e);
  const stack = e.stack ? '\n' + String(e.stack).split('\n').slice(0, 6).join('\n') : '';
  return (msg + stack).slice(0, 1200);
}

// 进度条 + 状态提示与预计剩余时间。
export function progress(root) {
  const bar = $('.bar > div', root), st = $('.status', root);
  let t0 = 0;
  return {
    start(text) { t0 = performance.now(); bar.style.width = '0'; st.textContent = text; },
    set(p, text) {
      bar.style.width = (Math.max(0, Math.min(1, p)) * 100).toFixed(1) + '%';
      const el = (performance.now() - t0) / 1000, eta = p > 0.02 ? el / p - el : NaN;
      st.textContent = `${text} · ${Math.round(p * 100)}%` + (isFinite(eta) ? ` · 约剩 ${fmtTime(eta)}` : '');
    },
    done(text) { bar.style.width = '100%'; st.textContent = text; toast(text, 'ok'); },
    error(e) {
      const msg = e && (e.message || e) || '未知错误';
      st.innerHTML = `<span class="err">${esc(msg)}</span>`;
      toast('操作失败：' + msg, 'error', { detail: errDetail(e) });
    },
  };
}

// 安卓端：把字幕文件写入应用缓存，供 MediaStore 保存或系统分享复用。
let cached = null;
async function toCache(blob, name) {
  if (cached && cached.blob === blob && cached.name === name) return cached.uri;
  const { Filesystem, Directory } = await import('@capacitor/filesystem');
  await Filesystem.rmdir({ path: 'SubtitleWorkshop', directory: Directory.Cache, recursive: true }).catch(() => {});
  const path = 'SubtitleWorkshop/' + name;
  const b64 = await new Promise((res, rej) => {
    const r = new FileReader();
    r.onload = () => res(String(r.result).split(',')[1]);
    r.onerror = rej;
    r.readAsDataURL(blob);
  });
  await Filesystem.writeFile({ path, data: b64, directory: Directory.Cache, recursive: true });
  const { uri } = await Filesystem.getUri({ path, directory: Directory.Cache });
  cached = { blob, name, uri };
  return uri;
}

// 字幕文件（SRT / TXT）：网页端直接下载；安卓端写入 Download/SubtitleWorkshop，失败则回退系统分享。
export async function saveTextFile(blob, name) {
  if (!isNative()) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a'); a.href = url; a.download = name; document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
    return '已下载 ' + name + '。';
  }
  const uri = await toCache(blob, name);
  try {
    const { registerPlugin } = await import('@capacitor/core');
    const GallerySaver = registerPlugin('GallerySaver');
    const r = await GallerySaver.saveDocument({ path: decodeURIComponent(new URL(uri).pathname), name, mime: 'text/plain' });
    return `已保存到：${r.folder || 'Download/SubtitleWorkshop'}。`;
  } catch {
    await shareTextFile(blob, name);
    return '已通过系统分享面板导出 ' + name + '。';
  }
}

export async function shareTextFile(blob, name) {
  const uri = await toCache(blob, name);
  const { Share } = await import('@capacitor/share');
  await Share.share({ title: name, files: [uri], dialogTitle: '分享字幕文件' });
}

export function outName(info, tag, ext) {
  let stem = info.name.replace(/\.[^.]+$/, '');
  if (/^\d+$/.test(stem)) { const d = new Date(), p = n => String(n).padStart(2, '0'); stem = `Subtitle_${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`; }
  return `${stem}_${tag}.${ext}`;
}

// 在支持的设备上，长时间处理期间保持屏幕常亮。
export async function keepAwake() {
  try { if ('wakeLock' in navigator) return await navigator.wakeLock.request('screen'); } catch { /* 不允许 */ }
  return null;
}
