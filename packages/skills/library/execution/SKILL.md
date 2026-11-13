---
name: execution
description: Story production execution skill collection
allowed-tools: [invoke_skill]
execution: inject
disable-model-invocation: true
---

## Runtime Tool Use

Use only the canonical runtime calls below. The runtime injects their current JSON schemas when this skill is activated.
- `invoke_skill({ skill_name, task, arguments? })` activates an existing specialized skill.

Any abbreviated examples later in this document describe intent only; issue the actual call with the exact object schema above.

# Execution Skills

The execution layer of story production. In the script stage these skills turn the event table into a skeleton, an adaptation strategy and per-episode scripts; in the production stage they turn a script into a director plan, derived assets, a storyboard table, storyboard panels and image-generation tasks. This package is an overview only: each member is activated on its own through the host's skill routing matrix.

## Members

| 技能 | 阶段 | 职责 |
|------|------|------|
| adaptation-strategy | script | 改编策略：原著取舍、情绪基调与世界观呈现 |
| story-skeleton | script | 故事骨架：故事核、三幕、逐集安排与付费卡点 |
| script-content | script | 单集剧本成稿 |
| agent-script-planning | script | 剧本阶段的决策层调度 |
| agent-script-supervision | script | 剧本阶段的审核 |
| director-plan | production | 导演规划与衍生资产预划清单 |
| derive-assets | production / asset | 按预划清单写入衍生资产 |
| generate-assets | asset | 资产与衍生资产的图片生成排队 |
| storyboard-table | production / storyboard | 分镜表：结构化镜头行加人读表 |
| storyboard-gen | production / storyboard | 分镜图生成排队 |
| storyboard-panel | storyboard | 分镜面板写入 |
| agent-production-planning | production | 生产阶段的决策层调度 |
| agent-production-supervision | production | 生产阶段的审核 |
