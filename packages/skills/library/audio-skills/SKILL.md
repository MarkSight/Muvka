---
name: audio-skills
description: Voice acting, TTS timbre design, lip-sync timing, and diegetic Foley soundscape skill collection
allowed-tools: [invoke_skill]
execution: inject
disable-model-invocation: true
---

## Runtime Tool Use

Use only the canonical runtime calls below. The runtime injects their current JSON schemas when this skill is activated.
- `invoke_skill({ skill_name, task, arguments? })` activates an existing specialized skill.

Any abbreviated examples later in this document describe intent only; issue the actual call with the exact object schema above.

# Audio Skills（配音表演与声效设计技法库）

面向角色音色设定、TTS 情感配音指导、对口型（Lip-Sync）时长匹配以及分镜双层物理声场（`amb.*` 环境底噪 + `sfx.*` 动作拟音）的约束型技法合集。全库严格遵守 Muvka 物理声源准则（成片分镜不规划非叙事背景配乐 BGM）。

## 成员（2）

| 技能 | 适用阶段与职责 |
|------|------|
| voice-acting-tts-directing | 角色音色画像设计（Voice Design）、情绪语速气口控制、对白潜台词重音标注与对口型视频时长安全预算 |
| diegetic-sound-foley-design | 影视级双层物理声场设计：`amb.*` 持续环境底噪延续、`sfx.*` 动作触发点 `atSec` 对齐、空间远近阻隔感与「抽空静默」张力设计 |
