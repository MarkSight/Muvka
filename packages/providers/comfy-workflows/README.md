# Muvka ComfyUI 工作流

## 2026-10-20：当前共享 GPU 闸门

本机通过 Tailscale 直接连接以下地址，无需 SSH 转发。内置供应商默认值、连接表单占位值和本机已保存连接使用同一布局；九份 Studio 工作流继承 ComfyUI 连接地址，不再声明独立端口。

| 能力 | Endpoint | 传输 / 模型 | 并发 |
| --- | --- | --- | --- |
| 文本 | http://192.0.2.10:8002/v1 | openai_compatible / Qwen3.8-27B-FP8，32768 上下文 | 1 |
| 配音 | http://192.0.2.10:8003 | generic_tts / Qwen3-TTS-12Hz-1.7B-CustomVoice | 1 |
| 图片与视频 | http://192.0.2.10:8281 | comfyui，共用闸门按工作流分配 | 1 |

文本 API Key 使用任意非空值。8282 是备用槽位，本机不配置；18281 / 18282 是旧 SSH 转发方案的本机端口，直连无需使用。工作流 JSON、行 id、名称、注册顺序和默认参数保持不变；Config A 继续退役。共享闸门禁止 /free、清空队列及无条件 /interrupt，生产任务身份规则沿用部署约定。

## 2026-10-05：历史布局（端点已停用）

> 本节保留历史部署证据；8400 / 8191 / 8192 不作为当前连接地址。

本机 Muvka 连接 Tailscale 后使用以下 endpoint。服务器文件只读取回到本仓库，并通过 Muvka 的 Comfy workflow 注册表导入。

| 能力 | Endpoint | Muvka 传输 | 默认并发 |
|---|---|---|---:|
| 文本 | `http://192.0.2.10:8400/v1` | OpenAI compatible，模型别名 `qwen` | 1 |
| 图片 + 视频 | `http://192.0.2.10:8191` | `comfyui` | 2 |
| 配音 | `http://192.0.2.10:8003` | `generic_tts`，`Qwen3-TTS-12Hz-1.7B-CustomVoice` | 1 |

图片与视频只能连 8191 生产网关，8192 是测试区。网关按 workflow 类型分配到 Qwen-Image、MiniMax H3 和 GPU0 音频后端；5 个 `/health` 后端都应返回 `state: ok`。文本 API key 需要非空值，TTS 使用内置的 9 个预置音色。

### Studio 工作流

模板源位于服务器 `/data/studio/workflows/`。按列出的文件名只读拉取到本目录，再由 Settings → ComfyUI 导入。JSON 保持服务器原文，Muvka 通过节点图分析并注入提示词、尺寸、帧数、参考图、音频和种子。

> **2026-10-05 provenance 说明**：本目录前 7 份 studio JSON 是 `scp root@192.0.2.10:/data/studio/workflows/*.json`
> 只读取回的服务器原件（模板里的提示词、种子、图片名占位值原样保留，注入端在每次提交时覆盖执行期值）。
> 早先从 8201 / 8211 `/history` 已执行图恢复的版本已被替换，工作流行 id 随之改变，钉住值见
> `productionProfiles.ts` 的 `COMFYUI_LOCAL_WORKFLOW_IDS`，由 `creationGenerationRegistry.test.ts` 锁定。

| 文件 | 类型 | 用途 |
|---|---|---|
| `studio_image_t2i_qwenimage21.json` | image | Qwen-Image 2.1 文生图，竖屏 768×1344，CFG 4，负向提示词有效 |
| `studio_image_ref1_qwenimage21.json` | image | 单参考图的同一人物变体 |
| `studio_image_ref2_qwenimage21.json` | image | 两张参考图的同一人物变体 |
| `studio_image_compose1_qwen21.json` | image | 单参考合成：按提示词重新构图并保持人物（`TextEncodeQwenImage21`，cfg 1.0） |
| `studio_image_compose2_qwen21.json` | image | 双参考合成：场景图 + 设定板，或两张设定板同框 |
| `studio_video_t2v_h3.json` | video | MiniMax H3 文生视频，原生同期声 |
| `studio_video_i2v_h3.json` | video | H3 首帧图生视频，推荐主力 |
| `studio_video_fl2v_h3.json` | video | H3 首帧 + 尾帧 |
| `studio_video_lipsync_h3.json` | video | H3 首帧 + 配音音轨（`MiniMaxH3AddGuide.audio` 边槽），口型跟随音轨 |

图片参考梯可以锁住人物身份，但不适合按文字要求换背景或动作。H3 视频落在 24 fps 的 `17k+5` 帧网格，124–362 帧（约 5–15 秒），像素面积上限为 768×1344。冷加载首个模型约需 5 分钟，冷加载后的生成耗时以本机运行记录为准。


#### ref 档位与 compose 档位的区别

- **ref1 / ref2**：`ReferenceLatent` + cfg 1.0，只会复制 / 粘贴参考图（2026-10-07 实验：参考图与画布画幅不一致时被贴进画布，画幅一致时被原样复现）。仅用于同一人物变体与资产衍生，不用于按提示词出分镜。
- **compose1 / compose2**：`TextEncodeQwenImage21`，参考图经文本编码器的视觉通道进入，能按提示词重新构图并保持人物。部署证据（2026-10-07 经 8191 网关实跑）：单参考设定板 → 出租车后座单人镜头；场景图 + 设定板 → 同一厂房空间里的人物镜头；两张设定板 → 双人同框。
- 探测器认 `TextEncodeQwenImage21` 的 `prompt` 为正向、`negative_prompt` 为负向；cfg 1.0 下负向不起作用，但仍会被注入。
- 提示词建议：用 `Picture 1 is …` 英文前言说明每张参考图的角色（`Picture 2 is …` 同理），正文可以是中文。

### MiniMax H3 提示词

- BasicGuider 不使用负向提示词；提示词只写画面可见内容，不加入 “no people”“no text”“不要出现”等否定句。
- 一条提示词限定一个主体、一个具体动作和一个运镜；运镜从 `static`、`push in`、`pull out`、`tilt`、`tracking` 中选，并说明幅度与速度。
- 不提首帧/参考画面以外的画外人物或物体；需要出现的对象先放入首帧或参考图。
- 空镜和大远景使用首帧做小幅、慢速缓推，不用 H3 文生视频生成空场景。

Qwen-Image 工作流支持负向提示词；以上无负向提示词规则只适用于 H3 BasicGuider 视频工作流。

## 旧工作流

仓库仍保留 `h3-configA-*.json` 与 LTX 声明，供已保存的旧任务读取和重试。新项目使用上方 studio 模板。旧工作流里的端点或设备说明不代表 2026-10-05 的服务器当前布局。

### 2026-10-06：Config A 全系退出新任务目录

四张 `h3-configA-*.json`（文生图 + 文生/图生/多参考视频）的模型链都靠 `MiniMaxH3HybridLoader`
把 UNET/CLIP/VAE 拼成一个混合加载器。2026-10-05 studio 布局后，该自定义节点已从 8191 网关的
**所有**后端移除（image 后端换 Qwen-Image，video 后端换标准 `UNETLoader`/`CLIPLoader`/`VAELoader`
链），网关 `/object_info` 里查不到 `MiniMaxH3HybridLoader`——同图里其它节点
（`MiniMaxH3ImageToVideo`、`MiniMaxH3SigmaShift`、`ComfyMathExpression`、`LoraLoaderModelOnly`…）
都还在。因此 Config A 的新提交一律 400 `missing_node_type`，四张图全部转入
`COMFYUI_LEGACY_GENERATION_PROFILES`：目录与 composer 不再提供，只服务已冻结请求的 derive/重试解析。

studio 图集没有多参考工作流，所以本地视频的 `reference` 路线暂缺——锁身份改走
「Qwen-Image 单参考图 → studio i2v 首帧」（见上方「图片参考梯可以锁住人物身份」）。

同族内多个 profile 支持同一模式时，目录顺序由注册表数组顺序决定（`sortCatalog` 稳定排序），
所以视频族按 t2v → i2v → fl2v → lipsync 声明：fl2v 也声明了 `first`（只有首帧时退化成 i2v），
排在 i2v 前会把「一张首帧图」的草稿钉到首尾帧工作流。

## 网关 `/queue` 与 `/history` 的反查证据（2026-10-11 实测）

提交一次 512×512、steps=4 的 `studio_image_t2i_qwenimage21.json`（`client_id` 为自定义值），每 300ms 轮询 `/queue` 与 `/history/{prompt_id}`，共 79 个采样点，无请求错误。

- `/queue` 的 `queue_running[0]` 是 5 元组：`[0]` 序号、`[1]` prompt_id、`[2]` 工作流图、`[3]` extra_data（含 `client_id` 与毫秒级 `create_time`）、`[4]` 输出节点数组；提交返回后 387ms 即可见，运行期间 8 个采样点都能用 `[3].client_id` 反查。`queue_pending` 项的结构**未实测**（本次无排队）。
- `/history/{prompt_id}` 在 3900ms 首次非空；`prompt[3]` 只有 `client_id` 与 `create_time`（无其他自定义键）；`/history?max_items=20` 能仅凭 `client_id` 唯一命中一项。不存在的 id 返回 200 与 `{}`，判定看 body 不看状态码。
- 79 个采样点里没有一次「既不在 queue 也不在 history」；采样间隔约 360ms，短于此的空窗无法排除，所以对账的 absent 判定仍要求连续两次且间隔一个恢复周期。
- 局限：只有 1 个任务、无并发、有缓存命中，没触发错误路径。`comfyClient.ts` 的 `findClientInQueue`（读 `item[3].client_id`）与 `findClientInHistory`（读 `prompt[3].client_id`）与实测位置一致。

## 部署证据：H3 音频驱动口型实验（2026-10-12，D-304）

用 `studio_video_lipsync_h3.json` 经真实注入函数（`analyzeComfyWorkflow` + `applyWorkflowInputs`）生成提交图，经 8191 网关实跑，首帧取样片 n=107 的新分镜首帧，音频由已配置的本地 TTS（`qwen3-tts-customvoice-local`）合成并转 48 kHz 单声道 wav。注入位置：`first_frame` → `5.inputs.first_frame`，`audio_guide_0`（`audio_follow`）→ LoadAudio → `23.inputs.audio`（`MiniMaxH3AddGuide.audio`）。6 次提交预算内的结果如下，原始记录与抽帧在 `.tmp/exp-d304/`（不入库，报告 `report.md`）。

| 项 | 状态 | 证据 |
|---|---|---|
| 单人单句（音频 3.2 s，镜头 5.17 s / 124 帧，480x864）能否跑通 | 已验证（1 次） | 42.9 s 出片；输出 h264 24 fps 124 帧 |
| 口型是否跟随中文 TTS | 部分验证 | 仅 1 条样本，人工评分 2/3（自评，标准：0 对不上 / 1 偶尔对上 / 2 大体跟随 / 3 自然）：发声起止与强弱能跟随，停顿处嘴不闭合，口形不区分音节 |
| 音频短于镜头 | 已验证 | 不裁视频、不静音、不循环：模型在音频结束后续写同响度乱语（ASR 为乱码） |
| 输出音轨是否为输入原样 | 已验证：否 | 输出是 AAC 32 kHz 立体声（输入 48 kHz 单声道）；输入覆盖段与输入波形相关 0.949、响度约 1.88 倍，说明经 audio VAE 重建。成片必须去掉模型音轨，用 TTS stem 叠加 |
| 画面运动 | 已观察 | 提示词写 static，镜头仍明显推近、人物转向，右侧人物出画 |
| 音频长于镜头的裁剪 | 未验证 | 3 次以上 OOM，仅有 `/object_info` tooltip（cropped to the video's remaining duration） |
| 双人交替（单混轨）口型是否落到正确的人 | 未验证 | 同上；H3 没有说话人 mask 输入 |
| 连续提交稳定性 | 失败 | e1 成功后，后续 5 次提交全部在 `MiniMaxH3ImageToVideo` 约 5.5 s 内 `torch.OutOfMemoryError`（Currently allocated 44.66 GiB，Free 32 MiB，Device limit 83.05 GiB）；其间 `POST /free` 返回 200、等待 4 分钟以上、`/queue` 为空，视频后端 8211 `vram_used_gb` 恒为 72.9。根因（同卡共驻图像后端 / 常驻显存未释放 / `/free` 经网关未生效）未核实 |

结论：D-305 不应以此证据启用 H3 lipsync 作为对白镜头默认路径；能力标注只能写「部分验证」。补做长音频与双人实验前，需先查明连续提交 OOM。
