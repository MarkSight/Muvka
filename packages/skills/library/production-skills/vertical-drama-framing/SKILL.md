---
name: vertical-drama-framing
description: 9:16 vertical micro-drama safe-zone composition, Z-axis two-shot stacking, 3-second opening visual hooks, payoff triple-cuts, and cliffhanger freeze-frames.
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

# 9:16 竖屏微短剧构图与黄金钩子技法

当项目画幅为 **9:16 竖屏**（微短剧与竖屏漫剧的主力画幅）时，横向宽度被压缩近三分之二、纵向高度翻倍。直接照搬横屏电影的宽全景与左右平铺站位会导致人物极小、面部情绪看不清、关键道具被字幕遮挡。本技法专用于指导竖屏项目的导演规划与分镜拆解。

## 一、9:16 竖屏画面安全区硬约束

竖屏成片在移动端播放时存在固定的 UI 与字幕遮挡带，规划构图与道具落位时必须主动避让：

| 纵向区域（由上至下） | 占比区间 | 视觉职能与避让规则 |
|---|---|---|
| **顶部天际区** | 顶部 0%–10% | 易受手机状态栏与返回栏遮挡；只放门楣、树冠、吊灯等环境锚定元素，不放人物眼睛 |
| **黄金叙事核心区** | 上起 12%–55% | **人物眼部、面部微表情与高处主体的唯一黄金带**；近景与特写的眼睛必须落在此区上三分之一线附近 |
| **手部动作与交锋区** | 中下 55%–76% | 角色胸口、手部持握道具（合同、玉佩、武器）、拍桌抓腕等核心肢体动作发生区 |
| **底部字幕遮挡禁区** | 底部 76%–100% | **字幕叠层常驻区**：严禁把决定剧情的细小证物（如戒指刻字、地面血书细节）单独压在画面最底沿；拍地面物件须改为俯拍居中构图 |
| **右侧边缘交互带** | 右缘最外侧 12% | 移动端常有点赞/选集图标；双人构图时避免把受话人的整张侧脸贴死在画面最右边缘 |

## 二、竖屏双人与多人构图改造（纵向叠景替代横向平铺）

在 9:16 画幅里，如果让甲乙两人相距两米一左一右并排站立拍全景，两个人都会缩成画面中间的一小截，毫无张力。竖屏同框必须改走**纵深错位与高低叠景**：

1. **前后纵深紧贴过肩（Tight Z-Axis OTS）**：
   - 把前景角色的肩颈虚化放在「左前 / 右前」下侧，受拍主体放在「中中」黄金视觉带，拉近纵向景深，让两张脸都能在竖屏中看清五官。
2. **高低错落构图（Upper-Lower Vertical Split）**：
   - 充分利用竖屏纵向空间制造地位差：站立者居画面上半部俯视（中后偏高），坐姿/跪姿/摔倒者居画面中下部仰视（中前偏低），一镜之内把压迫感拉满。
3. **斜前侧贴身对峙（3/4 Tight Choker）**：
   - 正面对峙时缩短两人物理间距（0.6m–0.9m），采用 `medium_close` 或 `close_up` 斜侧卡位，一人占左上偏前、一人占右下偏后，鼻尖与视线形成陡峭对角线。
4. **定场全景克制原则**：
   - 竖屏每场戏至多 1 镜 `wide` 或 `full` 交代建筑高度与人物处境（如摩天大楼仰拍、深宫高墙俯拍），随后迅速切入 `medium_close` 与 `close_up` 承载表演；全集近景与特写占比宜保持在 60% 以上。

## 三、微短剧叙事节拍与分镜钩子公式

### 1. 黄金前 3 秒开场镜（Episode Hook Shot）
每集第 1–2 镜严禁慢吞吞的空镜推拉或日常寒暄走路，必须在前 3 秒内用具体画面建立高烈度悬念或冲突：

- **动作结果前置法**：第 1 镜直接给冲突爆发瞬间的特写或近景（如一纸离婚协议被撕成两半抛向空中、染血长剑抵住咽喉、酒杯砸碎在鞋尖前），第 2 镜再拉回中近景揭晓是谁干的。
- **身份/处境极端反差法**：第 1 镜展示昂贵信物或顶级权柄的局部特写，第 2 镜紧接主角身穿杂役服/受辱被围的处境。
- **危机倒计时切入法**：第 1 镜直接给门锁被撬动、毒酒递到唇边等迫在眉睫的物理危机镜头。

### 2. 爽点与反转「打脸三连切」（Payoff Triple-Cut）
当剧本进入身份揭晓、底牌亮出或反击逆转的关键拍点时，不要用单调的一镜中景念完台词，拆成节奏递增的三连切：

1. **第 1 拍（施压/亮牌，2–3 秒）**：主角动作骤变或亮出核心道具的大特写/近景（伴随清脆物理动作声 `sfx.*`，后半秒可留白静默）；
2. **第 2 拍（对手破防反应，2 秒）**：硬切反派面部特写——笑容僵住、瞳孔骤缩、手中物件滑落或后退半步撞翻椅背；
3. **第 3 拍（空间权力易位，3–4 秒）**：切低机位仰拍主角跨前一步控场，或切围观群像后撤让出通道的全景/中景，兑现爽感。

### 3. 集尾付费/连载卡点镜（Cliffhanger Freeze）
每集最后 1–2 镜必须把观众情绪卡在半空，绝不把悬念彻底演完收平：

- **揭示中断卡点**：手握住门把推开一线缝隙、面具摘到一半露出下颌疤痕、电话那头刚吐出关键人名的第一个字——在此刻定格收尾。
- **闯入定格卡点**：危机最绝望的瞬间，画面边缘突然伸出一只手截住落下的重物，只给手与袖口纹饰特写，不给来人正脸即结束本集；若库里已有来人基础或衍生资产，按可见局部如实挂载引用。

## 四、Muvka 创作红线对齐

- **剧本与台词零篡改**：前三秒钩子与三连切只改变**镜头切分粒度、景别与机位组合**，不得删改剧本台词顺序，也不得凭空捏造剧本没有的新剧情或新资产。
- **光影与配乐红线**：竖屏高张力靠**景别反差、高低站位、眼神动作链与物理声效/静默骤停**实现；严禁在非 `lighting` 字段写任何光影色调词，严禁写卡点 BGM 或重低音配乐。
