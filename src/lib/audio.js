// 从视频音轨流式解码 16 kHz 单声道 PCM，并按固定时长分块回调。
// 复用 Mediabunny（WebCodecs）的 AudioBufferSink，无需 FFmpeg 或 Web Audio 解码整文件。
import { AudioBufferSink } from 'mediabunny';

export const ASR_SAMPLE_RATE = 16000;

// 把任意采样率的单声道 Float32 重采样到 16 kHz（线性插值，语音识别足够）。
export function resampleTo16k(input, inRate) {
  const outLen = Math.max(1, Math.round(input.length * ASR_SAMPLE_RATE / inRate));
  if (inRate === ASR_SAMPLE_RATE) return input.slice();
  const out = new Float32Array(outLen);
  const ratio = inRate / ASR_SAMPLE_RATE;
  for (let i = 0; i < outLen; i++) {
    const p = i * ratio;
    const i0 = Math.min(input.length - 1, Math.floor(p));
    const i1 = Math.min(input.length - 1, i0 + 1);
    const f = p - i0;
    out[i] = input[i0] * (1 - f) + input[i1] * f;
  }
  return out;
}

export function monoOf(audioBuffer) {
  const ch = audioBuffer.numberOfChannels;
  if (ch === 1) return audioBuffer.getChannelData(0);
  // 多声道取平均，避免只取左声道丢掉单侧对白
  const n = audioBuffer.length;
  const out = new Float32Array(n);
  for (let c = 0; c < ch; c++) {
    const d = audioBuffer.getChannelData(c);
    for (let i = 0; i < n; i++) out[i] += d[i];
  }
  for (let i = 0; i < n; i++) out[i] /= ch;
  return out;
}

// 逐块回调 (samples: Float32Array@16k, startSec: number)。
// chunkSec 控制单次回调的音频长度，避免长视频一次性把整片 PCM 留在内存里。
// 返回音轨总时长（秒）；无音轨时返回 0。
export async function streamAudio16k(v, { chunkSec = 15, signal, timeoutMs = 20000 } = {}, cb) {
  const track = await v.input.getPrimaryAudioTrack();
  if (!track) return 0;
  if (!(await track.canDecode())) throw new Error('当前浏览器无法解码此视频的音轨（' + (track.codec || '未知编码') + '）。');
  const first = await track.getFirstTimestamp();
  const sink = new AudioBufferSink(track);
  const it = sink.buffers()[Symbol.asyncIterator]();
  const chunkLen = Math.round(ASR_SAMPLE_RATE * chunkSec);
  const TIMEOUT_MSG = '音轨解码超时。请换一个视频，或更新 Android System WebView / Chrome。';
  let acc = new Float32Array(0);
  let sent = 0;
  let total = 0;

  const emit = async (piece) => {
    const startSec = first + sent / ASR_SAMPLE_RATE;
    sent += piece.length;
    await cb(piece, startSec);
  };

  for (;;) {
    if (signal && signal.aborted) break;
    let r;
    try {
      r = await Promise.race([
        it.next(),
        new Promise((_, rej) => setTimeout(() => rej(new Error(TIMEOUT_MSG)), timeoutMs)),
      ]);
    } catch (e) {
      if (signal && signal.aborted) break;
      throw e;
    }
    if (r.done) break;
    if (!r.value || !r.value.buffer) continue;
    const { buffer, timestamp, duration } = r.value;
    const pcm = resampleTo16k(monoOf(buffer), buffer.sampleRate);
    total = Math.max(total, timestamp + duration);
    const merged = new Float32Array(acc.length + pcm.length);
    merged.set(acc, 0); merged.set(pcm, acc.length);
    acc = merged;
    while (acc.length >= chunkLen) {
      if (signal && signal.aborted) break;
      const piece = acc.slice(0, chunkLen);
      acc = acc.slice(chunkLen);
      await emit(piece);
    }
  }
  if (acc.length && !(signal && signal.aborted)) await emit(acc);
  return total;
}
