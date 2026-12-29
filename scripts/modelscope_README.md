---
license: gpl-3.0
---

# TinyASR 中 / 日 / 英 单语种模型（离线字幕工坊镜像）

本仓库仅镜像 [dkaraush/tinyasr](https://github.com/dkaraush/tinyasr)（上游模型发布在 [TelegramMessenger/TinyASR](https://huggingface.co/TelegramMessenger/TinyASR)）的 3 个 INT4 量化语言包，供「离线字幕工坊」安卓端在国内高速下载与缓存，**不修改模型权重**。

| 仓库文件 | 语言码 | 上游文件 | 大小 | 说明 |
| --- | --- | --- | --- | --- |
| `zh.tzf.gz` | `zh-Hans` | `zh.tzf.gz` | 37,248,441 B | 简体 / 繁体中文 |
| `ja.tzf.gz` | `ja` | `ja.tzf.gz` | 38,764,152 B | 日文（汉字 + 假名） |
| `en.tzf.gz` | `en` | `en-fa.tzf.gz` | 30,111,631 B | 英文（同包含波斯语，应用只用 `en`） |
| `tinylid.bin.gz` | `zh,ja,en` 等 79 类 | `tinylid.bin.gz` | 3,877,996 B | 自动语种检测（4-bit Whisper-tiny 编码器，选「自动」时才下载） |

下载直链示例：

```
https://www.modelscope.cn/models/mingwuyan/TinyASR-ZH-JA-EN/resolve/master/zh.tzf.gz
https://www.modelscope.cn/models/mingwuyan/TinyASR-ZH-JA-EN/resolve/master/ja.tzf.gz
https://www.modelscope.cn/models/mingwuyan/TinyASR-ZH-JA-EN/resolve/master/en.tzf.gz
https://www.modelscope.cn/models/mingwuyan/TinyASR-ZH-JA-EN/resolve/master/tinylid.bin.gz
```

推理运行时（WASM）与 Silero VAD 随应用 APK 内置，不在此仓库。

## 许可

模型与 tinyasr 库采用 **GPL-3.0-or-later + 应用商店附加许可**，详见本仓库 `LICENSE` 与 `LICENSE-EXCEPTION.md`。分发包含本模型的应用须一并开源并遵守附加许可。
