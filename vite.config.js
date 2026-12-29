import { defineConfig } from 'vite';
import fs from 'node:fs';
import path from 'node:path';

// base './' so the same build works on GitHub Pages (sub-path) and inside the Android app.
// 默认不把中日 ASR 语言包（约 75 MB）打进 APK，运行时按需下载并缓存；
// 设置 VITE_BUNDLE_ASR_MODELS=1 可把 models/asr/{zh,ja} 一并打进 dist，实现全离线内置。
export default defineConfig({
  base: './',
  build: { target: 'es2022', outDir: 'dist', assetsInlineLimit: 0, chunkSizeWarningLimit: 2000 },
  optimizeDeps: { exclude: ['onnxruntime-web'] },
  server: { port: 5173, strictPort: true },
  plugins: [{
    name: 'bundle-asr-models-optional',
    closeBundle() {
      if (process.env.VITE_BUNDLE_ASR_MODELS !== '1') return;
      const src = path.resolve('models/asr');
      const dst = path.resolve('dist/models/asr');
      if (!fs.existsSync(src)) return;
      fs.mkdirSync(dst, { recursive: true });
      for (const lang of ['zh', 'ja']) {
        const from = path.join(src, lang);
        if (!fs.existsSync(from)) continue;
        fs.cpSync(from, path.join(dst, lang), { recursive: true });
      }
    },
  }],
});
