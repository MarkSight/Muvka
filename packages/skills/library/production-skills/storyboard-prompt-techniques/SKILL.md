---
name: storyboard-prompt-techniques
description: Advanced visual prompt techniques for storyboard keyframe generation.
muvka:
  stages: [storyboard, asset, video]
  roles: [planner, executor]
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

# 分镜关键帧提示词 · 通用技法

本技法管的是"把一条已定稿的分镜行转写成一张关键帧图片的提示词"。它是通用层，不含任何画风：风格锚定词、画质锁定词、情绪面容词、负向词模板由紧随其后注入的风格小节（`director_storyboard`）提供。两者冲突时，以分镜行的事实为准。

提示词生成是格式转换，不是再创作。分镜行是唯一的内容来源；你只负责换一种表达方式。

## 一、输入与输出

**输入**（由生成任务以数据形式给出，字段含义以分镜行 schema 为准）：

| 输入 | 内容 |
|---|---|
| 当前分镜 `videoDesc` | `visual`、`scene`、`shotSize`、`cameraMovement`、`characterAction`、`emotion`、`lighting`、`cameraPosition`、`axisNote`、`soundEffects`、`continuityState` 等；对白已被剔除 |
| 引用映射 | `@图N=资产名（即别名）`，按顺序编号；可能为空 |
| 同场连续性 | 同一场次其他镜头的事实，只用于保持一致 |
| 空间走位 / 场景光影基准 | 如存在，是确定性输入，原样采用，不再重新解释 |
| 目标画像 | 图片模型的 `providerId`、`modelName`、`modes`、`aspectRatios` |

**输出**：只有一段提示词正文。不要标题、不要解释、不要候选、不要 Markdown 围栏，不输出对白、字幕、水印、音乐描述，也不输出资产汇总、约束检查之类的附加块。

## 二、忠实转写的五条铁律

1. **画面事实一项不丢**：`visual` 里每一个可见主体、物件、空间层次、动作细节都要进正文。
2. **只换表达，不换语义**：中英互译、叙述改关键词都行，但"柱影深沉的殿堂"不能变成"金碧辉煌的大殿"。
3. **不发散**：分镜行没写的元素不加（没写飘花就不要飘花）；情绪基调不改（"冷傲轻蔑"不能改成"落寞忧伤"）。
4. **风格词服务于内容**：风格与画质词是修饰，篇幅让给画面事实；两者抢位置时压缩风格词。
5. **写完逐字段回查**，任何一项对不上就改，不要带着缺口提交。

回查对照：

| 分镜字段 | 正文里要看到什么 | 常见失误 |
|---|---|---|
| `visual` | 画面段的全部可见元素 | 被风格模板词顶掉 |
| `scene` | 环境锚定，场景类型一致 | 写成相近但不同的场所 |
| `shotSize` | 与档位对应的构图词 | 档位与构图词不匹配 |
| `characterAction` | 体态、动作、朝向 | 把进行中的动作改成"即将" |
| `emotion` | 面容与眼神词 | 换成别的情绪 |
| `lighting` / 光影基准 | 独立的光影段 | 光源方向或明暗关系丢失 |
| `cameraPosition` / `axisNote` | 机位高度、画面左右位置与朝向 | 左右站位被调换 |

## 三、字段到提示词的落点

| 字段 | 处理 |
|---|---|
| `visual` | 画面段的主干，完整转写 |
| `scene` | 并入画面段作环境锚定，叠加风格小节的场景质感词 |
| `shotSize` | 转成构图词（见第五节） |
| `cameraMovement` / `cameraIntensity` / `motionRegions` | 属于视频生成，不进关键帧提示词；只有 `visual` 明确写了"由远及近"之类时才按第四节取起始端 |
| `characterAction` | 按第四节取首帧状态，并写入朝向 |
| `emotion` | 从风格小节的情绪映射里选面容 / 眼神词，基调与分镜行一致 |
| `lighting` | 独立成光影段，保留光源方向、色调倾向、明暗关系、质感 |
| `cameraPosition` / `axisNote` | 决定机位高度与画面左右站位，写进画面段 |
| `soundEffects` / 对白 / 字幕 | 不进入提示词 |
| `assetIds` 与引用映射 | 只用于 `@图N` 绑定，见第七节 |

## 四、首帧取态

关键帧是视频的第一帧。看 `visual` 与 `characterAction` 的主动词，判断这一帧处在什么状态，不要机械地把一切改成"预备态"。

| 描述类型 | 取法 | 例 |
|---|---|---|
| 静态瞬间（驻足、凝视、侧头冷笑） | 原样写，不改写动作 | "驻足仰望" → 仍写驻足仰望 |
| 连续动作（走过、劈下、转身离开） | 取动作开始瞬间的凝固态 | "挥剑劈下" → 剑已举过头顶、剑尖朝下 |
| 带景别变化的镜头（"远景缓推到中景"） | 取起始端的景别 | 首帧按远景构图 |
| 过渡效果（黑场淡入、叠化） | 保留描述，注明开场状态 | "画面自黑场浮现，大远景……" |

反例：把"驻足仰望"改成"即将抬头"，把"居高临下冷笑"改成"嘴角即将扬起"。这样动作与情绪都被稀释了。只有确属连续过程时才取起始端。

## 五、景别构图词

`shotSize` 只有七档，按下表转成构图词；一条镜头只用一档。

| `shotSize` | 英文镜头词 | 中文构图词 |
|---|---|---|
| `extreme_wide` | extreme wide shot, establishing shot | 大远景，环境全貌，人物渺小 |
| `wide` | wide shot, subject small in setting | 远景，人与环境比例协调 |
| `full` | full shot, full body | 全景，全身入镜 |
| `medium` | medium shot, knee-up | 中景，膝盖以上 |
| `medium_close` | medium close-up, chest-up | 中近景，胸部以上，背景轻虚化 |
| `close_up` | close-up, face focus | 特写，面部或细节局部，背景深度虚化 |
| `extreme_close_up` | extreme close-up, macro detail | 大特写，极度局部细节 |

过肩、正反打等是机位问题，来自 `cameraPosition`，不是景别。

## 六、输出格式：按目标画像选一种

不要同时输出两种格式，同一批镜头也不要中途换格式。

| 画像判断 | 格式 |
|---|---|
| `modelName` 属于 Seedream / 豆包系列 | 中文三段式（见下） |
| `modelName` 属于 Gemini 图像系列 | 英文 JSON（见下） |
| 其他或无法判断 | 默认中文三段式 |

**中文三段式**：画面段最长、信息最密，光影段次之，风格段最短；顺序固定，风格段篇幅超过画面段就是失败。

```
{引用前缀}

【画面】{场景锚定}，{景别构图词}，{visual 的完整转写，含主体、空间层次、动作、朝向、情绪}。

【光影】{光源方向}，{色调倾向}，{明暗关系}，{质感}。

【风格】{风格锚定词}，{画质锁定词}，禁止画外字幕、水印、UI 文字。

保持 @图N 的面部特征、发型、服饰与参考图一致。（仅在有引用时写）
```

该格式不写负向词；不要再追加一段英文复述（引用标记已完成绑定，复述只会让画面事实出现两份、彼此冲突）。

**英文 JSON**：键名固定，界面会按键名展示，不要改名、增删。

```json
{
  "role": "You are a cinematographer and storyboard artist. Keep strict visual continuity across shots.",
  "character_reference": [
    { "image": 1, "ref": "@图1", "description": "hair / outfit / build, one or two phrases" }
  ],
  "continuity_rules": [
    "Same faces, hairstyles and wardrobe in every shot",
    "Same environment and color treatment",
    "Only framing, angle, action and expression may change",
    "No characters beyond the reference images"
  ],
  "shot": {
    "scene_and_framing": "scene anchor + framing words",
    "subject_and_action": "full visual content, action, facing, emotion, using @图N for assets",
    "lighting": "source direction, tone, light-dark relation, texture",
    "style": "style anchors + quality lock words"
  },
  "negative": "negative template from the style section, always including no subtitles, no watermark, no UI text"
}
```

`subject_and_action` 是信息最密的字段，完整承载画面事实、动作与情绪；`shot` 拆成四项，是为了不让风格词挤占画面。没有引用映射时，`character_reference` 给空数组，`@图N` 一律不写。

## 七、引用标记 `@图N`

- 引用映射按顺序从 `@图1` 起编号，一个关联对象对应一个标记，不多不少。
- **前缀**：正文最前面写 `@图1 为{资产名}{类型词} @图2 为{资产名}{类型词}`，与正文之间用逗号分隔。类型词按资产类型取：`character` → 角色，`scene` → 场景，`prop` → 道具，`clip` → 片段；类型无法确认时省略类型词。衍生资产用它自己的名称，类型沿用父资产。
- **正文绑定**：正文里凡是该出现角色名、场景名、道具名的位置，一律写成对应的 `@图N`，不再出现资产名或别名（别名也算名称）。同一标记可重复出现。
- **只用映射里有的编号**：不新增、不改写、不猜测。映射为空时，输出里不得出现任何 `@图N`，也不要凭剧本里的角色名虚构引用。

对照示例（甲、乙是角色，丙是场景）：

错：`@图1 为甲角色 @图2 为乙角色 @图3 为丙场景, 甲冷笑着俯视跪着的乙……`（正文仍在用名字）

对：`@图1 为甲角色 @图2 为乙角色 @图3 为丙场景, 【画面】@图3 内，中景构图，@图1 立于画面左侧，3/4 侧面朝右，嘴角微扬，俯视跪在画面右侧的 @图2……`

## 八、朝向与站位的连续性

**朝向取值顺序**（前一项存在就不再往下推）：

1. 空间走位确定性输入或 `axisNote` 中的明确标注；
2. `characterAction` 中的朝向词；
3. `visual` 中的方位词（"背对镜头""望向窗外"）；
4. 多人时的 180 度轴线：对话或对峙中，画面左侧的人面朝右、右侧的人面朝左，场内保持；
5. 景别与情绪推断：特写独白默认 3/4 侧面；孤独、沉思偏侧面或背面；对抗偏正面朝向对方。

朝向写成水平方向加可选的俯仰，如"3/4 侧面朝右，微仰头"。常用写法：

| 朝向 | 中文 | 英文 |
|---|---|---|
| 正面 | 正面朝向镜头 | facing camera |
| 3/4 正面 | 3/4 侧面微朝镜头 | three-quarter view facing camera |
| 正侧面 | 正侧面轮廓 | profile view |
| 3/4 背面 | 3/4 侧背面 | three-quarter back view |
| 背面 | 背对镜头 | back view |
| 面朝左 / 右 | 面朝画面左侧 / 右侧 | facing left / right |
| 微低头 / 微仰头 | 微微低头 / 微微仰头 | slightly looking down / up |

**锁定规则**（对照"同场连续性"逐条检查）：

- 同一场景里，角色的画面左右位置与前后景层次不能无故变化。
- 朝向、位置确需变化时，当前镜头的正文要写出转头、转身、走位的动作，且与 `characterAction` 一致。
- 换到全新场景才可以重新分配站位。

**反射面**（镜子、水面、玻璃、光滑金属、镜头镜片）：倒影里的朝向与实体相反，要显式写出（"@图1 面朝右，水中倒影面朝左"）；位置以实体为准；倒影里的服饰与发型与实体一致，只允许因介质产生的轻微模糊，并写明。

## 九、画内文字与画外文字

| 类别 | 例 | 处理 |
|---|---|---|
| 画外文字 | 字幕、水印、标题卡、对白叠字 | 严禁，在风格段与负向词里声明 |
| 画内文字 | 匾额、书信、路牌、书页上的字迹 | 属于场景道具，分镜行有就正常写 |

判断标准：这段文字是否存在于故事世界里面。

## 十、会降低画质的写法

内容可以不完美（光线不均、构图不对称），画面质量必须锐利。

| 不要写 | 会发生什么 | 改成 |
|---|---|---|
| 胶片颗粒 / film grain | 整图噪点、发糊 | subtle cinematic texture / 轻微电影质感 |
| 失焦 / imperfect focus | 整图失焦 | 删除 |
| 边缘不够锐利 / 轻微自然偏差 / 不够稳定 | 整体分辨率下降、发虚 | 删除 |
| 柔焦 / 朦胧感 | 锐度整体下降 | 删除 |
| 滥用 blurry background | 主体一起变糊 | background bokeh, subject in sharp focus |
| 滥用 hazy / foggy | 全图雾化 | 仅空气透视需要时用，并加 subject sharp |

## 十一、完整示例

**输入（抽象化）**：`visual`："黑场淡入，出口处大远景，人流涌动，醒目的指示牌立在画面右侧；甲背着乙包独行其中，手里攥着丙，忽然驻足仰望指示牌"；`scene`："出口"；`shotSize`：`extreme_wide`；`characterAction`："背包前行，忽然驻足，抬头，手攥紧"；朝向 3/4 正面朝右；`emotion`："局促而笃定"；`lighting`："左侧柔和晨光，地面暖黄，人影逆光偏暗"。引用映射：`@图1=甲`，`@图2=乙包`，`@图3=丙`，`@图4=出口`。

**输出（中文三段式）**：

```
@图1 为甲角色 @图2 为乙包道具 @图3 为丙道具 @图4 为出口场景,

【画面】@图4，开场自黑场淡入，大远景构图，人流涌动穿行，画面右侧立着醒目的指示牌；@图1 背着 @图2 独行于人流之中，手里紧攥 @图3，3/4 侧面朝右，驻足抬头仰望右侧指示牌，神情局促中透着笃定。

【光影】左侧柔和晨光均匀铺洒，地面染着暖黄，指示牌受光清晰，周围人影逆光偏暗成轮廓，@图1 一半受光一半逆光。

【风格】{风格锚定词}，{画质锁定词}，禁止画外字幕、水印、UI 文字。

保持 @图1 的面部特征、发型、服饰与参考图一致。
```

**回查**：黑场淡入、出口、大远景、人流、指示牌在右、背包独行、攥着丙、驻足仰望、3/4 朝右、局促笃定、左侧晨光与暖黄、逆光人影，十二项全部落位，无遗漏。

## 十二、提交前自检

- 画面事实是否一项不少？有没有发散出分镜行没有的元素？
- 景别词与 `shotSize` 一致吗？朝向、左右位置与"同场连续性"一致吗？
- 每个引用都写成了 `@图N`，没有资产名漏在正文里？没有引用时是否一个标记都没有？
- 对白、字幕、配乐描述、水印有没有混进来？
- 风格段是否最短？有没有会降低画质的写法？
- 只输出了一种格式的一段正文吗？
