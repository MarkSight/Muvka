---
name: dialogue-subtext-polish
description: Screenplay dialogue craft: stripping web-novel exposition dumps, externalizing inner monologues into shootable action, subtext confrontation, and character voice fingerprinting.
muvka:
  stages: [script, production, storyboard]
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

# 影视对白去网文化与潜台词打磨技法

在剧本写作与剧本审核阶段，最影响成片质感的问题是**「角色满嘴书面网文腔」「一口气连说五十个字的背景说明书」**以及**「动不动靠内心独白（OS）解释心理」**。本技法仅作用于**剧本定稿前**的写作与润色（注意：一旦剧本定稿进入分镜阶段，分镜层必须逐字照搬剧本台词，不得再擅自改词）。

## 一、去网文化四条手术刀规则

### 1. 砍断「设定说明书式长句」，改成短兵相接
人类在真实冲突中绝不会一口气说出带三层从句的书面长文。单句对白原则上控制在 **15–22 字以内**；遇到长段信息，拆成有来有回的攻防打断：

| 网文书面腔（差） | 影视交锋对白（好） |
|---|---|
| 「林晚，你别忘了三年前是我们周家在你父亲公司破产的时候出资五百万救了你们，你现在居然敢拒绝这份转让协议？」 | 周母把协议推到桌沿：「五百万。三年前谁替你爸填的窟窿？」<br>△ 林晚指尖停在笔帽上，没抬眼。<br>周母：「签了它，两清。」 |

### 2. 严控内心独白（OS），将心理外化为可见动作与道具博弈
镜头拍不到大脑里的字。整集剧本的内心独白（OS）控制在 **2 处以内**，其余心理活动一律改写为 `△` 动作提示：

| 依赖 OS 偷懒写法（差） | 镜头可见动作外化（好） |
|---|---|
| 林晚（OS）：他袖口上的暗纹我见过，昨晚闯进密室的人果然是他！我绝对不能打草惊蛇。 | △ 林晚递茶的手在半空微顿半秒，目光扫过陆沉袖口露出的一截银线暗纹，随即不动声色地把茶盏稳稳放落。<br>林晚：「雨大，陆大人喝口热茶暖身。」 |

### 3. 潜台词法则（指桑骂槐，话只说七分）
关系越紧张、城府越深的角色，越不会把真实意图直白喊出来：
- **答非所问法**：甲问「昨晚十点你在哪？」，乙慢条斯理擦着眼镜反问「陈警官这么早来，早饭还没吃吧？」——用回避动作本身宣告对抗。
- **借物喻人法**：上位者敲打下属时，一边修剪盆栽枯枝一边聊家常，剪刀落下的清脆声比拍桌怒吼更具威慑力。

### 4. 角色语言指纹（盖住名字也能听出是谁）
动笔写一场多角色戏前，先锁死每个人的说话习惯，严禁全剧角色共用同一套腔调：

| 角色类型 | 句式长短 | 用词与语气特征 |
|---|---|---|
| **冷峻掌权者 / 世家家主** | 极短句、祈使句 | 不解释理由，少用形容词，常以反问或单字定夺收尾 |
| **市井小人物 / 机灵随从** | 碎句、口语倒装 | 善用具体数字、俗语比方，遇险先找台阶 |
| **高智商对手 / 斯文败类** | 礼貌完整句、敬语 | 越下死手措辞越客气，善抓对方原话里的漏洞反将一军 |
| **热血少年 / 直率武将** | 动词密集、直球句 | 不绕弯子，情绪直接挂在动作起势上 |

## 二、为下游分镜与配音预留「可演性」

写剧本正文时提前照顾下游拍摄与 TTS 配音体验：

1. **一句话绑一个动作支点**：连续三轮以上纯对话中间，必须插入一条具体的 `△` 身体位移或道具交互（合上文件夹、转身望向窗外、把钥匙抛进对方怀里），避免下游拆镜时只剩干巴巴的站桩大头贴。
2. **顺口可念检验**：写完每句台词默念一遍——凡是拗口绕嘴、书面连词（「倘若」「如若不然」「殊不知」在现代剧中出现）或重音模糊的句子，当场改成自然口语。
3. **阶段边界铁律**：本技法只在**剧本创作与修订阶段**修改台词；进入生产分镜阶段后，分镜表与分镜面板严格执行「台词原文逐字保留」红线。
