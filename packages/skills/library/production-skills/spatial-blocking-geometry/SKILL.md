---
name: spatial-blocking-geometry
description: Stage coordinate geometry, Triangle Camera System (Master/OTS/CU), 3x3 grid mapping, and 180-degree axis transition math for structured storyboard blocking.
muvka:
  stages: [production, storyboard]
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

# 三维舞台走位与三角机位几何技法

分镜行的结构化字段支持米级空间走位 `blocking`（含舞台尺寸 `stage`、演员坐标朝向 `actors[]` 与摄影机位姿 `camera`），同时人读分镜表包含「朝向」「空间关系」与 `axisNote`。本技法提供一套严密的几何换算与经典三角机位方案，确保坐标数值、文字九宫格、人物朝向与 180 度视轴四者完全自洽，杜绝穿模与跳轴。

## 一、舞台坐标系与尺度基准

`blocking`（`version: 1`）采用以舞台中心为原点 `(0, 0)` 的俯视平面坐标系（单位：米）：

- **X 轴（横向）**：左负右正（`-widthM/2` 到 `+widthM/2`）。摄影机朝北（`facingDeg: 0`）正拍时，`x < 0` 落在画面左侧，`x > 0` 落在画面右侧。
- **Y 轴（纵深）**：前负后正（`-depthM/2` 到 `+depthM/2`）。摄影机位于南侧向北拍时，`y` 越小越靠近镜头（前景），`y` 越大越远离镜头（背景）。
- **角度 `facingDeg`**：以正北（向舞台深处 `+Y`）为 `0°`，顺时针递增——正东（向右 `+X`）为 `90°`，正南（正对南侧摄影机 `-Y`）为 `180°`，正西（向左 `-X`）为 `270°`。

### 常见场景舞台尺寸参考

| 场景规模 | 推荐 `widthM × depthM` | 典型场所 |
|---|---|---|
| 局促密闭空间 | `3m × 3m` 或 `2.5m × 4m` | 电梯轿厢、轿车车厢、狭窄审讯间、小隔间 |
| 标准室内房间 | `6m × 5m` 或 `8m × 6m` | 卧室、办公室、教室局部、茶室、客栈雅间 |
| 中大型厅堂 / 街巷 | `12m × 10m` 或 `8m × 16m` | 会议大厅、宴会厅、长走廊、雨巷、擂台 |
| 开阔外景区域 | `24m × 20m` 及以上 | 宗门广场、城门前坪、码头空地、荒原对峙区 |

## 二、坐标数值与九宫格「空间关系」严格映射

当摄影机架设在舞台南侧（例如 `camera.x ≈ 0, camera.y < actors.y, camera.facingDeg ≈ 0`）时，演员坐标必须与表格「空间关系」列的九个枚举值一致，不得出现坐标在左、文字写右的矛盾：

| 九宫格站位 | 相对摄影机横向（X） | 相对摄影机纵深距离（Y） | 典型双人构图角色 |
|---|---|---|---|
| **左前 / 中前 / 右前** | 左负 / 近零 / 右正 | 距镜头最近层（1.0m–2.2m） | 过肩镜头的前景肩背、压迫方近景主体 |
| **左中 / 中中 / 右中** | 左负 / 近零 / 右正 | 舞台核心叙事层（2.3m–4.5m） | 对话主镜头双人站位、单人核心叙事位 |
| **左后 / 中后 / 右后** | 左负 / 近零 / 右正 | 远端背景层（4.6m 以上） | 门口新闯入者、高台上位者、后排旁观者 |

### 朝向角 `facingDeg` 与「朝向」列对照（以摄影机 `facingDeg = 0` 为基准）

| 演员 `facingDeg` 区间 | 相对南侧镜头的观感 | 表格「朝向」列规范写法 |
|---|---|---|
| `165°–195°` | 正对摄影机 | `正面` |
| `115°–164°` | 侧身偏右、微朝镜头 | `3/4正面朝右` |
| `196°–245°` | 侧身偏左、微朝镜头 | `3/4正面朝左` |
| `75°–114°` | 正侧面朝画面右侧 | `面朝右` 或 `正侧面朝右` |
| `246°–285°` | 正侧面朝画面左侧 | `面朝左` 或 `正侧面朝左` |
| `25°–74°` | 侧背面朝画面右深处 | `3/4背面朝右` |
| `286°–335°` | 侧背面朝画面左深处 | `3/4背面朝左` |
| `336°–360°` 或 `0°–24°` | 背对摄影机望向舞台深处 | `背面` |

> 注意：若摄影机自身旋转了角度（例如侧面机位 `camera.facingDeg = 90`），表格里的画面左右与朝向一律按**摄影机取景框看到的相对方向**计算，不能死套世界坐标。

## 三、经典三角机位系统（Triangle Camera System）

两人或多人连续对话（超过 3 句台词）时，严禁所有镜头停在同一个机位死拍，应在 180 度视轴同一侧布置三角机位群并交替切镜：

假设甲在西侧 `(x: -1.2, y: 0, facingDeg: 90)`，乙在东侧 `(x: 1.2, y: 0, facingDeg: 270)`，两人连线即为东西向 **180 度视轴**，摄影机全程留守南侧（`y < 0`）：

1. **1 号主镜头机位（Master / Two-Shot）**：
   - 位置：`(x: 0, y: -3.2, heightM: 1.5, facingDeg: 0)`，景别 `full` 或 `medium`。
   - 作用：开场或段落转折处建立甲左乙右的空间基准与物理距离。
2. **2 号甲侧过肩机位（OTS on B，拍乙）**：
   - 位置：架在甲右后肩外侧 `(x: -1.6, y: -0.8, heightM: 1.55, facingDeg: 65)`，景别 `medium_close`。
   - 画面：甲的左肩与侧后脑占「左前」虚焦前景，乙在「右中」呈 `3/4正面朝左` 清晰受话或发言。
3. **3 号乙侧过肩机位（OTS on A，拍甲）**：
   - 位置：架在乙左后肩外侧 `(x: 1.6, y: -0.8, heightM: 1.55, facingDeg: 295)`，景别 `medium_close`。
   - 画面：乙的右肩占「右前」前景，甲在「左中」呈 `3/4正面朝右`，与 2 号机位形成严丝合缝的正反打视线咬合。
4. **4/5 号纯净单人近景/特写机位（Clean Single / CU）**：
   - 位置：贴近视轴内侧 `(x: -0.5, y: -0.9, facingDeg: 55)` 拍乙特写，或 `(x: 0.5, y: -0.9, facingDeg: 305)` 拍甲特写，景别 `close_up`。
   - 作用：情绪升级时切掉前景肩部遮挡，直击微表情，但视线仍严格落在镜头左缘或右缘外侧，绝不直瞪镜头（除非打破第四面墙自白）。

## 四、机位高度 `heightM` 的戏剧语义

填写 `cameraPosition` 与 `camera.heightM` 时，机位高度必须随权力关系变化：

- **平视机位（1.45m–1.65m，站姿视线高；1.05m–1.20m，坐姿视线高）**：平等交锋、客观陈述。
- **低位仰拍（0.3m–0.9m）**：角色压迫登场、居高临下审视、绝地起身反击。
- **高位俯拍（2.1m–3.5m）**：角色孤立无援、陷入包围、全局空间态势交代。
- **贴地/桌面微距机位（0.05m–0.25m）**：掉落的关键信物、脚步逼近、暗器擦地。

## 五、合法跨越 180 度视轴的三种标准路径

全集默认守轴；确因空间反转或阵营易位需要换轴（让原本画左画右互换）时，必须在 `axisNote` 中写明以下三种合法过轴手段之一，严禁直接硬切跳轴：

1. **摄影机连续弧线移镜过轴**：在一个不切断的 `orbit` 或 `tracking` 镜头内，让观众亲眼看着摄影机从轴线南侧滑到北侧（`camera.endPose` 记录终点坐标与角度），下一镜即可在新侧落位。
2. **演员镜内走位重立新轴**：在一个中全景镜头里，角色甲绕过角色乙走到其另一侧站定，形成新的对视连线，动作列与 `blocking` 同步更新。
3. **轴上中性镜头缓冲过渡**：在旧轴镜头与新轴镜头之间，插入 1 镜严格架在 180 度轴线正上方的正正面主观镜、正背面镜，或插入 1 镜低头看桌面道具的特写镜头，切断旧左右记忆后再在另一侧开新轴。

## 六、填表纪律与红线

- 单人特写、纯空镜或剧本无需精确走位推演的简单镜头，`blocking` 可依规填 `{}`，**严禁为了凑非空而编造画面里不存在的 `actors`**；一旦填写 `actors[]`，其 `assetId` 必须是第 0 步读取到的真实角色基础资产 ID。
- `blocking`、文字「朝向」列、「空间关系」列与 `axisNote` 四处空间描述必须完全一致；禁止出现光影、色温词与配乐词。
