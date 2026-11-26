---
name: scene-environment-mastering
description: Master location asset design: empty-stage rule, reverse-angle sightline planning, foreground occlusion anchors, and geometry-locked time/weather/damage scene derivatives.
muvka:
  stages: [production, asset, storyboard]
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

# 场景多视角母版与空间锚点技法

在 AI 短剧生产中，如果场景资产图（Scene Asset）画成了「塞满路人的旅游风景照」或「一面死墙毫无纵深」，下游分镜一旦拍双人对话正反打或角色推门走位，就会出现人物没地方站、正打在古代书房反打突然变成现代客厅的严重穿帮。本技法用于指导**基础场景母版设计**与**角度/时段/天候/战损四类场景衍生资产构建**。

## 一、基础场景母版的「空舞台三定律」

1. **绝对空镜铁律（Zero-Character Stage）**：
   - 场景基础资产与衍生资产图内**严禁出现任何人物、路人剪影或动物主体**。场景资产是供演员后续入场表演的干净舞台；里面一旦画死了假人，下游每个引用该场景的镜头都会多出一个幽灵背景人。
2. **前中后三层表演纵深预埋**：
   - 严禁画成贴面平墙；构图必须留出**可供两名以上角色站立和走位的平坦中景地面区**，同时在左右边缘预埋 1–2 件可充当过肩/窥视遮挡物的前景元素（如立柱、博古架、半开的门框、绿植或办公隔断），在远端交代空间出口（走廊尽头、落地窗、院门）。
3. **建立清晰的空间主轴地标（Spatial Landmarks）**：
   - 在房间或街区主视图里放准 **2–3 个方向辨识度极高的固定建筑地标**（例如：北墙正中挂巨幅山水画、东侧是一排雕花长窗、西侧是双扇朱漆木门）。有了这组地标，下游无论怎么切近景和侧面机位，观众都能一眼认出还是在同一个房间。

## 二、四类场景衍生资产的几何锁定规则

Muvka 导演规划预划场景衍生时包含**角度、时段、天候、破坏状态**四类。设计衍生场景提示词时，必须以父场景主图为几何基准，严防建筑结构变异：

| 衍生类别 | 必须锁死不变的父场景基因 | 需要精确改写的变量 |
|---|---|---|
| **1. 角度衍生**（背面视角 / 侧面视角 / 俯视视角） | 建筑材质、装修年代、墙地面色调、家具款式、当前时段与光源逻辑 | 推演摄影机旋转 90° 或 180° 后看到的相对墙面结构——例如主视图北墙是主座、背后南侧是入口大门，则「背面视角」必须画出敞开或闭合的南侧入口大门与同款地砖立柱 |
| **2. 时段衍生**（黄昏版 / 夜景版 / 黎明版） | **机位透视、建筑几何结构、家具摆放位置 100% 原位不动** | 替换自然天光与室内灯具开关状态（如白天窗外晴空关闭室内灯 → 夜景版窗外深蓝夜色、室内案头壁灯与吊灯点亮受光） |
| **3. 天候衍生**（暴雨版 / 积雪版 / 浓雾版） | 机位透视与主体建筑轮廓保持一致 | 叠加物理天气痕迹：地面湿滑反光积水、屋檐雨帘、青瓦与台阶覆雪、远景空气雾化透视 |
| **4. 破坏/状态衍生**（战损废墟版 / 查封凌乱版 / 喜堂布置版） | 承重柱、门窗框架与空间开间比例不变 | 在原家具与地面上做物理状态演进（案几掀翻断裂、屏风倾倒、地面散落碎瓷与剑痕，或梁柱悬挂红绸喜灯） |

## 三、场景资产与分镜 `lighting` 字段的职责边界

- **光影留在场景图里解决**：在撰写**场景资产或衍生场景资产本身的图片提示词**时，应当充分按照项目美术风格包的 `art_scene` 规范写清主光源方向、冷暖色温与空间明暗层次，把环境氛围直接烘焙进场景底图里。
- **下游分镜严禁二次加戏打架**：一旦场景（及夜景版/雨天版衍生）生成完毕，进入导演规划与分镜阶段后，分镜行只在独立的 `lighting` 字段用一句话客观复述该场景的光照事实（如「夜间室内，案头暖色台灯侧光」），其余字段严禁再写色温光影词，彻底避免文字指令与场景参考图固有光场互相冲突。
