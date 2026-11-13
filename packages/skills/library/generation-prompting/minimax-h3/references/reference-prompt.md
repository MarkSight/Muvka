# MiniMax H3 Reference 结构参考

适用：本地 H3（`promptStage=h3_rewrite`）的 reference 路线，即由参考图决定谁出镜。不与 Base 三段或托管自由指令叠加。

## 六段，按顺序各写一次

1. `subject_definitions`：给每个出镜实体一个 `<Subject N>` 编号，并写它的可辨识外观与身份。
2. `summary`：一两句话说清这个镜头要拍什么，以及各 `<Subject N>` 之间的关系。
3. `retention_analysis`：逐个主体写必须保持不变的东西——脸部特征、发型、衣着、随身道具；写具体特征，不写“与参考一致”。
4. `detailed_description`：按时间顺序写景别、运镜、动作、场景、光线；对白逐字保留并标说话人；全部内容要在有效片长内演完。
5. `overall_soundscape`：环境声、动作声、对白声质感；没有就写 `N/A`。
6. `non_diegetic_music`：配乐意图；没有就写 `N/A`。

润色时用小标题“主体 / 概述 / 保持项 / 画面 / 声音 / 音乐”对应以上六段。

## 编号规则

- `<Subject N>` 是语义实体，`Picture N` / `Video N` / `Audio N` 是实际素材序号，两套编号各自独立，不要混用。
- 一张图里出现两个人就定义两个 Subject；一个人出现在两张图里仍是一个 Subject。
- 素材顺序、模态与职责以已冻结的素材清单为准，不重排、不虚构；写不进参考容量的必需素材应报告缺口，而不是悄悄丢掉。

## 小例

```text
subject_definitions: <Subject 1> 短发女快递员，墨绿雨披，左耳有一枚银色耳钉。<Subject 2> 白发老人，灰色毛衣，戴圆框眼镜。
summary: 雨夜楼道口，<Subject 1> 把包裹交给 <Subject 2>。
retention_analysis: <Subject 1> 保持短发、墨绿雨披与银色耳钉；<Subject 2> 保持白发、灰毛衣与圆框眼镜。
detailed_description: 中近景，缓慢推近。<Subject 1> 按响门铃，门开一缝，<Subject 2> 探出身，接过纸箱。<Subject 1>（压低声音）：“您的件，签收一下。”冷白顶灯从左上打下。
overall_soundscape: 雨声，门铃两声，纸箱落手的闷响。
non_diegetic_music: N/A
```
