---
name: diegetic-sound-foley-design
description: Two-layer physical soundscape design (ambient bed amb.* + timed action Foley sfx.* with atSec), spatial acoustic perspective, and dramatic silence drops without BGM.
muvka:
  stages: [production, storyboard, audio, video]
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

# 环境声场与动作拟音分层技法

Muvka 的成片与分镜声音体系建立在一条极其鲜明的工业准则上：**绝不依赖廉价背景音乐（BGM）糊弄情绪，百分之百用「故事世界内真实物理声源 + 戏剧性静默」构建空间临场感与心理压迫**。本技法专门指导导演规划第五节「声音方向」与分镜行结构化 `soundEffects`（`amb.*` + `sfx.*` + `atSec`）的高水平设计。

## 一、双层物理声场架构（Ambient Bed + Action Foley）

每一场戏的声音都不是零碎音效的随机拼凑，必须按「持续底铺层 + 瞬态触发层」双轨构建：

### 1. 环境底噪层（`amb.*` —— 整场连续的空间空气感）
- **职责**：告诉观众「现在身处什么建筑结构、什么天候时段」，把同一场戏被硬切断开的十几个镜头在听觉上粘成一个连续时空。
- **跨镜延续铁律**：同一场景内的连续镜头，环境底噪必须保持同类延续（例如 Sc3 会议室全程维持低沉的空调出风底噪，不能第 1 镜是空调声、第 2 镜无故变成森林蝉鸣、第 3 镜又没了底噪）。
- **具象选材对照**：
  - 现代密闭室内：空调低频嗡鸣、老旧日光灯管微弱电流声、墙上挂钟秒针规律滴答；
  - 都市半开放空间：玻璃窗外低沉的远端车流底噪、楼道远处电梯运行声；
  - 古风/自然外景：竹叶摩挲沙沙声、檐角残雨滴落青石声、篝火木柴干燥爆裂声、寒风掠过山谷呼啸声。

### 2. 动作拟音层（`sfx.*` —— 绑定物理接触点的瞬态细节）
- **职责**：赋予角色动作与道具交互真实的**重量、材质与力度**。
- **材质精确化写法**：严禁只写「脚步声」「放东西声」，必须写出**施力物材质 × 受击面材质 × 力度节奏**：
  - 差：「走路声」 → 好：「硬底皮鞋不疾不徐踏在大理石地面的清脆回响」或「湿透布靴踩进泥水坑的黏腻水声」；
  - 差：「放杯子声」 → 好：「青瓷茶盏重重磕在红木桌面发出的短促脆响」。
- **镜内打点 `atSec` 准则**：只有当某个瞬态声音必须精确咬合画面内的特定动作拍点（如第 `1.4` 秒拍桌、第 `2.8` 秒推门锁舌弹开、第 `0.8` 秒耳光清脆响起）时，才显式标注 `atSec`（数值严格落在 `0.5` 秒至 `durationSec - 0.5` 秒的安全区内）；整镜持续的环境底噪不标 `atSec`。

## 二、声场空间透视（用声音拍出距离与阻隔）

好导演懂得用声音的远近干湿配合景别与走位：

1. **景别联动听感**：
   - `extreme_wide` / `wide` 定场远景：环境声占主导，人物动作声轻而远；
   - `close_up` / `extreme_close_up` 极近特写：压低远端杂音，放大极近距离的生理与微物声（急促鼻息声、吞咽口水声、指节捏紧皮革的细微吱嘎声），瞬间贴近角色心理。
2. **门墙物理阻隔感**：
   - 镜头在门外走廊偷听时，屋内的争吵与摔杯声描述为「隔着厚重木门传出的沉闷碰撞声」；推门而入的下一镜立刻转为清晰锐利的室内直达声，空间穿越感瞬间拉满。
3. **画外声源制造悬念**：
   - 恐怖与悬疑场中，画面拍角色独自站在亮处静止不动，声音列写入「身后暗处走廊传来极慢的高跟鞋逼近声，在三步外骤然停住」，不动一刀切镜即可把冷汗逼出来。

## 三、最高级的声音武器：戏剧性「抽空静默」（Audio Drop）

全片从头吵到尾就没有高潮。每集应当在情绪极值点精心设计 **1–2 处「静默瞬间」**：

- **真相落地的死寂**：当致命底牌掀开或最残酷的一句台词说完后，下一镜反应特写故意撤掉一切动作声，仅留极微弱的室内底噪或彻底写「静」，让那两秒空白砸在观众心口。
- **爆发前的屏息真空**：重剑劈下或爆炸冲击发生前的半秒特写，收干周围杂音，紧接着下一镜用最猛烈的物理破碎声轰然释放。

## 四、红线重申（一票否决项）

- **严禁任何非叙事音乐描述**：无论导演规划还是分镜表音效列，严禁出现「BGM、背景音乐、凄美钢琴曲、紧张弦乐铺垫、卡点鼓点」等一切配乐词汇。
- 若剧本情节里角色**亲手在画面内演奏乐器**（如抚琴、吹笛），只允许描述该动作产生的**画内物理发声事实**（如「指尖勾挑琴弦的清越泛音与木质琴身共鸣声」），绝不写成情绪配乐。
