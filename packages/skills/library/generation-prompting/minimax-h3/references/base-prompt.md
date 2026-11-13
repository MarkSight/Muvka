# MiniMax H3 Base 结构参考

适用：本地 H3（`promptStage=h3_rewrite`）的 text、first、last、first_last 路线。托管 `creative_instruction` 不套这三段；Reference 路线改读 `reference-prompt.md`。

## 三段，按顺序各写一次

1. `integrated_multimodal_description`（润色时小标题写“画面”）：把镜头当成一段连续的描述——景别与运镜、主体外观、按时间排列的动作、场景空间、光线；有帧素材时写明它在片头还是片尾（只有素材显式声明了首帧或末帧角色才能这样写）；对白逐字写在发生它的那一刻，并标出说话人。
2. `overall_soundscape`（“声音”）：环境声、动作声与对白的声音质感，只写能从画面推出或已批准的声音；没有就写 `N/A`。
3. `non_diegetic_music`（“音乐”）：画面之外的配乐意图（风格、情绪、起落）；没有就写 `N/A`。

## 写法要点

- 第一段最长，但仍是自然叙述，不要列参数，不要出现分辨率、时长、模型名。
- 一个动作节拍约 2–3 秒；总量要能在目标时长内演完。
- 对白不得改写、翻译或缩写；说话人用稳定称呼。
- 声音与音乐段各自独立：同一件事不要在两段里一边要求一边禁止。
- 文本太长时回头删动作，不要从结尾截断。

## 小例

```text
integrated_multimodal_description: 中景，固定机位。清晨的面包店后厨，戴白帽的学徒把一盘刚出炉的面包放上台面，师傅（围蓝围裙）用指节敲了敲面包底，点头。暖黄顶灯，蒸汽在画面右侧升起。
overall_soundscape: 烤箱风扇低鸣，托盘落台的金属声，指节敲击面包的空响。
non_diegetic_music: N/A
```
