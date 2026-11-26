---
name: voice-acting-tts-directing
description: Character voice timbre profiling (Voice Design), emotional speech cadence, breath/stress cues, and lip-sync duration budgeting for TTS and native audio-video tracks.
muvka:
  stages: [production, storyboard, audio, video]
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

# 角色音色设计与情感配音指导技法

在漫剧与微短剧成片中，「角色一张嘴全是毫无起伏的播音朗读腔」或「台词字数塞爆镜头导致对口型截断」是毁掉沉浸感的首要原因。本技法用于指导**角色音色画像（适配 Qwen3-TTS VoiceDesign 与音色库匹配）**、**分镜情感语速推算**与**对口型（Lip-Sync）镜头安全配比**。

## 一、角色音色四维画像法（防同质化撞音）

为项目角色设计音色描述或匹配音色库时，不写「好听的男声 / 温柔的女声」这类笼统废话，按以下四个客观听觉维度立住角色辨识度，并确保同剧主角之间形成明显音区反差：

| 维度 | 取值方向示例 | 戏剧塑造作用 |
|---|---|---|
| **1. 生理年龄与音区高度** | 清亮少年中音、低沉醇厚青年低音、清冷御姐中低音、沙哑苍老低音 | 第一秒确立生理年龄与体型量感 |
| **2. 共鸣质地（颗粒度）** | 清透干净如泉水、略带金属冷感、微带气声与呼吸感、粗粝颗粒沙哑感 | 外化角色出身经历（养尊处优 vs 刀口舔血） |
| **3. 常态语速与咬字习惯** | 咬字利落短促、尾音微挑带三分漫不经心、语速徐缓字字沉稳、急促紧绷 | 绑定角色性格底色与社会阶层权力感 |
| **4. 情绪极值破音特征** | 动怒时压低嗓音冷笑而非咆哮；委屈时尾音微颤收住气声；伪装时礼貌平稳无波澜 | 防止情绪戏变成千篇一律的大吼大叫 |

> **同场音色错位铁律**：经常同框对手戏的两名核心角色（如双男主对峙、正派与宿敌、女主与反派女配），必须在**音区高低**或**共鸣冷暖干湿**上拉开至少一档差距，让观众闭着眼睛也能瞬间分清是谁在说话。

## 二、情感语速、气口与分镜时长严密对齐

含对白的分镜或配音轨，时长预算必须计入真实的**生理呼吸气口**与**戏剧停顿**，绝不能按机器连读估算：

| 戏剧语境与情绪状态 | 实际有效语速 | 句内气口与停顿特征 | 分镜最低留白要求 |
|---|---|---|---|
| **暴怒质问 / 紧急示警** | `3.8–4.5 字 / 秒` | 换气急促短浅，短句连发无拖音 | 起句前留 `0.3s` 吸气起势，句尾留 `0.4s` 收音 |
| **日常交锋 / 冷静试探** | `2.8–3.3 字 / 秒` | 节奏均匀，转折连词前有 `0.3s` 微顿 | 头尾各留 `0.4s–0.5s` 安全区 |
| **威压审视 / 上位者控场** | `2.0–2.5 字 / 秒` | 故意放慢语速，关键重音词前停顿半秒施压 | 句尾额外留 `0.8s–1.0s` 沉默压迫余韵 |
| **悲恸哽咽 / 临终低语 / 动情告白** | `1.6–2.2 字 / 秒` | 气声重，半句中断换气，标点处停顿 `0.5s` 以上 | 绝不压缩时长，宁可拆成两镜呈现 |

## 三、对口型（Lip-Sync）镜头的五条硬性拍摄配合规则

当镜头需要走原生音画口型同步或后期 Lip-Sync 工作流时，在分镜与画面设计上必须提前避坑：

1. **单镜单说话人**：需要对口型的近景/特写镜头，每镜只允许 **1 名画内角色开口**；多人抢话拆成正反打单人镜，或把打断者放在画外音（背身过肩前景）。
2. **嘴部无物理遮挡**：对口型镜头的说话人处于 `正面` 或 `3/4正面`，严禁在说话期间安排「举杯挡嘴、袖口掩面、低头埋进阴影、大幅度快速甩头」等遮挡或扭曲下颌线的动作。
3. **单镜台词上限控制**：单条对口型镜头台词控制在 **18–28 字（约 5–8 秒）** 以内；超过 30 字的长独白必须在句号处切一镜倾听者反应或手部特写（画外延续人声），再切回正面收尾。
4. **首尾闭口缓冲**：镜头前 `0.4 秒` 与最后 `0.4 秒` 角色嘴唇保持自然闭合或微启预备态，不把第一个爆破音贴死在第 0 帧，防止切镜吃字。
5. **原文零篡改红线**：配音气口调整与情绪指导**绝不允许增删或改写剧本既定台词正文**——一字不改是贯穿全流程的硬底线。
