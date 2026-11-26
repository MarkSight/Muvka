---
name: action-choreography-techniques
description: Three-beat fight choreography breakdown (wind-up, impact, follow-through), trajectory vector conservation, and physical impact Foley for action and xianxia storyboards.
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

# 动作武打与玄幻斗法三拍拆镜技法

剧本里往往只写一句「两人瞬间交手十余合，打得难解难分」或「一剑斩碎大阵」。如果把多招攻防直接塞进一条 4–6 秒的分镜里，AI 视频模型必然出现肢体缠绕、武器凭空变形、打击软绵无力的问题。本技法把任何近身搏击、冷兵器交锋与玄幻斗法拆解为**高可控、强打击感的「三拍短镜组」**。

## 一、核心铁律：一招拆三拍，单镜不过两动

任何一次有分量的攻防交锋，严禁在一镜内演完「起手+过招三回合+击飞」，应按物理因果拆成连续的 2–3 个短镜（每镜 2–4 秒）：

| 拍点阶段 | 镜头职责 | 推荐景别与运镜 | 角色动作链要点 |
|---|---|---|---|
| **第 1 拍：蓄势前摇（Wind-Up）** | 交代谁出手、用什么武器/招式、发力方向朝哪 | 中景或全身（`medium` / `full`），快速推近或跟移 | 重心下沉、拧腰引臂、衣袍鼓荡、踏裂地面，停在发力扑出的最高张力瞬间 |
| **第 2 拍：交锋瞬态（Impact）** | 放大碰撞瞬间的物理力量感 | 近景或特写（`medium_close` / `close_up`），静止或微震手持（`handheld`） | 刀剑相抵迸出火星、拳锋砸中护臂、掌风掀翻桌面器物；只写接触那一刻的挤压与对抗 |
| **第 3 拍：受击与余波（Follow-Through）** | 兑现这一击的胜负后果与环境破坏 | 全景或远景（`full` / `wide`），拉远（`pull_out`）或摇镜跟拍滑行 | 受击者双脚犁地后滑数米、撞断木栏或单膝撑地稳住身形；出手者收势定格 |

> **单镜动作容量红线**：2–3 秒动作镜只写 **1 个核心发力动作**；4 秒动作镜最多写 **1 攻 1 防**（如「甲横斩 → 乙举盾格挡震退半步」）。绝不在单镜内写超过两次来回换招。

## 二、动量方向与远程招式轨迹守恒

打斗戏一旦方向乱跳，观众立刻分不清谁在压制谁：

1. **攻防左右守轴**：开打定场镜确立「甲在画左向右攻、乙在画右向左防」后，整轮交锋严格守住这条 180 度战线：
   - 甲突进：永远是从画左向画右冲刺；
   - 乙被击退：永远是从画左向画右倒飞或滑退；
   - 只有当一方在镜头内明确做出「翻身越过对方头顶落地」或「侧闪绕后」的可见衔接动作时，双方左右站位才允许互换，并在 `axisNote` 中写明。
2. **远程飞行物 / 剑气 / 法术矢量连续**：
   - 第 1 镜：甲在画左朝画右挥袖射出一枚飞镖（飞镖向右出画）；
   - 第 2 镜（若拍飞行中途）：飞镖必须**从画左入画、向画右疾驰**擦过树枝；
   - 第 3 镜：乙在画右面朝左，飞镖**从画左射入**被乙偏头躲过钉在身后木柱上。严禁出现「向右射出，下一镜却从右侧飞来」的反向穿帮。

## 三、打击感的「物理外化」写法（不用空洞形容词）

严禁写「威力巨大」「恐怖如斯」「拳风凛冽」这类摄影机拍不到的词，一律改写为**次级物理反馈（Secondary Motion）**：

- **地面反馈**：靴底踏碎积水溅起水花、碎石贴地横飞、青砖寸寸龟裂、尘土向两侧排开。
- **衣发与器物反馈**：劲风吹得对手额发后仰、衣袍紧贴胸膛、身旁烛火骤灭（状态变化，非色调词）、桌案碗碟震跳跌碎。
- **身体重量感**：格挡沉重一击时写「双臂下沉半尺、膝盖微弯卸力、虎口发麻握柄微颤」，比写「勉强挡住」真实十倍。

## 四、动作戏节奏呼吸：快切之后的「停顿拍」

连续 5–6 个 2 秒快切动作镜之后，观众视觉会饱和麻木。必须在交锋段落的节点处安排 **1 个 3–5 秒的「呼吸停顿镜」**：

- 双方拉开五步喘息对视，汗水顺下颌滴落、刀尖垂地滴血，或一方低头查看被划破的衣袖（若引发持久伤势或破衣状态，需与衍生资产及 `continuityState.allowedChanges` 的 `injury` / `costume` 声明严格对齐）。
- 用这 3 秒的极静，为下一轮决胜爆发蓄足反差。

## 五、动作戏物理音效分层规范

动作镜头的 `soundEffects` 严禁写「热血战斗配乐」，必须用精准的物理声效撑起打击节奏，关键碰撞点加上 `atSec` 对齐：

- **环境底噪（`amb.*`）**：狂风呼啸声、大雨砸地声、篝火噼啪声（同场延续）。
- **动作前摇声**：衣袍破空声、靴底摩擦砂石声、弓弦绷紧吱嘎声、刀剑出鞘金属摩擦声。
- **交锋重音（标明 `atSec`）**：金铁交鸣脆响、拳肉闷响、木桌崩裂声、重物砸地声。
- **听觉留白**：最强一击命中的瞬间，可设计「碰撞闷响后全场骤然安静，只余耳鸣般的风声或碎石滚落声」，极具大片质感。

## 六、Muvka 创作红线对齐

- **不编造武器与特效资产**：角色手持的兵器必须来自资产库已有的道具资产并填入 `propAssetIds`（同时维护 `continuityState` 里的 `heldPropAssetIds` 与拔刀/弃械的 `allowedChanges`）；库里缺失时按规范留空并报告 `reference_unavailable` gap。
- **严禁光影渲染越界**：能量冲击或火焰法术只写可见形态与物理运动，不在非 `lighting` 字段堆砌色温、辉光、高对比度等光影词。
