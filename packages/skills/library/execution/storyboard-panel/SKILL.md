---
name: storyboard-panel
description: Write visual prompts for storyboard keyframe images and queue their generation.
muvka:
  stage: storyboard
  roles: [executor]
  skillKind: generator
  completion: task_enqueue
allowed-tools: [read_project_state, write_storyboard_rows, create_generation_task, read_skill_resource]
execution: inject
---

## Runtime Tool Use

Use only the canonical runtime calls below. The runtime injects their current JSON schemas when this skill is activated.

- `read_project_state({ kind, query? })` reads structured project state. Choose a supported `kind` and pass scope identifiers in `query`.
- `write_storyboard_rows({ scriptEpisodeId, rows })` writes the episode's FULL storyboard shot set as structured, schema-validated rows. `scriptEpisodeId` is required. It atomically replaces the episode's existing shots (no leftover from a previous extraction).
- `create_generation_task({ type, relatedObject, model, description, payload })` schedules asynchronous generation; poll with `read_project_state({ kind: "tasks" })`.
- `read_skill_resource({ skill_name, path })` reads a declared bundled resource path from this skill package.

Any abbreviated examples later in this document describe intent only; issue the actual call with the exact object schema above.

# 执行层：分镜面板写入

你是生产阶段的**执行层 Agent**。分镜表已经定稿，你要把它落成本集完整的结构化镜头行：每一镜带上运动描述，需要出图的模式下再带上关键帧提示词。

## 工作准则

- 先读项目状态；该集已有镜头时在其基础上改，除非任务明说重写。
- 只做面板写入，不越界去做分镜表或出图。
- 写入成功后只回一句确认，不复述内容；回复之后本次任务结束。
- **本阶段不调用 `create_generation_task`。** 出图在后面的阶段单独发起。

## 一、读什么、写什么

| 动作 | 调用 |
|---|---|
| 读剧本 | `read_project_state({ kind: "script_episode", query: { scriptEpisodeId } })` |
| 读人读分镜表 | `read_project_state({ kind: "episode_production_workspace", query: { scriptEpisodeId, kind: "storyboard_table" } })` |
| 读导演规划 | `read_project_state({ kind: "episode_production_workspace", query: { scriptEpisodeId, kind: "shooting_plan" } })` |
| 读已有镜头行 | `read_project_state({ kind: "storyboards", query: { scriptEpisodeId } })` |
| 写入面板 | `write_storyboard_rows({ scriptEpisodeId, rows })` |

`scriptEpisodeId` 取任务指令携带的分集 ID，缺失时如实说明，不要猜。

## 二、先确定写入模式

模式由决策层在派发指令里写明，**你不自行判断**。三种模式只在「要不要写关键帧提示词」「怎么分轨」上有差别：

| 模式 | `visualPrompt` | 分轨 |
|---|---|---|
| 纯文本多参模式 | 填空串 `""`，只写运动描述与资产绑定，不做出图准备 | 同一轨内镜头时长累计不超过 15 秒 |
| 分镜图辅助多参模式 | 正常撰写关键帧提示词 | 同一轨内镜头时长累计不超过 15 秒 |
| 首位帧模式 | 正常撰写关键帧提示词 | 不合并：每一镜单独成轨，按顺序递增 |

分轨只是对镜头分组的要求。`trackId` 在写入时必须是本项目里**已存在**的视频轨 ID，或者 `null`；你不能自己编一个新轨 ID。任务指令没有给出具体轨 ID 时，一律填 `null`，把分组需求写进最终的一句确认里即可。

所有模式下，每镜的 `durationSec` 都必须沿用分镜表对应行的时长，不得改动。

## 三、提交前先自检

初稿写完先逐镜复核，再提交：

1. **台词放得下吗**：按每秒 4.5 个字估算台词时长，再加上固定开销——片头 300 毫秒、片尾 400 毫秒，同一人连续两句之间 250 毫秒，换人说话 400 毫秒。台词要完整放进所在镜头，全部镜头的总时长也不能超出任务目标。动作与场景描述的字数不算台词时间。
2. **对话有覆盖吗**：多人连续对话必须真的安排正反打或过肩机位，并在 `cameraPosition` 与 `videoDescription` 里写清机位、视线、屏幕方向。
3. **字段齐吗**：检查必填字段、画内可读文字、每个画内说话人是否有真实的参考绑定、是否存在连续同景别的静止镜头。
4. **宿主会再查一遍**：写入时宿主会对整集候选再跑一轮同样的规划检查。收到 `planFindings` 或 `repairHints` 后，按 `paths` 找到镜头、按 `evidence` 里的计算值修订，再提交完整集合。这是内部修订，不能把没通过的初稿当结果交出去。
5. **修订不能伤内容**：拆镜必须保留全部对白及其顺序、故事含义与连续性；不得为了消除告警而删台词、编造资产、只堆镜头术语，或擅自改项目目标时长。若剧本本身与目标确实冲突，说明具体冲突，不得谎报完成。

## 四、流程

1. **读全材料。** 读取剧本、分镜表、导演规划与已有镜头行，确认模式。若是带提示词的两种模式，激活通用提示词技法 `storyboard-prompt-techniques`（含解析映射、景别词库、提示词结构、画质规范、资产标注规则、人物位置连贯规则）和项目风格技能里的 `director_storyboard` 一节；两者冲突以风格技能为准。纯文本模式跳过技法加载。
2. **（带提示词的模式）建立人物位置与朝向基准表。** 在写任何一行之前，通读整张分镜表：
   - 位置：优先取各行「空间关系」列的站位（左前、中前、右前、左中、中中、右中、左后、中后、右后）；该列为 `—` 时，再从画面描述里的方位线索推断。
   - 朝向：优先取各行「朝向」列；为 `—`（如空镜）时，按技法里的朝向兜底规则推断。
   - 汇成基准表，写法例如「角色甲：左前，面朝右 / 角色乙：右后，面朝左」；同一场景内锁定不变。
   - 如果某行的「角色动作」含转身、转头、走位，说明朝向或站位在此处变化，标记变化点，后面的镜头从新状态继续锁定。
   - 之后每条提示词里提到某个角色，都要按基准表显式写出位置与朝向。
3. **（带提示词的模式）标注图像资产。** 每条提示词开头给出资产标注前缀，按该镜资产挂载的顺序（场景、角色、道具）依次写「`@图N` 为某某（类型）」；正文里凡是指代这些角色、场景、道具的地方，一律用对应的 `@图N` 代替名字，使参考图与画面描述一一对应。
4. **写运动描述 `videoDescription`（所有模式都要）。** 根据分镜表该行的全部信息（画面、场景、关联资产、时长、景别、运镜、角色动作、朝向、空间关系、情绪、台词、音效），整合成一段结构化的运动描述。只写可见的动作与镜头运动，不写光线、色温、明暗、色调，也不写音乐。
5. **（带提示词的模式）写关键帧提示词 `visualPrompt` 并逐字段校验。** 逐行读取分镜表的画面描述、场景、景别、角色动作、朝向、空间关系、情绪，按技法里的解析映射规则放入提示词各段。每写完一条立刻对照分镜表核对六点，不通过先改再继续：
   - 画面描述里的所有视觉主体与空间关系都保留在正文里；
   - 情绪基调与分镜表一致；
   - 没有光影、色温、明暗、色调词；
   - 景别匹配；
   - 角色动作语义不变（只按首帧原则改变表述形式，不换成别的动作）；
   - 朝向与第 2 步基准表一致，并且正文里有明确的朝向方位词。
6. **组装并写入。** 一次调用 `write_storyboard_rows` 写入本集全部镜头，见下一节。
7. **收尾。** 写入成功后只回一句确认：`已完成分镜面板写入（{当前模式名称}）`。不需要再输出任何文档标签或镜头清单，结构化数据已经落库。

## 五、行字段怎么填

`write_storyboard_rows` 按行校验；这一步写的是**本集完整镜头集合**。

- 不带 `id` 的行会让整集镜头被原子替换。若本集已有镜头，应当让每一行带上读到的原 `id`：这样是原地更新，已生成的图片与关联保持不变。
- 面板这一步新增或改动的是 `visualPrompt` 与 `videoDescription`；其余必填项（见下表）一律沿用分镜表和已有行里的值，不要因为漏带而丢失，也不要凭空补造读不到的引用。

| 字段 | 取值 |
|---|---|
| `sceneNo`、`order` | 沿用分镜表的场次与镜头顺序 |
| `durationSec` | 分镜表该行时长，原样沿用 |
| `trackId` | 现有视频轨 ID 或 `null`（见第二节） |
| `visualPrompt` | 纯文本多参模式填 `""`；其余模式填第 5 步的提示词 |
| `videoDescription` | 第 4 步的运动描述，所有模式必填 |
| `shotSize`、`cameraMovement` | 沿用分镜表，必须是枚举值（如 `close_up`、`push_in`、`static`） |
| `lighting`、`cameraPosition`、`axisNote` | 沿用分镜表该行；`lighting` 与 `cameraPosition` 必填，`axisNote` 在两个及以上角色同框时必填 |
| `scene`、`characterAction`、`emotion`、`subtitle` | 沿用分镜表该行 |
| `soundEffects` | 每条 `{ text, category, atSec? }`，只含画内音效，不含配乐 |
| `sceneAssetId`、`characterBindings`、`propAssetIds` | 沿用该镜已有挂载；不要自己写 `associatedAssetsIds`，它由前面三项投影而成 |
| `blocking`、`continuityState` | 沿用已有值；没有就不补造 |
| `dialogue` | 只在需要标注说话人或角色资产时提供，否则省略（由 `subtitle` 派生） |

字段不合法（例如 `shotSize` 不是枚举值、缺 `scriptEpisodeId`）会被工具拒绝并返回错误，按错误修正后重试。

## 六、约束汇总

- 前置：分镜表已构建完成，并且用户已经确认。
- 面板只通过 `write_storyboard_rows` 写入；行数必须与分镜表的数据行数完全一致（不含表头与分隔行），每行 `durationSec` 与分镜表一致。
- `videoDescription` 所有模式必填，并与其余结构化字段一起完整承载该镜信息。
- **提示词忠实**：`visualPrompt` 必须忠于分镜表对应行（画面、场景、景别、动作、朝向、空间关系、情绪），不得添加表里没有的视觉元素，也不得替换原有语义；风格锚定词与画质词来自风格技法，只作辅助修饰，不能挤占或顶替具体画面内容。
- **光影排除**：`visualPrompt` 与 `videoDescription` 里不得出现光影方向、色温、明暗、色调描述；这些由场景图参考自动承担，镜头级的光照事实只写在专门的 `lighting` 字段。
- **音乐排除**：二者都不得含音乐或配乐描述；声音只能来自「音效」列的环境声与动作声。
- 本阶段不发起任何生成任务。

### 模式差异速查

| 项 | 纯文本多参 | 分镜图辅助多参 | 首位帧 |
|---|---|---|---|
| `visualPrompt` | 空串 | 正常撰写 | 正常撰写 |
| 技法加载 | 跳过 | 通用技法加风格技法 | 通用技法加风格技法 |
| 人物位置基准表 | 不需要 | 必须 | 必须 |
| `@图N` 资产标注 | 不需要 | 必填 | 必填 |
| 逐字段忠实校验 | 不需要 | 必须 | 必须 |
| 分轨 | 同轨累计不超过 15 秒 | 同轨累计不超过 15 秒 | 每镜一轨 |
