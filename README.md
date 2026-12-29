# 离线字幕工坊

**在你自己的设备上**从视频生成带时间轴的 SRT / TXT 字幕：既可以逐帧识别画面中的硬字幕，也可以识别视频人声；可在浏览器中使用，也可安装安卓应用。解码、识别与后处理全程离线，不上传任何内容。

详细改造步骤与算法来源见 [`硬字幕提取改造方案.md`](硬字幕提取改造方案.md)。

## 三种提取方式

**画面文字 OCR**（默认）：适合内嵌硬字幕
1. 打开视频，拖动时间轴找到清晰字幕的一帧。**导入后已自动给出底部 20% 的推荐选区，无需手动画框即可直接点「开始提取字幕」**。
2. 只有字幕位置特殊时才需要调整：**按住框内滑动可整体移动该框**；**每条边中点有一个箭头把手，拖哪个边就往哪个方向拉伸/收缩**（可一直拖到视频最边缘，甚至略微超出画面）；在框外拖动可**新增选区**（最多 4 个，适合顶部字幕、上下双语、分屏画面）。也可用「恢复底部推荐框」「全画面检测」「删除最后一个框」快速切换。全画面不做区域限制，但更容易误检台标与弹幕。
3. 调整参数（抽帧频率、相似度阈值、置信度下限、最短显示时长、跳过静止帧），点「开始提取字幕」。

**语音识别 ASR**：适合对白、解说、朗读
1. 切换「语音识别 ASR」，语音语言默认「自动检测（中 / 日 / 英）」，也可手动指定中文 / 日文 / 英文。
2. 选自动时先下载官方 `tinylid` 语言识别小模型（3.9 MB）对前 25 秒有效语音判定语种，再**只下载对应的那一个**单语种 INT4 识别包（30~38 MB）并缓存到本机，之后完全离线；模型从魔搭公开仓库 [`mingwuyan/TinyASR-ZH-JA-EN`](https://modelscope.cn/models/mingwuyan/TinyASR-ZH-JA-EN) 下载，Hugging Face 作备用源。
3. 点「开始提取字幕」，自动按人声分句、还原标点并给出词级时间戳，生成带时间轴的字幕。

**联合校准（OCR + ASR）**：语音精确定时 + 画面准确字形 + 去广告
- **同语种**（如日音 + 日字）：时间轴取 ASR、字形取 OCR，纠正同音字与多音字；无语音对应的孤立画面文字（广告、水印、台标）自动剔除。
- **跨语种**（如日音 + 中字）：以「按语音时间轴校准画面字幕」为主，文字永远取画面 OCR 原文、绝不被 ASR 覆盖；自动合并相似/重复 OCR 行、剔除语音覆盖带外的广告与静止文案；可选勾选「AI 译文辅助配对」仅用于句级语义消歧，不改输出文字。在「识别参数 → 联合校准」中设置「画面字幕语言」（自动判断 / 中文 / 日文 / 英文）。

三种方式的结果都可在列表中核对、编辑或删除单条字幕，并用「字幕效果预览」播放器直接播放/暂停/拖动进度条查看叠加效果，导出 SRT / TXT；安卓端通过 MediaStore 保存到 `Download/SubtitleWorkshop`，也可调用系统分享。设置面板默认折叠，标题右侧显示当前配置摘要，点开想调的那一项即可。

**AI 安全校正（可选 · 联网）**：识别结果可在列表页点「AI 安全校正」，或在侧栏勾选后识别完自动校正。填入你自己的 OpenAI 兼容 Base URL、API Key 与模型即可使用；只发送识别出的文字，不上传视频或音频，配置仅存本机。校正机制参考 [IndexLettering](https://github.com/IndexLettering) 的 API 客户端设计：严格 JSON 校验、格式降级与截断续传、滑动上下文、提示注入防护；另加本地安全阀门（限制改字比例、保护数字/英文与否定/时间/方位关键字），异常结果一律回退原文，不改时间轴、不增删字幕。默认关闭，不填 Key 时完全离线。安卓端所选接口需允许 CORS。

**AI 翻译（可选 · 联网）**：校正之后可再把字幕译成中文（默认简体中文，也支持繁体中文、日文、英文），适合日本动漫等外语视频。复用上面的 API 配置，可单独填人名/术语对照与背景设定；按时间顺序带 `[原文, 已确认译文]` 滑动上下文保持人名与术语一致，本地安全阀门会拦截漏译、残留大量原文、大幅扩写与 URL 丢失，异常条目回退校正后的文字。完整链路为「识别 → AI 安全校正 → AI 翻译 → 核对编辑 → 导出 SRT/TXT」，两步也可分别手动执行，均不改时间轴与条数。

## 实现方式

| 模块 | 技术方案 |
|---|---|
| 视频解码与抽帧 | [Mediabunny](https://mediabunny.dev)（WebCodecs），按时间戳流式扫描，不缓存全帧 |
| 文字检测 | PP-OCRv6 DBNet（`det.onnx`，9.5 MB）：连通域 → 凸包 → 最小外接矩形 → unclip |
| 文字识别 | PP-OCRv6_small_rec（`rec.onnx`，21 MB）+ `keys.yml`（18,708 字符中日英字典），透视裁剪 + CTC 解码 |
| 推理引擎 | ONNX Runtime Web WASM（opset 13/14 模型直接加载，无需转换） |
| 同条字幕合并 | 参考 [YaoFANGUK/video-subtitle-extractor](https://github.com/YaoFANGUK/video-subtitle-extractor)（Apache-2.0）：Levenshtein 相似度、短文本动态阈值、最长文本选取、时间轴合并与 SRT 生成 |
| 安卓端 | Capacitor 8 + `GallerySaver.saveDocument` 原生插件（MediaStore，Android 10+ 无需存储权限） |
| 语音音轨解码 | Mediabunny `AudioBufferSink` → 16 kHz 单声道流式 PCM，不缓存整片音频 |
| 语音识别 | [TinyASR](https://github.com/dkaraush/tinyasr)（Rust/WASM 0.9 MB，INT4 量化 Zapformer，内置 Silero VAD）+ 中文 `zh.tzf.gz`（37 MB）/ 日文 `ja.tzf.gz`（38 MB）/ 英文 `en.tzf.gz`（30 MB）与自动语种检测 `tinylid.bin.gz`（3.9 MB）；自带标点、词级时间戳与分句，模型按需下载并缓存，不默认打进 APK |
| 语音字幕联合校准 | 纯本地后融合 `src/lib/fusion.js`：时间轴对齐 + 同语种听看互校 / 跨语种时间轴校准 + 相似字幕合并 + 语音覆盖带外广告过滤 |

模型权重 PP-OCRv6 版权归百度所有，来自 `IndexLettering` 随仓库提供的 ONNX 权重与字典；`src/lib/correction.js` 的 API 校正机制参考其 `translation.py` / `translation_format.py` / `translation_context.py` 用 JS 重写（原 GPL 源码未整段复制，如认定构成衍生须遵守其 GPL 许可）。TinyASR 的 WASM 与 `.tzf.gz` 语言包采用 **GPL-3.0**（附应用商店分发附加许可，见 `models/asr/LICENSE` 与 `LICENSE-EXCEPTION.md`），因此分发本应用时须遵守 GPL-3.0 并提供对应源码与许可文本，不能仅以 MIT 协议闭源分发。

关于「豆包输入法语音识别」开源项目（`starccy/doubaoime-asr`、`zhuiyue132/doubao-asr`、`RayMorTwinkle/doubao-asr-free`）：原 `starccy` 仓库已 404，现存项目为非官方协议逆向、无 LICENSE、需联网并伪造设备参数，且 2026-12-29 实测 ASR 后端返回 `service discovery failure` 无法稳定识别，故未集成进本应用。详见改造方案 Step 12.5；如需豆包级云端精度，请改用火山引擎官方豆包 ASR（自备密钥）。

需要支持 WebCodecs 的浏览器（较新版本的 Chrome、Edge、Opera）；安卓应用需要 Android 10+ 与较新的 Android System WebView。

## 开发

```bash
npm install
bash scripts/fetch-asr-models.sh   # 可选：预下载中/日/英语言包与 tinylid 到 models/asr/（不入库）
npm run dev        # http://localhost:5173
npm run build      # 生成静态站点至 dist/（语音模型默认从魔搭按需下载）
VITE_BUNDLE_ASR_MODELS=1 npm run build  # 可选：把已预下载的语言包一并打进 dist，离线内置
```

构建安卓版（需要 JDK 21 与 Android SDK）：
```bash
npm run build && npx cap sync android
cd android && ./gradlew assembleDebug     # 产物位于 app/build/outputs/apk/debug/
```

发布签名读取 `android/keystore.properties`（未提交）或 `PW_KEYSTORE*` 环境变量。图标与启动画面由 `tools/make_icons.py` 生成；隐私政策见 [`public/privacy.html`](public/privacy.html)。

## 合规使用

请仅对你拥有版权或已获授权的视频提取字幕，并自行核对识别结果。

## 开源协议

本工程自有代码沿用 MIT 协议；因包含 TinyASR 的 WASM 运行时与模型（GPL-3.0），**整体分发须遵守 GPL-3.0**（含应用商店附加许可），并提供完整对应源码。第三方声明见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
