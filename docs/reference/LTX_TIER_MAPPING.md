# LTX 外部工作流登记与档位映射

本文档登记的是用户已经放置的外部节点工作流 API 契约。系统只上传、分析并向该工作流的输入点注入值；原始工作流文件不可修改。

## 边界

- 推理通过外部 HTTP API 的 `/prompt` 与 `/history/{promptId}` 完成。
- 系统不下载、安装或管理模型权重，也不记录权重路径、下载地址或安装步骤。
- 工作流的正向提示词、负向提示词、单张参考图和输出节点由 `analyzeComfyWorkflow` 确定性识别。
- 用户工作流可能把帧长接在 `INTConstant → SimpleMath+ → EmptyLTXVLatentVideo` 链上。识别不到独立秒数输入时，只对白名单节点 `EmptyLTXVLatentVideo` / `EmptyLTXVLatentVideoAudio` 触发兜底：若链上已有可识别的帧数源，沿用该源；否则使用 `id.inputs.length`。注入发生在提交用的克隆图上，不回写原文件。
- LTX 原生音频链由 `LTXVEmptyLatentAudio` / `LTXVAudioVAEDecode` 标记为支持同步音频；本流程不增加音乐床。

## 确定性注入点

一次登记后的 `comfyApiFiles.meta.mapping` 保存以下字段。节点 id 随用户文件变化，不能在页面或业务代码中写死：

| 字段 | 含义 |
| --- | --- |
| `promptPath` | 正向 `CLIPTextEncode` 的 `inputs.text` |
| `negativePromptPath` | 负向 `CLIPTextEncode` 的 `inputs.text` |
| `imagePaths` | 按节点 id 排序的 `LoadImage.inputs.image`；LTX 单图工作流长度为 1 |
| `durationPath` | 独立秒数节点，或白名单触发后可安全注入的帧长源 |
| `frameLengthPath` | 接收 `framesForDuration` 计算结果的帧长输入 |
| `outputNodeId` | 保存视频结果的输出节点 |

### 当前用户登记样本（只读分析）

对本机已登记的 `▶▶LTX23-单图生视频流 API`（31 节点）执行一次确定性分析，得到：

| 字段 | 实测值 |
| --- | --- |
| `promptPath` | `14.inputs.text` |
| `negativePromptPath` | `15.inputs.text` |
| `imagePaths` | `[` `10.inputs.image` `]`（1 个） |
| `durationPath` | `38.inputs.value`（秒数） |
| `frameLengthPath` | `23.inputs.length` |
| `fps` | `25` |
| `outputNodeId` | `110` |

节点 id 是该份外部文件的运行时事实，不得复制为页面或业务判断常量；其它登记文件仍按上面的字段契约重新分析。

## 三档配置行

下列 JSONL 是配置行，不是 provider 内的默认常量。读写时使用 `parseLtxTierConfigRows` 与 `serializeLtxTierConfigRows`，这样保存、传输和恢复都经过同一份字段校验。

```jsonl
{"tier":"preview","width":1280,"height":704,"frames":121,"steps":20,"guidance":3}
{"tier":"master","width":1920,"height":1056,"frames":193,"steps":30,"guidance":4}
{"tier":"vertical","width":704,"height":1280,"frames":121,"steps":20,"guidance":3}
```

三档都满足 LTX 的 `8n+1` 帧约束；横屏与竖屏是交付画幅配置，不是实验变体轴。配置行只描述尺寸、帧数和采样参数，实际节点路径始终取本次登记结果的 `meta.mapping`。

## 登记结果的验收

登记测试必须同时确认：

1. `promptPath`、`negativePromptPath`、单个 `imagePaths` 和 `outputNodeId` 均被识别。
2. 独立 `durationPath` 缺失时，LTX 帧长节点白名单兜底命中，并得到 `frameLengthPath`。
3. 适配 meta 保存完整 mapping，并识别原生同步音频。
4. 三档配置行序列化后再解析，结果与原配置逐项相等。
## 2026-08-10 视频质量契约补充

运行时不再把图像节点数量等同于同质“多参考图”能力。已注册图只有同时识别出明确首帧与尾帧标题时，才暴露对应角色槽；部分命中或未知拓扑按普通单图/多图兼容路径处理并记录降级。负向文本仅在图中探测到独立负向条件节点时投影。外部工作流文件仍不可由应用静默修改或下载。
