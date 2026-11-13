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

# Generation Prompting

这一组技能回答同一个问题：要让某个生成模型把画面出对，提示词该怎么写。它们是“写法规则”，不是任务提交流程：

- 首页生成卡的「AI 润色」会按所选模型族挑一个技能，连同必要的结构资源注入一次无工具文本调用，让模型把创作者草稿改写成更适合目标模型的提示词。
- 分镜、资产等生成任务的执行代理也可以读取同一批技能，写出交给 `productionPromptCompiler` 的语义文本。真正的请求体、时长、分辨率、引用上限与快照由 profile 和 compiler 决定，技能只负责可观察的创作语义。

## Members (4)

| 技能 | 何时使用 |
|------|----------|
| minimax-h3 | 目标模型族是 MiniMax H3（托管或 ComfyUI 本地）；按生成路线选 Base 三段或 Reference 六段结构 |
| seedance-prompting | 目标模型族是 Seedance；镜头分段、动作节拍、参考指代与声音写法 |
| video-gen-prompting | 其余视频模型的通用写法：主体、动作、场景、空间、摄影机、声音 |
| image-gen-usage | 任何图片提示词：资产图、分镜图、批量一致性与常见错误 |

## 选择顺序

1. 模型族是 MiniMax H3 → `minimax-h3`；Seedance → `seedance-prompting`。
2. 其他视频模型 → `video-gen-prompting`；图片模态 → `image-gen-usage`。
3. 技能之间不叠加：H3 的分段结构不能写进 Seedance 的提示词，反之亦然。
