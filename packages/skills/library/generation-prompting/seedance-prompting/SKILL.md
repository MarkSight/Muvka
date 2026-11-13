# production_v1: keep

---
name: seedance-prompting
description: Seedance 的提示词写法：镜头分段、动作节拍、参考素材指代、声音与对白。技能只写创作语义，请求由 productionPromptCompiler 依据实际 profile 生成。
muvka:
  completion: task_enqueue
  skillKind: generator
  roles: [executor]
  stage: video
disable-model-invocation: true
allowed-tools: [read_project_state, read_skill_resource, create_generation_task]
metadata:
  profile-source: packages/providers/src/productionProfiles.ts
  compiler: packages/providers/src/productionPromptCompiler.ts
---

## Runtime Tool Use

可用调用只有下面两个读取动作，产物是交给 `productionPromptCompiler` 的语义文本：

- `read_project_state({ kind: "video_tracks" })` 取镜头、主体和用户锁定的事实。
- `read_skill_resource({ path: "references/<resource>.md", skill_name: "seedance-prompting" })` 取本技能声明过的资源。
- 异步任务进度：`read_project_state({ kind: "tasks", query: { ids: ["<task id>"] } })`。
- `create_generation_task` 不由本技能调用；当前模型、时长、分辨率、音频开关与引用上限也不由本技能声称，它们属于 profile、compiler 与 adapter。

# Seedance 提示词写法

Seedance 吃的是连贯的镜头叙述，而不是标签清单。写法的核心是：先交代镜头，再让动作按先后发生，最后补声音。

## 推荐结构

```text
镜头 N（景别 + 运镜，约几秒）：场景里的主体是谁、在哪
动作：第一个可见变化 → 紧接着的第二个 → 收束
延续：必须跨镜头保持不变的外观、衣着、道具
参考：图1 担任什么角色；视频1 提供什么动作
声音：环境声 / 动作声 / 对白（模型原生出声音时才写）
```

单镜头可以省略“镜头 N”标题；多镜头用「镜头1 / 镜头2」并写明衔接（切、叠、跟随）。

## 要素写法

| 要素 | 好写法 | 差写法 |
|------|--------|--------|
| 动作 | 「她把钥匙插进锁孔，转到一半停住，回头看了一眼」 | 「她表现出犹豫」 |
| 节拍 | 每 2–3 秒一个可见变化，同一时刻最多 3 件事在发生 | 一句话里塞 5 个同时动作 |
| 运镜 | 「机位向前缓推」「固定机位」「环绕半圈」；机位移动、变焦、摇镜分开 | 「运镜流畅有张力」 |
| 光线 | 方向 + 色温 + 质感：「窗外斜射的冷蓝晨光，台面有长影」 | 「氛围感光影」 |
| 声音 | 具体声源：「铁门合拢的闷响，远处电车经过」 | 「配上紧张的声音」 |

## 参考素材

- 用「图1」「图2」「视频1」「音频1」指代附件，序号与附件顺序一致；每个引用说明它的职责（身份 / 场景 / 风格 / 道具 / 动作 / 声音），不能把视频或音频当图片用。
- 不要靠“两个数组元素”猜首帧和末帧；只有明确声明为首帧、末帧的素材才写成“从图1开始，到图2结束”。
- 多镜头重复主体的可辨识特征，不用“同一个人”代替。
- 引用必须真实存在；需要的素材放不下时报告缺口，不要虚构或悄悄丢弃。

## 对白与屏幕文字

- 对白逐字保留原文与说话人，写在发生它的动作旁；不翻译、不缩写。
- 画面里的真实文字、标志、价格、二维码交给后期合成：提示词只写它出现的位置与时机，不要求模型生成可读文字。
- 只有目标模型原生输出音画时才描述声音；否则整段声音内容省略。

## 常见错误

- 把 H3 的分段标签或其他服务的请求字段写进 Seedance 提示词。
- 套用别的版本的引用上限或时长，凭模型名猜能力。
- 用“电影感”“大片质感”当场景规则，而不写任何可见的东西。
- `edit` / `extend` 路线没有绑定动作视频，却描述了动作来源。

## 完整示例

草稿：「男孩在天台放飞一只纸飞机，镜头跟着飞机。」（9:16，6 秒，原生音画，附 图1：男孩全身参考）

```text
镜头1（中近景，缓慢推近，约2秒）：黄昏天台，图1 中的男孩（黑色连帽衫，左袖口磨白）站在护栏边，双手托着一只折好的纸飞机。
动作：他深吸一口气，手臂后摆，把飞机向前送出。
镜头2（跟拍，约4秒）：镜头随纸飞机掠过护栏，向城市上空滑行，男孩缩成画面左下角的小剪影；橙红夕光从右侧斜照，飞机边缘发亮。
声音：高处的风声，衣料被吹动的猎猎声，飞机划过时一声轻响；男孩轻声说：“去吧。”
```
