#!/usr/bin/env bash
# 下载 TinyASR 中/日/英单语种 INT4 模型到 models/asr/（默认不进 APK，按需从魔搭下载缓存）。
# 来源：mingwuyan/TinyASR-ZH-JA-EN（镜像自 TelegramMessenger/TinyASR，GPL-3.0 + 应用商店附加许可）
set -euo pipefail
cd "$(dirname "$0")/.."

BASE="https://www.modelscope.cn/models/mingwuyan/TinyASR-ZH-JA-EN/resolve/master"
mkdir -p models/asr/zh models/asr/ja models/asr/en models/asr/lid
for pair in "zh:zh.tzf.gz" "ja:ja.tzf.gz" "en:en.tzf.gz"; do
  lang="${pair%%:*}"; f="${pair##*:}"
  [ -f "models/asr/$lang/$f" ] || curl -fL --retry 3 -o "models/asr/$lang/$f" "$BASE/$f"
done
# 自动语言检测模型（约 3.9 MB，官方 tinylid）
[ -f "models/asr/lid/tinylid.bin.gz" ] || curl -fL --retry 3 -o "models/asr/lid/tinylid.bin.gz" "$BASE/tinylid.bin.gz"
echo "模型已就位："; du -sh models/asr/*
