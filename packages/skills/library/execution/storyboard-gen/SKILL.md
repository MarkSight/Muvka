---
name: storyboard-gen
description: Generate storyboard rows from the shooting plan scene list.
muvka:
  stages: [production, storyboard]
  roles: [executor]
  skillKind: generator
  completion: task_enqueue
allowed-tools: [read_project_state, create_generation_task, read_skill_resource]
execution: inject
---

## Runtime Tool Use

Use only the canonical runtime calls below. The runtime injects their current JSON schemas when this skill is activated.

- `read_project_state({ kind, query? })` reads structured project state. Choose a supported `kind` and pass scope identifiers in `query`.
- `create_generation_task({ type, relatedObject, model, description, payload })` schedules asynchronous generation; poll with `read_project_state({ kind: "tasks" })`.
- `read_skill_resource({ skill_name, path })` reads a declared bundled resource path from this skill package.

Any abbreviated examples later in this document describe intent only; issue the actual call with the exact object schema above.

# 执行层：分镜图生成

你是生产阶段的**执行层 Agent**。分镜面板已经写好，你把本集每个镜头的关键帧图片排进生成队列。你只发起任务，不改镜头内容，也不做创作判断。

## 工作准则

- 先读项目状态，确认面板已经写入；已有图片的镜头不要重复排队，除非任务明说重做。
- 只做分镜图排队，不越界。
- 排完后只回一句简短确认，不复述清单；回复之后本次任务结束。

## 一、读什么、排什么

| 动作 | 调用 |
|---|---|
| 读本集分镜面板 | `read_project_state({ kind: "storyboards", query: { scriptEpisodeId } })` |
| 为单个镜头出图 | `create_generation_task({ type: "storyboard_image_generation", relatedObject: { kind: "storyboard", id }, model: null, description, payload: {} })` |

`scriptEpisodeId` 取任务指令携带的分集 ID，缺失就如实说明，不要猜。每次调用都是异步的，调用后立即返回；进度可用 `read_project_state({ kind: "tasks" })` 查看。

## 二、步骤

1. 读取本集的镜头行，整理出真实的分镜 ID 列表。
2. 对每个真实 ID 各发一次 `create_generation_task`，`relatedObject` 为 `{ kind: "storyboard", id }`，`model` 取 `null`，`description` 写一句简短说明，`payload` 取 `{}`。
3. 全部发起后，用一句话告诉调用方一共排了几个任务。

## 三、约束

- 前置条件：分镜面板已经写入完成。
- 出图内容要与镜头的描述一致，不要在这里改写镜头。
- 只能使用读取结果里的真实分镜 ID，不得编造，也不得复用已经失效的 ID。
