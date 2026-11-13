---
name: production-skills
description: Production technique skill collection
allowed-tools: [invoke_skill]
execution: inject
disable-model-invocation: true
---

## Runtime Tool Use

Use only the canonical runtime calls below. The runtime injects their current JSON schemas when this skill is activated.
- `invoke_skill({ skill_name, task, arguments? })` activates an existing specialized skill.

Any abbreviated examples later in this document describe intent only; issue the actual call with the exact object schema above.

# Production Skills

分镜制作阶段共用的约束型技法，由执行层在拆镜与生成提示词时加载，不单独执行任务。

## 成员（2）

| 技能 | 职责 |
|------|------|
| storyboard-table-techniques | 拆镜与填表：镜头切分、景别 / 运镜取值、台词时长、角色与资产引用、连续性自检 |
| storyboard-prompt-techniques | 把分镜行转写为关键帧图片提示词：忠实转写、`@图N` 绑定、朝向与位置连续性 |
