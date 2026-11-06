# Muvka 视觉规范（DESIGN）

> **状态**：权威视觉规范 v2（2026-10-05 起生效）；v1 于 2026-09-25 生效，2026-10-05 迁入 `docs/design-rules/`
> **读取时机**：新增或修改任何页面、组件、样式、动效或 UI 文案之前；做圆角分类、点击目标尺寸、双模式交付审查时
> **章节号与 D 编号是稳定标识**，被代码注释、守卫测试（`designSystemDiscipline.test.ts`、`themeTokens.test.ts`）与 backlog 引用，不重编号。v2 的做法是在原章节内追加子节（§0.1、§3.5、§4.5、§5.9–§5.11）并新增章节（§14–§16），新增规则的编号接续 v1 的最后一号。数值在本文与 `apps/web/src/app/tokens.css` 之间冲突时，以 token 文件为数值真相、以本文为规则真相，并在同一 PR 修正其一。
> 治理流程（管道 vs 记账、棘轮基线、证据合同、改值路径）见 [design-governance.md](design-governance.md)；本文只写视觉规则本身。
> 历史：v1 由 `docs/designs/2026-09-25-视觉规范.md` 迁入，该路径保留 2026-09-25 改造的设计记录（必须保留的既有行为、逻辑分支、接口契约、根级验收）。v2 的审核决定点与批复结论见 [2026-10-05 统一 UI 视觉规范（设计记录）](../designs/2026-10-05-统一UI视觉规范.md)。配套：[媒体预览布局契约](../designs/2026-09-22-media-preview-layout-contract.md) · [结果视觉系统](../reference/RESULT_VISUAL_SYSTEM_DESIGN.md) · [创作首页重设计](../designs/20260912-creation-home-vidu-redesign.md)。
> 迁移状态：v2 规则落地到代码的进度见 §16；§16 未标「完成」的项，存量代码不是新代码的先例。

## 0. 定位与总原则

本仓库与通用 Agent 工作台的服务目的不同：用户在这里**判断图像与视频本身**（构图、色彩、人物一致性、节奏）。因此界面沿用「近单色、零装饰、层次靠色差与 1px 边框」的工作台语言，但目的更进一步：**UI 是中性灰的看片台，彩色只属于媒体内容与少量登记语义**。所有层次都来自**字号 × 字重 × 颜色**三个维度与留白，而不是装饰。

- **D-001 中性看片台**：工作区 chrome 只用中性灰，避免 UI 色偏影响用户对画面色彩的判断。彩色只来自：①媒体内容本身；②§2.4 登记语义色；③§2.6 登记分类色；④§12 登记品牌面。
  - **Dark 严格中性（R=G=B）**。**Light 允许极轻微暖偏**：§2.1/§2.2 的浅色 chrome 值取自参考的暖白色阶，`B−R` 在 `−5…0` 之间（约 0.8%–2%，如 `#f8f8f6`、`#efefec`、`#d7d7d4`）。该幅度不构成可感知的色偏，且 Light 是次要主题（D-002 默认 Dark）；**上限即 −5**，超出须改回中性或先在此登记。
  - 判断依据：`R=G=B` 是 Dark 的硬约束；Light 的暖白是**有意保留**的取值（见 §2.1/§2.2 值表与「决策记录」），本条的宽松化是为消除规则与值表之间的表述冲突，不改变任何已落地的 token 数值。
- **D-002 Dark 优先、双模式交付**：默认主题 Dark（看片环境）。任何新增/修改 UI 必须同时实现 Dark 与 Light，覆盖所改动的全部状态（默认/hover/pressed/selected/focus/disabled/loading/empty/error/浮层与遮罩）。目检尽力而为，未目检的模式必须在任务记录中如实写明，不得把「用了 token」写成「双模式已验证」。
- **D-003 零阴影 + 零渐变（工作区）**：层次靠背景色阶 + 1px 边框。阴影只允许 §6.3 登记的浮层；渐变只允许 §12 登记的品牌面。
- **D-004 一面一意图**：每个面板只表达一个主要意图；信息多时渐进披露（折叠、抽屉、检查器），不压缩间距硬塞。
- 存量不例外：已有页面按 backlog 逐步迁移；迁移前的存量不是新代码的先例。

### 0.1 设计原则（v2 新增，融合 Refactoring UI）

这些原则回答「为什么这样定」，每条都落到后面的具体规则。

- **D-021 层次先于布局**：先确定每个元素的重要性，再决定它长什么样。层次只用三个维度表达：字号（§3.2）、字重（§3.3）、颜色（§2.2 文字四级）。**不用第四个维度**（不用下划线、不用图标、不用边框来表达重要性）。弱化次要元素比强调主要元素更有效：标题旁的 metadata 用 `--mal-text-tertiary` 而不是把标题加粗。
- **D-022 系统而非选择**：间距、字号、字重、色阶、圆角、阴影、动效、控件高度、图标尺寸全部来自白名单阶梯；写代码时只从阶梯里挑，不临时发明。阶梯刻意稀疏（相邻档位差 ≥ 25%），让选择明显。验证：`designSystemDiscipline.test.ts`。
- **D-023 留白先行**：从过多留白开始再收紧，不要从拥挤开始再加。密度不靠压缩间距，靠渐进披露（折叠、抽屉、检查器）；「一面一意图」（D-004）。
- **D-024 标签不是层次**：数据展示优先用格式让值自解释（`16:9 · 5s · 768P`、`0:08`、`1280×720`），不用「比例：16:9」式标签；必须有标签时标签用 `--mal-text-tertiary` 12px，值用 `--mal-text-primary`。
- **D-025 颜色有含义**：工作区 chrome 只用中性灰（D-001）；彩色只有四种来源：媒体内容本身、登记状态色（§2.4，五态）、登记分类色（§2.6，只编码类别）、登记品牌面（§12）。不用颜色作装饰，不用颜色表达层次（蓝色标题、彩色图标都禁止）。
- **D-026 深度靠色阶与边**：层次 = 背景色阶（surface → panel → raised）+ 1px 边框；阴影只给浮层（§6.1）。Refactoring UI 的「光源与阴影层级」在看片台里被色阶替代——画面上方不能有投影干扰。
- **D-027 不要只靠边框分隔**：同层相邻内容优先用间距分隔（≥ 16），其次用背景色阶，最后才是 1px 边框；禁止 1px 以上边框，禁止同时用边框和色阶分同一组。
- **D-028 空态、进行态、失败态是设计的一部分**：每个列表 / 画框 / 面板都设计这三态；空态指向第一个动作（§14.1），进行态可在首 token / 首帧前出现，失败态不显示旧内容（产品规则 generation-behavior §3）。
- **D-029 细节收尾**：图标与文字光学对齐（图标 14 配 13px 文字，`gap 6`）；数值一律 `tabular-nums`；长文本截断用 `…` 并保留完整值在 `title`；按钮文字不换行；同一动作全站同一字形（§8）。
- **D-030 不缩小桌面给移动端**：mobile 档（< 768）重排结构（单列、抽屉、底部面板、44 热区），不是把桌面布局按比例缩小（§9）。

## 1. 平台与视口

| 视口档 | 宽度 | 说明 |
| --- | --- | --- |
| mobile | < 768 | 触控优先，单列，抽屉与底部面板承载次级内容 |
| tablet | 768–1023 | 会话栏常驻 232px，检查器 overlay |
| laptop | 1024–1439 | 同 tablet 几何，内容区可双列 |
| desktop | ≥ 1440 | 会话栏 248px，内容区可三列 |

- 断点只有这四档，唯一数值源是 `apps/web/src/components/home/viewportModel.ts:VIEWPORT_TIERS`，CSS 媒体查询与之逐字对应（768 / 1024 / 1440）；组件不得自行读取 `window.innerWidth` 另算断点。
- 桌面壳（固定版 Electron 窗口）最小窗口 1024×640；低于 1024 宽时按 tablet 规则 reflow，不出现页面级横向滚动。
- 平台目标：桌面 Windows 优先 + macOS；移动端 iOS / Android 为规划，规则见 §9 与 [mobile-development.md](../dev-rules/mobile-development.md)。

## 2. 颜色

所有颜色经 token 消费（§11）。下表是两套内置主题的具体值；组件里**只写 token，不写 hex/rgb/Tailwind 原色（red-400 等）**。

### 2.1 层面系统（Tier-1 slot）

| Token | Dark（mal-dark，默认） | Light（mal-light） | 用途 |
| --- | --- | --- | --- |
| `--mal-surface` | `#141414` | `#f8f8f6` | 页面底；全窗布局整窗一层平面 |
| `--mal-panel` | `#1c1c1c` | `#ffffff` | 卡片、表格容器、输入框、侧栏内卡 |
| `--mal-raised` | `#222222` | `#ffffff` | 浮层：菜单、popover、对话框、检查器抽屉 |
| `--mal-hover` | `#262626` | `#efefec` | 通用 hover 底（落在 surface 上） |
| `--mal-hover-on-panel` | `#2a2a2a` | `#f4f4f1` | 落在 panel/raised 上的 hover 与菜单行高亮 |
| `--mal-chip` | `#2c2c2c` | `#e5e5e5` | chip、pill 按钮底、选中行、分段控件轨道 |
| `--mal-border` | `#303030` | `#d7d7d4` | 1px 分隔线、卡片描边 |
| `--mal-border-strong` | `#404040` | `#bdbdb8` | 强调描边、输入框 hover 描边、滚动条拇指 |

- 全窗布局（项目页、创作首页、画布）：侧栏/工具栏/内容区用 1px `--mal-border` 分隔，**不得用背景色差分区**。
- 居中卡片布局（登录、空态卡、弹窗）：`--mal-surface` 页 + `--mal-panel`/`--mal-raised` 卡，靠色差表达抬升。
- 「双锚定」：落在页面上的交互填充用 `--mal-hover`；落在卡片/浮层上的用 `--mal-hover-on-panel`。一个 token 不同时服务两层。
- 元素级 ≠ 页面级：全窗平面上，输入框、composer、浮层仍用 panel / raised 色。

### 2.2 文字

| Token | Dark | Light | 用途 | 对比度（对 surface） |
| --- | --- | --- | --- | --- |
| `--mal-text-heading` | `#f2f2f2` | `#0c0c0c` | 标题、强调数值 | 17.1 / 19.0 |
| `--mal-text-primary` | `#d4d4d4` | `#262626` | 正文、控件文字 | 12.3 / 14.6 |
| `--mal-text-secondary` | `#a3a3a3` | `#525252` | 次要文字、图标 | 7.6 / 7.4 |
| `--mal-text-tertiary` | `#858585` | `#6e6e6a` | metadata、时间戳、计数、标签 | 5.0 / 5.0 |
| `--mal-text-placeholder` | `#5c5c5c` | `#a3a3a0` | 输入占位（必须读起来是空的） | — |
| `--mal-text-disabled` | `#4a4a4a` | `#c4c4c0` | 禁用文字 | 豁免 |

- 纯白 `#ffffff` / 纯黑 `#000000` 不做正文；纯黑永不做工作区背景（媒体 letterbox 除外，见 §2.5）。
- 小于 14px 的可读文字最低用 `--mal-text-tertiary`（AA 4.5:1）；占位与禁用不承载必要信息。
- **D-031 文字层次只用四级**：heading / primary / secondary / tertiary。同一块文字区域最多出现三级；需要第四级说明信息过载，拆分或折叠。

### 2.3 操作色

| Token | Dark | Light | 用途 |
| --- | --- | --- | --- |
| `--mal-cta-bg` | `#f2f2f2` | `#1a1a1a` | 主操作（反相中性），每个视图最多一个 |
| `--mal-cta-fg` | `#141414` | `#fafafa` | 主操作文字/图标 |
| `--mal-cta-hover` | `#e0e0e0` | `#2e2e2e` | 主操作 hover |
| `--mal-cta-pressed` | `#cccccc` | `#404040` | 主操作 pressed |
| `--mal-accent` | `#417CDD` | `#417CDD` | 选中/当前/进度/链接的信息蓝（两模式同值） |
| `--mal-accent-fg` | `#7AA7EE` | `#2F63BD` | 蓝色文字（链接、当前项文字），满足 AA |
| `--mal-accent-soft` | `rgb(65 124 221 / 0.16)` | `rgb(65 124 221 / 0.10)` | 选中底、拖放目标底 |
| `--mal-focus-ring` | `rgb(65 124 221 / 0.6)` | `rgb(65 124 221 / 0.5)` | 键盘焦点环（2px，外偏 2px） |

- **D-005 主操作反相中性**：「生成」「保存」「创建」等主按钮一律用 `--mal-cta-*`，不用彩色；信息蓝只表达「选中/当前/进度/焦点/链接」，不当 CTA。
- **D-032 一视图一 CTA**：同一可见视图（页面主区、对话框、底部面板）只有一个反相中性 CTA；其余动作用 secondary / outline / ghost（§5.2）。两个并列的主要动作说明信息架构有问题，先拆分。
- 旧 `--color-accent`（紫 `124 108 240`）退役为 alias，指向 `--mal-accent`；创作首页内部的品牌色重映射见 §12。

### 2.4 登记语义色（Tier-3，主题不可覆盖）

> 2026-10-05 修订（**D-041**，决定点 M）：五态改为降饱和、亮度相近的互联网风格色组（用户反馈「不要大红大绿」）——饱和度约 55–60%、Dark 下亮度约 60%，彼此靠色相区分而不靠刺眼。旧值见 [设计记录 §0.2](../designs/2026-10-05-统一UI视觉规范.md)。信息蓝 `#417CDD` 不变。

| 语义 | solid（点/图标/条，两模式同值） | 文字 fg Dark / Light | 软底 Dark / Light | 描边 | 允许用途 |
| --- | --- | --- | --- | --- | --- |
| running 生成中/运行中 | `#E0893E` | `#ECA266` / `#9A5A1E` | `rgb(224 137 62 / .14)` / `/.08` | `/ .45` | 生成中状态点与呼吸图标、生成进度条、运行中计时 |
| queued 排队 | `--mal-text-tertiary` | 同 | `--mal-chip` | — | 排队中（中性，不着色） |
| awaiting 待确认 | `#3CB8A8` | `#5CCABB` / `#1C7A6E` | `rgb(60 184 168 / .14)` / `/.08` | `/ .45` | 待用户确认/待审阅（候选待选、连续性待确认） |
| success 完成 | `#3E9C6A` | `#63B98A` / `#257A4D` | `rgb(62 156 106 / .14)` / `/.08` | `/ .45` | 完成状态点、通过门禁、Toast 成功图标 |
| warning 警告 | `#D9A441` | `#E3B55A` / `#8A6413` | `rgb(217 164 65 / .14)` / `/.08` | `/ .45` | 警告文字/图标、能力冲突、预算临界 |
| danger 错误/失败 | `#D65A5A` | `#E8807C` / `#B4403F` | `rgb(214 90 90 / .14)` / `/.08` | `/ .45` | 失败状态、校验错误、危险操作 |
| destructive 危险按钮 | 底 Dark `#D65A5A` / Light `#C94F4F`（底色与 hover 是登记的分主题例外，`-fg` 固定白），字 `#ffffff`，hover Dark `#BE4A4A` / Light `#B24242` | — | — | — | 仅确认删除类按钮底色 |
| diff 增/删 | 增 fg `#7ee787`/`#22863a`，bg `#033a16`/`#f0fff4`；删 fg `#ff7b72`/`#b31d28`，bg `#67060c`/`#ffeef0` | — | — | — | 提示词 diff、修订对比 |

Token 命名：`--mal-status-<语义>`（solid）、`--mal-status-<语义>-fg`、`-soft`、`-border`。

- **D-006 状态五态统一**：生成对象（资产、分镜、轨道、候选、任务）的状态呈现只有五态：`queued`（中性）/ `running`（橙）/ `awaiting`（青）/ `succeeded`（绿）/ `failed`（红）；`cancelled` 与 `stale` 用中性 `--mal-text-tertiary` + 图标区分。状态点 8px 圆形；状态 chip 为 pill，底用 `-soft`、文字用 `-fg`、左侧 8px 点用 solid。
- **D-041 状态色降饱和组**（2026-10-05 决定点 M，旧值见 `docs/designs/2026-10-05-统一UI视觉规范.md` §0.2）：上表的 running / awaiting / success / warning / danger solid、fg、destructive 为 v2 目标值，`tokens.css` 同步前以本表为目标、以 §16 记录进度；`themeTokens.test.ts` 的对比度与 ΔL 校验必须仍通过，若某值不达标，按守卫要求微调并把最终值回写本表。状态仍必须配文字或形状，不只靠颜色（§10）。
- Toast、状态 chip 的本体（底、正文、边框、关闭图标）保持中性，只有状态图标/点着色；错误内联提示例外，使用 `-soft` 底 + `-border` 1px + `-fg` 文字。
- **D-033 状态色不做层次**：状态色只出现在状态点、chip、图标、进度条、内联错误；不用于标题、行背景（danger 行背景只在确认删除对话框）、按钮（destructive 除外）。

### 2.5 媒体专用色（Tier-3，主题不可覆盖）

| Token | 值（两模式同值） | 用途 |
| --- | --- | --- |
| `--mal-media-letterbox` | `#0a0a0a` | 媒体画框底（留边色），Light 主题下也保持近黑，保证看片一致 |
| `--mal-media-scrim` | `rgb(0 0 0 / 0.55)` | 媒体上叠加的角标、控制条底 |
| `--mal-media-scrim-strong` | `rgb(0 0 0 / 0.72)` | 失败/占位态叠在缩略图上的整面遮罩 |
| `--mal-media-control-bg` | `rgb(255 255 255 / 0.92)` | 画面上的圆形控制按钮底 |
| `--mal-media-control-fg` | `#141414` | 圆形控制按钮图标 |
| `--mal-media-overlay-fg` | `#ffffff` | 角标文字、进度条已播放段 |
| `--mal-media-overlay-muted` | `rgb(255 255 255 / 0.4)` | 进度条未播放段 |
| `--mal-media-mask-fill` | `rgb(255 59 92 / 0.45)` | 图像精修：局部重绘蒙版在画面上的显示色 |
| `--mal-media-annotation` | `#ff3b5c` | 图像精修：标记重绘的笔迹、箭头与文字（tokens.css 存三元组） |
| `--mal-media-grid-line` | `rgb(255 255 255 / 0.9)` | 图像精修：宫格切分预览线与格号 |
| `--mal-overlay-modal` | Dark `rgb(0 0 0 / 0.6)` / Light `rgb(20 20 20 / 0.32)` | 对话框遮罩 |
| `--mal-overlay-lightbox` | `rgb(0 0 0 / 0.85)` | 媒体放大预览遮罩（两模式同值） |

- **D-007 画面上用固定色**：叠在媒体画面上的一切（角标、控制条、选中勾、失败遮罩）使用本节固定色，不随主题切换——画面本身不随主题变化，叠加层也不应变化。

### 2.6 登记分类色（编码类别，不编码状态）

| Token | 值 Dark / Light | 唯一作用域 |
| --- | --- | --- |
| `--mal-kind-video` | `#8B9CFF` / `#4F5FD8` | 媒体类型字形、时间线视频轨条 |
| `--mal-kind-image` | `#C69BFF` / `#8A4FD6` | 媒体类型字形、时间线图片/关键帧轨条 |
| `--mal-kind-audio` | `#4FC9A6` / `#1F8A6D` | 媒体类型字形、时间线音频轨条、波形 |
| `--mal-kind-text` | `#D6B35A` / `#8C6A12` | 时间线字幕轨条、文本类资产字形 |
| `--mal-kind-reference` | `#9CA3AF` / `#6B7280` | 引用/参考素材字形 |

分类色只允许用在 14px 以下的类型字形、时间线轨条填充与其图例；不得用于行背景、按钮、状态、标题。资产类型（人物/场景/道具）不着色，用图标与文字区分。

### 2.7 禁止项

- 禁止 Tailwind 原色类（`text-red-400`、`bg-emerald-900`、`border-amber-500`、`text-zinc-500` 等全部色板）、hex/rgb 字面量、`bg-[#x] dark:bg-[#y]` 成对硬编码。
- 禁止用透明度模拟新颜色层（`bg-white/5` 这类）作为长期方案；存量迁移到对应 slot。例外：`--mal-*` token 自身带 alpha 修饰（`bg-status-danger/10`）允许。
- `text-white` 只允许在媒体叠加层（§7，改用语义名 `text-overlay-fg`）与 destructive 按钮；其余处用 `text-cta-fg` 或 `text-fg-heading`。
- 新语义色、分类色、品牌面必须先登记到本节或 §12，再使用。

## 3. 字体与文字

### 3.1 字族（四角色，D-043～D-049）

> 2026-10-05 修订：字体统一与展示字族。完整设计、批复与决定点见 [设计记录](../designs/2026-10-05-字体统一与展示字族.md)；下列条文与其逐条对应，数值与文件清单以 `scripts/fonts/manifest.json` 与 `globals.css` 为准。

| 角色 | Token | 字族栈 | 用途 |
| --- | --- | --- | --- |
| UI | `--font-ui` | MAL Inter → MAL Noto Sans SC → MAL Noto Sans JP → 系统 sans → PingFang SC / Microsoft YaHei | 全部 chrome、表格、控件、状态、数值、组件标题（h2 / h3）、对话框标题 |
| 展示 | `--font-display` | MAL EB Garamond → MAL Noto Serif SC → 系统衬线 | 仅限 D-043 封闭清单的 6 个位置 |
| 内容 | `--font-content` | MAL EB Garamond → MAL Noto Serif SC → 系统宋体 | 生成的叙事文本：小说正文、剧本、故事圣经、章节摘要、Agent 长回答（经 `.result-content`） |
| 等宽 | `--font-mono` | MAL JetBrains Mono → 系统等宽 | 代码、提示词原文、路径、ID、时间码 |

- 内容字族只用于「阅读型生成内容」；标题、表格、控件、提示词编辑器一律 UI 字族（D-043 清单内的展示位置除外）。
- 数值（时长、分辨率、计数、价格、时间码）一律加 `tabular-nums`。
- **D-043 展示字族只用于登记位置**：设计 §1「展示」行登记的 6 个位置是封闭清单——创作首页 hero 标题与空间标题、字标（rail / 侧栏 / 登录页的品牌名 `Muvka` / `幕咔`）、`.page-title`、`.empty-state-title`；组件标题、卡片标题、表格表头、按钮、输入框一律不得使用 `--font-display`（守卫 `raw-font-family` + 自审）。品牌面（§12）内 `.creation-hero-title` 保留既有渐变字与字距，只换字族。展示字重只用 500 / 600，不用 700。展示字族与内容字族共用文件，`@font-face` 的 `font-family` 名不新增。
- **D-044 CJK 子集与回退**：Noto Sans SC / JP 与思源宋体按 manifest 子集化——必含字典（`dictionaries.ts` 三语块）、`glossary.json`、`packages/shared` 枚举展示名的全部字符；SC 加 GB2312 一级汉字与 CJK / 全角标点，JP 加常用汉字与假名；思源宋体含 SC 常用与 JP 常用（常用汉字 + 假名，`unicode-range` 含 `U+3000-30FF`）；`unicode-range` 分流（无衬线族的假名只指向 JP 文件，汉字块 SC 在前、JP 兜底，拉丁码位不进 CJK 文件）。体积上限：单文件 ≤ 1.2MB、`public/fonts` 总计 ≤ 5MB，超限先缩子集。子集之外的字符（用户项目名、小说正文的生僻字）回退系统字体，是有意取舍，不视为缺陷。
- **D-045 一文件一字重**：`@font-face` 一份文件对应一个 `font-weight` 单值，不再用 `300 600` 范围伪加粗。文件：Inter 400 / 500 / 600（另有 400 扩展拉丁补充）、EB Garamond 400 / 500 / 600、Noto Sans SC / JP 400 / 500、思源宋体 400、JetBrains Mono 400；没有真实文件的字重（如 CJK 600）由相邻字重伪加粗，范围声明只允许用于此并必须注释说明。
- **D-046 字体管线**：`scripts/fonts/manifest.json`（每份输出的来源、授权、`sha256`、子集、`unicodeRange`）+ `scripts/fonts/build-fonts.mjs`（`pnpm fonts:build`）+ 生成的 `apps/web/public/fonts/LICENSES.md`。依赖 Python 3 + `fonttools` + `brotli`（见 `docs/dev-rules/environment-setup.md`）。产物入库，字体构建只在改 manifest 时手动运行，**不进** `pnpm validate`。
- **D-047 字体守卫**：`typographyStyle.test.ts`（四个 token 存在、栈内每个 `MAL *` 字族有 `@font-face`、`@font-face` 只引 `/fonts/*.woff2` 且带 `font-display: swap`、`font-weight` 单值、`.page-title` / `.empty-state-title` 用 `var(--font-display)`）；`resultVisualSystem.test.ts` 的 `@font-face` 份数由 manifest 驱动；`fontManifest.test.ts`；`designSystemDiscipline.test.ts` 的 `raw-font-family` 规则（基线 0）。见 §13.1。
- **D-048 控件与残留**：`globals.css` 基线层 `button, input, select, textarea, optgroup { font: inherit; }`，原语类不得写出与 token 不同的字族值；`apps/web/src/lib/client/documentBadge.ts` 的 canvas 文字读取 `--font-ui` 计算值，取不到才回退 `sans-serif`；`apps/web/src/middleware.ts` 试用期结束页的 `system-ui` 登记豁免（§13.3）；Tailwind `font-sans`（映射 `--font-ui`，语义为「等宽块里切回 UI 字族」）保留。
- **D-049 字体视觉证据**：字体相关改动的验收对登录页、创作首页、项目列表、任一阶段页（PageToolbar 标题 + 空态标题）采集 Dark / Light × en / zh / ja 截图，并在 playwright 里断言 `document.fonts.check` 四项为 true（`500 16px "MAL Inter"`、`400 16px "MAL Noto Sans SC"`、`400 16px "MAL Noto Sans JP"`、`600 20px "MAL EB Garamond"`），记录 `getComputedStyle(h1).fontFamily`。采集方式见设计记录 §7。

### 3.2 字号白名单（D-008）与角色表（D-034）

| Token 类 | px | 角色 | 行高（无单位） |
| --- | --- | --- | --- |
| `text-10` | 10 | 微标签（非阅读）：画面角标、键帽、轨道名 | 1.2 |
| `text-11` | 11 | 辅助：表格次要列、时间戳、chip 计数 | 1.35 |
| `text-12` | 12 | 最小阅读字号：metadata、表格正文（密集）、提示 | 1.4 |
| `text-13` | 13 | 控件默认：按钮、输入、菜单项、tab、表格正文 | 1.4 |
| `text-14` | 14 | 正文（UI）、表单字段、对话框描述 | 1.45 |
| `text-15` | 15 | 阅读正文（内容字族，紧凑） | 1.6 |
| `text-16` | 16 | 阅读正文（内容字族，默认）；移动端输入框（防止 iOS 缩放） | 1.65 |
| `text-18` | 18 | 区块标题、对话框标题 | 1.35 |
| `text-20` | 20 | 页面标题 | 1.3 |
| `text-24` | 24 | 空态标题、关键数值 | 1.25 |
| `text-28` | 28 | 页面级大数值（交付统计等），极少用 | 1.2 |

- 允许的写法：`text-10…text-28` token 类（映射 `--text-<n>` 变量）。存量 `text-xs/sm/base/lg`（=12/14/16/18）视为等值收编，在迁移中退役（§16，守卫规则 `legacy-text-scale`）；新代码不得使用。
- 禁止：任意值 `text-[Npx]`（含 9px）、`text-xl` 及以上语义档、`text-<n>` 搭配固定 px 行高（`leading-[18px]`），行高一律无单位或 `leading-tight/snug/normal/relaxed`。
- 品牌面（§12）的 Hero 标题可用 `clamp()`，仅限登记文件。

**角色表（D-034）**：写文字先选角色，再整行照抄字号、字重、行高、颜色。

| 角色 | Token | px | 字重 | 行高 | 颜色默认 | 用在 |
| --- | --- | --- | --- | --- | --- | --- |
| 页面标题 | `text-20` | 20 | 500 | 1.3 | heading | 每页一个（`Projects`、项目名） |
| 区块标题 / 对话框标题 | `text-18` | 18 | 500 | 1.35 | heading | 卡片组标题、对话框标题 |
| 大数值 | `text-24` / `text-28` | 24 / 28 | 600 | 1.25 / 1.2 | heading | 空态标题、统计卡关键数值（28 极少用） |
| 正文（UI） | `text-14` | 14 | 400 | 1.45 | primary | 表单字段、对话框描述、说明段落 |
| 控件默认 | `text-13` | 13 | 500（按钮 / tab）或 400（输入 / 菜单） | 1.4 | primary | 按钮、输入、菜单项、tab、表格正文 |
| 最小阅读 | `text-12` | 12 | 400 | 1.4 | secondary / tertiary | metadata、密集表格正文、字段说明 |
| 辅助 | `text-11` | 11 | 500 | 1.35 | tertiary | 表格次要列、时间戳、chip 计数、状态 chip 文字 |
| 微标签 | `text-10` | 10 | 600 | 1.2 | overlay-fg / tertiary | 画面角标、键帽、轨道名（非阅读） |
| 阅读正文（内容字族） | `text-16`（紧凑 `text-15`） | 16 / 15 | 400 | 1.65 / 1.6 | primary | 小说、剧本、故事圣经；移动端输入框 16 防缩放 |

- **D-034 角色先于字号**：写文字先选角色（页面标题 / 区块标题 / 正文 / 控件 / metadata / 辅助 / 微标签），再整行照抄字号、字重、行高、颜色；角色是否选对靠自审，字号 / 字重白名单靠守卫。

### 3.3 字重阶梯（D-009）

| 档 | 用途 |
| --- | --- |
| 400 `font-normal` | 阅读正文、表格正文、代码、输入、菜单项 |
| 500 `font-medium` | UI 默认强调：按钮、标题、tab、选中项、表头、chip |
| 600 `font-semibold` | 限量：关键数值（统计卡）、状态徽标文字、画面角标；新增须在代码旁说明为什么 500 不够 |
| 700 `font-bold` | 仅 Markdown 内容 `<strong>`（`.markdown-view`、`.result-content`） |

- 中文层级不靠 600/700 区分（CJK 回退字体会伪粗），靠字号与颜色。
- 禁止 `font-light`、`font-extrabold`、`font-black` 及任意字重。

### 3.4 文字规范（微文案）

- 动作 = 动词 + 宾语：「生成视频」「删除分镜」「导出成片」；禁止裸「确定」「提交」「OK」。确认弹窗主按钮必带宾语。
- 进行中 = 「正在…」+ 省略号 `…`：「正在生成…」「正在上传 3/8…」。
- 结果写出对象，不说「成功」：「视频已生成」「3 个候选已下载」。
- 错误 = 发生了什么 + 下一步：「视频生成失败：模型超时。可重试或换一个模型。」
- 空态指向第一个动作：「还没有分镜 — 从剧本生成分镜表」。
- 三语言（zh/en/ja）键齐平；英文按钮/标题 Title Case、正文 sentence case、用 `…` 与弯引号；中文无句末句号（toast、label）；中文「请」可保留。
- 数值格式（D-010）：时长 `m:ss`（≥1 小时 `h:mm:ss`），chip 内秒数写 `8s`；分辨率 `720p` / `1080p` / 像素 `1280×720`（全角乘号 `×`，两侧无空格）；比例 `16:9`（半角冒号无空格）；文件大小 `12.4 MB`；帧率 `24 fps`；价格/点数用千分位。
- 可选中性：生成内容、提示词、日志可选中；按钮、chip、状态、角标、表头 `select-none`（细则见 §15.1）。
- 文案语气、多语言写法与术语门禁的完整规则见 §14。

### 3.5 排版细则（v2 新增）

- 行长：阅读型内容最大 `72ch`（约 720px）；表单说明 ≤ 60ch。
- 对齐：文字左对齐；数值列右对齐；表头与单元格同对齐；居中只用于空态与居中卡。
- 大写：英文微标签可 `uppercase` + `tracking-wide`（0.5px）；中文、日文永不大写。
- 截断：单行 `truncate` + `title` 完整值；多行 `line-clamp-2/3`；按钮文字永不换行（`whitespace-nowrap`）。
- 段落：相邻段落 `gap 8`；标题与正文 `gap 6`；区块间 `gap 16/24`。

## 4. 间距、尺寸与布局

### 4.1 间距阶梯

`2, 4, 6, 8, 10, 12, 16, 20, 24, 32, 40, 48` px（Tailwind `0.5, 1, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10, 12`）。禁止 `px-[13px]` 等任意间距；`2` 仅用于图标与文字的光学微调。

| 场景 | 值 |
| --- | --- |
| 页面内边距 | desktop/laptop 24；tablet 20；mobile 16 |
| 卡片内边距 | 16（密集卡 12） |
| 对话框内边距 | 20；标题与正文间 12；正文与按钮行 20 |
| 表格单元 | 水平 12，垂直 8（密集 6） |
| 按钮组间距 | 8 |
| 表单字段间距 | 16；label 与控件 6 |
| 图标与文字 | 6 |
| 列表行（可点） | 高 36（密集 32），水平 12 |

### 4.2 控件高度

| 尺寸 | 高 | 水平内边距 | 字号 | 用途 |
| --- | --- | --- | --- | --- |
| xs | 24 | 10 | 12 | 表格行内操作、画面叠加按钮（桌面） |
| sm | 28 | 12 | 13 | 工具栏、密集卡操作、分段控件选项 |
| md | 32 | 16（输入 12） | 13 | 默认按钮、单行输入、select、tab |
| lg | 36 | 20 | 13 | 对话框按钮、首要表单 |
| touch | 44 | — | 14 | mobile 档的一切可点目标（可见尺寸可更小，热区补足 44） |

按钮与输入同高配对（md↔md）。首页 composer 规格 chip 已定为 44（触控与桌面一致），保留登记。

### 4.3 布局结构

- 全窗三区：侧栏（`AppSidebar` 展开 240 / 收起 56；创作首页会话栏 232/248）+ 内容区 + 可选检查器（overlay 360，mobile 为底部面板）。
- 内容宽度：阅读型（小说、剧本、故事圣经）最大 `72ch`（约 720px）居中；普通表单最大 640；设置工作台最大 1040；对话框见 §5.6；表格、画布、制作工作台满幅。
- 画布、时间线、媒体网格满幅，不设最大宽度。

### 4.4 层级 z-index

沿用 `globals.css` 既有 `.z-content / .z-sticky / .z-overlay / .z-drawer / .z-menu / .z-modal` 六档；新组件不写数字 z-index；弹窗内的菜单/提示必须高于弹窗。

### 4.5 页面模板（D-035，v2 新增）

每个页面先选模板，再填内容；不新造第六种。

| 模板 | 结构 | 用在 | 宽度约束 |
| --- | --- | --- | --- |
| **全窗工作台** | `AppSidebar`（展开 240 / 收起 56）+ 顶部工具行（高 48，1px 下边）+ 内容区 + 可选检查器（overlay 360；mobile 底部面板） | 项目各阶段页（novel / script / production / assets / tasks / agent / skills / delivery / promo_batch） | 内容区满幅；表单型内容最大 640 |
| **画布 / 时间线满幅** | 侧栏 + 工具条（浮层 pill，`--mal-raised` + `shadow-menu`）+ 画布满幅 + 检查器 overlay | canvas / branch_map | 不设最大宽度，容器内平移 |
| **阅读页** | 侧栏 + 大纲栏（`OutlineSidebar` 240）+ 阅读列 `max-w-[72ch]` 居中 + 流式输出区 | novel 阅读、剧本阅读、故事圣经 | 72ch |
| **设置工作台** | 侧栏 + 设置分区导航（200）+ 内容 `max-w-[1040px]`（四类共享外框） | SettingsModal / 连接工作台 / 技能路由 | 1040 |
| **居中卡** | `--mal-surface` 页 + 单张 `--mal-panel` 卡（最大 420；表单 460）居中 | 登录、空态卡、错误页 | 420 / 460 |

- **D-035 页面先选模板**：上表是仅有的五种页面模板，新页面必须归入其一，不新造第六种；创作首页是登记品牌面（§12），使用自己的 shell 几何（232/248/360/880/44），不套模板。
- 顶部工具行只放：页面标题（`text-20`）、阶段 tab 或 `EpisodeSelect`、右侧动作组（最多 1 CTA + 2 secondary + 溢出菜单）。

## 5. 组件

写法：每个组件一块 key-value；`impl` 指向 `globals.css` 原语类或组件文件；状态行覆盖 default / hover / pressed / selected / focus / disabled / loading。未列出的组件按最接近的一块推导，并在首次使用时补登记。

### 5.1 圆角（D-011）

两步裁决：先查登记形状，再用三档。

**登记形状（优先）**

| 成员 | 覆盖的可见层 | 圆角 |
| --- | --- | --- |
| `keycap` | 快捷键键帽 | 4 |
| `media-thumb-micro` | ≤40px 的媒体微缩略图（引用 token、@提及 chip 内图、轨道片段首帧） | 4 |
| `timeline-clip` | 时间线上的片段条 | 2 |
| `waveform-bar` | 音频波形柱 | 0 |
| `status-cell` | 批量进度格、覆盖矩阵格 | 2 |
| `aspect-glyph` | 比例示意框（§7.2） | 2 |

**三档（普通控件）**

| 档 | 值 | 适用 |
| --- | --- | --- |
| pill | `9999px`（`rounded-full`） | 按钮、tab、单行输入、select 触发器、chip、badge、状态 chip、分段控件、图标按钮 |
| container | `12px`（`rounded-xl`） | 卡片、面板、对话框、菜单面板、代码块、独立媒体画框 |
| inner | `8px`（`rounded-lg`） | textarea、菜单/下拉选项行高亮、容器内的媒体画框与小格 |

- 禁止 `rounded`、`rounded-sm`、`rounded-md`（6px）、`rounded-2xl` 及以上、任意值；存量 `rounded-md` 按角色迁到 pill/inner/container。
- 圆形（`rounded-full` 的正方形）用于头像、状态点、画面上的圆形控制按钮；图标按钮的「圆形」就是 pill 档（正方形可见尺寸 + pill 圆角），不是新档位。
- 「看起来小」不是降档理由；焦点 / 选中指示是独立处理，不改变档位。
- 内层圆角必须小于外层：12 的容器里放 8 的媒体画框；画框里的角标用 pill。

### 5.2 按钮

```
button/primary  (反相中性 CTA，每视图一个)
  fill      --mal-cta-bg        #f2f2f2 / #1a1a1a
  text      --mal-cta-fg        #141414 / #fafafa
  border    none
  radius    pill
  height    md 32 (xs 24 / sm 28 / lg 36)
  padding   0 16 (xs 10 / sm 12 / lg 20)
  type      text-13 / 500；xs text-12
  hover     --mal-cta-hover    换色不改透明度
  pressed   --mal-cta-pressed
  focus     2px --mal-focus-ring，outline-offset 2
  disabled  opacity .5，cursor not-allowed（保留可聚焦解释，aria-disabled）
  loading   文字保留宽度，左侧 14 spinner（transform-only）；aria-busy="true"，禁止重复提交
  impl      .btn

button/secondary  (灰 pill，默认次要动作)
  fill      --mal-chip          #2c2c2c / #e5e5e5
  text      --mal-text-primary
  hover     --mal-hover-on-panel
  pressed   --mal-border
  其余同 primary
  impl      .btn.btn-secondary

button/outline  (透明描边)
  fill      transparent
  border    1px --mal-border
  text      --mal-text-primary
  hover     --mal-hover
  impl      .btn.btn-outline

button/ghost  (三级，工具栏与行内动作)
  fill      transparent；border 1px transparent（占位，避免 hover 重排）
  text      --mal-text-secondary
  hover     fill --mal-hover，text --mal-text-primary
  height    md 32 / sm 28（padding 10）/ xs 24（padding 8）
  impl      .btn-ghost

button/danger  (仅确认删除类)
  fill      --mal-status-destructive  #D65A5A（Light #C94F4F）
  text      #ffffff（登记例外）
  hover     --mal-status-destructive-hover
  impl      .btn.btn-danger

button/icon  (图标按钮，圆形 = pill)
  size      可见 28 / 32；热区 ≥ 44（mobile 必须）
  icon      14 / 16，stroke 2
  text      --mal-text-secondary → hover --mal-text-primary + 1px --mal-border
  a11y      必须 aria-label + 可见 Tip（§15.4）；文案描述下一步会发生什么（「展开侧栏」而非「切换侧栏」）
  impl      .btn-icon
```

规则：同一行按钮同一尺寸；主次顺序从右到左（CTA 最右）；图标 + 文字 `gap 6`（图标 14 配 sm/md，16 配 lg）；禁止两个 CTA 并列；禁止用 outline 当 CTA；`.btn-ghost` 是正式纳入尺寸阶梯的三级按钮。

### 5.3 输入

```
input/single-line
  fill      --mal-panel
  border    1px --mal-border；hover --mal-border-strong；focus --mal-accent + 焦点环
  radius    pill
  height    32（lg 36；mobile 44 且字号 16）
  padding   0 12
  type      text-13 / 400；placeholder --mal-text-placeholder
  error     border --mal-status-danger-border；下方 .field-error text-12 --mal-status-danger-fg
  disabled  opacity .5
  impl      .input

input/textarea
  radius    8（永远不做 pill）
  padding   7 12；line-height 1.45；min-height 3 行（自动增高到 12 行后内部滚动）
  impl      textarea.input / .textarea

select/trigger   同 input/single-line + 右侧 14 chevron（--mal-text-secondary）
select/menu      见 §5.4 popover/menu；宽度绑定触发器宽度

input/composer（首页与制作页提示词输入）
  容器      --mal-panel，border 1px，radius 12，padding 16
  文本区    textarea 无边，text-14，min 3 行
  底栏      规格 chip 行（pill 44 首页 / 32 制作页）+ 右侧 CTA（圆形 36，图标 16）
  提交      Enter 提交、Shift+Enter 换行、IME 组字不提交（§15.3）
```

- label：`text-12 / 500 --mal-text-secondary`，与控件 `gap 6`；字段说明 `text-12 --mal-text-tertiary`；必填不加星号，用「必填」文案或禁用提交。
- 搜索框：pill + 左侧 14px 搜索图标 + 右侧清除按钮。
- mobile 档所有输入字号 16，避免 iOS 聚焦缩放。

### 5.4 选择器与菜单

```
popover/menu
  fill      --mal-raised；border 1px；radius 12；padding 6；shadow --mal-shadow-menu
  行        高 32；padding 0 10；radius 8；hover --mal-hover-on-panel；text-13
  分组      1px --mal-border，上下 margin 4；分组标题 text-11 tertiary uppercase
  宽度      绑定触发器宽度（select）或内容自适应（上下文菜单，min 180）
  impl      .panel-popover / .popover
```

- 触发器同 §5.3 的 `select/trigger`（pill + 当前值 + chevron 14）。
- 选中 = 右侧 14px ✓ + `font-medium`，不另铺色；选项顺序按所属目录排列，媒体规格顺序见 §7.1。

### 5.5 Tab 与分段控件

```
tab
  frame     pill；padding 6 12；text-13
  rest      text --mal-text-secondary，fill transparent
  hover     text --mal-text-primary
  active    fill --mal-chip，text --mal-text-heading，500
  容器      横排 gap 4，下方 1px --mal-border（页面级 tab）；卡内 tab 无下边
  impl      .tab / .tab-active

segmented
  轨道      --mal-chip，pill，padding 2，gap 2
  选项      pill，min-height 28，padding 0 12，text-13，text-secondary
  selected  fill --mal-raised + 1px --mal-border，text-heading，500；plate 滑动 --motion-base / ease-move
  a11y      radiogroup 或 tablist 语义，方向键切换
  impl      .segmented / .segmented-option
```

### 5.6 对话框与抽屉

```
dialog
  遮罩      --mal-overlay-modal
  容器      --mal-raised；border 1px；radius 12；padding 20；shadow --mal-shadow-modal
  宽        确认 400；带表单 460（min(460px, 100vw-32px)）；多段表单 600（主体可滚动 ≤ 88vh）
  标题      text-18 / 500 heading；正文 text-14 secondary，可 pre-wrap
  按钮行    右对齐 gap 8；主 = CTA 或 danger；次 = outline；可放弃的对话框用底部「取消」+ Esc + 遮罩关闭，不放右上角 ×；确认类不因点遮罩关闭
  焦点      打开时表单聚焦首个输入，确认框聚焦「取消」；关闭回到触发元素
  impl      components/ConfirmDialog.tsx + useModalDialog.ts

inspector/drawer
  宽        360（overlay）；mobile 底部面板（抓手 4×36，默认 60dvh，最高 92dvh）
  fill      --mal-raised；左边 1px；shadow --mal-shadow-drawer
  头        高 48：标题 text-14 / 500 + 右侧关闭 icon 按钮
  正文      分区 gap 16；每区标题 text-11 tertiary uppercase
```

- 实现统一复用 `useModalDialog` 与 `ConfirmDialog`，不再新造平行对话框。
- 设置工作台例外（模板见 §4.5）：外框 `min(1040px, 100vw - 32px)`，窄屏横置导航、外框最高 `92dvh`；连接工作台字段为 42px 高、8px 圆角，按分区垂直排列。
- 图像精修工作台例外（与设置工作台同类）：外框 `min(1040px, 100vw - 32px)`、最高 `92dvh`，左舞台右参数栏（参数栏宽 320）；mobile 档（< 768）舞台在上、参数在下、满宽。外壳只用 Tier-1/2 token，舞台上的蒙版、标记、宫格线与角标只用 §2.5 的媒体固定色，两模式同值。
- 媒体放大预览（lightbox）例外：保留右上角 × 与 Esc，点遮罩关闭。

### 5.7 卡片、表格、列表

```
card/panel
  fill      --mal-panel；border 1px --mal-border；radius 12；padding 16（密集 12）
  hover     （可点卡）border --mal-border-strong；不加阴影、不位移
  selected  border --mal-accent；可叠 --mal-accent-soft 底（拖放目标）
  impl      .panel

table
  表头      高 32；text-11 / 500 tertiary uppercase；下 1px --mal-border；sticky
  行        高 36（密集 32）；水平 12 垂直 8；hover --mal-hover；selected --mal-accent-soft
  分隔      行间 1px --mal-border（密集表可省，用斑马底 --mal-panel/surface 交替禁止）
  数值列    右对齐 tabular-nums；状态列 StateChip；操作列 ghost xs 按钮，hover 才显示（`@media (hover:none)` 常显）
  mobile    改为卡片列表（每行一卡）

list/row（侧栏、会话栏、资产列表）
  高        36；padding 0 12；radius 8（容器内）；text-13
  selected  --mal-chip + text-heading；左侧 2px 指示条只用于会话栏（登记）
  metadata  右侧 text-11 tertiary；计数 badge
```

- 表格不画竖线；含媒体缩略图的行按缩略图档位（§7.3）撑高，不压缩缩略图。

### 5.8 反馈

```
toast
  frame     pill（单行）/ 容器 12（多行）；fill --mal-raised；border 1px；shadow --mal-shadow-menu
  图标      左侧 16 状态图标着色（success / warning / danger / info=accent），本体中性
  位置      右下 16；堆叠 gap 8；hover / focus 暂停自动消失（--motion-toast-life 5s）
  撤销      可撤销动作带 ghost 按钮「撤销」（§15.5）
  impl      components/feedback/FeedbackToast.tsx

empty-state
  容器      居中；padding 48 24；gap 8；max-w 360
  图标      24 --mal-text-tertiary（lucide 线性）
  标题      text-16 / 500 heading；描述 text-13 secondary
  动作      一个 secondary 按钮指向第一个动作（「从剧本生成分镜表」）；不放 CTA
  impl      components/workflow/EmptyState.tsx / .empty-state

loading
  页面级    StageLoadingShell：骨架块 --mal-chip，radius 8，无动画（默认不做 loading 态，本地数据先行）
  局部      200ms 后才显示 14 spinner；按钮 loading 见 §5.2
  流式      「正在生成…」+ 已用时，在首 token 前可见

error（内联）
  frame     --mal-status-danger-soft 底 + 1px -border + -fg 文字；radius 8；padding 8 12；text-13
  内容      发生了什么 + 下一步（§14）；可重试时右侧 ghost xs「重试」
  页面级    ErrorPage：居中卡 + 错误 code 用 mono text-12 tertiary
```

- spinner：14/16/20，线性旋转 1000ms，reduced-motion 下静止。

### 5.9 Chip、徽标与状态（v2 新增）

```
chip/tag
  frame     pill；padding 2 8；text-11 / 500
  fill      --mal-chip；text --mal-text-primary
  removable 右侧 12 × 图标，热区 24
  impl      .chip

chip/spec（composer 规格 chip：比例 / 时长 / 分辨率 / 模型）
  frame     pill；高 32（首页 44）；padding 0 12；text-13 / 500
  fill      --mal-chip；selected --mal-accent-soft + text --mal-accent-fg
  图标      左侧 14（AspectGlyph 等），gap 6

status-chip（StateChip）
  frame     pill；高 22；padding 0 8 0 6；text-11 / 500
  fill      <状态>-soft；text <状态>-fg；左侧 8 圆点 solid
  running   圆点呼吸（opacity，--motion-breathe-cycle）或 12 spinner
  neutral   fill --mal-chip，text --mal-text-tertiary（queued / cancelled / stale）
  impl      components/StateChip.tsx

badge/count
  frame     pill；min-width 18；高 18；text-10 / 600；fill --mal-chip；text tertiary
  注意      不用状态色；未读 / 待处理用 --mal-accent 底 + 白字（信息语义，登记）
```

### 5.10 媒体卡（v2 新增）

媒体画框档位 F0–F3、叠加层、播放控制、状态呈现按 §7.3–§7.8 执行，不在本节复制；卡片外框按 §5.7 `card/panel`。

### 5.11 侧栏与顶部工具行（v2 新增）

```
app-sidebar
  宽        展开 240 / 收起 56；1px 右边
  品牌位    logo 原色（登记品牌面）
  项        高 36；图标 16 + text-13；selected --mal-chip + heading；hover --mal-hover
  分组      标题 text-11 tertiary uppercase，上 margin 16
  底部      AccountDock：头像 28 + 名字 text-13 + 角色 text-10 tertiary；偏好入口遵守 §11.3（PREF-001）
  impl      components/shell/AppSidebar.tsx / AccountDock.tsx

toolbar（顶部工具行）
  高        48；padding 0 24（mobile 16）；下 1px --mal-border
  左        页面标题 text-20 / 500 或 阶段 tab
  右        动作组 gap 8：最多 1 CTA + 2 secondary/ghost + 溢出菜单（icon 按钮）
```

## 6. 深度与动效

### 6.1 深度三级 + 登记阴影

| 级 | 处理 | 用在 |
| --- | --- | --- |
| Flat | 无边无影 | surface 背景、大多数内容 |
| Bordered | 1px `--mal-border` | 卡片、代码块、分隔、区块轮廓 |
| Lifted | `--mal-raised` 底 + 1px 边 | 浮层、对话框、检查器 |

- Lifted 级的浮层才可叠加 §6.3 的登记阴影（菜单 / popover / toast、对话框、抽屉三个）；工作区其余一律零阴影（D-003）。Refactoring UI 的「阴影层级」在本仓由色阶层级（Flat / Bordered / Lifted）承担（D-026）。

### 6.2 动效 token（D-012）

| Token | 值 | 用途 |
| --- | --- | --- |
| `--motion-instant` | 80ms | hover 反馈、轻浮层退出 |
| `--motion-fast` | 150ms | 颜色/透明度变化、轻浮层进入 |
| `--motion-base` | 200ms | 展开收起、分段 plate、抽屉 |
| `--motion-enter` | 250ms | 对话框/lightbox 进入 |
| `--motion-exit` | 150ms | 对话框/lightbox 退出 |
| `--motion-ease-out` | `cubic-bezier(0.16, 1, 0.3, 1)` | 进入 |
| `--motion-ease-in` | `cubic-bezier(0.4, 0, 1, 1)` | 退出 |
| `--motion-ease-move` | `cubic-bezier(0.4, 0, 0.2, 1)` | 位移/尺寸 |
| `--motion-spinner-cycle` | 1000ms | spinner 整圈 |
| `--motion-breathe-cycle` | 1600ms | 生成中状态点/图标呼吸（透明度 1→0.45→1） |
| `--motion-toast-life` | 5000ms | 一次性校验提示的存续时长（含淡出），不是交互档位 |

- 轻浮层：进入 opacity + scale 0.97→1（fast/ease-out），退出只淡出（instant/ease-in）。对话框：进入 250ms opacity + scale 0.96→1，退出 150ms。
- 持续动画只动 `transform`/`opacity`，且挂在 HTML 元素上（SVG 静止）；所有 keyframes 必须写进 `prefers-reduced-motion` 降级块。
- 禁止：`transition-all`、弹跳、视差、循环装饰、硬编码时长与 cubic-bezier、打字机逐字动画。拖拽跟手不加缓动。
- 登记例外：创作首页 Hero 标题光扫、composer 渐变描边（§12，reduced-motion 下静止）。

### 6.3 登记阴影（Tier-3）

| Token | Dark | Light | 用途 |
| --- | --- | --- | --- |
| `--mal-shadow-menu` | `0 8px 24px rgb(0 0 0 / .45)` | `0 8px 24px rgb(0 0 0 / .12)` | 菜单、popover、toast |
| `--mal-shadow-modal` | `0 24px 64px rgb(0 0 0 / .55)` | `0 24px 64px rgb(0 0 0 / .18)` | 对话框、lightbox 容器 |
| `--mal-shadow-drawer` | `-12px 0 32px rgb(0 0 0 / .35)` | `-12px 0 32px rgb(0 0 0 / .10)` | 右侧抽屉/检查器 |

其余 `shadow-*` 类禁止；焦点环不是阴影（用 `outline`）。

## 7. 媒体系统（音视频专属）

### 7.1 比例与分辨率目录（D-013）

唯一数值源：`packages/shared/src/mediaFormat.ts`（新建）。所有比例选择器、规格 chip、项目设置、交付档位按下表顺序排列；模型能力只做过滤，不改变相对顺序。创作规格面板按用户提供的目标界面优先展示宽银幕、横屏、传统横版、方形、竖版与竖屏。

| 序 | 比例 | 名称（zh / en） | 典型场景 | 480p | 720p（默认） | 1080p |
| --- | --- | --- | --- | --- | --- | --- |
| 1 | `21:9` | 宽银幕 / Cinema | 电影感片头、横幅 | 1120×480 | 1680×720 | 2520×1080 |
| 2 | `16:9` | 横屏 / Landscape | 横屏剧集、宣传片、资产设定图 | 854×480 | 1280×720 | 1920×1080 |
| 3 | `4:3` | 传统横版 / Classic | 传统屏幕、复古风格 | 640×480 | 960×720 | 1440×1080 |
| 4 | `1:1` | 方形 / Square | 信息流、封面、头像类资产 | 480×480 | 720×720 | 1080×1080 |
| 5 | `3:4` | 竖版 / Tall | 图文平台竖图、角色立绘 | 480×640 | 720×960 | 1080×1440 |
| 6 | `9:16` | 竖屏 / Portrait | 竖屏短剧、短视频平台（项目默认） | 480×854 | 720×1280 | 1080×1920 |
| 7 | `2:3` | 竖版 / Tall | 长图与竖版插画 | 480×720 | 720×1080 | 1080×1620 |
| 8 | `3:2` | 横版 / Classic | 摄影与横版插画 | 720×480 | 1080×720 | 1620×1080 |
| — | `adaptive` | 跟随输入 / Match input | 图生视频时由首帧决定 | — | — | — |

- `adaptive` 只在模型能力声明为 adaptive 的模式中出现，且保持现有行为：排在首位（它是图生视频的推荐默认）；其余固定比例按上表排序。
- 通用分辨率目录排序：`480p` → `720p` → `1080p` → `768P` → `1K` → `1.5K` → `2K` → `4K`。像素表之外的厂商档不推算像素。图片规格面板无投影时用 K 档 `1K/2K/4K`（默认 2K）。视频规格面板与工具条必须遵守下列固定裁决，通用目录排序不授权展示额外视频档位。

#### VIDEO-RES-001 视频规格三档（用户固定裁决，2026-10-07）

- **[HARD]** 视频生成规格面板只允许依次显示 **480P、720P、1080P** 三个分辨率按钮；工具条使用同一产品档映射。禁止显示或追加 768P、2K、4K、图片 K 档前缀或厂商实现说明。历史异常值不得作为第四个按钮追加；模型不支持的固定档禁用。
- 产品档与原生参数由 `creationComposerModel.ts` 统一映射：480P → 480p；720P → 优先 720p、兼容 768P；1080P → 优先 1080p、兼容 2K。大小写无关，提交保留目录原生值，时长仍按原生值校验。产品档不是对厂商实际像素尺寸的重新标注；不修改能力声明、provider 或历史配方。
- **禁止任何 agent 私自修改、绕过、删除或弱化此裁决及其测试**。历史设计、厂商原生档、新模型接入或通用排序均不构成改动授权；只有用户再次明确授权才可变更。图片 K 档不受此视频裁决影响。
- 门禁调用点：`pnpm validate` → web Vitest → `GenerationComposer.test.tsx` 的 `regression: 视频规格只能显示480P/720P/1080P（2026-10-07）`（en/zh/ja，真实目录、点击、原生提交）与 `regression: 未知视频档不追加且不支持的固定档禁用（2026-10-07）`。不得更新断言以接受未经授权的变更。
- 时长 chip 顺序：`5s` → `10s` → `8s` → `6s` → `4s` → 其他（升序）；实际可选集由模型能力决定。
- 像素值均为偶数（编码要求）；展示层只读本表，不自行推算生成比例（生成比例 owner 不变：资产用 `assetSheetAspectForType`，视频用项目/轨道比例）。

### 7.2 比例示意框 `AspectGlyph`

所有显示比例值的地方（规格 chip、比例菜单项、画框角标、项目设置）在比例文字前放一个示意框：外接 14×14 盒内，长边 14px、短边按比例（9:16 → 8×14，16:9 → 14×8，1:1 → 11×11，3:4 → 10.5×14，4:3 → 14×10.5，21:9 → 14×6），1.5px `currentColor` 描边，圆角 2（登记 `aspect-glyph`），无填充；`adaptive` 显示虚线框。组件新建于 `apps/web/src/components/media/AspectGlyph.tsx`，`aria-hidden`，比例文字仍为可访问名。

### 7.3 媒体画框档位（D-014：预览窗口一致性）

所有图片/视频预览只通过 `MediaPreview`（唯一画框 owner，遵守 2026-09-22 媒体预览布局契约）渲染，按用途选择下列五档之一；页面不得在外层再套 `aspect-ratio`。

| 档 | 名称 | 视口 | 尺寸 | 填充 | 圆角 | 使用处 |
| --- | --- | --- | --- | --- | --- | --- |
| F0 | 微缩略 | 1:1 | 24 / 32 / 40 | `cover`（识别用，非审阅） | 4（`media-thumb-micro`） | 引用 token、@提及、轨道片段首帧 |
| F1 | 对比格 | 1:1 | 72（密集表格）/ 96（候选条）/ 120（选择器网格） | `contain` + letterbox | 8 | 分镜表、候选条、资产选择器 |
| F2 | 卡片 | 集合比例 | 宽由网格列决定，见 7.4；竖幅高度上限 288（18rem） | `contain` + letterbox | 8（卡内）/ 12（独立） | 资产卡、时间线候选、制作结果、画布节点 |
| F3 | 舞台 | 媒体真实比例 | 见 7.5 公式 | `contain` | 12 | lightbox、制作页主预览、交付预览 |
| F4 | 全屏 | 真实比例 | 屏幕 | `contain`，底纯黑 | 0 | 浏览器原生全屏 |

- 审阅场景（F1–F4）永远 `contain`，禁止 `cover` 与 `object-fill`；画框底色恒为 `--mal-media-letterbox`，所以不同比例的媒体在同一集合中边缘对齐、留边一致。
- 同一集合（一个网格、一条候选条、一张表）共用一个视口比例：项目/轨道比例，或 F1 的 1:1；集合内媒体真实比例不同时靠留边吸收，不让卡片高度参差。唯一例外是画布瀑布视图，它按学习到的真实比例排布（`canvasMediaRatio.ts`）。
- 加载、空缺、生成中、失败四态使用同一画框尺寸，切换不跳动。

### 7.4 各比例在卡片网格中的列宽（F2）

网格 `grid-template-columns: repeat(auto-fill, minmax(<最小列宽>, 1fr))`，间距 16（mobile 12）。

| 集合比例 | 最小列宽 desktop | 最小列宽 mobile | 卡片画框高度（列宽 = 最小值时） |
| --- | --- | --- | --- |
| 9:16 | 168 | 140 | 299 → 受 288 上限约束时画框按 288 高、宽 162 居中 |
| 3:4 | 184 | 150 | 245 |
| 1:1 | 200 | 156 | 200 |
| 4:3 | 232 | 160 | 174 |
| 16:9 | 264 | 100%（单列） | 149 |
| 21:9 | 320 | 100%（单列） | 137 |

- 数值由 `mediaPreviewLayout.ts` 暴露 `mediaGridMinColumn(ratio, tier)`，页面不写死。
- 竖幅上限 288 保持 2026-09-22 契约（`AdaptiveMediaRail` 同一上限）。

### 7.5 舞台尺寸（F3）

```text
可用盒 = 宽 min(64rem, 94vw - 2×内边距)，高 min(72dvh, 100dvh - 标题栏 - 信息区 - 2×内边距)
画框宽 = min(可用盒宽, 真实比例 × 可用盒高)
画框高 = 画框宽 ÷ 真实比例
对话框宽 = max(22rem, 画框宽 + 2×内边距)
```

- 真实比例在媒体元数据加载前取项目/请求比例，加载后切换一次（不再抖动）。
- 信息区（标题、提示词、规格）在画框下方，独立滚动，最高 18dvh；mobile 档舞台满宽、画框高上限 `100dvh - 160px`，信息区折叠为底部面板。
- 连续浏览（上一个/下一个）时保持对话框宽度不小于上一次，避免左右跳动；键盘 ←/→ 切换，Esc 关闭。

### 7.6 画框叠加层（D-015）

画框内的叠加元素位置固定：

| 位置 | 内容 | 规格 |
| --- | --- | --- |
| 左上 | 媒体类型字形 + 比例（可选） | pill 高 20，水平 6，底 `--mal-media-scrim`，字 10/600 `--mal-media-overlay-fg`，字形 12 |
| 右上 | 状态点或选中勾 / 多选框 | 选中勾 20 圆，底 `--mal-accent`，白勾 12；状态点 8 |
| 左下 | 时长 `0:08`（视频/音频） | 同左上 pill，`tabular-nums` |
| 右下 | 放大按钮 | 24 圆，底 `--mal-media-control-bg`，图标 12 `--mal-media-control-fg`；mobile 热区 44 |
| 底部 | 视频控制条（仅 F2/F3 且无点击放大时） | 见 7.7 |

- 叠加层与画面边缘距离 6（F2）/ 8（F3）；F1 只显示右上状态与左下时长，F0 不叠加。
- 叠加层在桌面 hover/focus 时显示控制条，角标常显；`@media (hover: none)` 下常显。

### 7.7 视频播放控制（D-016）

- 控制条：画框内底部，左右各 4，高 28，pill，底 `--mal-media-scrim`，内含：播放/暂停（20 圆 `--mal-media-control-bg`，图标 12）→ 静音（同）→ 进度条 → 当前时间/总时长（10/500，F3 显示，F2 省略）。
- 进度条：轨道 4px pill，已播放 `--mal-media-overlay-fg`，未播放 `--mal-media-overlay-muted`；拇指 10×10 → hover 12×12 → 拖动 14×10；命中高 28；方向键 ±1s，Home/End。
- 全站同一时刻只播放一个视频（`GLOBAL_VIDEO_PLAYBACK_GROUP`，既有行为保留）；静音是全站开关（`useMediaSound`，既有行为保留）；默认静音，`preload="metadata"`，不自动播放；F2 悬停不自动播放。
- 音频：F2 内显示波形条（高 32，柱宽 2 间隙 1，`--mal-kind-audio`，已播放部分 100%、未播放 40% 透明度）+ 左侧 24 圆播放按钮；没有波形数据时用原生 `<audio controls>` 满宽。

### 7.8 媒体状态呈现（D-017）

| 状态 | 画框内容 | 文案 |
| --- | --- | --- |
| 未生成 | 中心 20 图标（Film/Image/Music）`--mal-text-tertiary` + 11 文字，底 `--mal-media-letterbox` | 「未生成」 |
| 排队 | 同上 + 中性 8 点 | 「排队中」 |
| 生成中 | 同上，图标换 8 橙点呼吸 + 画框底边 2px 橙色进度（有进度时确定进度，无进度时静止 30% 宽）| 「正在生成…」+ 已用时 `0:42` |
| 加载中（媒体已存在） | 200ms 后显示 14 spinner（白，`--mal-media-scrim` 圆底） | 无文字 |
| 失败 | 不挂载任何媒体元素；`--mal-status-danger-soft` 叠在 letterbox 上，20 警示图标 `--mal-status-danger-fg` + 11 文字；可重试时右下给「重试」xs 按钮 | 「生成失败」+ 可选原因一行 |
| 已过期（stale） | 正常显示媒体，左上角标加「已过期」中性 pill | 「已过期」 |

失败语义保持既有 D-002（失败不显示旧图）。

### 7.9 时间线与轨道

| 元素 | 规格 |
| --- | --- |
| 轨道高度 | 视频 48、关键帧/图片 40、音频 32、字幕 24 |
| 片段条 | 圆角 2（`timeline-clip`），填充对应 `--mal-kind-*` 的 24% 透明度，左侧 2px 实色边；选中 1px `--mal-accent` 描边 + 实色 40% |
| 片段首帧 | F0 24，贴片段左端 |
| 播放头 | 1px `--mal-status-running` 竖线 + 顶部 8×8 倒三角 |
| 时间刻度 | 10/400 `--mal-text-tertiary`，`tabular-nums`，主刻度每秒，次刻度 0.5s |
| 轨道名 | 左侧固定列 120，11/500 |

### 7.10 生成规格 chip（composer）

规格 chip 统一格式「[AspectGlyph] 值」：`▯ 9:16`、`8s`、`720p`、`×4`（数量）、`声音 开`；chip 高 44（首页 composer 既有）或 28（画布/制作页紧凑 composer）；值不可用时 chip 保留非法值并以 `--mal-status-warning-border` 描边（既有「非法值留在可选集」行为保留）。

### 7.11 画框与对象一致性（v2 新增）

- **D-036 画框是内容，不是 chrome**：画框内不出现任何中性 UI 色；角标、控制条、遮罩只用 §2.5 固定色；画框外的卡片 chrome 按 §5.7。
- **D-037 同一媒体对象全站同一档位规则**：资产页网格 F2、检查器 F1、lightbox F3、时间线缩略 F0；不在页面内自定义第五种画框。

## 8. 图标与图像

- 图标库只用 `lucide-react`；同一动作全站同一字形（生成 `Sparkles`、重新生成 `RefreshCw`、放大 `Maximize2`、下载 `Download`、删除 `Trash2`、视频 `Film`、图片 `Image`、音频 `Music`、引用 `Link2`、分镜 `LayoutGrid`、时间线 `GanttChart`、设置 `Settings2`、更多 `MoreHorizontal`、关闭 `X`、添加 `Plus`）。新增前先在代码库搜同义动作已用的字形。
- 尺寸：12（画面角标、密集表格）/ 14（按钮、菜单、chip 默认）/ 16（工具栏、标题旁、侧栏）/ 20（lightbox、画框占位、toast）/ 24（空态）；描边宽 2（≥20 时 1.75）。
- 颜色继承 `currentColor`；装饰性图标 `aria-hidden`；图标永不单独表达状态（必须配文字或形状）。
- 资产缩略图：人物三视图等设定图按资产比例（16:9，`ASSET_SHEET_ASPECTS`）在 F2 展示；头像式圆形裁切只用于用户头像。
- 品牌 logo / 应用图标只出现在侧栏品牌位、登录页与关于页；工作区不放插画与吉祥物；空态用线性图标，不用插画。

## 9. 移动端（mobile 档 < 768）

- **D-018 触控**：所有可点目标热区 ≥ 44×44（可见尺寸可小于 44，用透明内边距或 `::after` 扩热区）；相邻目标间距 ≥ 8；hover 专属的操作在 `@media (hover: none)` 下常显。
- 布局：单列；页面内边距 16；侧栏与会话栏变左侧抽屉（280 宽，遮罩 `--mal-overlay-modal`）；检查器、选择器、规格弹层变底部面板（顶部 4×36 抓手 pill，默认 60dvh，最高 92dvh，下拉关闭，不放右上角 ×，保留可访问的关闭按钮）。
- 安全区：底部固定元素（composer、toast、底部面板）加 `env(safe-area-inset-bottom)`；顶部栏加 `env(safe-area-inset-top)`。
- 媒体：F2 网格按 §7.4 mobile 列宽；9:16 媒体在详情页满宽展示，高度上限 `70dvh`；视频控制条常显，按钮热区 44；`playsInline` 必须。
- 输入：字号 16；软键盘弹出时 composer 贴键盘（`visualViewport` 适配），不遮挡发送按钮。
- 字号：阅读最小 12，控件 14；表格在 mobile 改为卡片列表（每行一卡），不出现横向滚动的宽表（画布与时间线除外，它们在容器内平移）。
- 手势：抽屉支持左滑关闭；lightbox 支持左右滑切换、下滑关闭；长按等同右键菜单。
- 原生壳落地时按 [mobile-development.md](../dev-rules/mobile-development.md) §4 另立移动端设计附录，不复制桌面值；本节是 Web mobile 档规则，遵循 D-030（重排而非缩小）。

## 10. 可访问性

- 焦点：一律 `:focus-visible` 显示 2px `--mal-focus-ring` outline，偏移 2；不得 `outline: none` 而无替代；焦点管理细则见 §15.2。
- 对比度：正文 ≥ 4.5:1，大字/图标/控件边界 ≥ 3:1；状态不能只靠颜色（状态点旁必有文字或图标形状，D-025、D-041）。
- 对话框：打开时焦点进入（表单聚焦首个输入，确认框聚焦取消），Tab 循环，关闭后焦点回到触发元素。
- 图标按钮：必须同时有本地化 `aria-label` 与可见 Tip（§15.4）；装饰性图标 `aria-hidden`，不进入焦点序。
- 键盘：分段控件与 tab 支持方向键切换；发送型输入的 IME 组字不提交（§15.3）；热区 ≥ 44（D-018）。
- 动效：尊重 `prefers-reduced-motion`；媒体不自动播放。
- 语言：`<html lang>` 跟随界面语言（既有）。

## 11. 主题系统与可更换主题策略（D-019）

### 11.1 三层 token

| 层 | 命名 | 内容 | 主题可否覆盖 |
| --- | --- | --- | --- |
| Tier-1 语义 slot | `--mal-<类别>-<子类>` | §2.1–2.3 的层面、文字、操作色 | 可以：主题主要覆盖这一层 |
| Tier-2 兼容 alias | 历史名 `--color-surface / panel / edge / accent / zinc-* / white`、`--result-*`、`--scrollbar-*`（仅 CSS 变量；Tailwind 色名 `zinc-*` / `edge` / `white` 已于 2026-10-05 退役，`surface` / `panel` / `accent` 仍可用） | 值为 `var(--mal-*)` 引用 | 不直接覆盖；随 Tier-1 自动变化 |
| Tier-3 singleton | `--mal-status-*`、`--mal-media-*`、`--mal-overlay-*`、`--mal-shadow-*`、`--mal-kind-*`、`--motion-*`、`--text-<n>` | 语义/媒体/分类/阴影/动效/字号 | **不可覆盖**（受保护，守卫测试拦截） |

- 颜色值以空格分隔的 RGB 三元组存储（`20 20 20`），Tailwind 用 `rgb(var(--x) / <alpha-value>)` 消费，保留 `bg-x/20` 透明度修饰能力。
- Tailwind 语义色名：`surface`、`panel`、`raised`、`hover`、`hover-panel`、`chip`、`line`、`line-strong`、`fg`（primary）、`fg-heading`、`fg-muted`（secondary）、`fg-subtle`（tertiary）、`fg-placeholder`、`fg-disabled`、`cta`、`cta-fg`、`cta-hover`、`accent`、`accent-fg`、`accent-soft`、`status-{running,awaiting,success,warning,danger}`（及 `-fg` / `-soft` / `-border`）、`status-destructive`、`destructive-fg`、`kind-{video,image,audio,text,reference}`、`letterbox`、`media-scrim`（旧名，与 `scrim` 等值，保留）；媒体叠加层语义名（D-007 固定色）：`overlay-fg`、`overlay-muted`、`scrim`、`scrim-strong`、`control-bg`、`control-fg`。
- **D-039 Tier-2 alias 只读不写**：新代码不得使用 `zinc-*`、`edge`、`white`（媒体叠加层除外）等兼容名，只用上行语义名；存量已在 §16 迁移中退役（守卫规则 `legacy-alias`、`raw-white`，基线为 0）；`tailwind.config.ts` 自 2026-10-05 起不再导出 `zinc-*`、`edge`、`white`，对应 `--color-*` CSS 变量保留在 `globals.css` / `tokens.css` 供存量 CSS 选择器与 `--result-*` 引用，alias 变量本身不删除、不改名（[design-governance.md](design-governance.md) §3）。

### 11.2 文件与 owner

| 文件 | 职责 |
| --- | --- |
| `apps/web/src/app/tokens.css`（新建） | Tier-1 两套内置主题块、Tier-2 alias、Tier-3 singleton；数值唯一出处 |
| `apps/web/src/app/globals.css` | `@import` tokens；组件原语类（`.panel .input .btn .tab .chip .segmented .popover .btn-icon .field-error .empty-state`）只消费 token |
| `apps/web/tailwind.config.ts` | 语义色名、`text-10…28` 字号、圆角别名（`rounded-pill/container/inner`）、动效时长映射到 CSS 变量 |
| `apps/web/src/lib/theme/themes.ts`（新建） | 主题注册表：`{ id, type: "dark" \| "light", labelKey }`，内置 `mal-dark`、`mal-light` |
| `apps/web/src/lib/theme/provider.tsx` | 模式 `system \| dark \| light` + 具体主题 id；写 `<html data-theme="…" class="dark|light">` 与 `color-scheme` |
| `apps/web/src/app/layout.tsx` | 首帧前内联脚本读取 `mal_theme`，避免闪烁（既有，扩展 `system`） |
| `apps/web/src/app/designSystemDiscipline.test.ts`（新建） | 源码守卫（§13） |

### 11.3 主题选择器

- 主题块写成 `:root, [data-theme="mal-dark"] { … }` 与 `[data-theme="mal-light"] { … }`；保留 `.dark` / `.light` 类作为兼容（Tailwind `darkMode: "class"` 与存量 `.light` 选择器继续生效）。
- 模式：`system` 跟随 `prefers-color-scheme` 并监听变化；`dark` / `light` 固定。默认仍为 `dark`（D-002），`system` 为新增选项。持久化键 `mal_theme` 取值扩展为 `system | dark | light`，旧值 `dark` / `light` 原样兼容。
- **[HARD] 偏好入口固定（PREF-001，2026-10-07 用户裁决）**：主题与界面语言的唯一调整入口是「设置 → 通用」（GeneralSection）。账户菜单（AccountDock）仅提供用户信息、预览开关、设置和退出，不得添加主题或语言的快捷按钮、选择器、分段控件或子菜单；首页、项目列表、项目工作区和所有角色 / 预览态均适用。
- 历史设计、旧截图、旧代码以及「恢复功能」「保持既有行为」不得作为恢复快捷入口的依据。只有用户明确要求改变此裁决，才能同步修订本条与对应测试；agent 不得为通过验证删除或放宽守卫。
- 验证：`AccountDock.test.tsx` 以 en/zh/ja × 普通用户/管理员/预览态 × Dark/Light 的真实 DOM 断言账户面板没有偏好控件，并验证设置通用仍可操作；`projectHomeSettings.test.ts` 检查本条、AGENTS 入口索引和历史过期声明。两者由 `apps/web/vitest.config.ts` 正式发现，经 `pnpm validate → pnpm test → turbo run test` 执行，失败阻断 `submit-merge`。

### 11.4 新增主题流程

1. 在 `tokens.css` 新增 `[data-theme="<id>"] { … }`，只覆盖 Tier-1 slot（通常 15–20 个）；未覆盖的继承基础主题。
2. 在 `themes.ts` 注册 `{ id, type, labelKey }`，并在三语言字典加 `labelKey`。
3. 守卫测试自动校验：①只覆盖 Tier-1；②文字 slot 对 surface/panel 对比度（primary ≥ 7、secondary ≥ 4.5、tertiary ≥ 4.5）；③hover 与所在层 ΔL ≥ 3%、chip 与 panel ΔL ≥ 4%；④所有 slot 都是合法 RGB 三元组。
4. 不允许主题改变字族、字号、圆角、间距、动效与 Tier-3 色；主题是**调色板**，不是布局或品牌替换。

### 11.5 局部主题化（品牌面）

品牌面（§12）可以在自己的根类下重映射 Tier-2 alias（例如创作首页 `.creation-shell` 把 `--color-accent` 映射到品牌蓝），但不得重映射 Tier-1 slot 与 Tier-3 singleton，且作用域不得泄漏到根类之外。

## 12. 登记品牌面与豁免

| 品牌面 | 文件 | 允许的例外 | 不允许 |
| --- | --- | --- | --- |
| 创作首页（`/` 与 `/p/[id]/create` 共用 shell） | `apps/web/src/components/home/creationHome.css`、`CreationWorkspace.tsx`、`GenerationComposer.tsx` | 品牌三色 `--color-art-primary/secondary/tertiary`（科技蓝炫彩，2026-09-24 用户决策）；Hero 径向渐变背景与网格纹理；创作舞台边缘低透明光层及 transform 缓慢漂移（2026-10-08 用户再次要求光影，Light 白底，reduced-motion 静止）；Hero 标题渐变字与一次性光扫；composer 玻璃卡（backdrop-filter 24px、24px 圆角、panel 0.94 底、1px 中性描边；内顶光 1px panel 80%、接触影 `0 4px 12px` 黑色 4%、环境影 `0 24px 64px` 黑色 8%，见 [2026-10-08 视觉优化](../designs/2026-10-08-主界面视觉优化.md)）；分段控件渐变拇指；提交按钮品牌色 | 在 shell 外使用品牌三色；时间线/候选卡/资产检查器本体内使用渐变；改动时间线媒体画框的 §7 规则 |
| 登录页 | `apps/web/src/app/login/page.tsx` | 品牌 logo、品牌三色点缀 | 渐变背景之外的装饰插画 |
| 侧栏品牌位 | `AppSidebar.tsx` `.rail-logo-mark` | logo 原色 | 用 logo 色做选中态 |
| 创作首页会话栏（2026-09-24 视觉定稿） | `apps/web/src/app/globals.css` 的 `.rail-logo-mark`、`.rail-primary`、`.rail-monogram[data-draft]`、`.rail-session[data-active]` | 字母标 135° 品牌渐变底；「新建会话」1px 渐变描边（padding-box/border-box 双层背景）；草稿下划线与选中左侧 2px 指示条用 inset box-shadow 绘制（指示层，不是抬升阴影） | 把这些渐变/内阴影复制到会话栏之外；字重超过 600 |

- 创作首页标记为 `protected`：迁移任务只做字号/圆角/间距/中性色的 token 归一，不改动上表允许的品牌例外与既有布局几何（232/248/360/880/44）。
- **D-038 品牌面不外溢**：品牌三色、渐变、玻璃效果不得出现在创作首页 shell 之外的任何页面；首页内的时间线 / 候选卡 / 资产检查器按工作区规则（中性）。首页的提交按钮算该视图唯一 CTA（D-032）。
- 其他豁免：Markdown 内容 700；全局滚动条拇指用 `box-shadow: inset 0 0 0 999px` 绘制可缩进的圆角拇指（`globals.css` `*::-webkit-scrollbar-thumb`，技术手段，非抬升阴影）；第三方组件内部样式（如 ReactFlow 默认样式被覆盖前）；浏览器原生控件（`<audio controls>`、`<input type=range>` 未换肤前）。

## 13. 守卫与治理（D-020）

### 13.1 源码守卫 `designSystemDiscipline.test.ts`

扫描 `apps/web/src/**/*.{ts,tsx,css}`（排除 `*.test.*`、`tokens.css`、登记豁免文件），规则与处理：

| 规则 ID | 检测 | 允许 |
| --- | --- | --- |
| `raw-palette` | Tailwind 原色类 `(bg|text|border|ring|fill|stroke|from|via|to|outline|divide|placeholder|accent|caret|decoration|shadow)-(red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose|slate|gray|neutral|stone)-\d` | 无 |
| `raw-color-literal` | tsx/ts/css 中的 `#rgb/#rrggbb`、`rgb(数字…)`、`rgba(`、`hsl(数字` | 注释内；登记品牌面文件 |
| `arbitrary-text-size` | `text-\[\d` | 无 |
| `forbidden-text-scale` | `text-(xl|2xl|3xl|4xl|5xl|6xl)` | 无 |
| `fixed-leading-with-size` | 同一 className 内 `text-(\d+|xs|sm|base|lg)` 与 `leading-\[\d+px\]` 并存 | 无 |
| `font-weight` | `font-(bold|extrabold|black|light|thin|extralight)`、`font-\[` | `.markdown-view` / `.result-content` 的 CSS strong 规则 |
| `radius` | `rounded(-sm|-md|-2xl|-3xl)?\b` 的非法档、`rounded-\[`；CSS `border-radius` 非 `{0,2,4,8,12,999px,9999px,50%,inherit}` | 登记形状 |
| `shadow` | `shadow-(sm|md|lg|xl|2xl|inner)\b`、`shadow-\[`；CSS `box-shadow` 非 token 引用 | 登记品牌面 |
| `motion` | `transition-all`、`duration-\d`、CSS 中字面 `\d+ms` / `cubic-bezier(` 非 token | 登记品牌面 |
| `gradient` | `bg-gradient`、`linear-gradient(`、`radial-gradient(` | 登记品牌面 |
| `legacy-text-scale`（2026-10-05 新增） | `\btext-(xs|sm|base|lg)\b` | `.markdown-view` / `.result-content` 内的 Markdown 规则；基线由改造 backlog 归零 |
| `legacy-alias`（2026-10-05 新增） | `\b(text|bg|border|ring|divide|placeholder|outline)-zinc-\d+\b|\bborder-edge\b` | 无；基线由改造 backlog 归零 |
| `raw-white`（2026-10-05 新增） | `\btext-white\b`（媒体叠加层改用 `text-overlay-fg`） | destructive 按钮登记例外；基线由改造 backlog 归零 |
| `raw-font-family`（D-047） | `font-family\s*:` 且值不是 `var(--font-` / `inherit` 开头；基线 0 | `globals.css` 的 `@font-face` 块与 `--font-*:` 定义行；`middleware.ts`（§13.3 登记豁免） |
| `fontManifest.test.ts`（D-047，文件级守卫，非逐行规则） | `scripts/fonts/manifest.json` 每条 `output` 在 `apps/web/public/fonts/` 存在、单文件 ≤ 1.2MB、总计 ≤ 5MB、`source.license` 非空、`LICENSES.md` 含该文件名；`public/fonts` 下无 manifest 之外的 `.woff2 / .ttf / .otf` | 无 |

- **棘轮基线**：`apps/web/src/app/designSystemBaseline.json` 记录每个文件每条规则的存量计数；测试要求当前计数 ≤ 基线（新文件基线为 0）；迁移任务完成后同 PR 下调基线。基线只能下调，上调视为违规（需先改本规范登记豁免）。
- 三条 2026-10-05 新增规则（`legacy-text-scale`、`legacy-alias`、`raw-white`）首次建立基线时以存量计数为初值，之后同样只降不升；迁移进度见 §16。
- **token 守卫** `themeTokens.test.ts`：两套主题 slot 完整、对比度与 ΔL 规则（§11.4）、Tier-3 不在主题块中被覆盖、Tier-2 alias 全部引用 `--mal-*`。
- 组件级视觉契约 `*.tokens.test.tsx`；术语守卫 `glossary.test.ts`；视觉证据 `ui-evidence-check`。

### 13.2 迁移台账与验收证据

- 台账即 backlog 的 `_index.tsv`：每个 surface 一个任务，状态 PENDING → DONE；`protected` 面（创作首页）在任务「局限」中写明保护内容。v2 的改造台账见 §16。
- 每个 UI 迁移任务的完成证据至少包括：守卫测试该文件计数降到 0（或写明剩余登记豁免）、相关组件测试通过、Dark/Light 两模式是否目检（如实）。
- 本规范改值走「改 `tokens.css` → 同 PR 更新守卫/基线/本文 → 任务记录写明依据」，不为了消红私加豁免。

### 13.3 v2 新增规则的裁决方式（D-040）

- **D-040 新规则必须有守卫或自审清单**：v2 新增的每条规则在迁入时标注裁决方式——HARD（机器守卫，红灯必须走合法改值路径）或 SELF（任务自审清单，T5 收尾核对）；没有裁决方式的规则不进正本。

| 规则 | 裁决方式 |
| --- | --- |
| D-021 层次先于布局 | SELF |
| D-022 系统而非选择 | HARD（字号 / 字重 / 圆角 / 阴影 / 动效白名单，`designSystemDiscipline.test.ts`）+ SELF（间距、图标尺寸、控件高度） |
| D-023 留白先行 | SELF |
| D-024 标签不是层次 | SELF |
| D-025 颜色有含义 | HARD（`raw-palette`、`raw-color-literal`） |
| D-026 深度靠色阶与边 | HARD（`shadow`、`gradient`）+ SELF |
| D-027 不要只靠边框分隔 | SELF |
| D-028 空态、进行态、失败态 | SELF |
| D-029 细节收尾 | SELF |
| D-030 不缩小桌面给移动端 | SELF |
| D-031 文字层次只用四级 | SELF |
| D-032 一视图一 CTA | SELF（`PageToolbar` 落地后增加开发态 `console.warn` 辅助） |
| D-033 状态色不做层次 | SELF |
| D-034 角色先于字号 | HARD（字号 / 字重白名单、`legacy-text-scale`）+ SELF（角色是否选对） |
| D-035 页面先选模板 | SELF |
| D-036 画框是内容，不是 chrome | SELF（+ 组件级 `*.tokens.test.tsx`） |
| D-037 同一媒体对象全站同一档位 | SELF（+ `MediaPreview` 唯一画框 owner 测试） |
| D-038 品牌面不外溢 | HARD（`gradient`、`raw-color-literal` 只豁免登记品牌面文件） |
| D-039 Tier-2 alias 只读不写 | HARD（`legacy-alias`、`raw-white`，基线归零） |
| D-040 新规则必须有裁决方式 | SELF |
| D-041 状态色降饱和组 | HARD（`themeTokens.test.ts` 对比度 / ΔL；数值真相 `tokens.css`） |
| D-042 日文无中文残留、术语基线清偿 | HARD（`glossary.test.ts` 术语基线清偿为空）+ SELF（日文字典无中文残留，守卫待设计） |
| D-043 展示字族封闭清单 | HARD（`raw-font-family`、`typographyStyle.test.ts`）+ SELF（6 个位置之外不用 `--font-display`） |
| D-044 CJK 子集与回退 | HARD（`fontManifest.test.ts` 体积上限）+ SELF（子集范围由 manifest 登记） |
| D-045 一文件一字重 | HARD（`typographyStyle.test.ts` 单值 `font-weight`） |
| D-046 字体管线 | HARD（`fontManifest.test.ts` 产物存在、授权清单） |
| D-047 字体守卫 | HARD（上列测试本身） |
| D-048 控件与残留 | HARD（`raw-font-family`、`typographyStyle.test.ts`）+ SELF（`documentBadge` 读 token） |
| D-049 字体视觉证据 | SELF（任务记录「视觉证据」节，`ui-evidence-check` 核验） |

- **豁免登记（D-048）**：`apps/web/src/middleware.ts` 试用期结束页内联 HTML 的 `font-family: system-ui` 豁免 `raw-font-family`——原因：该页无样式表、不加载 token，无法引用 `var(--font-*)`。

改值路径、证据合同、任务风险分类见 [design-governance.md](design-governance.md)。

## 14. 文案与语气（v2 新增）

产品语气：**克制、直接、面向创作者**（说「任务」「候选」「生成」，不说「token」「请求」「缓存失效」）。文案走三语字典与术语表（[engineering-conventions.md §5](../dev-rules/engineering-conventions.md)）。

### 14.1 与语言无关的原则

- 动作 = 动词 + 宾语：「生成视频」「删除分镜」「导出成片」；禁止裸「确定」「提交」「OK」；确认弹窗主按钮必带宾语。
- 错误 = 发生了什么 + 下一步：「视频生成失败：模型超时。可重试或换一个模型。」
- 进行中 = 「正在…」+ `…`：「正在生成…」「正在上传 3/8…」。
- 结果写出对象，不说「成功」：「视频已生成」「3 个候选已下载」。
- 空态指向第一个动作：「还没有分镜 — 从剧本生成分镜表」。
- 不写营销形容词（强大 / 极致 / 全新）；英文不写 Please；中文「请」保留。
- 费用可感知：有费用的动作在按钮旁或确认框写报价与余额；用量未知写「待核对」不写 0。

### 14.2 各语言写法

- 英文：按钮 / 标题 / tab Title Case，正文 sentence case，弯引号与 `…`。
- 中文：无 Title Case，不用英文标点，toast / label 末尾无句号；混排保留英文术语原文。
- 日文：遵循助词与敬体习惯，不自造术语。
- 数值格式见 §3.4（D-010）：时长 `m:ss`（≥ 1 小时 `h:mm:ss`），chip 内 `8s`；分辨率 `720p` / 像素 `1280×720`（全角 ×）；比例 `16:9`；文件大小 `12.4 MB`；帧率 `24 fps`；价格 / 点数千分位。
- 对外口径：Global / Mainland China；禁用 overseas、international edition（术语表门禁）。

### 14.3 日文字典与术语基线清偿（D-042）

- **D-042 日文字典无中文残留、术语基线清偿为空**：日文字典（`apps/web/src/lib/i18n/dictionaries.ts` 的 ja 块）不得残留中文值（如 `script: "剧本"`），一律补译为日文；术语表门禁（`glossary.test.ts`）的存量基线必须清偿为空，此后任何新增违规零容忍。裁决方式见 §13.3；ja 值「不得只含汉字无假名」的机器守卫待设计，在此之前靠自审。

## 15. 交互约定（v2 新增）

### 15.1 可选中性

内容可选中（生成文本、提示词、日志、代码）；chrome 不可选中（按钮、chip、状态、角标、表头、侧栏行 `select-none`）。判据：用户会不会想复制它。

### 15.2 焦点

- 不全局吞 Tab；只有聚焦的组件可消费 Tab（编辑器补全、对话框焦点环）。
- 对话框打开：表单聚焦首个输入，确认框聚焦「取消」；Tab 循环；Esc 关闭（可放弃的）；关闭后焦点回到触发元素。
- 焦点环一律 `:focus-visible` 2px `--mal-focus-ring` 外偏 2；不得 `outline: none` 而无替代。

### 15.3 键盘与 IME（发送型输入）

- Enter 提交、Shift+Enter 换行；IME 组字（`isComposing`）时 Enter 不提交；逻辑集中实现（`MentionTextarea` / composer），不逐字段复制。
- 设置页普通单行输入 Enter 不提交。
- 全局快捷键：画布 `Delete` 删除选中、`Esc` 取消选择、`←/→` lightbox 切换、`Space` 播放暂停（焦点在画框时）；快捷键在 Tip 与帮助面板用键帽（4px）展示。

### 15.4 图标按钮与 Tip

- 每个只有图标的可交互控件必须同时有本地化 `aria-label` 与可见 Tip；Tip 描述「下一步会发生什么」（「展开侧栏」而不是「切换侧栏」），状态变化时两者一起变；禁用时解释原因。
- 已有可见文字的按钮不加 Tip；装饰图标不聚焦。
- Tip 不能单独承载风险信息：破坏性后果、费用、权限必须在界面或确认流中可见。

### 15.5 反馈与撤销

- 每个有副作用的动作有即时反馈：toast（结果写对象）或原地状态变化；可撤销的动作（选定候选、删除到回收站、移除引用）toast 内带「撤销」，窗口 5s。
- 高危动作（删除、替换、取消全部、批量提交）走确认对话框，按钮带宾语，写影响范围与费用。
- 批量操作显示预估数量、费用与等待时间。

### 15.6 直接操作

- 拖拽：拖起时元素 opacity .85 + 1px `--mal-accent` 描边；放置目标 `--mal-accent-soft` 底；不加缓动；画布吸附用 1px 蓝辅助线。
- 画布 / 时间线：滚轮缩放、空格 + 拖动平移；右键菜单 = popover；多选用 `--mal-accent-soft` 框选。

## 16. 迁移状态（v2 新增）

盘点口径：`apps/web/src/components` + `apps/web/src/app` 的 `className` 字面量（2026-10-05 改造前）。改造按 `designSystemDiscipline` 棘轮与 backlog 节点推进，Dark / Light 视觉证据记在任务记录 `.markgate/tasks/2026-10-05-统一UI视觉规范改造.md`；节点台账见 `.markgate/backlogs/2026-10-05-统一UI视觉规范改造/`。状态为「未开始」的项不在本轮 backlog 范围内，另立任务处理。

| 项 | 现状（2026-10-05 改造后） | 规则 | 迁移动作 | 状态 |
| --- | --- | --- | --- | --- |
| 状态色降饱和 | `tokens.css` 为 §2.4 降饱和值；Light destructive 分主题例外已登记 | D-041、§2.4 | 按 §2.4 新值同步 `tokens.css`，`themeTokens.test.ts` 通过 | 已完成（T-E01-F02-002） |
| 字号语义档 | `text-xs/sm/base/lg` 全仓 0 处（守卫 `legacy-text-scale` 基线 0） | §3.2 只用 `text-<n>` | 按角色表逐文件替换为 `text-12/13/14/16` | 已完成（E03 / E04 全部节点） |
| 兼容色名 | `text|bg|border|divide-zinc-*`、`border-edge` 全仓 0 处；`tailwind.config.ts` 已删除 `zinc-*` / `edge` / `white` | D-039 | 替换为 `fg-muted/fg-subtle/chip/line` 等语义名；CSS 变量保留 | 已完成（T-E05-F01-024） |
| `text-white` | 全仓 0 处（守卫 `raw-white` 基线 0）；`.btn-danger` 改 `text-destructive-fg` | §2.7 | 媒体叠加层改 `text-overlay-fg`；按钮改 `cta-fg`；其余改 `fg-heading` | 已完成（T-E05-F01-024） |
| `font-semibold` | 26 处 | §3.3 限量 | 逐处核对是否关键数值 / 徽标 / 角标；否则降 500；保留的加注释 | 未开始（不在 2026-10-05 改造 backlog 范围内） |
| 圆角 | `rounded-lg` 100、`rounded-xl` 78、`rounded-full` 56；`rounded-md` 0 | §5.1 | 复核 `rounded-lg` 是否都是 inner（textarea / 菜单行 / 容器内画框）；控件误用改 pill | 未开始（不在 2026-10-05 改造 backlog 范围内） |
| 按钮原语 | 页面级按 §6.1 分级；`PageToolbar` 对多 CTA 发出开发期警告 | §5.2 | ghost 过多：工具栏主要动作应为 secondary；逐页核对「一视图一 CTA」 | 已完成（E03 / E04；残留差距见 backlog 第 1 轮演进） |
| 阴影 | `shadow-menu` 18、`shadow-modal` 8 | §6.1 | 核对只在 popover / dialog / drawer；卡片 hover 不加影 | 未开始（不在 2026-10-05 改造 backlog 范围内） |
| 页面模板 | `PageToolbar` 原语已落地并接入 novel / script / production / assets / delivery / promo_batch / agent / skills / tasks | §4.5 | 统一 toolbar 48 / `text-20` | 已完成（E03；canvas / branch_map 见 backlog 第 1 轮演进） |
| 空态 | `EmptyState` 增 `action` 插槽，页面级空态统一走组件 | §5.8 | 统一走组件；文案指向第一个动作 | 已完成（E03 / E04；组件内联空态见 backlog 第 1 轮演进） |
| 图标按钮 Tip | 多数 `btn-icon` 只有 `aria-label` 无 Tip | §15.4 | 补共享 `Tip`；守卫扫描 `btn-icon` 必须带 `title` 或 `Tip` | 未开始（不在 2026-10-05 改造 backlog 范围内） |
| 日文字典中文残留 | ja 块补译 363 key，`dictionariesJapanese.test.ts` 守卫；术语基线为 `{}` | §14.3、D-042 | 补译；守卫；术语基线清偿为空 | 已完成（T-E02-F01-006、T-E02-F02-007） |
| 表格 mobile | 多数表格无卡片化分支 | §5.7 / §9 | 逐表补 mobile 卡片列表 | 未开始（不在 2026-10-05 改造 backlog 范围内） |

## 附录 A：Refactoring UI 原则到本规范的映射

| Refactoring UI | 本规范落点 |
| --- | --- |
| Start with a feature, not a layout；design in grayscale first | §0 看片台定位；§2 全部中性灰先行 |
| Hierarchy is everything：size / weight / color 三维度；de-emphasize 而非 emphasize | D-021、D-031、§3.2 角色表 |
| Labels are a last resort；格式让值自解释 | D-024、§3.4 / §14.2 数值格式 |
| Limit your choices：spacing / type / color 系统 | D-022、§4.1 间距阶梯、§3.2 字号白名单、§2 token |
| Start with too much white space | D-023、§4.1 |
| Establish a spacing & sizing system（非线性阶梯） | §4.1、§4.2 |
| Define a type scale；avoid em；line-height 与字号成反比 | §3.2（px 阶梯、无单位行高、标题 1.2–1.35、正文 1.45–1.65） |
| Keep your line length in check（45–75 字符） | §3.5 行长 72ch |
| Use good fonts；avoid too many weights | §3.1、§3.3 |
| Build a color palette：grays with 8–10 shades、semantic colors with shades | §2.1 八级层面 + §2.2 四级文字；状态色 solid / fg / soft / border 四档 |
| Use HSL；don't rely on hue alone；saturated grays | 灰阶不带色相（看片台例外，见 D-001 与设计记录决定点 B）；D-025；状态与形状并用（§10 可访问性） |
| Emulate a light source；shadows for elevation；two shadows | 色阶替代阴影，三档登记阴影（§6.1，设计记录决定点 A） |
| Don't use borders everywhere | D-027 |
| Supercharge the defaults：empty states、accent borders、decoration | D-028；会话栏 2px 指示条登记（§12）；禁止装饰（D-003） |
| Working with images：text on images 用 scrim；icons 不放大 | §2.5 scrim、§8 尺寸阶梯 |
| Finishing touches：tabular nums、icons alignment | D-029 |
