---
name: production-skills
description: Directing, camera staging, blocking geometry, vertical framing, fight choreography, asset consistency, track assembly, and continuity audit skill collection
allowed-tools: [invoke_skill]
execution: inject
disable-model-invocation: true
---

## Runtime Tool Use

Use only the canonical runtime calls below. The runtime injects their current JSON schemas when this skill is activated.
- `invoke_skill({ skill_name, task, arguments? })` activates an existing specialized skill.

Any abbreviated examples later in this document describe intent only; issue the actual call with the exact object schema above.

# Production Skills（导演调度、资产一致性与分镜技法库）

生产、资产、分镜、视频轨与质检阶段共用的约束型技法集合，覆盖电影级场面调度、大师镜头流派、三维舞台几何走位、9:16 竖屏短剧构图、漫剧分格演出、动作戏三拍拆镜、首尾帧双端取态、角色三视图防崩脸、场景母版空间锚定、视频轨分轨编排与场记连续性核查。各成员按任务类型注入上下文，不直接代替执行层提交状态。

## 成员（13）

| 技能 | 适用阶段与职责 |
|------|------|
| storyboard-table-techniques | 拆镜与填表基础规范：镜头切分、景别 / 运镜枚举、台词时长估算、资产引用与视觉连续性七条 |
| storyboard-prompt-techniques | 分镜关键帧图片提示词转写：忠实转写铁律、首帧取态、`@图N` 资产绑定、朝向与位置锁定 |
| cinematic-staging-montage | 电影级场面调度与蒙太奇：Walter Murch 切镜六优先级、视线追踪（Eye-Trace）、纵深三层调度、动作顺接与 J/L-Cut 物理声桥 |
| director-camera-archetypes | 六大导演镜头流派模板：悬疑压迫、框中框克制、空镜物哀、武侠借力、阶层几何、虚实匹配切，以及单集运镜预算控制 |
| spatial-blocking-geometry | 三维舞台走位与三角机位几何：`blocking` 米级坐标换算、九宫格与 `facingDeg` 对照、Master/OTS/CU 三角机位与合法过轴路径 |
| vertical-drama-framing | 9:16 竖屏微短剧构图与钩子：移动端字幕安全区避让、纵向纵深双人叠景、黄金前 3 秒钩子镜、爽点三连切与集尾卡点定格 |
| comic-motion-directing | 动态漫与漫剧分格演出：「主静辅动」防崩坏张力法则、漫画抽象符号可拍化转写、局部切格连击与拍二顿挫节奏 |
| action-choreography-techniques | 动作武打与玄幻斗法拆镜：「蓄力前摇 → 交锋瞬态 → 受击余波」三拍拆镜铁律、招式飞行矢量守恒与物理打击感外化 |
| first-last-keyframe-techniques | 首尾帧插值双端取态与形变预算：起幅/落幅配对取态、单镜旋转与景别安全跨度预算、遮挡擦除与跨镜接力 |
| character-sheet-consistency | 角色三视图与跨集防崩脸：正交素体设定板规范、全剧卡司防撞脸反差矩阵、6:3:1 配色锚点与衍生资产「锁骨换皮」写法 |
| scene-environment-mastering | 场景多视角母版与空间锚点：绝对空舞台铁律、正反打纵深地标预埋，以及角度/时段/天候/战损四类衍生场景几何锁定 |
| video-track-assembly-pacing | 视频轨分轨编组与成片节奏：15 秒多参模式「五拆四合」边界、对口型镜头隔离保护与整集快慢呼吸曲线 |
| continuity-audit-checklist | 跨场跨集穿帮与连续性深度核查：左右手道具追踪、湿身/伤势异常重置、正反打视线斜率翻转与时空环境四方对账 |

## 按阶段选用指南

- **角色与场景资产设定/衍生阶段**：结合 `character-sheet-consistency` 与 `scene-environment-mastering`。
- **导演规划阶段（`director-plan`）**：结合 `cinematic-staging-montage` + `director-camera-archetypes`；竖屏项目叠加 `vertical-drama-framing`；漫剧叠加 `comic-motion-directing`；声音设计可配合 `audio-skills` 下的 `diegetic-sound-foley-design`。
- **分镜表拆解阶段（`storyboard-table`）**：必带 `storyboard-table-techniques`；按场次叠加 `spatial-blocking-geometry`、`action-choreography-techniques`、`vertical-drama-framing`，提交前对照 `continuity-audit-checklist` 自检。
- **分镜面板与视频轨阶段（`storyboard-panel` / 视频轨）**：必带 `storyboard-prompt-techniques`；多参分轨参考 `video-track-assembly-pacing`；首位帧路线叠加 `first-last-keyframe-techniques`；含对口型台词参考 `voice-acting-tts-directing`。
- **生产质检审核阶段（`agent-production-supervision`）**：叠加 `continuity-audit-checklist` 做逐镜穿帮深查。
