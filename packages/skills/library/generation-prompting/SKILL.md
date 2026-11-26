---
name: generation-prompting
execution: inject
disable-model-invocation: true
description: Generation prompt writing skill collection
allowed-tools: [invoke_skill]
---

## Runtime Tool Use

本组概览只有一个可用调用，规范写法如下，运行时会在激活时注入它的 JSON schema：
- `invoke_skill({ skill_name, task, arguments? })`：激活组内某个具体技能。

下文出现的任何简写示例只说明意图，实际调用必须使用上面的对象参数。

# Generation Prompting（多模态生成提示词技法库）

这一组技能回答同一个问题：要让某个具体的视频或图像生成模型把镜头出对，导演提示词该怎么组织。它们只负责“可观察的创作语义写法”，不负责底层任务提交与网络参数封装：

- 首页生成卡的「AI 润色」会按所选模型族自动挑中对应专属技能，连同必要的结构资源注入无工具文本调用，把创作者草稿改写为高成片率的模型专属提示词。
- 分镜、视频轨、资产等生成任务的执行层也可读取同一批技能，写出交给 `productionPromptCompiler` 的语义文本。真正的请求体、时长、分辨率、引用上限与快照由 profile 和 compiler 决定。

## Members (9)

| 技能 | 何时使用 |
|------|----------|
| minimax-h3 | 目标模型族是 MiniMax H3（云端或 ComfyUI 本地）；按生成路线选 Base 三段或 Reference 六段结构 |
| seedance-prompting | 目标模型族是 Seedance 2.0 / 2.5；支持多镜头拍摄简报、多模态图/视频/音频指代与 `edit`/`extend` 续写规范 |
| kling-prompting | 目标模型族是可灵 Kling 3.0 / 2.6；物理运镜与主体位移解耦、多角色防串台与首尾帧过渡路径引导 |
| vidu-q3-prompting | 目标模型族是生数 Vidu Q3；多图参考角色零漂移锁定、漫剧微表情口型控制与 `dialogue`/`sfx` 原生音频分工 |
| wan-video-prompting | 目标模型族是通义万相 Wan 2.1 / 2.2（DashScope 或本地工作流）；中文高权重主体前置、单一主导运镜与流体物理动态 |
| video-gen-prompting | 其余未配专属技能的视频模型的通用写法：主体、动作、场景、空间、摄影机、声音五面检查 |
| seedream-image-prompting | 目标图像模型族是即梦 / 豆包 Seedream 5.0 / 4.x；自然中文长句构图、多图参考职责绑定与中式/现代质感锁定 |
| qwen-image-prompting | 目标图像模型族是本地 Qwen-Image 2.1 Studio 工作流；指令式主次参考融合、受光对齐与空间排布 |
| image-gen-usage | 其余未配专属技能的通用图片模态提示词：基础资产、分镜关键帧、批量一致性与常见画质陷阱 |

## 选择顺序

1. **视频模态**：MiniMax H3 → `minimax-h3`；Seedance → `seedance-prompting`；Kling → `kling-prompting`；Vidu → `vidu-q3-prompting`；Wan → `wan-video-prompting`；其余视频模型回退 → `video-gen-prompting`。
2. **图片模态**：豆包 / 即梦 Seedream → `seedream-image-prompting`；Qwen-Image Studio → `qwen-image-prompting`；其余图片模型回退 → `image-gen-usage`。
3. 专属技能之间严格互斥不叠加：不跨家族混用分段协议标签。
