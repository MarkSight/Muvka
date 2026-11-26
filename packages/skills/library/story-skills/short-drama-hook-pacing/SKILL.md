---
name: short-drama-hook-pacing
description: Four-tier micro-drama hook architecture, suppression-to-payoff ratio, scene dehydration, and paywall cliffhanger engineering for episodic series planning and scriptwriting.
muvka:
  stages: [novel, script, production]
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

# 微短剧四级卡点与爽感节奏技法

无论是从用户创意前提（Idea）原创开发，还是基于既有事件表改编连载剧集，微短剧的完播率与追剧冲动都取决于**高密度的信息差推进**与**精准的四级卡点漏斗**。本技法服务于故事骨架、改编策略与单集剧本创作阶段，专治「前三集进入太慢、过场废戏多、反派动机儿戏、集尾平淡断追」的问题。

## 一、四级卡点漏斗体系（Hook Funnel）

规划分集结构与单集剧本时，必须同时埋好以下四个时间尺度的抓手：

| 卡点层级 | 时间位置 | 核心戏剧任务 | 实操检验标准 |
|---|---|---|---|
| **L1 开局生死钩** | 第 1 集前 15% 篇幅（成片前 3–5 秒） | 瞬间立住主角极端处境、核心秘密或不可调和的正面冲突 | 严禁慢热背景旁白开场；第一场戏必须有人面临危机、羞辱、背叛或重大抉择 |
| **L2 场内微反转钩** | 单集内每 30–45 秒（约每 70–100 字台词） | 打破观众对当前对话走向的惯性预期 | 每场对话至少发生一次态度骤变、筹码加码、新证据抛出或第三人闯入 |
| **L3 单集断章钩** | 每一集最后 3 行剧本 | 把悬念卡在「动作或真相兑现前半秒」 | 集尾绝不写情绪总结陈词；必须停在身份即将败露、底牌亮出一角、危机降临瞬间 |
| **L4 商业付费大卡点** | 免费集末尾（通常第 8–12 集区间，以项目配置为准） | 制造全剧前段最大规模的情绪蓄水池并卡在引爆临界点 | 免费集铺垫的核心误会、隐瞒身份或生死赌局在此集推至顶峰，绝不在付费点前提前泄气，也不拖过付费点两集仍无动静 |

## 二、情绪压抑与兑现配比（防憋屈与防审美疲劳）

1. **「小压即弹，大压蓄爆」律**：
   - 单次受挫或误解跨度**不超过 2–3 集**：观众容忍主角暂时隐忍，但主角必须在当集或次集立刻给出一次局部反制（眼神震慑、暗中落子、反手坑回一个小跟班），绝不让主角连续三集纯挨打无作为。
   - 大主线底牌（如真实宗师身份、幕后掌权人真相）逐层剥洋葱式释放：先在私下场合小范围显露，再在次级反派面前验证，最后在核心大场面彻底引爆。
2. **信息差（Dramatic Irony）驱动**：
   - 高级爽感来自**「观众与主角知道底牌，而反派不知道并在疯狂作死」**，或**「观众看到了桌底危机，而角色浑然不觉」**。规划骨架时明确标出每集「谁知道秘密、谁被蒙在鼓里」。

## 三、废戏脱水四刀（Scene Dehydration）

动笔写分集剧本前，对每一场戏做残酷脱水裁剪：

1. **砍寒暄与上下场废步**：删掉「进门问好、端茶倒水、寒暄天气、坐车赶路」等一切无冲突过场；晚进早出（Late In, Early Out）——直接从冲突正在发生的那一秒切入，胜负分明立刻切走。
2. **合并功能重叠配角**：同阵营的围观传声筒、同类打手或同类职场刁难者，一律合并为 1 个记忆点鲜明的代表人物，节省资产制作成本并集中仇恨值。
3. **世界观设定禁止干讲**：力量等级、家族规矩、科技规则一律嵌进具体的**利益争夺或违规惩罚事件**里演出来，严禁借路人之口背诵设定百科。
4. **反派智商在线化**：禁止写无缘无故上前找骂的低级反派；每个对手都必须有具体的利益诉求（争继承权、抢关键合同、掩盖旧案），靠信息差输给主角，而不是靠强行降智。

## 四、创作边界对齐

- 原创模式直接从用户给定的创意核构建上述卡点漏斗；改编模式则忠实锚定源事件表的核心人物关系与结局走向，通过重排揭示顺序与压缩支线来强化节奏，不歪曲主干事实。
