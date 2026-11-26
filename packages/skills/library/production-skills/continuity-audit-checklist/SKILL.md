---
name: continuity-audit-checklist
description: Script-supervisor continuity audit checklist: left/right hand prop tracking, unapproved weather/injury/costume resets, screen-direction flips, and parent/derived asset collision checks.
muvka:
  stages: [production, storyboard, review]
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

# 跨场跨集穿帮与连续性深度核查技法

本技法扮演专业影视剧组中的**「场记（Script Supervisor）」**角色，供分镜执行层提交前自检，以及生产质检智能体出具审核报告时做逐镜穿透扫描，专门抓捕那些「单看一镜没问题、连起来看立刻穿帮出戏」的隐蔽连续性事故。

## 一、六大高频穿帮雷区逐镜排查表

对整集分镜行按 `sceneNo` 与 `order` 顺序从第 1 镜扫到最后 1 镜，逐条核对以下六项：

### 1. 手持物与左右手穿帮（Prop & Handedness Continuity）
- **雷区现象**：第 4 镜写「右手拔出长剑」，第 5 镜无交接动作突然变成「左手持剑指着对方」；或者第 2 镜手里端着红酒杯，第 3 镜同场紧接拍全身却两手空空（桌面也没写放杯动作），`propAssetIds` 与 `heldPropAssetIds` 莫名丢失。
- **核查标准**：道具拿起、换手、放下、损毁、转交他人，必须在 `characterAction` 里有可见动作链，且 `continuityState.allowedChanges` 中有明确 `heldPropAssetIds` 变更理由。

### 2. 衣着、湿身与伤势「自动痊愈」穿帮（State Reset Bug）
- **雷区现象**：角色在室外淋了大雨切换为 `drv_soaked`（湿透衍生资产），推门进会议室后切回基础干净资产 `char_base`，头发衣服一秒变干；或上一场左肩中刀流血，下一场紧接逃亡戏却漏挂受伤状态。
- **核查标准**：在没有发生明显时间跳跃（如「次日清晨」「三天后」）或明确换衣包扎情节前，湿身、染血、破衣、蒙面等持久状态必须跨场景一路延续到底，且每镜均须绑定对应的衍生资产（`effectiveAssetKind: "derived_asset"`），严禁同镜混挂父资产与衍生资产。

### 3. 180 度视轴与视线落点翻转（Eyeline & Screen-Direction Flip）
- **雷区现象**：正反打对话中，甲和乙在各自单人近景里**全都面朝画面右侧说话**（观众看起来像两个人都在对着右边空气自言自语，而不是面对面交谈）；或者身高一米八五的站立者低头看坐姿者，切到坐姿者近景却写成「平视」甚至「微低头」。
- **核查标准**：
  - 守轴正反打中，画左角色必须 `面朝右 / 3/4正面朝右`，画右角色必须 `面朝左 / 3/4正面朝左`；
  - 一方俯视（微低头），另一方必须仰视（微仰头），高低视线斜率严格互补。

### 4. 起止姿态瞬移（Action Cut Teleportation）
- **雷区现象**：第 6 镜结尾角色还坐在沙发上，第 7 镜硬切同房间近景，角色已经在窗边背手站立，中间既没有起身动作也没有走位衔接。
- **核查标准**：核对每行 `characterAction` 开头的 `(承接上镜:…)` 是否真实等于上一镜动作链的最终落点姿态。

### 5. 时段、天候与 `lighting` 事实三方打架（Environment Conflict）
- **雷区现象**：`sceneAssetId` 挂的是「雨夜码头衍生资产」，`continuityState.timeOfDay` 写的是 `"night"`，但该镜的 `lighting` 字段却惯性写成了「室外白天，阳光充足」，或者 `soundEffects` 里还在响盛夏午后蝉鸣。
- **核查标准**：`sceneAssetId`（含衍生后缀）× `continuityState.timeOfDay / weather` × `lighting` 客观事实 × `soundEffects` 环境底噪（`amb.*`），四者必须在同一时空逻辑内严丝合缝。

### 6. 角色别名与遮挡局部漏挂（Identity & Partial-Body Omission）
- **雷区现象**：剧本前半集叫「黑衣神秘人」、后半集揭晓叫「陆沉」，分镜行误当成两个人或把别名硬塞进资产 ID 字段；或者特写拍「林岚颤抖的手握住门把」，以为没拍到脸就漏填 `characterBindings`。
- **核查标准**：通过 `visualSpec.aliases` 核准真实唯一资产 ID；只要画面里出现了该角色可辨识的背影、手部、衣角或虚焦轮廓，且库里已有该资产，就必须如实写入 `characterBindings`。

## 二、问题分级与修复建议准则

- **在执行层自检中发现上述穿帮**：必须在提交工具调用前直接在内存里修正完备，不得带病入库。
- **在监督层审核报告中发现上述穿帮**：精确定位到具体镜号（如 `Sc2-镜4 与 Sc2-镜5`）与具体字段名，按红线标准定级，并给出至少两种不删改原剧本台词的可选修复方案供创作者拍板，监督层绝不自行改写数据库。
