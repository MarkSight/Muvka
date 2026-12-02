# 幕咔全站界面与交互改版

记录标识：2026-12-01-studio-interface

任务形态：开发。项目 `D:\3.开发\Muvka`，基线 `abe1d412`。同工作区已有 Drama3 后端、词典及更新日志改动。

## 入口闸门

保留项目、会话、草稿、生成、素材、工作流、设置、回收站与登录的原有操作及路由。完整链路覆盖首页输入与模式切换、资产抽屉、项目列表、项目内各阶段、弹层和桌面与窄屏导航。

## 需求与设计契约

- D1 用户再次修订主视觉，采用冰蓝行星和银白轨道观景台。半透明面板承载输入、模式与提交。使用指定的 ComfyUI H3 生成可离线播放的无声短片。静态首帧适配减少动态效果、播放受限与加载失败。
- D2 工作区沿用中性色查看媒体，背景适度透出。重新安排页面导航、工作标题、主要和次要按钮，让焦点、当前阶段、禁用与进行中有可辨识状态。
- D3 在窄屏上导航可收起，工具和表单可访问，长页面由正确的区域滚动。支持明暗主题及中英日界面。
- D4 全程复用既有请求、权限、缓存及存储。用现有测试与隔离的真实浏览器核对入口操作、页面、主题、减少动态和窗口尺寸。
- D5 根据首页截图修订层级。空间站铺满视口底层，标题直接排在页面上。侧栏、顶栏和输入卡浮在暗淡的画面上。沿用本地视频与静帧，桌面及手机核验整窗覆盖、低不透明度和暂停后的交互。

## 任务图与写入边界

| ID | 负责人 | 可写文件 | 行为与验收 | 状态 |
| --- | --- | --- | --- | --- |
| studio-library-1201 | DSH 独立桌面聊天 | `apps/web/src/app/projects/page.tsx`、`apps/web/src/app/login/page.tsx`、`apps/web/src/components/projects/projectLibrary.css` | 重排项目列表、创建与登录，保留原始入口，并验证各自的测试 | 已交回 |
| studio-navigation-audit-1201 | Claude Code 独立桌面聊天 | 只读 | 审查阶段页、抽屉、快捷键与移动布局的用户路径和现有测试，返回具体风险与证据 | 原生创建受阻 |
| studio-design | Codex | 品牌媒体、共享样式、首页、项目壳与阶段页、设置等共享组件及针对性验证 | 半透明动态背景、控件体系、真实交互与全路由验收 | 界面已实现，完整制作回归尚待复核 |

组长负责集成、全局验证、设计规范和本记录。桌面任务只能使用各自的新聊天。发布和修改用户的真实项目数据不属于该次验收。

桌面检查点：DSH 在独立会话 `ab9d5105-20bd-4bcd-9f0f-7c2d3cc61381` 完成改动并返回最终回复，原生状态为 `native_turn_ended`。Claude Desktop 原生创建返回 `claude_project_bootstrap_session_required`，该项目缺少可用中转，会话未创建。组长负责共享界面与浏览器验收。

## 开发说明

改动范围（目录/文件清单）：apps/web/public/studio/,apps/web/src/app/,apps/web/src/components/,apps/web/src/lib/i18n/dictionaries.ts,docs/design-rules/DESIGN.md

整站共用 ComfyUI MiniMax H3 生成的银白空间站短片。固定在视口底层的装饰先显示封面，页面可见且允许动态时播放。通用控件负责各制作页的工具栏、输入框、选择状态与对话框。项目库与登录表单在同一套样式下单独重排。

## 设计符合性对照

| 契约 | 实现 | 验证入口 |
| --- | --- | --- |
| D1 | StudioMotion、orbital-station.mp4 | H3 任务 `611a1b39-dbe0-42da-90a6-925b7d48531f`，浏览器播放、拒载与静帧用例 |
| D2 | studio.css、项目壳、PageToolbar、项目库与登录 | 隔离数据的制作页访问和真实项目表单 |
| D3 | 四档创作布局、移动导航、设定面板 | 浏览器几何、axe、键盘和三语言矩阵 |
| D4 | 沿用业务路由、草稿与会话接口 | 草稿恢复、候选删除、参考图上传与侧栏回归 |
| D5 | 根布局的 StudioMotion、studio.css、首页标题与顶栏播放控件 | 首页双主题、手机滚动、切换我的空间、跨路由保留整页背景 |

## 决策记录

视频打包在本地。沿用用户选定的科幻画面和现有明暗主题，深色背景的不透明度为 17%，浅色为 9%。标题与输入卡直接排在整页背景上。用户指定的 WebP 路径保留，媒体 URL 带版本以更新旧封面缓存。

## 内部自检

逐文件核对本任务写入范围。审查覆盖由 `markgate.sh --changed-files .tmp/studio-changed-files.txt gatecheck review` 对照；同工作区预先存在的 Drama3 后端与更新日志属于独立改动。

| 文件 | 裁决 | 依据 |
| --- | --- | --- |
| apps/web/public/studio/amber-film.webp | PASS | 核对 1024×576 静态封面，与 H3 输出首帧一致。 |
| apps/web/public/studio/orbital-station.mp4 | PASS | ffprobe 验证 H.264、8.92 秒、仅视频轨。浏览器实际解码播放。 |
| apps/web/src/app/designSystemDiscipline.test.ts | PASS | 只为共享底层光照登记背景渐变，其余工作区规则继续扫描。 |
| apps/web/src/app/globals.css | PASS | 明暗主题分别提供可读的冰蓝与深蓝强调色。 |
| apps/web/src/app/studio.css | PASS | 共享舞台、页头、表单、状态、设置和抽屉共用颜色与焦点。 |
| apps/web/src/app/layout.tsx | PASS | 在基础样式之后装入全站样式。 |
| apps/web/src/components/AppProviders.tsx | PASS | 动态偏好包裹现有界面，沿用身份和查询 Provider。 |
| apps/web/src/components/AdminPreview.tsx | PASS | 账户预览提示使用完整的状态前景色。 |
| apps/web/src/components/shell/StudioMotion.tsx | PASS | 全站共用一个背景播放器。系统偏好、手动选择、页面可见性与静帧回退在同一处处理。 |
| apps/web/src/components/shell/StudioMark.tsx | PASS | 光圈图标装饰隐藏，品牌名由相邻文字朗读。 |
| apps/web/src/components/shell/AccountDock.tsx | PASS | 管理员和成员的身份说明采用次级文字色，供玻璃菜单上阅读。 |
| apps/web/src/components/home/CreationHomeShell.tsx | PASS | 响应式切档、标签键盘操作与历史/资产互斥抽屉保留草稿。 |
| apps/web/src/components/home/CreationWorkspace.tsx | PASS | 空态直接排列标题与生成器，时间线沿用原读写接口。 |
| apps/web/src/components/home/CreationScopeShelf.tsx | PASS | 项目选择按钮与打开项目链接独立。 |
| apps/web/src/components/home/creationHome.css | PASS | 海报暗部承托标题，手机参数换行，高级设置限于工具栏宽度。 |
| apps/web/src/components/generation/GenerationComposer.tsx | PASS | 高级设置支持 Escape 返回焦点，离开后自动收起。 |
| apps/web/src/app/p/[projectId]/layout.tsx | PASS | 用已授权的项目名标示侧栏，当前阶段有 aria-current。 |
| apps/web/src/components/shell/PageToolbar.tsx | PASS | 工具动作与标题分组，自适应重排。 |
| apps/web/src/components/shell/SidebarDrawer.tsx | PASS | 窄屏导航使用原生 dialog，退出回到触发按钮。 |
| apps/web/src/components/settings/GeneralSection.tsx | PASS | 动态开关读写共享设置，尊重系统减少动态偏好。 |
| apps/web/src/components/settings/SettingsModal.tsx | PASS | 当前栏目供辅助技术识别，并适配窄屏表单。 |
| apps/web/src/app/projects/page.tsx | PASS | DSH 独立完成项目区和创建区，复核各菜单和链接。 |
| apps/web/src/app/login/page.tsx | PASS | DSH 独立完成表单和身份切换，保留登录与注册请求。 |
| apps/web/src/components/projects/projectLibrary.css | PASS | 项目库、登录的视口断点和色值复用共享主题。 |
| apps/web/src/lib/i18n/dictionaries.ts | PASS | 复核本次的三语言动态开关和镜头输入提示，原有并行改动另行处理。 |
| apps/web/src/app/homeParity.contract.test.tsx | PASS | 覆盖四档静态结构、实体操作、封面首屏。 |
| apps/web/src/components/home/CreationHomeShell.test.tsx | PASS | 核对窄屏和桌面导航、焦点与主题结构。 |
| apps/web/src/components/home/CreationHome.a11y.test.tsx | PASS | 覆盖按键、真实控件与可聚焦状态。 |
| apps/web/src/components/home/creationHomeProtected.tokens.test.tsx | PASS | 检查媒体叠层、玻璃输入框、对比色及点击热区。 |
| apps/web/src/components/shell/sidebarCollapse.test.tsx | PASS | 覆盖原生抽屉关闭与侧栏状态复原。 |
| apps/web/src/app/homeCreation.e2e.test.tsx | PASS | 按四档实测几何、三语言和媒体生命周期，使用真实账户和文件选择器。 |
| docs/design-rules/DESIGN.md | PASS | §12 记录了共享背景、海报及侧栏的四档变体。 |

## 测试层级与反向回归

项目库与登录的独立桌面验证结果为 95 通过、1 跳过，覆盖英中日以及 1440、390、320 像素宽度。共享工作区检查覆盖登录后的实际创作入口、桌面及移动导航、已打开项目与 14 条阶段路由。具体结果见同名证据目录。

最后检查点记录如下。

- H3 的静帧和无声循环已从真实首页播放。桌面 1440 像素、手机 390 像素和浅色静态模式均留有截图。首页浏览器矩阵通过了 13 项，包括四档视口、三语言、手动暂停与系统减少动态、拒载后继续输入、连续加入六张参考图、会话恢复及候选删除。
- 第一轮使用实际接口打开了 14 个制作阶段入口，均返回 HTTP 200，浏览器没有未捕获异常。第二轮的双视口和参考片详情检查在任务中断时结束。单集制作向导的完整回归停在等待「提取资产」，账户预览修正提示文字对比度后，独立重跑未完成身份切换断言。
- 扩展的组件测试 1066 项通过。另有一项原有连接能力测试期待 ComfyUI 仅支持图片和视频，当前工作区已另行加入 TTS。此差异属于既有语音开发。
- 已停止隔离的 Next.js 浏览器服务，恢复工具自动改写的 TypeScript 配置和类型引用。所有项目操作只使用测试数据库。

## 整页背景复核

- 在真实浏览器核对 1440×900 桌面和 390×844 手机。播放器四边与浏览器窗口重合，覆盖侧栏和顶栏后方。手机缩到 390×400 后滚动创作区，播放器仍贴住窗口。标题使用主题文字色，输入、切换「我的空间」和打开项目正常。
- 深色背景不透明度为 17%，浅色为 9%。暂停后刷新仍为暂停，系统减少动态时使用静帧，模拟视频加载失败时封面正常且提示词仍可编辑。登录、项目库和项目任务页均实测共用整窗背景。
- 7 个组件与设计契约测试文件共 123 项通过。Playwright 的背景用例及两种主题下四档宽度的导航、遮挡和可访问性用例均通过。两次临时服务均已关闭，Next 自动写入的配置已恢复。
- 本次截图位于同名证据目录的 `orbital-backdrop-desktop.png`、`orbital-backdrop-mobile.png`、`orbital-backdrop-light.png`。

## 非首页逐页改版

用户要求每个工作区按实际任务重新排版。此前登录与项目库做过结构调整，项目页主要接入了共享侧栏、工具栏和背景；各阶段的编辑内容仍需逐页重排。沿用已确认的轨道背景、主题与现有词典。所有验证使用隔离数据。

| ID | 负责人及写入边界 | 用户可见契约与验收 | 当前状态 |
| --- | --- | --- | --- |
| stage-writing-1201 | DSH，新会话。独占 `app/p/[projectId]/{novel,script}/page.tsx` 与这两个路由下的 CSS、`components/novel/*.tsx` 和这两个路由的布局测试 | 小说将原稿、记忆与大纲排成写作台，剧本将集数与正文分开，导入、编辑和已有版本在窄屏仍可用 | 已收原生回复，79 项定向测试通过 |
| stage-media-1201 | DSH，新会话。独占 `app/p/[projectId]/{assets,sound-library}/page.tsx` 与这两个路由下的 CSS、`components/assets/*.tsx`、`components/sound/*.tsx` 及所属布局测试 | 素材浏览优先图像，筛选、编辑、声音试听和上传有各自位置；核对列表、空态与弹层 | 已收原生回复，100 项定向测试通过 |
| stage-interaction-audit-1201 | Claude Desktop，新会话，只读 | 审查现有制作切步、画布、导出、设置和窄屏交互的真实入口及适用验收 | 原生创建需要本项目的本地中转会话，本批只读支线受阻 |
| stage-workbenches-1201 | Codex，独占其余项目路由及其局部组件、设置、我的空间、项目壳、共享样式、字典、验证和记录 | 创作立项、制作、交付、批量推广、分支地图、画布、参考拆解列表与详情、助手、任务、技能各有针对实际内容的布局。设置与我的空间整理导航、内容和动作。登录与项目库复核真实入口。保留权限、场景差异、已有数据、模型和任务行为 | 已完成页面集成与交互实测 |
| stage-verification-1201 | Codex，依赖以上实现 | 逐路由对照代码和双视口浏览器实拍；用样例项目覆盖编辑、筛选、列表与详情、制作阶段和返回。表格允许局部滚动，内容与主操作可触达。在同一证据目录保存路由检查结果 | 已通过 23 组双视口检查及 15 项浏览器回归 |
| stage-delivery-1201 | 从组长范围抽出，交 DSH 新会话。独占 `app/p/[projectId]/{delivery,promo_batch}/page.tsx`、各自的局部 CSS、`components/delivery/*.tsx` 及这两个页面的测试 | 交付按质检、成片、下载组织；批量推广分开启动、批次与矩阵，宽屏同时看操作和结果，手机保留完整表格的局部滚动 | 已收原生回复，79 项定向测试通过 |

桌面交接已提交。写作聊天为 `0e0e156b-7a7a-44ef-b4df-a884cd63d3e0`，媒体聊天为 `6c809fac-23d2-4b84-bbbc-37701a984df2`，交付聊天为 `09084524-c7c2-4b1d-a85f-fde21e4487a0`。三项 DSH 原生任务均已返回完成正文。Claude 原生创建返回 `claude_project_bootstrap_session_required`，只读审查分支受阻。

项目位置为 `D:\3.开发\Muvka`。现有首页媒体与业务状态由既有组件持有。项目配置、真实数据库、后端和供应商接入均在本批写入边界之外。页内主次信息由各页面 owner 排布，组长负责共享导航、样式、移动端整合和运行验收。

### 页面与交互验收

工作区以实际路由为准。项目内包含 15 个页面，登录、项目库和创作首页组成其余页面。「我的空间」和设置在既有入口内打开。项目权限决定哪些阶段出现在侧栏。

| 文件与范围 | 实际验证 |
| --- | --- |
| `app/p/[projectId]/layout.tsx`、`lib/scenarios/icons.ts`、`lib/i18n/dictionaries.ts`、`app/stageWorkspaces.css`、`app/layout.tsx` | 项目阶段与常用工具分组。23 组页面与状态在 1440×900 和 390×844 两档均验证视口背景和内容宽度。 |
| `novel`、`script`、`components/novel` | 打开故事记忆，从目录定位第二章，从分集索引选中第二集，编辑正文并保存。 |
| `assets`、`sound-library`、`components/assets`、`components/sound` | 先按类型再按名称筛选素材。实际播放和暂停样例音频，打开上传弹窗。多选标签沿用设计规定的交集，同一条主素材或派生素材需具备所有选中的标签。 |
| `create`、`production` | 快速创建读取当前项目的类型，保存简介并进入对应计划。已有计划再次进入会直接打开原计划。旧场景可沿原制作入口继续。漫剧在原有六个步骤间切换，广告在八个步骤间切换。有分镜与视频候选的项目可查看内容，空项目可以直接前往剧本。 |
| `canvas`、`components/canvas/CanvasToolbar.tsx`、`branch_map` | 切换瀑布与关系图并搜索，宣发画布切换片段，互动项目切换模拟与完整性检查。 |
| `promo_batch`、`delivery`、`components/delivery/SeriesCompilationPanel.tsx` | 真实批次可浏览配置、矩阵及任务，交付页可以从成片定位至质检及工程导出。 |
| `breakdowns` 列表与详情、`components/breakdown/BreakdownReport.tsx` | 从已完成参考片进入镜头报告，查看节奏和镜头并返回列表。 |
| `agent`、`skills`、`tasks` | 在手机上展开和收起助手工具与流程，在技能目录检索，任务页筛出失败任务。 |
| `components/settings/SettingsModal.tsx`、`components/shell/AccountDock.tsx`、`lib/client/openSettings.ts`、`components/home/CreationSpace.tsx` | 设置宿主独立于侧栏抽屉。缩窄视口时保留对话框，手机可以切换栏目和关闭。「我的空间」支持键盘 Home、End 与左右方向键。 |
| `app/login/page.tsx`、`app/projects/page.tsx`、`components/home/CreationHomeShell.tsx` | 登录表单等待处理器准备完毕才开放输入与提交。浏览器真实登录后按名称查项目，在全页背景上填写提示词。 |

复核用的脚本、数据库和服务位于本项目临时目录。早期开发预览的热重载使个别导航实测中断，最后采用隔离生产构建。分镜测试素材按项目的 JSON 字段格式落盘后重跑了两种制作台。浏览器结果与 46 张实拍在 `.markgate/logs/2026-12-01-studio-interface/stages`，`index.html` 可以同时查看同页桌面、手机画面。`verification.json` 记录了每组实际操作、背景四边和内容宽度。

### 最终结果

- 最终生产构建及 TypeScript 校验通过。界面、组件与设计契约共 128 个测试文件，1270 项通过。现有的仓库根目录 AGENTS.md 文件检查按其规则跳过一项，本项目的工作约定来自本次聊天。
- 实际浏览器回归 15 项全部通过，包括全页视频播放、暂停、记住偏好、系统减少动态效果、两种主题下四档视口、三语言、账户预览、会话恢复、上传和一集完整制作。整集用例以固定输出代替付费生成，制作流程、候选采用与媒体播放采用真实应用路径。逐项结果见 `stages/browser-regression.json`。
- 测试中的「快速创建」曾遇到返回已有计划的冲突，现已按当前项目类型创建并在再次进入时打开原计划，浏览器验证两次打开的计划 ID 一致。
- 临时浏览器服务已停止，已逐项比对并恢复 Next 自动改写的 tsconfig.json 和 next-env.d.ts。样例、登录和生成用的测试数据均在隔离目录。DSH 三份原生回复均已复核。Claude 的独立只读审查受本项目原生会话初始化限制。
