# 第三方声明

> 说明：以下许可证条款中文译文仅供阅读参考，法律效力以各项目的英文原始许可证文本为准。

Pixelwash 打包或衍生自以下作品。

## TinyASR（`public/models/asr/runtime/tinyasr*.wasm`、`*.tzf.gz`、`silero_vad.onnx.gz`）
https://github.com/dkaraush/tinyasr ，HuggingFace 模型库 https://huggingface.co/TelegramMessenger/TinyASR 。
GNU General Public License v3.0 or later，附应用商店分发附加许可（GPL-3.0 §7 Additional Permission）。完整许可证文本见 `models/asr/LICENSE` 与 `models/asr/LICENSE-EXCEPTION.md`。依据该许可，分发包含本库或模型的应用程序时须遵守 GPL-3.0 并提供对应源码与许可文本。

## PP-OCRv6 模型权重（`public/models/subtitle/{det,rec}.onnx`、`keys.yml`）
版权归百度所有，来自 [PaddleOCR](https://github.com/PaddlePaddle/PaddleOCR)（Apache-2.0 代码许可）与 [IndexLettering](https://github.com/IndexLettering) 仓库随附的 ONNX 权重与字典。

## AI 校正与翻译 API 机制设计参考（`src/lib/llm-api.js`、`correction.js`、`translation.js`）
参考 [IndexLettering](https://github.com/IndexLettering) 的 `comic_translate_core/translation.py`、`translation_format.py`、`translation_context.py` 中 OpenAI 兼容 API 调用、翻译提示词规则、严格 JSON 校验、响应格式降级与有界上下文机制，以 JavaScript 重新实现并改为字幕校正与翻译用途；原仓库 GPL 源码未整段复制。若认定本模块构成其衍生作品，须按原项目许可（GPL）履行相应义务。

## Mediabunny
Mozilla Public License 2.0。https://github.com/Vanilagy/mediabunny。作为 npm 依赖原样使用。

## ONNX Runtime Web
MIT 许可证。版权所有 (c) Microsoft Corporation。https://github.com/microsoft/onnxruntime

## Capacitor（安卓应用外壳）
MIT 许可证。版权所有 (c) Ionic Team。https://github.com/ionic-team/capacitor

## Geist 与 Geist Mono 字体（通过 @fontsource/geist-sans 与 @fontsource/geist-mono 打包）
SIL Open Font License 1.1。版权所有 (c) 2023 Vercel，与 basement.studio 合作。https://github.com/vercel/geist-font
字体文件原样随网站和应用分发；完整许可证见 `node_modules/@fontsource/geist-sans/LICENSE`。

## 设计参考
`DESIGN.md` 源自 getdesign.md 的「vercel」模板（VoltAgent/awesome-design-md），仅用作样式参考。
