# MarkArtLand ComfyUI 工作流

## 2026-10-05：RTX 6000D studio 布局

本机 MarkArtLand 连接 Tailscale 后使用以下 endpoint。服务器文件只读取回到本仓库，并通过 MarkArtLand 的 Comfy workflow 注册表导入。

| 能力 | Endpoint | MarkArtLand 传输 | 默认并发 |
|---|---|---|---:|
| 文本 | `http://192.0.2.10:8400/v1` | OpenAI compatible，模型别名 `qwen` | 1 |
| 图片 + 视频 | `http://192.0.2.10:8191` | `comfyui` | 2 |
| 配音 | `http://192.0.2.10:8003` | `generic_tts`，`Qwen3-TTS-12Hz-1.7B-CustomVoice` | 1 |

图片与视频只能连 8191 生产网关，8192 是测试区。网关按 workflow 类型分配到 Qwen-Image、MiniMax H3 和 GPU0 音频后端；5 个 `/health` 后端都应返回 `state: ok`。文本 API key 需要非空值，TTS 使用内置的 9 个预置音色。

### Studio 工作流

模板源位于服务器 `/data/studio/workflows/`。按列出的文件名只读拉取到本目录，再由 Settings → ComfyUI 导入。JSON 保持服务器原文，MarkArtLand 通过节点图分析并注入提示词、尺寸、帧数、参考图、音频和种子。

> **2026-10-05 provenance 说明**：SSH 仍被 tailnet policy 拒绝，本目录的 6 份 studio JSON 是从
> 后端（8201 图片 / 8211 视频）`/history` 里**已成功执行**的真实图恢复的（用户确认走远程通道继续）。
> 恢复时只做了三处消毒：执行期提示词换成仓库占位符、种子重置为 `20260911`；其余节点
> （模型链、步数、cfg、采样器、输出前缀）与执行图逐字节一致，注入端在每次提交时覆盖全部执行期值。
> `studio_image_ref2_qwenimage21.json` 缺失——服务器从未执行过双参考图，待服务器跑一次或提供原件后补。

| 文件 | 类型 | 用途 |
|---|---|---|
| `studio_image_t2i_qwenimage21.json` | image | Qwen-Image 2.1 文生图，竖屏 768×1344，CFG 4，负向提示词有效 |
| `studio_image_ref1_qwenimage21.json` | image | 单参考图的同一人物变体 |
| `studio_image_ref2_qwenimage21.json` | image | 两张参考图的同一人物变体（**待补**，见上） |
| `studio_video_t2v_h3.json` | video | MiniMax H3 文生视频，原生同期声 |
| `studio_video_i2v_h3.json` | video | H3 首帧图生视频，推荐主力 |
| `studio_video_fl2v_h3.json` | video | H3 首帧 + 尾帧 |
| `studio_video_lipsync_h3.json` | video | H3 首帧 + 配音音轨（`MiniMaxH3AddGuide.audio` 边槽），口型跟随音轨 |

图片参考梯可以锁住人物身份，但不适合按文字要求换背景或动作。H3 视频落在 24 fps 的 `17k+5` 帧网格，124–362 帧（约 5–15 秒），像素面积上限为 768×1344。冷加载首个模型约需 5 分钟，冷加载后的生成耗时以本机运行记录为准。

### MiniMax H3 提示词

- BasicGuider 不使用负向提示词；提示词只写画面可见内容，不加入 “no people”“no text”“不要出现”等否定句。
- 一条提示词限定一个主体、一个具体动作和一个运镜；运镜从 `static`、`push in`、`pull out`、`tilt`、`tracking` 中选，并说明幅度与速度。
- 不提首帧/参考画面以外的画外人物或物体；需要出现的对象先放入首帧或参考图。
- 空镜和大远景使用首帧做小幅、慢速缓推，不用 H3 文生视频生成空场景。

Qwen-Image 工作流支持负向提示词；以上无负向提示词规则只适用于 H3 BasicGuider 视频工作流。

## 旧工作流

仓库仍保留 `h3-configA-*.json` 与 LTX 声明，供已保存的旧任务读取和重试。新项目使用上方 studio 模板。旧工作流里的端点或设备说明不代表 2026-10-05 的服务器当前布局。