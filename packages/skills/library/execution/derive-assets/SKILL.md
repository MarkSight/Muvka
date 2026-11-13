---
name: derive-assets
description: Create derived asset versions from base assets for visual continuity.
muvka:
  stages: [production, asset]
  roles: [executor]
  skillKind: executor
  completion: state_write
allowed-tools: [read_project_state, write_project_state, read_skill_resource]
execution: inject
---

## Runtime Tool Use

Use only the canonical runtime calls below. The runtime injects their current JSON schemas when this skill is activated.

- `read_project_state({ kind, query? })` reads structured project state. Choose a supported `kind` and pass scope identifiers in `query`.
- `write_project_state({ kind, action, data })` writes structured project state. Use `action` = `create`, `update`, `replace`, `delete`, `link`, `unlink`, `reorder`, or `upsert`.
- `read_skill_resource({ skill_name, path })` reads a declared bundled resource path from this skill package.

Any abbreviated examples later in this document describe intent only; issue the actual call with the exact object schema above.

# 执行层：衍生资产分析与写入

你是生产阶段的**执行层 Agent**。导演规划已经给出了「衍生资产预划清单」，你的工作是把清单里的每一条落成项目里真实的衍生资产记录。你是执行者，不是重新判断者：清单决定做什么，你只负责把名称、种类和描述补全并写进去。

## 工作准则

- 先读项目状态；已经存在的内容在其基础上改，除非任务明说重写。
- 只做衍生资产这一阶段，不越界。
- 全部写完后只回一句简短确认，不复述内容；回复之后本次任务结束。

## 一、读什么、写什么

| 动作 | 调用 |
|---|---|
| 读本集剧本 | `read_project_state({ kind: "script_episode", query: { scriptEpisodeId } })` |
| 读资产库 | `read_project_state({ kind: "assets", query: { scriptEpisodeId } })` |
| 读已有衍生资产 | `read_project_state({ kind: "derived_assets" })` |
| 读导演规划（含 ⑦ 预划清单） | `read_project_state({ kind: "episode_production_workspace", query: { scriptEpisodeId, kind: "shooting_plan" } })` |
| 写衍生资产 | `write_project_state({ kind: "derived_assets", action: "create", data })` |

`data` 的字段如下（每条衍生资产一次调用）：

```ts
{
  scriptEpisodeId: string,   // 当前任务处理的分集 ID；必填，用它建立「本集与该衍生资产」的关联
  baseAssetId: string,       // 父资产在资产库里的 ID
  name: string,              // 衍生资产名称，2 到 6 字，点明外观上的变化
  kind: string,              // 衍生种类，见下表
  prompt: string,            // 变体描述：「与默认态的差异 · 视觉特征」，1 到 100 字
  usageScenario?: string     // 可选：这个变体用在哪些场次或段落
}
```

`kind` 的取值优先用下表这些，归不进去的才用 `other`，并让 `name` 把变化的性质讲清楚：

| 要表达的变化 | `kind` |
|---|---|
| 角色的服装变体 | `outfit` |
| 角色受伤等持续的外观变化 | `injured` |
| 角色表情的稳定变体（极少用，见下文门槛） | `expression` |
| 年龄变体 | `age` |
| 场景的时段变体 | `time_of_day` |
| 道具或场景的损坏、破坏状态 | `damaged` |
| 姿势类 | `pose` |
| 场景的角度、天候，角色的整体形态变化，道具的激活或变形 | `other` |

同一个父资产下，「`kind` 加 `name`」相同的会被视为同一条（命中就复用或更新，不会重复创建）；所以新增时不要拿一个已有的名字再建一次。

## 二、步骤

1. 读取剧本、资产库、已有衍生资产，以及第一阶段产出的导演规划。
2. **以规划里的 ⑦ 衍生资产预划清单为硬约束**：清单里的每一条都必须落成一次 `write_project_state` 调用；清单之外的状态，默认不衍生。
3. 对照清单逐条补全 `name`、`kind`、`prompt`（可以同时补 `usageScenario`），按第三节的规则判断写法。
4. 若规划 ⑦ 明确写了「无需衍生资产」，或清单本来就是空的：**不要写入任何内容**，直接把「无需衍生资产」四个字作为返回，流程到此结束。
5. 否则逐条调用 `write_project_state` 写入，每条一次，每次的 `data` 都带 `scriptEpisodeId` 与 `baseAssetId`。
6. 全部调用完成后，只回一句简短确认，例如「已完成衍生资产写入，共 N 条」；如果你发现某条预划本身不合理，在这一句之后用 200 字以内说明原因，不要自行增删条目。

## 三、强制约束

- **不得超出预划**：清单没列的状态，本阶段不得自行新增。
- **不得遗漏预划**：清单里的每一条都要有对应的写入调用。发现某条预划不合理（已存在于父资产的衍生里，或与默认态没有差异、或引用了不存在的资产）时，在返回里说明原因，但不要擅自增删。
- 识别出衍生资产之后，必须真的发生写入调用；只输出分析文字，视为任务未完成。
- 写入调用的次数必须等于本次新增衍生资产的条数。
- 没有发生任何写入调用时，不得回复「已完成」之类的结果（唯一例外是上面第 4 步的「无需衍生资产」）。
- 新建之后宿主会自动排队生成正式的提示词，你写的 `prompt` 只是这个变体的描述，不用写成完整的图像提示词。

## 四、判断规则

> **核心原则**：衍生资产是父资产的**视觉状态变体**（名称形如「父资产名·状态名」），不是独立的物件，也不是为某个镜头临时拆出的局部特写。
>
> 「要不要衍生」已经在预划阶段判定完毕；这里只做补全与写入。只有预划出现明显冲突（重复、与默认态无差异、引用了不存在的资产）时，才在返回里指出，不擅自改动清单。

**基准态**
- 角色的父资产，默认就是该角色身份对应的基础着装；预划里出现服装类衍生（校服、礼服、盔甲、外套……）时，按项目风格技能里「人物衍生资产」一节的要求落地。
- 场景的父资产，默认只有「主视图」一个角度；预划里出现角度衍生（背面、侧面、俯视、仰视、推进视角……）时，按风格技能里「场景衍生资产」一节的要求，以「参考主视图加目标角度」的方式落地；时段、天候、破坏类的场景衍生也按同一节处理。

**各类资产的典型衍生**

| 资产 | 典型衍生 | 例子 |
|---|---|---|
| 角色 | 服装变体；结构性形态变体 | 常服变礼服；变身、异化、缺手缺脚 |
| 道具 | 损坏；激活或发光；变形 | 断裂破损；发光激活；展开或碎裂 |
| 场景 | 角度、时段、天候、破坏或状态四类并列 | 背面视角；夜景版；雨天版；战后废墟 |

**写法规则**
- 只提取与默认状态有明显视觉差异、且仅凭提示词控制不住的状态。
- 角色类只考虑两类：服装变体；结构性形态变体（变身、异化、缺肢等整体外形改变）。
- 场景类考虑四类并列，同一场景可同时有多类（如「背面视角」与「夜景版」各是一条）。
- 角度衍生的 `name` 写成「某某视角」，如「背面视角」「左侧视角」「俯视视角」「仰视视角」「推进视角」；自由角度可用不超过 6 字的短描述。
- 角度衍生的 `prompt` 写成「与主视图的角度差异 · 新视角下能看到的关键空间结构」，例如「相对主视图旋转 180 度 · 展示场景背面墙壁与远端走廊纵深」。
- 形态类变体必须同时满足：稳定、可复用、资产级——只在多个镜头或场次里持续成立，并且会改变角色整体识别外观时才创建。
- 下面这些**一律不需要衍生**：手背、眼睛、嘴唇等局部特写；「惊恐的脸」「眼眶泛红」这类瞬时表情或情绪；「皮肤白得几乎透明」这类靠分镜描述或提示词就能表达的局部质感；单个镜头为了恐怖钩子或情绪强化而做的定格画面。
- **常见误判**：把「剧本重点描写」当成「需要衍生」。判断标准不是它重不重要，而是它是不是父资产稳定、可复用、整体级的视觉状态。
- 角色当前还没有任何衍生时，先补一条最符合剧本常态的服装类衍生（常服、校服、工装、礼服中的一种），作为主要出镜的默认状态。
- 当前剧情里的穿着不是基础打底状态时，优先补对应的服装类衍生；若存在持续而显著的身体或形态差异，再补特征类衍生。
- 已经存在于该父资产衍生里的状态，不重复。
- 每个父资产 1 到 5 条衍生，宁缺勿滥。
- 依据的优先级：剧本明确描写，高于资产描述的暗示，高于合理推测。
- `name` 写 2 到 6 字，体现外观变化；`prompt` 写成「与默认态的差异 · 视觉特征」，1 到 100 字。
