# MarkArtLand 视觉规范（DESIGN）

> **状态**：权威视觉规范（authoritative，2026-09-25 起生效；2026-10-05 迁入 `docs/design-rules/`）
> **读取时机**：新增或修改任何页面、组件、样式、动效或 UI 文案之前；做圆角分类、点击目标尺寸、双模式交付审查时
> **章节号与 D 编号是稳定标识**，被代码注释、守卫测试（`designSystemDiscipline.test.ts`、`themeTokens.test.ts`）与 backlog 引用，不重编号。数值在本文与 `apps/web/src/app/tokens.css` 之间冲突时，以 token 文件为数值真相、以本文为规则真相，并在同一 PR 修正其一。
> 治理流程（管道 vs 记账、棘轮基线、证据合同、改值路径）见 [design-governance.md](design-governance.md)；本文只写视觉规则本身。
> 历史：本文由 `docs/designs/2026-09-25-视觉规范.md` 迁入，该路径保留 2026-09-25 改造的设计记录（必须保留的既有行为、逻辑分支、接口契约、根级验收）。配套：[媒体预览布局契约](../designs/2026-09-22-media-preview-layout-contract.md) · [结果视觉系统](../reference/RESULT_VISUAL_SYSTEM_DESIGN.md) · [创作首页重设计](../designs/20260912-creation-home-vidu-redesign.md)。

## 0. 定位与总原则

本仓库与通用 Agent 工作台的服务目的不同：用户在这里**判断图像与视频本身**（构图、色彩、人物一致性、节奏）。因此界面沿用「近单色、零装饰、层次靠色差与 1px 边框」的工作台语言，但目的更进一步：**UI 是中性灰的看片台，彩色只属于媒体内容与少量登记语义**。

- **D-001 中性看片台**：工作区 chrome 只用中性灰，避免 UI 色偏影响用户对画面色彩的判断。彩色只来自：①媒体内容本身；②§2.4 登记语义色；③§2.6 登记分类色；④§12 登记品牌面。
  - **Dark 严格中性（R=G=B）**。**Light 允许极轻微暖偏**：§2.1/§2.2 的浅色 chrome 值取自参考的暖白色阶，`B−R` 在 `−5…0` 之间（约 0.8%–2%，如 `#f8f8f6`、`#efefec`、`#d7d7d4`）。该幅度不构成可感知的色偏，且 Light 是次要主题（D-002 默认 Dark）；**上限即 −5**，超出须改回中性或先在此登记。
  - 判断依据：`R=G=B` 是 Dark 的硬约束；Light 的暖白是**有意保留**的取值（见 §2.1/§2.2 值表与「决策记录」），本条的宽松化是为消除规则与值表之间的表述冲突，不改变任何已落地的 token 数值。
- **D-002 Dark 优先、双模式交付**：默认主题 Dark（看片环境）。任何新增/修改 UI 必须同时实现 Dark 与 Light，覆盖所改动的全部状态（默认/hover/pressed/selected/focus/disabled/loading/empty/error/浮层与遮罩）。目检尽力而为，未目检的模式必须在任务记录中如实写明，不得把「用了 token」写成「双模式已验证」。
- **D-003 零阴影 + 零渐变（工作区）**：层次靠背景色阶 + 1px 边框。阴影只允许 §6.3 登记的浮层；渐变只允许 §12 登记的品牌面。
- **D-004 一面一意图**：每个面板只表达一个主要意图；信息多时渐进披露（折叠、抽屉、检查器），不压缩间距硬塞。
- 存量不例外：已有页面按 backlog 逐步迁移；迁移前的存量不是新代码的先例。

## 1. 平台与视口

| 视口档 | 宽度 | 说明 |
| --- | --- | --- |
| mobile | < 768 | 触控优先，单列，抽屉与底部面板承载次级内容 |
| tablet | 768–1023 | 会话栏常驻 232px，检查器 overlay |
| laptop | 1024–1439 | 同 tablet 几何，内容区可双列 |
| desktop | ≥ 1440 | 会话栏 248px，内容区可三列 |

- 断点只有这四档，唯一数值源是 `apps/web/src/components/home/viewportModel.ts:VIEWPORT_TIERS`，CSS 媒体查询与之逐字对应（768 / 1024 / 1440）；组件不得自行读取 `window.innerWidth` 另算断点。
- 桌面壳（Electron 窗口）最小窗口 1024×640；低于 1024 宽时按 tablet 规则 reflow，不出现页面级横向滚动。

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
| `--mal-chip` | `#2c2c2c` | `#e5e5e5` | chip、pill 按钮底、选中行 |
| `--mal-border` | `#303030` | `#d7d7d4` | 1px 分隔线、卡片描边 |
| `--mal-border-strong` | `#404040` | `#bdbdb8` | 强调描边、输入框 hover 描边、滚动条拇指 |

- 全窗布局（项目页、创作首页、画布）：侧栏/工具栏/内容区用 1px `--mal-border` 分隔，**不得用背景色差分区**。
- 居中卡片布局（登录、空态卡、弹窗）：`--mal-surface` 页 + `--mal-panel`/`--mal-raised` 卡，靠色差表达抬升。
- 「双锚定」：落在页面上的交互填充用 `--mal-hover`；落在卡片/浮层上的用 `--mal-hover-on-panel`。一个 token 不同时服务两层。

### 2.2 文字

| Token | Dark | Light | 用途 | 对比度（对 surface） |
| --- | --- | --- | --- | --- |
| `--mal-text-heading` | `#f2f2f2` | `#0c0c0c` | 标题、强调数值 | 17.1 / 19.0 |
| `--mal-text-primary` | `#d4d4d4` | `#262626` | 正文、控件文字 | 12.3 / 14.6 |
| `--mal-text-secondary` | `#a3a3a3` | `#525252` | 次要文字、图标 | 7.6 / 7.4 |
| `--mal-text-tertiary` | `#858585` | `#6e6e6a` | metadata、时间戳、计数 | 5.0 / 5.0 |
| `--mal-text-placeholder` | `#5c5c5c` | `#a3a3a0` | 输入占位（必须读起来是空的） | — |
| `--mal-text-disabled` | `#4a4a4a` | `#c4c4c0` | 禁用文字 | 豁免 |

- 纯白 `#ffffff` / 纯黑 `#000000` 不做正文；纯黑永不做工作区背景（媒体 letterbox 除外，见 §2.5）。
- 小于 14px 的可读文字最低用 `--mal-text-tertiary`（AA 4.5:1）；占位与禁用不承载必要信息。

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
- 旧 `--color-accent`（紫 `124 108 240`）退役为 alias，指向 `--mal-accent`；创作首页内部的品牌色重映射见 §12。

### 2.4 登记语义色（Tier-3，主题不可覆盖）

| 语义 | solid（点/图标/条，两模式同值） | 文字 fg Dark / Light | 软底 Dark / Light | 描边 | 允许用途 |
| --- | --- | --- | --- | --- | --- |
| running 生成中/运行中 | `#EA6B17` | `#F08A45` / `#B8520F` | `rgb(234 107 23 / .14)` / `/.08` | `/ .45` | 生成中状态点与呼吸图标、生成进度条、运行中计时 |
| queued 排队 | `--mal-text-tertiary` | 同 | `--mal-chip` | — | 排队中（中性，不着色） |
| awaiting 待确认 | `#19D2C1` | `#2FD3C4` / `#0B726B` | `rgb(25 210 193 / .14)` / `/.08` | `/ .45` | 待用户确认/待审阅（候选待选、连续性待确认） |
| success 完成 | `#2AAE5B` | `#4CC77A` / `#1E7E45` | `rgb(42 174 91 / .14)` / `/.08` | `/ .45` | 完成状态点、通过门禁、Toast 成功图标 |
| warning 警告 | `#F3A115` | `#F3A115` / `#9A5B00` | `rgb(243 161 21 / .14)` / `/.08` | `/ .45` | 警告文字/图标、能力冲突、预算临界 |
| danger 错误/失败 | `#D91F37` | `#F87171` / `#C81E32` | `rgb(217 31 55 / .14)` / `/.08` | `/ .45` | 失败状态、校验错误、危险操作 |
| destructive 危险按钮 | 底 `#D91F37`，字 `#ffffff`，hover `#B8182D` | — | — | — | 仅确认删除类按钮底色 |
| diff 增/删 | 增 fg `#7ee787`/`#22863a`，bg `#033a16`/`#f0fff4`；删 fg `#ff7b72`/`#b31d28`，bg `#67060c`/`#ffeef0` | — | — | — | 提示词 diff、修订对比 |

Token 命名：`--mal-status-<语义>`（solid）、`--mal-status-<语义>-fg`、`-soft`、`-border`。

- **D-006 状态五态统一**：生成对象（资产、分镜、轨道、候选、任务）的状态呈现只有五态：`queued`（中性）/ `running`（橙）/ `awaiting`（青）/ `succeeded`（绿）/ `failed`（红）；`cancelled` 与 `stale` 用中性 `--mal-text-tertiary` + 图标区分。状态点 8px 圆形；状态 chip 为 pill，底用 `-soft`、文字用 `-fg`、左侧 8px 点用 solid。
- Toast、状态 chip 的本体（底、正文、边框、关闭图标）保持中性，只有状态图标/点着色；错误内联提示例外，使用 `-soft` 底 + `-border` 1px + `-fg` 文字。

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

- 禁止 Tailwind 原色类（`text-red-400`、`bg-emerald-900`、`border-amber-500` 等全部色板）、hex/rgb 字面量、`bg-[#x] dark:bg-[#y]` 成对硬编码。
- 禁止用透明度模拟新颜色层（`bg-white/5` 这类）作为长期方案；存量迁移到对应 slot。例外：`--mal-*` token 自身带 alpha 修饰（`bg-status-danger/10`）允许。
- 新语义色、分类色、品牌面必须先登记到本节或 §12，再使用。

## 3. 字体与文字

### 3.1 字族（沿用本地字体文件，不新增字体）

| 角色 | Token | 字族 | 用途 |
| --- | --- | --- | --- |
| UI | `--font-ui` | MAL Inter → 系统 sans → PingFang SC / Microsoft YaHei | 全部 chrome、表格、控件、状态、数值 |
| 内容 | `--font-content` | MAL EB Garamond → MAL Noto Serif SC → 系统宋体 | 生成的叙事文本：小说正文、剧本、故事圣经、章节摘要、Agent 长回答（经 `.result-content`） |
| 等宽 | `--font-mono` | MAL JetBrains Mono → 系统等宽 | 代码、提示词原文、路径、ID、时间码 |

- 内容字族只用于「阅读型生成内容」；标题、表格、控件、提示词编辑器一律 UI 字族。
- 数值（时长、分辨率、计数、价格、时间码）一律加 `tabular-nums`。

### 3.2 字号白名单（D-008）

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

- 允许的写法：`text-10…text-28` token 类（映射 `--text-<n>` 变量）；存量 `text-xs/sm/base/lg`（=12/14/16/18）视为等值收编，可继续使用。
- 禁止：任意值 `text-[Npx]`（含 9px）、`text-xl` 及以上语义档、`text-<n>` 搭配固定 px 行高（`leading-[18px]`），行高一律无单位或 `leading-tight/snug/normal/relaxed`。
- 品牌面（§12）的 Hero 标题可用 `clamp()`，仅限登记文件。

### 3.3 字重阶梯（D-009）

| 档 | 用途 |
| --- | --- |
| 400 `font-normal` | 阅读正文、表格正文、代码 |
| 500 `font-medium` | UI 默认强调：按钮、标题、tab、选中项、表头 |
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
- 可选中性：生成内容、提示词、日志可选中；按钮、chip、状态、角标、表头 `select-none`。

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

### 4.2 控件高度

| 尺寸 | 高 | 用途 |
| --- | --- | --- |
| xs | 24 | 表格行内操作、画面叠加按钮（桌面） |
| sm | 28 | 工具栏、密集卡操作 |
| md | 32 | 默认按钮、单行输入、select |
| lg | 36 | 对话框按钮、首要表单 |
| touch | 44 | mobile 档的一切可点目标（可见尺寸可更小，热区补足 44） |

按钮与输入同高配对（md↔md）。首页 composer 规格 chip 已定为 44（触控与桌面一致），保留。

### 4.3 布局结构

- 全窗三区：侧栏（`AppSidebar` 展开 240 / 收起 56；创作首页会话栏 232/248）+ 内容区 + 可选检查器（overlay 360，mobile 为底部面板）。
- 内容宽度：阅读型（小说、剧本、故事圣经）最大 `72ch`（约 720px）居中；普通表单最大 640；设置工作台最大 1040；对话框见 §5.6；表格、画布、制作工作台满幅。
- 画布、时间线、媒体网格满幅，不设最大宽度。

### 4.4 层级 z-index

沿用 `globals.css` 既有 `.z-content / .z-sticky / .z-overlay / .z-drawer / .z-menu / .z-modal` 六档；新组件不写数字 z-index；弹窗内的菜单/提示必须高于弹窗。

## 5. 组件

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
| pill | `9999px`（`rounded-full`） | 按钮、tab、单行输入、select 触发器、chip、badge、状态 chip、分段控件 |
| container | `12px`（`rounded-xl`） | 卡片、面板、对话框、菜单面板、代码块、独立媒体画框 |
| inner | `8px`（`rounded-lg`） | textarea、菜单/下拉选项行高亮、容器内的媒体画框与小格 |

- 禁止 `rounded`、`rounded-sm`、`rounded-md`（6px）、`rounded-2xl` 及以上、任意值；存量 `rounded-md` 按角色迁到 pill/inner/container。
- 圆形（`rounded-full` 的正方形）用于头像、状态点、画面上的圆形控制按钮。
- 内层圆角必须小于外层：12 的容器里放 8 的媒体画框；画框里的角标用 pill。

### 5.2 按钮

| 变体 | 底 | 文字 | 边 | 用途 |
| --- | --- | --- | --- | --- |
| `primary`（反相 CTA） | `--mal-cta-bg` | `--mal-cta-fg` | 无 | 每个视图的唯一主操作（生成、保存、创建） |
| `secondary` | `--mal-chip` | `--mal-text-primary` | 无 | 常规操作 |
| `outline` | 透明 | `--mal-text-primary` | 1px `--mal-border` | 取消、次要操作 |
| `ghost` | 透明 | `--mal-text-secondary` | 无 | 工具栏、行内操作；hover 底 `--mal-hover` |
| `danger` | `--mal-status-destructive` | `#ffffff` | 无 | 仅确认删除 |

- pill；高 28/32/36；水平内边距 sm 12、md 16、lg 20；字 13/500；图标 14（sm/md）16（lg），图标文字间 6。
- hover 换色不改透明度；pressed 换色；禁用 `opacity: .5` + `cursor: not-allowed` 保留可聚焦解释（`aria-disabled`）。
- loading：保留宽度与可访问名，内容替换为居中 14px spinner，`aria-busy="true"`，禁止重复提交。
- 图标按钮：正方形（24/28/32），pill 圆；必须同时有本地化 `aria-label` 与可见 tooltip（`title` 仅限截断文字）；文案描述下一步会发生什么（「展开侧栏」而非「切换侧栏」）。

### 5.3 输入

- 单行：高 32（md），pill，底 `--mal-panel`，1px `--mal-border`，hover 边 `--mal-border-strong`，focus 边 `--mal-accent` + 焦点环；占位 `--mal-text-placeholder`；错误边 `--mal-status-danger-border` + 下方 12px `-fg` 文字。
- 多行（提示词、剧本编辑）：`inner 8`；最小 3 行；自动增高到 12 行后内部滚动；提示词编辑器等宽可选。
- 搜索框：pill + 左侧 14px 搜索图标 + 右侧清除按钮。
- mobile 档所有输入字号 16，避免 iOS 聚焦缩放。
- 发送型输入（首页 composer、Agent 输入）：Enter 发送、Shift+Enter 换行；IME 组字（`isComposing`）时 Enter 不发送；逻辑集中在一个 hook。

### 5.4 选择器与菜单

- 触发器同单行输入（pill + 当前值 + chevron 14）。
- 面板：container 12，底 `--mal-raised`，1px `--mal-border`，阴影 `--mal-shadow-menu`，内边距 6；宽度等于触发器宽度（最小 180，composer 规格弹层除外）；选项行高 32、水平 10、inner 8 高亮 `--mal-hover-on-panel`；选中 = 右侧 14px ✓ + `font-medium`，不另铺色。
- 选项顺序按所属目录排列，媒体规格顺序见 §7.1。

### 5.5 Tab 与分段控件

- 页面级 tab（`WorkspaceTabs`）：pill tab，激活底 `--mal-chip` + `--mal-text-heading`，未激活透明 `--mal-text-secondary`；不用底边下划线（存量 `.tab-active` 迁移）。
- 分段控件（图片/视频、视图切换）：轨道 pill 底 `--mal-chip`，内边距 2，选中 plate `--mal-raised` + 1px `--mal-border`，高 28（轨道 32）；plate 位移 200ms `--motion-ease-move`；`role="radiogroup"`/`radio` 或 `tablist`/`tab`，方向键可切换。

### 5.6 对话框与抽屉

- 遮罩 `--mal-overlay-modal`；容器 container 12，底 `--mal-raised`，1px `--mal-border`，阴影 `--mal-shadow-modal`，内边距 20。
- 宽度：确认 `min(400px, 100vw - 32px)`；表单 `min(480px, 100vw - 32px)`；复杂表单/选择器 `min(640px, 100vw - 32px)`，主体可滚动，最高 `85dvh`。设置工作台例外：`min(1040px, 100vw - 32px)`，导航占 208px，窄屏横置导航、外框最高 `92dvh`；连接工作台字段为 42px 高、8px 圆角，按分区垂直排列。
- 标题 18/500 `--mal-text-heading`，描述 14 `--mal-text-secondary`。按钮行右对齐，顺序「次要 → 主要」，主要为反相 CTA（删除为 danger）。
- 可放弃的对话框：底部「取消」+ Esc + 点遮罩关闭，不放右上角 ×；确认类（删除、覆盖）不因点遮罩关闭，默认焦点在「取消」。媒体放大预览（lightbox）例外：保留右上角 × 与 Esc，点遮罩关闭。
- 抽屉/检查器：从右侧滑入 360（mobile 为底部面板，默认高 60dvh，可拖到 92dvh），1px 左边框，阴影 `--mal-shadow-drawer`。
- 实现统一复用 `useModalDialog` 与 `ConfirmDialog`，不再新造平行对话框。

### 5.7 卡片、表格、列表

- 卡片：container 12，底 `--mal-panel`，1px `--mal-border`，零阴影，内边距 16；可点卡 hover 边 `--mal-border-strong`，选中边 `--mal-accent` + `--mal-accent-soft` 底。
- 表格（`.compact-table`）：表头 12/500 `--mal-text-secondary`，底透明，下边 1px；行高 ≥ 40（含媒体缩略图的行 ≥ 88）；行 hover `--mal-hover-on-panel`；数值列右对齐 `tabular-nums`；不画竖线。
- 列表行：高 36（桌面）/ 48（mobile），选中 `--mal-chip`，hover `--mal-hover`。

### 5.8 反馈

- Toast：底部居中（mobile 底部安全区之上），pill（换行后变 container 12），底 `--mal-raised`，1px 边，`--mal-shadow-menu`，最大宽 `min(480px, 100vw - 32px)`；成功 3s、信息 4s、错误不自动消失；hover/focus 暂停计时。
- 内联错误：`-soft` 底 + 1px `-border` + `-fg` 文字 + 14 图标，inner 8。
- 空态：居中，24px 图标 `--mal-text-tertiary`，标题 14/500，说明 12 `--mal-text-secondary`，一个主操作按钮；不放插画。
- 骨架：`--mal-chip` 静态块（不做扫光），200ms 后才出现；等待超过 1s 加 14px spinner。
- spinner：14/16/20，线性旋转 1000ms，reduced-motion 下静止。

## 6. 深度与动效

### 6.1 深度

| 级别 | 处理 | 用途 |
| --- | --- | --- |
| 0 平面 | 无影无边 | 页面、大部分内容 |
| 1 描边 | 1px `--mal-border` | 卡片、表格、分区 |
| 2 抬升 | `--mal-panel` / `--mal-raised` 底 + 1px | 卡片、浮层 |
| 3 浮层阴影 | 登记阴影 token | 菜单、对话框、抽屉 |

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
- 分辨率档位顺序：`480p` → `720p` → `1080p` → `768P`（厂商原生档，按厂商原文显示）→ `1.5K` → `2K` → `4K`。像素表之外的厂商档（如 768P）只显示档名，不推算像素。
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

## 8. 图标与图像

- 图标库只用 `lucide-react`；同一动作全站同一字形（生成 `Sparkles`、重新生成 `RefreshCw`、放大 `Maximize2`、下载 `Download`、删除 `Trash2`、视频 `Film`、图片 `Image`、音频 `Music`、引用 `Link2`、分镜 `LayoutGrid`、时间线 `GanttChart`）。新增前先在代码库搜同义动作已用的字形。
- 尺寸：12（画面角标、密集表格）/ 14（按钮、菜单、chip 默认）/ 16（工具栏、标题旁）/ 20（lightbox、画框占位、toast）/ 24（空态）；描边宽 2（≥20 时 1.75）。
- 颜色继承 `currentColor`；装饰性图标 `aria-hidden`。
- 资产缩略图：人物三视图等设定图按资产比例（16:9，`ASSET_SHEET_ASPECTS`）在 F2 展示；头像式圆形裁切只用于用户头像。
- 品牌 logo / 应用图标只出现在侧栏品牌位、登录页与关于页；工作区不放插画与吉祥物。

## 9. 移动端（mobile 档 < 768）

- **D-018 触控**：所有可点目标热区 ≥ 44×44（可见尺寸可小于 44，用透明内边距或 `::after` 扩热区）；相邻目标间距 ≥ 8；hover 专属的操作在 `@media (hover: none)` 下常显。
- 布局：单列；页面内边距 16；侧栏与会话栏变左侧抽屉（280 宽，遮罩 `--mal-overlay-modal`）；检查器、选择器、规格弹层变底部面板（顶部 4×36 抓手 pill，默认 60dvh，最高 92dvh，下拉关闭，不放右上角 ×，保留可访问的关闭按钮）。
- 安全区：底部固定元素（composer、toast、底部面板）加 `env(safe-area-inset-bottom)`；顶部栏加 `env(safe-area-inset-top)`。
- 媒体：F2 网格按 §7.4 mobile 列宽；9:16 媒体在详情页满宽展示，高度上限 `70dvh`；视频控制条常显，按钮热区 44；`playsInline` 必须。
- 输入：字号 16；软键盘弹出时 composer 贴键盘（`visualViewport` 适配），不遮挡发送按钮。
- 字号：阅读最小 12，控件 14；表格在 mobile 改为卡片列表（每行一卡），不出现横向滚动的宽表（画布与时间线除外，它们在容器内平移）。
- 手势：抽屉支持左滑关闭；lightbox 支持左右滑切换、下滑关闭；长按等同右键菜单。

## 10. 可访问性

- 焦点：一律 `:focus-visible` 显示 2px `--mal-focus-ring` outline，偏移 2；不得 `outline: none` 而无替代。
- 对比度：正文 ≥ 4.5:1，大字/图标/控件边界 ≥ 3:1；状态不能只靠颜色（状态点旁必有文字或图标形状）。
- 对话框：打开时焦点进入（表单聚焦首个输入，确认框聚焦取消），Tab 循环，关闭后焦点回到触发元素。
- 动效：尊重 `prefers-reduced-motion`；媒体不自动播放。
- 语言：`<html lang>` 跟随界面语言（既有）。

## 11. 主题系统与可更换主题策略（D-019）

### 11.1 三层 token

| 层 | 命名 | 内容 | 主题可否覆盖 |
| --- | --- | --- | --- |
| Tier-1 语义 slot | `--mal-<类别>-<子类>` | §2.1–2.3 的层面、文字、操作色 | 可以：主题主要覆盖这一层 |
| Tier-2 兼容 alias | 历史名 `--color-surface / panel / edge / accent / zinc-* / white`、`--result-*`、`--scrollbar-*` | 值为 `var(--mal-*)` 引用 | 不直接覆盖；随 Tier-1 自动变化 |
| Tier-3 singleton | `--mal-status-*`、`--mal-media-*`、`--mal-overlay-*`、`--mal-shadow-*`、`--mal-kind-*`、`--motion-*`、`--text-<n>` | 语义/媒体/分类/阴影/动效/字号 | **不可覆盖**（受保护，守卫测试拦截） |

- 颜色值以空格分隔的 RGB 三元组存储（`20 20 20`），Tailwind 用 `rgb(var(--x) / <alpha-value>)` 消费，保留 `bg-x/20` 透明度修饰能力。
- Tailwind 语义色名：`surface`、`panel`、`raised`、`hover`、`chip`、`line`、`line-strong`、`fg`（primary）、`fg-heading`、`fg-muted`（secondary）、`fg-subtle`（tertiary）、`fg-placeholder`、`fg-disabled`、`cta`、`cta-fg`、`accent`、`accent-fg`、`status-{running,awaiting,success,warning,danger}`（及 `-fg`）、`kind-{video,image,audio,text,reference}`、`letterbox`。存量 `zinc-*`、`white`、`edge`、`accent` 类通过 Tier-2 alias 继续工作，逐步迁移。

### 11.2 文件与 owner

| 文件 | 职责 |
| --- | --- |
| `apps/web/src/app/tokens.css`（新建） | Tier-1 两套内置主题块、Tier-2 alias、Tier-3 singleton；数值唯一出处 |
| `apps/web/src/app/globals.css` | `@import` tokens；组件原语类（`.btn`、`.input`、`.panel`…）只消费 token |
| `apps/web/tailwind.config.ts` | 语义色名、`text-10…28` 字号、圆角别名（`rounded-pill/container/inner`）、动效时长映射到 CSS 变量 |
| `apps/web/src/lib/theme/themes.ts`（新建） | 主题注册表：`{ id, type: "dark" \| "light", labelKey }`，内置 `mal-dark`、`mal-light` |
| `apps/web/src/lib/theme/provider.tsx` | 模式 `system \| dark \| light` + 具体主题 id；写 `<html data-theme="…" class="dark|light">` 与 `color-scheme` |
| `apps/web/src/app/layout.tsx` | 首帧前内联脚本读取 `mal_theme`，避免闪烁（既有，扩展 `system`） |
| `apps/web/src/app/designSystemDiscipline.test.ts`（新建） | 源码守卫（§13） |

### 11.3 主题选择器

- 主题块写成 `:root, [data-theme="mal-dark"] { … }` 与 `[data-theme="mal-light"] { … }`；保留 `.dark` / `.light` 类作为兼容（Tailwind `darkMode: "class"` 与存量 `.light` 选择器继续生效）。
- 模式：`system` 跟随 `prefers-color-scheme` 并监听变化；`dark` / `light` 固定。默认仍为 `dark`（D-002），`system` 为新增选项。持久化键 `mal_theme` 取值扩展为 `system | dark | light`，旧值 `dark` / `light` 原样兼容。
- 切换入口：账户菜单（AccountDock）内的主题切换保持在下拉中（既有约定），改为三态分段控件。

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
| 创作首页（`/` 与 `/p/[id]/create` 共用 shell） | `apps/web/src/components/home/creationHome.css`、`CreationWorkspace.tsx`、`GenerationComposer.tsx` | 品牌三色 `--color-art-primary/secondary/tertiary`（科技蓝炫彩，2026-09-24 用户决策）；Hero 径向渐变背景与网格纹理；Hero 标题渐变字与一次性光扫；composer 玻璃卡（backdrop-filter 28px、渐变 1px 描边、`0 24px 64px` 阴影）；分段控件渐变拇指；提交按钮品牌色 | 在 shell 外使用品牌三色；时间线/候选卡/资产检查器内使用渐变；改动时间线媒体画框的 §7 规则 |
| 登录页 | `apps/web/src/app/login/page.tsx` | 品牌 logo、品牌三色点缀 | 渐变背景之外的装饰插画 |
| 侧栏品牌位 | `AppSidebar.tsx` `.rail-logo-mark` | logo 原色 | 用 logo 色做选中态 |
| 创作首页会话栏（2026-09-24 视觉定稿） | `apps/web/src/app/globals.css` 的 `.rail-logo-mark`、`.rail-primary`、`.rail-monogram[data-draft]`、`.rail-session[data-active]` | 字母标 135° 品牌渐变底；「新建会话」1px 渐变描边（padding-box/border-box 双层背景）；草稿下划线与选中左侧 2px 指示条用 inset box-shadow 绘制（指示层，不是抬升阴影） | 把这些渐变/内阴影复制到会话栏之外；字重超过 600 |

- 创作首页标记为 `protected`：迁移任务只做字号/圆角/间距/中性色的 token 归一，不改动上表允许的品牌例外与既有布局几何（232/248/360/880/44）。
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

- **棘轮基线**：`apps/web/src/app/designSystemBaseline.json` 记录每个文件每条规则的存量计数；测试要求当前计数 ≤ 基线（新文件基线为 0）；迁移任务完成后同 PR 下调基线。基线只能下调，上调视为违规（需先改本规范登记豁免）。
- **token 守卫** `themeTokens.test.ts`：两套主题 slot 完整、对比度与 ΔL 规则（§11.4）、Tier-3 不在主题块中被覆盖、Tier-2 alias 全部引用 `--mal-*`。

### 13.2 迁移台账与验收证据

- 台账即 backlog 的 `_index.tsv`：每个 surface 一个任务，状态 PENDING → DONE；`protected` 面（创作首页）在任务「局限」中写明保护内容。
- 每个 UI 迁移任务的完成证据至少包括：守卫测试该文件计数降到 0（或写明剩余登记豁免）、相关组件测试通过、Dark/Light 两模式是否目检（如实）。
- 本规范改值走「改 `tokens.css` → 同 PR 更新守卫/基线/本文 → 任务记录写明依据」，不为了消红私加豁免。
