# production_v1: keep

---
name: qwen-image-prompting
description: Qwen-Image 2.1（本地 ComfyUI Studio 文生图与单/双参考合成工作流）的提示词写法：精确空间几何排布、参考图主次特征保留与光影材质一致性。技能只写创作语义，请求由 productionPromptCompiler 依据实际 profile 生成。
muvka:
  completion: task_enqueue
  skillKind: generator
  roles: [executor]
  stage: asset
disable-model-invocation: true
allowed-tools: [read_project_state, read_skill_resource, create_generation_task]
metadata:
  profile-source: packages/providers/src/productionProfiles.ts
  compiler: packages/providers/src/productionPromptCompiler.ts
---

## Runtime Tool Use

可用调用只有下面两个读取动作，产物是交给 `productionPromptCompiler` 的语义文本：

- `read_project_state({ kind: "assets" })` 取角色、场景、道具与项目锁定的视觉设定。
- `read_skill_resource({ path: "references/<resource>.md", skill_name: "qwen-image-prompting" })` 取本技能声明过的资源。
- 异步任务进度：`read_project_state({ kind: "tasks", query: { ids: ["<task id>"] } })`。
- `create_generation_task` 不由本技能调用；工作流选择、图像尺寸与参考槽位由 profile、compiler 与 adapter 决定。

# Qwen-Image 2.1 本地工作流提示词写法

本地 ComfyUI Studio 部署的 Qwen-Image 2.1 涵盖**文生图（T2I）**、**单图参考重绘/延展（Ref1）**与**双图融合构图（Compose / Ref2）**工作流。其核心优势是**极强的空间方位遵从度、参考主体结构保持力与清晰的指令式语义理解**。

## 推荐结构

### 路线 A：文生图工作流（`text`）
按「**构图景别 → 核心主体外观与姿态 → 前中后景空间排布 → 光照方向与色彩材质 → 画风锁定**」五步成文，每句话只交代一层空间事实，不使用含糊修辞。

### 路线 B：单/双参考合成工作流（`first` / `reference`）
Qwen-Image 的参考编辑节点对**「保留什么 + 改变什么 + 摆在哪里」**的指令式句法响应最准：

```text
参考锁定：保持 图1 角色的脸部特征、发型与服装细节完全一致（若有 图2：将 图2 的场景/第二主体融入画面）。
构图与姿态：采用{景别}与{机位高度}，将 图1 中的角色置于画面{左/中/右、前/中/后具体方位}，身体朝向{方向}，呈现出{具体静态姿态与神情}。
环境与光照：背景为{具体场所与空间细节}，{光源方向与冷暖对比}照在主体受光面上，投下方向一致的阴影，使主体自然融入环境光场。
画风与画质：{项目锁定画风词}，线条/材质边缘锐利清晰，无畸变手指，无水印字幕与边框。
```

## 提升合成一致性的四条关键细则

1. **显式对齐受光方向**：双图合成最怕「贴纸感」（人物平光、背景逆光）。必须在提示词里明确写清环境主光源照在人物哪一侧（如「窗外冷白月光从画面右侧斜照在 图1 人物的右脸颊与肩头」），驱动模型重算受光融合。
2. **写清脚底与接触面关系**：人物与场景或道具接触时，写出物理支撑点（如「双手扶在红木栏杆上」「双脚稳立于潮湿青石板地面，地面映出淡淡倒影」），消除悬浮感。
3. **比例尺锚定**：同框出现角色与道具或建筑时，点明相对比例（如「手掌大小的黄铜怀表」「高耸过人物头顶两倍的朱漆大门」），避免道具尺寸失真。
4. **单帧凝固瞬间**：图片工作流只画一帧静止画面，不要写「先抬手再转身走出去」的时间序列动词，一律写成确定性的瞬间姿态（如「正处于回身抬眸的瞬间，右手轻按腰间刀柄」）。

## 严禁事项

- 严禁虚构超出当前工作流实际挂载数量的参考图编号。
- 严禁堆砌英文权重括号语法（如 `(masterpiece:1.4), (((best quality)))`）——Qwen-Image 原生理解现代自然语言，旧式权重括号反而会污染语义导致画面过曝或油腻。
- 严禁写入分辨率像素值、采样步数、CFG 或画外字幕要求。

## 完整示例

草稿：「把图1的现代西装男主放进图2的地下车库，站在黑色轿车旁看手表。」（9:16，双参考模式）

```text
保持 图1 中青年男性的面部骨相、寸头发型与深灰修身西装造型完全一致，将其自然置入 图2 的现代混凝土地下车库环境中。采用中全景略低机位构图，图1 中的男子站立在画面右侧的黑色轿车驾驶门旁，身体呈 3/4 正面朝左，左臂抬起至胸前，低头凝视左腕上的金属腕表，神情冷峻焦急；左侧延伸出地下车库的承重立柱与空旷车道纵深。车库顶部的冷白灯带自上方偏左投下清晰顶侧光，在男子西装肩线与黑色车漆表面形成利落高光，脚下环氧地坪带有自然暗影。写实都市电影静帧质感，细节锐利干净，无任何字幕、水印与多余文字。
```
