---
name: comic-motion-directing
description: Motion-comic and 2D/3D anime drama directing rules: limited-animation cadence, high-tension hold frames with micro-motion, and camera-shootable translation of manga tropes.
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

# 动态漫与漫剧分格演出技法

2D 动画、国风漫剧与动态漫（Motion Comic）在镜头节奏、表演张力与AI生成稳定性上，与真人实拍有着本质差异：手绘漫剧如果像真人肥皂剧一样让角色全身不停地细碎乱动，极易引发线条闪烁与五官崩坏。本技法提供一套「高张力定格 pose + 精准局部微动 + 漫画符号物理化转写」的漫剧专属导演与分镜规则。

## 一、「主静辅动」张力法则（防崩坏高质感核心）

漫剧镜头的美感来自**极具雕塑感的起止造型（Key Pose）**与**有呼吸感的局部环境动态**，而非杂乱无章的全身乱晃：

| 镜头类型 | 主体动作控制 | 环境与局部微动补偿（保鲜活度） | 推荐运镜 |
|---|---|---|---|
| **冷冽对峙 / 气场镇压** | 角色躯干与站姿稳如磐石，仅做一次缓慢抬眼或薄唇轻启 | 衣袂下摆、束发飘带、耳坠随风规律摆动；前景草叶或灰尘微浮 | 固定机位或极慢推近（`push_in`） |
| **内心震动 / 情感破防** | 身体僵立不动，把全部动作集中在局部：瞳孔微颤、指节攥白、嘴唇轻抖 | 背景虚化车流/树影缓动，衬托人物时间仿佛凝固 | 近景或特写（`close_up`），静止定镜 |
| **帅气登场 / 身份亮相** | 从背影或低头态做一个干脆利落的单次定格动作（掀帽檐、侧头回眸、收扇入掌）后稳稳停住 1 秒 | 披风扬起后缓缓落下，落叶或衣角擦过前景镜头 | 略低机位仰拍，缓推落幅定格 |
| **搞笑吐槽 / 轻松日常** | 动作起止干净分明，反应切换快（1.5–2.5 秒短镜硬切），不做拖泥带水的慢过渡 | 背景器物（如冒热气的茶杯、摇尾巴的灵宠）维持生活感 | 静止中景与反应特写跳切 |

## 二、漫画抽象符号的「可拍摄物理化转写」

漫剧改编剧本里经常残留条漫或网文的抽象漫画修辞（如「满头黑线」「背后燃起熊熊怒火」「石化裂开」「速度线拉满」）。如果原样写进分镜，视频模型会画出怪异贴图甚至画面崩坏。必须按「摄影机拍得到」原则转写为具象物理表演：

| 剧本常见漫画式描写 | 严禁直译的差写法 | 漫剧可拍化转写方案（写进动作链与画面） |
|---|---|---|
| 「她瞬间石化 / 满头黑线」 | 头顶出现黑线贴图、变成石头 | 举到半空的茶杯僵停不动，嘴角抽动一下，缓缓把头转向别处，现场陷入两秒死寂 |
| 「他眼中闪过一丝寒芒 / 杀气腾腾」 | 眼睛发射激光、背后出现骷髅特效 | 下巴微压，眼睑半垂遮住上眼白，右手拇指将剑锷顶出半寸发出金属轻鸣 |
| 「快如闪电，带起一片残影」 | 身体拉出五六个半透明分身 | 前一镜脚下石板蹬裂、身影瞬间掠出画框边缘；下一镜已在对手身后站定、衣摆刚刚落下 |
| 「心动得冒粉红泡泡」 | 空中飘满爱心贴纸 | 耳尖微红，眼神慌乱躲闪不敢直视，手指无意识绞紧衣角，镜头缓推至微抿的唇角 |

## 三、漫剧专属切格与构图手法

1. **局部切格连击（Detail Cut-In Montage）**：
   - 在角色放大招、烹饪、施展医术或机关术时，借鉴漫画分格节奏，用 2–3 个 2 秒以内的特写短镜快速串联关键部位（如「指尖捏针特写 → 手腕翻转落针特写 → 角色抬眸定格近景」），节奏凌厉且模型单镜生成极稳。
2. **极端透视与剪影化空间构图**：
   - 2D 与 3D 漫剧非常适合强化前景与远景的夸张比例差：把刀锋一角、折扇扇骨或酒碗边缘贴近镜头做超大前景（占画幅四分之一），把对面的角色框在构图留白处。
3. **手绘顿挫与 3D 流体的区分**：
   - 当项目采用 **2D 手绘赛璐璐 / 国风平涂** 风格包时，动作链宜写成「蓄力停顿 → 快速到位 → 定格保持」的顿挫节拍，避免要求长距离复杂转身；
   - 当项目采用 **3D 渲染 / 真人风格** 包时，动作链需补齐重心转移与自然的肢体缓冲，避免人物像木偶一样瞬间急停。

## 四、口型与对白镜头匹配技巧

漫剧对白密集时，为提升成片观感并减少长镜头口型疲劳：

- **长句拆反应**：单人连续长台词不要一镜死盯正脸 8 秒；前一句用说话人近景开场，中间穿插 1 镜对手的侧脸倾听反应或手部小动作（通过对白绑定或旁白延续语义），最后一句再切回说话人特写收重音。
- **背影/侧影起句**：沉重回忆或冷酷宣判时，可让角色以 `3/4背面` 或 `正侧面` 开口说前半句，说到关键转折词时再转头给 `3/4正面` 眼神冲击。

## 五、Muvka 创作红线对齐

- **严禁画外漫画贴字与拟声字**：严禁在画面描述或提示词里要求画出「砰！」「轰隆！」等漫画拟声字或气泡框（画外文字红线）；冲击力一律通过动作链与 `soundEffects` 里的物理音效承载。
- **光影与配乐红线**：不越界在非 `lighting` 字段写任何光影、色温、滤镜词；不规划任何配乐或旋律；与项目激活的美术风格包冲突时，以美术风格包为准。
