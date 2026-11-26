---
name: video-track-assembly-pacing
description: Multi-shot video track grouping rules (15s cap, lip-sync isolation, scene-boundary splits, reference slot budgeting) and episode rhythm assembly.
muvka:
  stages: [production, storyboard, video]
  roles: [planner, executor, supervisor]
  skillKind: constraint
  completion: answer
allowed-tools: [read_project_state, read_skill_resource]
execution: inject
---

## Runtime Tool Use

Use only the canonical runtime calls below. The runtime injects their current JSON schemas when this skill is activated.

- `read_project_state({ kind, query? })` reads structured project state. Choose a supported `kind` and pass scope identifiers in `query`.
- `read_skill_resource({ skill_name, path })` reads a declared bundled resource path from this skill package.

Any abbreviated examples later in this document describe intent only; issue the actual call with the exact object schema above.

# 视频轨分轨编组与成片节奏技法

当分镜表进入分镜面板写入与视频轨（Video Track）生成阶段时，如何在「单镜单轨」与「多镜合轨（累计不超过 15 秒）」之间科学切分轨道，直接决定了**角色跨镜稳定性、口型准确度与算力成功率**。本技法提供确定性的分轨边界规则与整集节奏编排指南。

## 一、多参模式下的「五拆四合」分轨铁律

在支持多镜头合轨的多参模式（纯文本多参 / 分镜图辅助多参，单轨累计时长上限 **15 秒**）下，绝不能机械地按「凑满 15 秒就切一刀」来分组，必须按戏剧与技术边界切轨：

### 必须强制拆开另起新轨的 5 种边界（「五拆」）
1. **跨场景 / 跨时空必拆**：只要 `sceneAssetId` 发生变化（哪怕只是从「书房内」切到「书房门外走廊」，或从「白天版」切到「夜景版」衍生场景），必须断开另起新轨，绝不让同一条视频轨横跨两个不同地点。
2. **衍生状态切换点必拆**：角色换装、受重伤切换 `derived_asset` 的那一镜，单独起新轨，防止同一轨内附带同一个角色的两张不同造型参考图导致模型混淆。
3. **重度对口型特写优先单拆或短合**：含情绪重音长台词（5–8 秒）的面部特写镜头，宜单独成轨（或最多与紧邻的 1 个同机位短反应镜合为 8–10 秒轨），确保口型与语音注意力高度集中。
4. **关联参考资产总数触顶必拆**：合并同轨内所有镜头的去重资产（场景 + 角色 effective + 道具 + 辅助分镜图）时，一旦接近目标视频模型 profile 的参考图槽位上限（例如 H3 上限 9 张），立刻在此处断轨，绝不超载丢参考。
5. **高难度大跨度动作单拆**：复杂的武打交锋瞬态镜、一镜到底长跟移镜（8–12 秒），单独独占一轨，方便局部单轨重抽（Retry）而不牵连前后已通过的文戏好镜头。

### 优先合并进同一视频轨的 4 种组合（「四合」，总长控制在 6–14 秒最佳）
1. **同机位轴线的双人短句正反打**（如 3 秒甲问 + 3 秒乙答 + 2 秒甲冷笑反应 = 8 秒一轨）：共享同一套场景与两名角色参考，同轨生成能天然锁死光线氛围与空间连贯感。
2. **定场远景 + 主体入画中景**（如 3 秒古宅雨夜全景 + 4 秒主角撑伞踏上石阶 = 7 秒一轨）：一气呵成完成空间建立到人物亮相。
3. **动作起势 + 道具落点特写**（如 3 秒周骁走近长桌抬手 + 3 秒 U 盘拍在桌面水珠四溅 = 6 秒一轨）：物理动势顺滑无缝。
4. **情绪递进的连续收紧组**（中景停步 3 秒 + 特写抬眸 3 秒 = 6 秒一轨）。

## 二、首位帧模式的分轨纪律

当工作流指定为 **「首位帧模式」** 时，严格执行**一镜一轨、按序递增**，不做多镜合并；此时重点利用「跨镜接力锚点」保证第 N 轨的尾帧姿态与第 N+1 轨的首帧起势严丝合缝。

## 三、整集成片剪辑呼吸曲线校核

分镜合轨前通览全集时长分布，避免节奏扁平化：

- **黄金黄金比（3-5-2 分布参考）**：
  - 开场前 15% 时长：单镜偏短（2–3 秒快切），迅速抓人；
  - 中段铺垫与试探（约 55% 时长）：以 3–5 秒稳健叙事镜为主，穿插 1–2 处空镜与微表情停留；
  - 高潮爆发与集尾卡点（最后 30% 时长）：先用 2 秒级密集短镜把冲突推至顶点，最后一镜给出 **3–4 秒的强悬念定格留白**，卡在最高张力处收尾。

## 四、工具写入纪律提醒

- 分镜面板阶段若尚无已创建的真实视频轨 ID，`trackId` 字段必须依规填 `null`（只在确认语中说明推荐的分轨切点组合），**严禁凭空编造数据库里不存在的伪造轨道 ID**；`durationSec` 必须逐行严格沿用已定稿分镜表的数值，不得擅自篡改。
