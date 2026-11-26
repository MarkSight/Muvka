---
name: story-skills
description: Story genre and short-drama script craft skill collection
allowed-tools: [invoke_skill]
execution: inject
disable-model-invocation: true
---

## Runtime Tool Use

Use only the canonical runtime calls below. The runtime injects their current JSON schemas when this skill is activated.
- `invoke_skill({ skill_name, task, arguments? })` activates an existing specialized skill.

Any abbreviated examples later in this document describe intent only; issue the actual call with the exact object schema above.

# Story Skills（题材策略与短剧编剧技法库）

包含 12 张题材知识卡与 2 项通用微短剧编剧技法。题材卡按项目的 `genre`经技能路由矩阵自动加载；编剧技法可在故事骨架、改编策略与单集剧本创作/润色阶段按需注入。

## 题材知识卡（12）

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

## 短剧编剧通用技法（2）

| 技能名 | 职责 |
|---|---|
| short-drama-hook-pacing | 微短剧四级卡点漏斗（开局钩 / 30 秒微反转 / 单集断章钩 / 商业付费大卡点）、压抑兑现比与废戏脱水四刀 |
| dialogue-subtext-polish | 影视对白去网文化与潜台词打磨：砍断说明书长句、内心独白（OS）动作外化、潜台词博弈与角色语言指纹 |
