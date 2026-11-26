---
name: character-sheet-consistency
description: Character turnaround sheet engineering, silhouette contrast across cast, 60-30-10 color anchoring, and bone-structure lock rules for base and derived character assets.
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

# 角色三视图与跨集防崩脸技法

连载漫剧与短剧到第 10 集以后出现「主角换了件衣服就像换了个人」「男女主同框发色衣服互相串色」「侧脸和正脸不像同一张脸」，根源往往出在**基础角色母版（Base Asset）缺少几何锚点**与**衍生资产（Derived Asset）重写了骨相**。本技法用于指导基础角色设定图、衍生换装/战损设定图的设计与审查。

## 一、基础形象母版（三视图设定板）五条硬标准

基础角色资产是后续全剧几十集所有衍生状态与分镜参考的**唯一底模**，提示词与设定描述必须守住「纯净、正交、高锚点」：

1. **标准正交排布**：同一张设定板内并排包含 **1 个面部特写 + 正面、侧面、背面 3 个全身站姿**，纯中性浅灰或米白干净底色，严禁带复杂剧情背景、飞舞特效花瓣或戏剧化仰俯透视。
2. **中性素体站姿（A-Pose / 自然垂手站姿）**：双脚自然分开与肩同宽，双臂微离身体两侧，不摆大幅度挥剑或扭腰遮挡躯干结构的动作，不拿大型遮挡道具，确保服装裁剪正面与背面一览无余。
3. **骨相与面部三级锚点锁死**：
   - **一级锚点（远景也能认出的剪影轮廓）**：独特的发型外轮廓（如高束马尾配左额一缕碎发、齐耳利落短发、半挽木簪松散长发）与体型头身比；
   - **二级锚点（近景一眼锁定的五官签名）**：眉形斜度、眼型（狭长丹凤眼 / 圆润杏眼 / 下垂无辜眼）与高辨识微特征（右眼角泪痣、左眉骨浅疤、金丝半框眼镜）；
   - **三级锚点（6:3:1 配色法则）**：全身严格控制在 **60% 主色 + 30% 辅助色 + 10% 高对比点缀色**（如玄黑主衣 + 银灰内衬 + 腰间一抹朱红宫绦），严禁五颜六色杂乱堆砌。
4. **均匀平光展示固有色**：角色母版只用均匀柔和的棚拍/设定板标准光，把衣服与皮肤的真实固有色晒清楚，严禁在母版设定图上打红蓝霓虹光或大逆光剪影（否则下游所有白天分镜都会被污染上奇怪色块）。

## 二、全剧卡司「防撞脸反差矩阵」

同一项目内提取或设计多名角色资产时，先做横向去重检查，严禁同剧主要角色外观高度雷同：

- **同性别双主角 / 宿敌反差铁律**：必须在**发色冷暖、发型长短束放、主服装明度黑白对比、身形薄厚**至少三个维度拉开鲜明反差（例如男主是黑发束冠玄色窄袖，反派男二就设计成银白披发月白宽袍或金棕背头深酒红西装）。
- **配角极简符号化**：出场少于 5 场的功能型配角，集中强化 **1 个高记忆点职业/身份配件**（如戴圆框铜镜的账房、左臂绑白布条的护卫统领），不做喧宾夺主的繁复华服。

## 三、衍生资产（换装 / 战损 / 易容）的「锁骨换皮」增量写法

为角色创建衍生资产（`derive-assets`）并撰写提示词时，必须遵循**「恒定身份锁 + 局部差异层」**公式，绝不脱离父资产从零重捏一张脸：

| 层次 | 必须锁死不变（直接继承父资产） | 允许随衍生状态改变 |
|---|---|---|
| **面部与头骨** | 脸型轮廓、五官比例、瞳色、泪痣/旧疤等永久生理特征、年龄骨相 | 战损版可增加表皮擦伤血迹；易容/蒙面版可加面纱或半面具遮挡 |
| **发型结构** | 发色、发际线分缝逻辑、标志性刘海走势 | 居家/沐浴版可由束发改为披散；淋雨版改为湿发贴颊成缕 |
| **服装与配饰** | 体型肩宽腰线比例 | 整体替换为目标状态服饰（夜行劲装、晚礼服、破损染血战甲） |

> **关键句式**：衍生资产提示词必须以基础母版主图作为身份参考输入，明确声明「严格保持参考图角色的面部五官、脸型骨相与眼角特征完全一致，仅将服装与外在状态更换为……」。

## 四、项目风格包优先红线

若项目当前已绑定特定美术风格包（如 90 年代日式动画、2D 国风、3D 黏土定格等），角色头身比、描线粗细、三视图排版模板与禁词一律以对应 `art-skills` 风格包的 `art_character` 章节为准，本技法提供跨风格通用的结构与一致性校验补强。
