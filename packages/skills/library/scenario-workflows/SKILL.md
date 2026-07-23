---
name: scenario-workflows
description: Brief-sourced scenario workflow skill collection (video course, ad series, game video)
allowed-tools: [invoke_skill]
execution: inject
disable-model-invocation: true
---

## Runtime Tool Use

Use only the canonical runtime calls below. The runtime injects their current JSON schemas when this skill is activated.
- `invoke_skill({ skill_name, task, arguments? })` activates an existing specialized skill.

Any abbreviated examples later in this document describe intent only; issue the actual call with the exact object schema above.

# Scenario Workflow Skills

Planning and unit-script skills for the brief-sourced scenarios. They occupy the
same `workflow_skill` slots as the comic-drama executors (`skeleton`,
`strategy`, `episode_script`) but are selected by `projectType`, so a course, an
ad campaign and a game video each write their own kind of document into the same
project-level and per-episode workspaces.

Every pack here is host-routed (`disable-model-invocation: true`): the skill
routing matrix picks it from the target and the project type, which keeps the
model-visible skill index — and therefore the frozen system prompt — unchanged.

## Members (9)

| 技能 | 场景 | 职责 |
|------|------|------|
| course-outline | 视频课程 | 课程大纲工作区 |
| course-teaching-strategy | 视频课程 | 教学策略规划 |
| lesson-script | 视频课程 | 单课脚本编写 |
| ad-campaign-blueprint | 广告系列 | 广告战役蓝图 |
| ad-channel-strategy | 广告系列 | 渠道策略规划 |
| ad-spot-script | 广告系列 | 单条广告脚本 |
| game-video-blueprint | 游戏视频 | 世界观/内容蓝图 |
| game-content-strategy | 游戏视频 | 内容策略规划 |
| gameplay-beat-script | 游戏视频 | 单集节拍脚本 |
