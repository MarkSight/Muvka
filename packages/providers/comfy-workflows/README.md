# 部署服务器引擎配置（给本机 MarkArtLand 登记用）

整理时间：2026-09-24。服务器：8× RTX 6000D，Tailscale 地址 `192.0.2.10`。
**全部服务都不需要 API key、密码或 token**（网关和 ComfyUI 都没有鉴权，仅 Tailscale 内网可达）。

> ⚠️ 服务器有两套 GPU 布局（`/data/scripts/layout-switch.sh`）。下文是**当前的 mixed 布局**（2026-09-24 17:56 UTC 起）。
> 若切到 8gpu 布局：ComfyUI（8188/8189/8191）和 Qwen **全部下线**，只剩 DeepSeek-V4.1-Flash。

## 1. 文本引擎

| 项 | 值 |
|---|---|
| 类型 | OpenAI 兼容（`/v1/chat/completions`、`/v1/models`，支持流式与 tools） |
| base URL | `http://192.0.2.10:8400/v1`（统一网关，按 `model` 字段路由） |
| 鉴权 | 不需要 key；客户端必须填 key 时，任意非空字符串即可 |
| 模型 `deepseek-v4-flash` | 默认模型，1M 上下文，工具调用已验证。别名 `deepseek` / `ds` / `deepseek-v4.1-flash` 都可用；单请求约 80 tok/s |
| 模型 `Qwen3.8-27B-FP8` | 别名 `qwen`，262k 上下文，工具调用已验证 |

注意：
- Qwen 的 chat template 只接受 `reasoning_effort` = `xhigh`（默认）/ `medium` / `low`。传 `high` 会报 `TemplateError`（服务器 09-18 日志里出现过）。
- 8gpu 布局下，`deepseek*` 由 V4.1-Flash 响应（约 216 tok/s），模型名不用改。

## 2. 图片 / 视频引擎（ComfyUI + MiniMax H3）

### 2.1 访问与环境

| 项 | 值 |
|---|---|
| 推荐入口 | `http://192.0.2.10:8191`：负载均衡网关，后面挂 8188 / 8189 两个实例 |
| 直连 | `http://192.0.2.10:8188`（GPU0）、`http://192.0.2.10:8189`（GPU1） |
| 鉴权 | 无 |
| ComfyUI | 0.34.3，PyTorch 2.14.0+cu130，Python 3.11 |
| GPU | 每个实例独占 1 张 RTX 6000D（显存 85 GB）。启动参数 `--highvram --use-sage-attention --disable-dynamic-vram`，模型常驻显存 |
| 并发 | 每个实例串行执行（ComfyUI 队列），经 8191 网关整体 **2 路并发**；多提交的会排队 |
| 输入 / 输出 | 两个实例共享 `input/`、`output/` 目录：`/upload/image` 和 `/view` 发到任一实例都能用 |

8191 网关的限制：
- **不支持 WebSocket（`/ws`）**，只转发 HTTP GET/POST。进度请轮询 `GET /history/{prompt_id}`，网关会把这个请求粘到接收该 prompt 的实例上。
- 如需 `/ws` 实时进度，请直连 8188/8189，并自行把 `/history` 发回同一个实例。

### 2.2 工作流（API 格式，都已在服务器实跑通过）

文件就在本 README 同目录下，作为仓库内固定的工作流来源；代码中的文件清单与稳定 ID 都由这些文件计算并锁定。

| 文件 | 用途 | 校验结果（0.1MP、5 帧的缩小版） |
|---|---|---|
| `h3-configA-i2v-api.json` | **图生视频**（首帧 FL2VA），生产配置 A | success，mp4 |
| `h3-configA-t2v-api.json` | **文生视频**（同一图，去掉首帧） | success，mp4 |
| `h3-configA-ref2va-api.json` | **多参考图生视频**（Ref2VA，3 张参考图） | success，mp4 |
| `h3-configA-t2i-api.json` | **文生图**（H3 生成 5 帧后取第 0 帧） | success，png |
| `legacy-h3-native-minimax-t2v-api.json` | 旧版文生视频（仓库 `docs/productpromo/.../api`，20 步 res_multistep，无 hybrid/turbo） | success |
| `legacy-h3-native-minimax-first-frame-api.json` | 旧版首帧图（**会保存全部 5 帧**，不是 1 张） | success |

- 配置 A 的 i2v 和 ref2va 是 MarkArtLand 服务器实例 2026-09-12 登记的原图，我只做了两处改动：提示词换成占位符，输出前缀改为 `markartland/...`。
- 服务器上**没有**独立的文生图模型（无 Flux / SDXL），**也没有 LTX**。LTX-2.5 权重虽在 NFS 上，但没加进 ComfyUI 的模型路径，加载不了。

#### 配置 A 共用部分
- **模型链**：`hy1` MiniMaxH3HybridLoader（fl2va 基座 + ref2va 叠加，`block_range_adaln` 25–49）→ `hy2` Turbo LoRA（`minimax_h3_turbo_v4_step600_ema_pruned_comfyui`）→ `hy3` SigmaShift（12 / 3）。
- **采样**：`euler` + `beta`，**10 步是下限**（6 步会让音频削波到 0 dB）。
- **种子**：`105:15.inputs.noise_seed`。
- **帧率**：24 fps，由 `105:91` CreateVideo 设定，输出 mp4 带音轨。

#### 关键节点 id

| 工作流 | 提示词 | 图片输入（LoadImage） | 宽高 | 时长 | 输出 |
|---|---|---|---|---|---|
| configA-i2v | `105:104.inputs.prompt`（MiniMaxH3ImageToVideo） | `114.inputs.image` → `105:104.first_frame`（`last_frame` 可选，未接） | `115` ResolutionSelector（`aspect_ratio` + `megapixels`，multiple 32）→ `105:104.width/height` | `105:111` PrimitiveFloat（**秒**）→ `105:107` 数学表达式 → `105:104.length` | `92` SaveVideo |
| configA-t2v | 同上 | 无 | `115` | `105:111`（秒） | `92` SaveVideo |
| configA-ref2va | `105:104.inputs.prompt`（MiniMaxH3ReferenceToVideo） | `200:0`、`200:1`、`200:2` → `105:104.ref_images.ref_image_0..2`（autogrow 最多 `ref_image_8`；`ref_image_size="match"`） | `115` | `105:104.inputs.length`，**固定整数**，默认 124 ≈ 5.2 s | `92` SaveVideo |
| configA-t2i | `105:104.inputs.prompt` | 无 | `115` | 固定 `length=5` | `121` SaveImage（经 `120` ImageFromBatch 取第 0 帧） |
| legacy-t2v | `5.inputs.prompt` | 无 | `5.inputs.width/height`（1344×768） | `5.inputs.length`（124） | `14` SaveVideo |
| legacy-first-frame | `5.inputs.prompt` | 无 | `5.inputs.width/height` | `5.inputs.length`（5） | `13` SaveImage |

- **ResolutionSelector 可选比例**：1:1、2:3、3:2、3:4、4:3、9:16、16:9、21:9；`megapixels` 取 0.1–16，步长 0.1。
- **LoadImage 的 `image`** 填先用 `/upload/image` 上传后返回的文件名。

#### 分辨率与时长范围
- **分辨率（节点限制）**：宽高 32–16384，步长 32。
- **分辨率（实用上限）**：像素数 ≤ MarkArtLand 的 `H3_MAX_PIXELS = 768×1344 = 1,032,192`（约 1.0 MP）。
- **分辨率（实测过）**：1:1 0.4 MP；9:16 1.0 MP 加 3 张参考图；480×864（2026-09-17 生产跑了 100 集竖屏短剧）。
- **时长 → 帧数**：`length` 必须落在 **17k+5 网格**上（24 fps）：5、22、39 … 124（5.2 s）、141（5.9 s）、192（8 s）。
  - i2v / t2v 的数学节点会把秒数自动吸附到网格上：`max(5, round(s*24))` 向上取到 ≡5 (mod 17)。
  - 生产常用 6 s（141 帧）和 8 s（192 帧）。节点上限 3600 帧，但 8 s 以上**未验证**。
- **实测耗时（配置 A，模型已加载）**：i2v 1:1 0.4 MP 约 67 s；ref2va 9:16 1.0 MP、3 张参考图约 198 s。
- **冷启动**：实例刚启动后的第一个任务要先从 NFS 载入模型，约 5 分钟。8188、8189 我都已预热。

### 2.3 权重与精度

| 组件 | 文件 | 精度 |
|---|---|---|
| 扩散模型 | `minimax_h3_fl2va_pruned_int8_convrot` + `minimax_h3_ref2va_pruned_int8_convrot`（hybrid 实时合并） | INT8 |
| Turbo LoRA | `minimax_h3_turbo_v4_step600_ema_pruned_comfyui` | — |
| 文本编码器 | `qwen3vl_32b_minimax_h3_nvfp4_awq` | NVFP4-AWQ |
| 视频 VAE | `minimax_h3_video_vae_fp16` | fp16 |
| 音频 VAE | `minimax_h3_audio_vae_fp32` | fp32 |

在配置 A 和 legacy 图之间来回切换，会让实例重新加载扩散模型（多花约 30 s 以上）。建议统一用配置 A。

## 3. 本机需要注意

- **`MARKARTLAND_H3_MAX_PIXELS`**：代码默认 `768*1344 = 1032192`，这个环境变量只能把上限**调低**。
  - 建议保持默认。
  - 若要更快、2 路并发更顺，可设为 `414720`（480×864，生产短剧用的尺寸）。
- **并发**：同时在跑的 H3 任务别超过 2 个，多了只会在服务器上排队。队列状态看 `GET /queue`（直连实例）或 `GET /health`（8191，含每个后端的 in-flight 数）。
- **超时**：ComfyUI 任务要按分钟算。8191 网关读超时是 1800 s，客户端轮询 `/history` 的总超时建议 ≥ 15 分钟（冷启动 5 分钟 + 生成）。
- **布局切换**：服务器切到 8gpu 布局时，ComfyUI 不可用（连接会被拒绝）。本机应把它当作"引擎离线"，而不是配置错误。
- **3D（可选）**：TRELLIS.2 图生 3D 在 `http://192.0.2.10:7860`，是 Gradio 应用，不走 ComfyUI；无鉴权，输出 GLB。
