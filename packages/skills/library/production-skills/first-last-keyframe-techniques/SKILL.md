---
name: first-last-keyframe-techniques
description: Paired start/end keyframe extraction, interpolation motion-budget limits, occlusion wipes, and dual-anchor identity locking for first-last-frame video generation.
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

# 首尾帧插值双端取态与形变预算技法

在「首位帧模式」（First-Last Frame / FL2V）或需要跨镜首尾无缝咬合的制作路线中，模型需要同时依据**起幅首帧（First Frame）**、**落幅尾帧（Last Frame）**与**中间运动描述（`videoDescription`）**插值生成视频。通用关键帧技法只定义了「首帧取态」；本技法专门补齐**尾帧取态、双端形变安全预算与跨镜接力规则**，防止首尾差异过大引发人物融化、肢体反转或背景瞬移。

## 一、首尾帧配对的「同源可插值」三原则

首帧与尾帧不是两张毫无关系的独立插画，而是**同一台摄影机在同一个连续时空里的起点与终点采样**：

1. **环境锚点保留率 ≥ 50%**：首帧与尾帧必须共享至少一处可识别的同场景空间锚点（如同一扇雕花窗、同一张会议长桌的一角、同一排走廊立柱）。如果首帧在室内、尾帧直接跳到室外街道，插值模型会把墙壁融化成马路——此类跨空间切换必须拆成两镜硬切，绝不能塞进同一组首尾帧。
2. **身份与服饰绝对恒定**：首尾两帧引用同一批 `@图N` 资产映射（除非剧情在本镜内发生摘面具、披外套等显式动作，且在 `continuityState.allowedChanges` 中有据可依）。角色发型分缝、服装主结构、持握道具的左右手不得在首尾两帧无故镜像翻转。
3. **中间路径唯一且无歧义**：给出首帧与尾帧后，`videoDescription` 必须把「从 A 态怎么动到 B 态」的物理路径说清（例如是顺时针转身还是逆时针转身，是人走近镜头还是镜头推近人），不留给模型乱猜。

## 二、单镜首尾帧形变安全预算表（4–6 秒基准）

设计单镜的起幅与落幅跨度时，严格控制在以下物理预算之内；超出预算的动作必须拆成两个连续镜头：

| 变化维度 | 安全可控区间（推荐） | 高危崩坏区间（必须拆镜） |
|---|---|---|
| **景别跨度（`shotSize`）** | 相邻 **1–2 档**（如 `wide` → `medium`，或 `medium_close` → `close_up`） | 跨 4 档以上（如 `extreme_wide` 一步跳到眼珠 `extreme_close_up`） |
| **人物水平旋转角** | **≤ 90°**（如 `背面` → `正侧面朝右`，或 `3/4正面朝左` → `正面`） | 单镜原地转体 180°–360°（易出现双脸或躯干拧麻花） |
| **机位环绕角度（`orbit`）** | **30°–60°** 扇面平滑横移或半环绕 | 单镜 180° 以上大幅绕圈（背景全换导致空间坍塌） |
| **姿态层级跨越** | 相邻姿态转换（坐姿 → 起身站立；垂手 → 抬手平举；站立 → 单膝跪地） | 平躺 → 鲤鱼打挺腾空翻滚 → 持剑落地（动作链过长必糊） |
| **同框人数增减** | 最多 **1 人入画或出画**（首帧在画边，尾帧走到中景；或反之） | 首帧空无一人，尾帧突然站满五六个角色 |

## 三、起幅（首帧）与落幅（尾帧）取态对照法

把一条分镜的动作链拆解为首尾两端静态画面时，按动作类型精确取态：

| 镜头叙事动作 | 首帧（起幅）取态 | 尾帧（落幅）取态 | 中间 `videoDescription` 衔接词 |
|---|---|---|---|
| **推门入室** | 门紧闭或微开一线，角色手搭门框立于门外 | 门完全敞开，角色踏入室内一步站定抬眼 | 角色推门迈步入内，镜头轻微后拉让出室内空间 |
| **情绪缓推破防** | 中近景，角色眼神平静直视前方，双唇紧抿 | 特写，角色眼眶微红、视线微垂，指尖攥紧衣襟 | 机位缓慢向前推近至面部特写，角色神情由克制转为动容 |
| **亮出底牌道具** | 中景，角色手探入怀中或按住合拢的木盒 | 近景，木盒开启或手掌摊开，关键道具清晰居于前景 | 角色掀开盒盖并将物件向前推至桌心，镜头下移聚焦物件 |
| **转身决绝离去** | 近景，`3/4正面` 看着对方说完最后一句话 | 中全景，角色已转为 `背面` 向走廊深处迈出两步 | 角色收回目光，向右转身背对镜头，迈步向走廊尽头走去 |
| **遮挡擦除揭示** | 前景大面积深色屏风或路过车辆遮挡主体 | 遮挡物移出画边，后方隐藏角色完整显露于中景 | 镜头横向平移越过前景屏风，揭示屏风后静立的角色 |

## 四、跨镜接力法（上镜尾帧 ≈ 下镜首帧的连续长戏）

在首位帧模式下制作连续同场景动作戏或一气呵成的对峙戏时，分轨必须遵守单镜单轨规则，同时相邻镜头在构图上建立接力锚点：

- **同机位顺接**：若第 N 镜与第 N+1 镜机位接续，第 N+1 镜的首帧姿态、朝向与站位必须严格承接第 N 镜动作链的终态（即 `(承接上镜:…)` 所描述的落点），绝不让角色在切镜瞬间闪现回原位。
- **切机位动作接力**：若第 N 镜是全景拔剑到一半，第 N+1 镜切特写剑锋出鞘，两镜各自的首尾帧只覆盖自己负责的那半截动作区间，首尾相接拼成完整节拍。

## 五、Muvka 创作红线对齐

- **忠实于已定稿分镜表**：在分镜面板与提示词阶段运用本技法时，不得篡改分镜表既定的 `durationSec`、行数、台词原文与真实资产绑定。
- **光影与声音边界**：首尾帧关键帧提示词的光影段只按分镜行的 `lighting` 事实与风格小节转写，首尾两帧在同一镜内保持客观光源方向一致；`videoDescription` 严禁混入光影、色温词与配乐词。
