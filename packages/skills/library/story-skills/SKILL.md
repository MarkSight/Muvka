---
name: story-skills
description: Story genre skill collection
allowed-tools: [invoke_skill]
execution: inject
disable-model-invocation: true
---

## Runtime Tool Use

Use only the canonical runtime calls below. The runtime injects their current JSON schemas when this skill is activated.
- `invoke_skill({ skill_name, task, arguments? })` activates an existing specialized skill.

Any abbreviated examples later in this document describe intent only; issue the actual call with the exact object schema above.

# Story Skills

题材知识卡合集。每张卡对应一个项目题材值（`genre`），把该类型的节奏规律、人物模板、冲突引擎、事件取舍口径和导演规划 / 分镜表取向整理成可直接对照的表格，供故事骨架、改编策略、导演规划、分镜表等阶段按项目题材自动加载；技能路由矩阵的 `genre_pack` 槽位按 `genre-<题材>` 选中其中一张。

## 成员（12）

| 技能名 | 题材 |
|---|---|
| genre-comedy-humor | 喜剧搞笑 |
| genre-coming-of-age | 青春成长 |
| genre-family-warmth | 家庭温情 |
| genre-historical-epic | 历史史诗 |
| genre-horror-supernatural | 恐怖灵异 |
| genre-hot-blooded-action | 热血动作 |
| genre-mystery-thriller | 悬疑惊悚 |
| genre-psychological-drama | 心理剧情 |
| genre-scifi-post-apocalypse | 科幻末世 |
| genre-sweet-romance-novel | 甜宠言情 |
| genre-urban-workplace-drama | 都市职场 |
| genre-xianxia-fantasy | 仙侠奇幻 |
