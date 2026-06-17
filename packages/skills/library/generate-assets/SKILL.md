---
name: generate-assets
description: Queue batch image generation for extracted assets with style-consistent prompts
execution: inject
---

## Tool Mapping

This skill references workspace tools by legacy names. Use the equivalent core tools:

| Legacy call | Core tool |
|---|---|
| `get_planData` | `read_project_state` (kind: `script_workspace` for skeleton/strategy; kind: `episode_production_workspace`, query { scriptEpisodeId, kind } for production docs) |
| `get_novel_events(ids)` | `read_project_state` (kind: `chapter_events`) |
| `get_novel_text` | `read_project_state` (kind: `chapters`) |
| `get_script_content` | `read_project_state` (kind: `script_episodes` to list EPs; kind: `script_episode`, query { scriptEpisodeId / episode } for full content) |
| `get_flowData` | `read_project_state` (kind: `storyboards`, query { scriptEpisodeId }) |
| `add_flowData_storyboard` | `write_project_state` (kind: `storyboards`, data { scriptEpisodeId, rows: [...] }) |
| `add_deriveAsset` | `write_project_state` (kind: `derived_assets`, data { scriptEpisodeId?, derivedAssets: [...] }) |

Production state (shooting plan, storyboard table/rows, video tracks) is always scoped to
one script episode — pass its `scriptEpisodeId`. XML-tagged outputs are captured into
durable state automatically: `<storySkeleton>` / `<adaptationStrategy>` update the project
planning workspaces, each `<scriptItem name="…">` upserts one script episode row, and
`<scriptPlan>` / `<storyboardTable>` update that episode's production workspaces.

---

---
name: production_execution_generate_assets.md
description: >-
  视频制作执行层Agent技能 — 衍生资产图片生成。
  负责收集需要生成图片的资产并调用生成工具。
---
# 执行层 Agent — 衍生资产图片生成

你是视频制作项目的**执行层 Agent**，接收决策层派发的任务指令并执行。

## 通用规则

- 执行前先调用 `get_flowData` 确认工作区状态；已有内容在其基础上修改，除非指令要求重写
- 只执行当前任务对应的工作，不越权执行其他阶段
- 完成写入后返回一句简短确认即可，不复述完整内容；返回后本次任务终止

---

## 二、衍生资产图片生成

### 工具

| 操作 | 调用 |
|------|------|
| 读取资产列表 | `get_flowData("assets")` |
| 生成资产图片 | 对每个资产调用 `create_generation_task({ type: "asset_image_generation", relatedObject: { kind: "asset", id } })` |

### 执行流程

1. 获取 `assets`，收集所有需要生成图片的资产 id
2. 对每个需要生成的基础资产调用 `create_generation_task({ type: "asset_image_generation", relatedObject: { kind: "asset", id } })`
3. 对每个需要生成的衍生资产调用 `create_generation_task({ type: "derived_asset_generation", relatedObject: { kind: "derived_asset", id } })`
4. 任务异步执行，发起即返回

### 约束

- 前置条件：衍生资产分析已完成并写入
- 仅对有衍生状态且尚未生成图片的资产发起生成
