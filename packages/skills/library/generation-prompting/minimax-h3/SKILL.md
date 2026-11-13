# production_v1: keep

---
name: minimax-h3
muvka:
  completion: task_enqueue
  skillKind: generator
  roles: [executor]
  stage: video
description: MiniMax H3 的提示词写法，覆盖托管服务与 ComfyUI 本地部署：先选路线，再按分段结构写主体、动作、对白与声音。只产出语义文本，不碰能力判断与请求字段。
allowed-tools: [read_project_state, read_skill_resource, create_generation_task]
metadata:
  hosted-model: MiniMax-H3
  service: minimax_h3_v2
  local-adapters: comfyui-minimax-h3-ref2va, comfyui-minimax-h3-fl2va
  profile-source: packages/providers/src/productionProfiles.ts
  compiler: packages/providers/src/productionPromptCompiler.ts
disable-model-invocation: true
---

## Runtime Tool Use

本技能只能这样调用运行时工具（schema 由运行时注入）：

- `read_project_state({ kind: "video_tracks" })`：读取当前镜头、主体、对白和用户锁定的事实。
- Base 结构：`read_skill_resource({ path: "references/base-prompt.md", skill_name: "minimax-h3" })`；Reference 结构只需把 path 换成 `references/reference-prompt.md`。
- 任务进度：`read_project_state({ kind: "tasks", query: { ids: ["<task id>"] } })`。
- 不直接调用 `create_generation_task`，也不拼 provider body：提交、素材定位与快照归 `productionPromptCompiler` 和 provider adapter。

# MiniMax H3 提示词写法

你写的是 H3 的“语义文本”：画面里能看见、听见的东西。模型、时长、画幅、音频开关、参考数量这些字段由冻结的 profile 与 `productionPromptCompiler` 决定，写进提示词既无效也会冲突。

## 第一步：按 promptStage 与路线选结构

| 情形 | 写法 |
|------|------|
| 托管（`minimax_h3_v2` / `MiniMax-H3`），`promptStage=creative_instruction` | 写一段完整的创作指令，保留素材职责与逐字对白，不套分段标签 |
| 本地 ComfyUI，`promptStage=h3_rewrite`，路线 text / first / last / first_last | Base 三段，详见 `references/base-prompt.md` |
| 本地 ComfyUI，`promptStage=h3_rewrite`，路线 reference | Reference 六段，详见 `references/reference-prompt.md` |

两套分段不叠加，也不要把本地的段落名塞进托管请求。节点连线、分辨率与音视频槽位不能凭模型名推断，以实际探测过的 workflow 为准。

在「润色」场景里，段落名用中文小标题呈现（画面 / 声音 / 音乐），内容次序与上表一致。

## 写什么、怎么写

| 要素 | 写法 | 差 | 好 |
|------|------|----|----|
| 主体 | 外观 + 身份 + 当前状态，每镜重复关键特征 | 「那个女人」 | 「穿墨绿雨披的短发女快递员，右手拎着一只湿透的纸箱」 |
| 动作 | 按时间先后，一步一个可见变化 | 「她很紧张地走过去」 | 「她停在门前，抬手又放下，第二次才按响门铃」 |
| 空间 | 景别 + 前中后景 + 主体在画面中的位置 | 「在一个旧楼里」 | 「中景，她居左；前景是积水的台阶，身后是亮着一盏灯的楼道」 |
| 运镜 | 机位移动、变焦、摇镜分开写，静止就写静止 | 「镜头很有张力」 | 「镜头缓慢推近到她的侧脸，随后停住」 |
| 光线 | 光源方向 + 色温 + 质感 | 「气氛压抑」 | 「冷白顶灯从左上打下，雨披表面有一层细密反光」 |
| 对白 | 原文逐字保留，标明说话人与语气 | 改写成转述句 | 「快递员（压低声音）：“您的件，签收一下。”」 |

对白与动作都必须落在有效片长内；一个动作节拍大约占 2–3 秒，放不下就删次要动作，不要压缩台词或写超出时长的内容。

## 常见错误

- 同一段里既要求配乐又写“不要背景音乐”；H3 结构没有负向提示段，想要安静就写成“没有音乐”。
- 把别的模型的指代写法（如 `@图片1`）或请求字段当成 H3 的规则。
- 把图片参考写成视频参考，或为凑参考数量虚构不存在的素材。
- 用“同一个人”代替外观描述；多镜头需要每次重复可辨识特征。
- 空形容词（“电影感”“很震撼”）代替可观察的光线与动作。

## 完整示例（text 路线）

草稿：「夜里雨很大，快递员给一个老人送件。」

```text
画面：竖构图，近景。深夜暴雨，穿墨绿雨披的短发女快递员站在老式楼道口，右手抱着湿透的纸箱，左手按门铃。镜头缓慢推近到她的侧脸。门开一道缝，白发老人（灰毛衣）探出半张脸。快递员递出箱子，老人迟疑两秒后接过。冷白顶灯从左上打下，雨披表面反光细密，门缝透出一线暖黄。
声音：持续的雨声，门铃两声，纸箱落手时一声闷响。快递员（压低声音）：“您的件，签收一下。”
音乐：无。
```
