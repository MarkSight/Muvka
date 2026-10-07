# Changelog

## 2026-10-07

### Fixed

- 修复 E2E 回归第 8 轮发现的缺陷（F-132～F-144）：交付墙集卡片不按集号、长片时间线提示是英文状态链、部分交付的卡片不说明是哪条轨、门禁条目只写「Gate N」（改为「第 M 集 · 第 K 条轨」，非视频门禁标为「关键帧 / 图片检查」）；确认框遮罩顶部 24px 没压暗（`m-0` 被 `space-y` 父级压过，改 `!m-0` 并加守卫测试）；资产提取遇到不存在的原文块 id 整单失败（丢弃未知 id 保留有效行，全无有效来源时同批重跑一次）；连续性详情技术详情对无 id 发现仍显示复制按钮、`Sent as` 与候选行露十六进制指纹、`Blocked` / `History` 露原码；Canvas 卡片与检查器显示 `@[asset:ast_…]`、原始镜头枚举与键名，失败占位块在浅色主题是黑块；任务页失败原因露原始码 / 英文原文 / 内部 `cwf_` id / 内网地址（补齐三语白话）；「从其他镜头采用」是上百个裸 `cnd_` 按钮（改为按来源镜头分组的「第 N 镜 · 候选 K」）。（[复盘](docs/fixlog/2026-10-06-e2e回归第8轮缺陷修复.md)）

## 2026-10-06

### Improved

- E2E 20 集漫剧测试缺陷修复（F-001～F-085）的体验部分：Production 页头分两行、窄屏（<768）项目页与项目列表侧栏改抽屉；账号下拉恢复语言 / 主题快捷项；设置弹窗宽度稳定、高度随内容；API 连接卡片预填内置 Base URL、本地网关 key 可选、个人连接可调并发并显示生效值、文本模型标注视觉能力、不可达模型标「不可用」、ComfyUI 卡片可导入工作流；小说事件确认后行内显示状态并可撤销、按章分组、章节全选与「提取全部未提取章节」；剧本生成显示已用时与取消；分镜表提示词折叠、首列固定、「生成所选图片」一次提交、单镜重试；连续性面板默认一行人话摘要、诊断收进「高级」；资产页大卡网格、派生菜单、跨类未生成徽标、失败原因与重试、候选「采用」引导与批量采用；Tasks 页失败原因首句、同描述失败分组、窄屏卡片、分页；Agent 默认选中已配置文本模型、用量指标收进详情；Delivery / Branch map / Skills / Canvas / 快速创建页空态与三语。（[backlog](.markgate/backlogs/2026-10-05-e2e-20集漫剧测试/_index.md)）

### Fixed

- 修复 E2E 20 集漫剧测试中阻塞制作链路的缺陷：分镜图 409 确认框在开发模式一出现即自取消、新建对象被判为遗留数据、分镜图默认模型无参考位（改为按引用数自动路由 t2i / ref1 / ref2）、关键帧准入不接受人工批准且无批准入口、新数据根没有 ComfyUI 工作流（启用时幂等注册内置 studio 工作流）、批量出图结果可能串位、任务列表挤出排队中的旧任务、Agent 召回失败吞掉整轮与空转无停止、服务重启后遗留任务约 1 分钟才回收、章节大纲 / 资产抽取 / 资产提示词 / LLM 空闲超时的一次性失败不自动恢复、字典值中的 `\xd7` / `\xb7` 字面转义、Branch map 读写 400、首页 My space 样式丢失。（[复盘](docs/fixlog/2026-10-06-e2e-20集漫剧测试缺陷修复.md)）
- 修复 E2E 回归第 3 轮发现的缺陷（F-086～F-097）：已有选中图的资产重新生成一律 `reference_capacity_insufficient`（资产入口改为按引用数选模型）且失败会把卡片整体标成失败、盖住原图；分镜图批内一个 3 引用镜头让整批 409（改为逐镜分流）；分支图第二次起保存全部 400（补 `expectedVersion`）；失败原因到处显示原始错误码、英文界面出现中文 message（统一 code→三语白话）；任务队列缩略图相对路径 404；剧本页骨架 / 改编策略生成后不刷新（含漫剧场景）；Canvas「重试」不重发请求；新会话 pins 404；未填 key 的连接显示 Configured；套餐加载闪 `$0`；集数单位重复、模板卡未翻译、窄屏按钮与失败卡截断；单条事件确认无提示；分镜总时长超目标不提示；制作页「选择无视频轨道」把已有成片的轨道也算进去导致重复生成视频。（[复盘](docs/fixlog/2026-10-06-e2e回归第3轮缺陷修复.md)）
- 修复 E2E 回归第 4 轮发现的阻塞缺陷（F-099～F-109）：分镜挂 3 个以上资产时所有分镜图 409 永远出不来（必需视觉参考改为场景 + 主角色两张，其余作文字提及，分镜表可调整）；只有一个已采用候选时找不到「人工批准为关键帧」、视频提交成批 `reference_capacity_insufficient`；视频候选无法采用导致多候选轨道不能导出（新增视频候选采用，门禁未通过需确认）；采用分镜图或改挂接后轨道参考过期（提交前自动重算）；私有网关下视频远程恢复一律 `url_forbidden`；资产批量一个失败整批 409 且不点名；原码与中文 message 残留；窄屏新建按钮被裁；候选用词统一为「采用」。（[复盘](docs/fixlog/2026-10-06-e2e回归第4轮缺陷修复.md)）
- 修复 E2E 回归第 5 轮（真实数据目检）发现的缺陷（F-110～F-115）：本地 / 试用发行可导入与删除 ComfyUI 工作流（服务器发行仍限管理员）；视频轨被一律误判「过期」（关键帧承载的资产不再算新增）；视频轨首屏改为轨道、连续性折叠；分镜表资产名可读、不再被操作列覆盖、提示词内引用也显示资产名；分镜提示词以本地化小节展示而非原始 JSON 与枚举；「First frame First frame」重复标签；连续性面板与任务页的原始码补齐三语白话。（[复盘](docs/fixlog/2026-10-06-e2e回归第5轮缺陷修复.md)）
- 修复 E2E 回归第 6 轮发现的缺陷（F-120～F-124）：资产抽取因可选 visualSpec 字段为空串整单失败、失败原因是整段 Zod JSON（改为「码 + 字段路径」白话）；隔离技能在模型流式生成工具参数期间约 120 秒空闲超时、缺写入工具即失败（工具参数活动计入空闲计时，缺写入时同任务重跑一次）；交付墙每集显示 Missing（原生画幅以已采用 / 唯一成功候选为已交付、与批量导出同口径，非原生画幅为「可选」，门禁证据折叠为一行摘要）；交付墙预览一律「Failed」（项目相对路径被当成站点 URL 导致 404）；`reference_capacity_insufficient` 区分缺关键帧与超容量；连续性详情「高级」区原始枚举与 `ast_` / `mat_` id 改为三语标签、资产名与「复制 ID」。（[复盘](docs/fixlog/2026-10-06-e2e回归第6轮缺陷修复.md)）
- 修复 E2E 回归第 7 轮发现的缺陷（F-125～F-131）：资产抽取视觉列表超 64 条整单失败（改为保留前 64 条并记警告）、失败原因露出 JSON 或英文解析错误（改为带字段与约束的三语白话，JSON 解析失败自动重试一次）；交付墙「采用」报 `invalid_transition`（改走候选选择路由并带质量门确认）；交付墙每集只看一条轨（改为「X / N 条轨已交付」并列出未交付轨）；候选版本显示内部 id；门禁证据一次渲染 867 条且中日文夹英文（改为分页与白话，英文原文折叠）；连续性技术详情露原始码、id 与英文原文。（[复盘](docs/fixlog/2026-10-06-e2e回归第7轮缺陷修复.md)）

- 修复 `submit-merge` 在分支有多个提交时 PR 标题退化成分支名、squash 合并标题缺少 `[skip ci]` 的问题：启动器现在显式用首个用户提交主题（自动补 `[skip ci]`）作为 PR 标题与合并标题，版本提升与行尾归一化提交也带该标记。（[复盘](docs/fixlog/2026-10-05-submit-merge-skip-ci标题.md)）
- 修复主界面图片生成被拒后 `eu is not iterable` 导致页面崩溃的问题；正确解释当前模型的字段冲突，无字段冲突时显示提交失败并保留草稿。（[复盘](docs/fixlog/2026-10-06-generation-conflict-crash.md)）
- 修复图片/视频派发在长文本任务（章节写作）运行期间必然 `local_endpoint_lease_timeout` 的问题：ComfyUI 派发对本地端点租约的等待从 60 秒放宽到 15 分钟，与文本端点互斥排队而不是直接失败。

## 2026-10-05

### Changed

- 统一 UI 视觉规范 v2 落地（`docs/design-rules/DESIGN.md` D-001–D-042）并完成全仓迁移：状态五态改为降饱和组（running `#E0893E` / awaiting `#3CB8A8` / success `#3E9C6A` / warning `#D9A441` / danger `#D65A5A`，Light destructive `#C94F4F` 为登记的分主题例外）；新增 `PageToolbar` 原语与 `EmptyState` 动作插槽，15 个页面路由与 `components/**` 按字号角色表（只用 `text-<n>`）、语义色名与「一视图一 CTA」迁移；`designSystemDiscipline` 新增 `legacy-text-scale` / `legacy-alias` / `raw-white` 三条守卫并把基线归零；`tailwind.config.ts` 退役 `zinc-*` / `edge` / `white` 色名（CSS 变量保留），新增媒体叠加层语义名 `overlay-fg / overlay-muted / scrim / scrim-strong / control-bg / control-fg`；日文字典补译 363 条中文残留并加 `dictionariesJapanese.test.ts` 守卫，术语基线清偿为空。（[设计记录](docs/designs/2026-10-05-统一UI视觉规范.md)、[任务记录](.markgate/tasks/2026-10-05-统一UI视觉规范改造.md)）
- 重建开发规范体系：根 `AGENTS.md` 为 Claude Code 与 Codex 共用正本（`CLAUDE.md` 改为 `@AGENTS.md`），规则按 `docs/dev-rules/`（15 份：仓库地图、环境、工作流、工程规范、注释规范、测试标准、架构不变量，以及 provider / 任务中心 / 媒体存储 / Agent 与 Skill / 数据库 / 启动器与桌面壳 / 计费账本 / 移动端预设八个专题）、`docs/product-rules/`（核心产品原则含国际版为主体的区域口径、生成行为）、`docs/design-rules/`（`DESIGN.md` + 治理合同）三目录组织；旧 `docs/rules/` 退役删除，视觉规范与注释规范由 `docs/designs/` 迁入规则目录（D 编号不变，原路径留设计记录）；强制力改为 HARD / GATE / SELF 三级。
- 新增两项机械检查：术语表门禁（`apps/web/src/lib/i18n/glossary.json` + `glossary.test.ts`，存量违规冻结在 `glossaryBaseline.json` 只减不增；同时阻断 overseas / international edition 等英文口径词）与 UI 双模式视觉证据检查（`scripts/ui-evidence-check.mjs`，改动命中 UI 路径时任务记录必须有「视觉证据」节，`pnpm check:ui-evidence`）。
- 计费账本规范 `docs/dev-rules/commerce-and-ledger.md` 登记五项待收敛项（私有创建域官方生成未计费、无项目文本调用不计费、支付与同步未接入、对账依赖任务行、文本调用引用不稳定），修改计费路径前先读。

### Improved

- API 连接设置拓宽为工作台，文本、图像、视频与语音统一分类导航、供应商卡片、凭证分区及独立模型列表；深浅主题与窄屏布局同步调整。（[设计](docs/designs/2026-10-05-model-connections-ui.md)）
- 字体统一与展示字族：Inter / EB Garamond 补齐 500 / 600 真实字重，不再合成粗体；中日文界面字体改用子集化 Noto Sans SC / JP；新增展示字族 `--font-display`，只用于页面级标题、字标与创作首页品牌面，控件统一 `font: inherit`；字体产物由 `scripts/fonts/manifest.json` 驱动、`pnpm fonts:build` 生成，`designSystemDiscipline` 新增 `raw-font-family` 守卫（基线 0）并加 `fontManifest.test.ts` 校验产物与清单一致。（[设计](docs/designs/2026-10-05-字体统一与展示字族.md)）

### Fixed

- 修复 `TURBO_FORCE=true pnpm validate` 偶发 `@markartland/skills:test` 读 `dist/library` 报 ENOENT 的问题：skills 测试改为在本包构建完成后才运行，不再与 dist 重建并发。（[复盘](docs/fixlog/2026-10-05-skills-test-dist-race.md)）
- 修复设置页内置 OpenAI 兼容连接（LM Studio 等）对「拉取模型」发现的模型点「设为默认」必然报 `model_not_available` 的问题；保存校验与目录、生成链统一为 in-service 口径，逐模型开关停用的名字仍会被拒绝。（[复盘](docs/fixlog/2026-10-05-model-default-discovered-models.md)）
- 修复生成设置里 ComfyUI 图像三个清晰度档位下方重复显示同一句「768P 生成 + 超分」实现细节的问题；档位下不再渲染该说明，视频档位说明保留。（反馈）
- 修复自定义模型连接删除成功后误报「存在引用」且卡片未刷新；实际引用提供处理链接，其他删除错误显示重试提示。（[复盘](docs/fixlog/2026-10-05-personal-model-delete.md)）
- 修复任务自动重试成功或取消后仍显示上次失败原因的问题；终态一律清空失败原因，存量数据启动时收敛。（[复盘](docs/fixlog/2026-10-05-task-failure-reason-residue.md)）
- 修复小说原创设定未从项目资料初始化及保存后不持久化的问题；项目标题、介绍按 projectId 回填，空值保存后保持不变。（[复盘](docs/fixlog/2026-10-05-novel-project-prefill.md)）

### Changed

- 新增 RTX 6000D studio Qwen 文本模型、ComfyUI 8191 图片/视频模型与 Qwen3-TTS endpoint 默认值；H3 BasicGuider 提示词改为只描述画面内主体、动作与单一运镜。（[设计](docs/designs/2026-10-05-studio供应商切换.md)）
- 创建页接入 studio ComfyUI 工作流：Qwen-Image 2.1 文生图/单参考与 MiniMax H3 文生视频/图生视频/首尾帧/口型配音，默认图片与视频切到 studio t2i / i2v；口型模板的配音音轨经 `MiniMaxH3AddGuide.audio` 边槽注入，未提供音轨时删边防泄漏模板样音。旧 Config A 工作流保留供已冻结任务重试。（[设计](docs/designs/2026-10-05-studio供应商切换.md)）

## 2026-10-04

### Added

- 私有资产卡片增加两步确认移除；只结束私有 membership，已引用版本、项目副本和媒体文件继续保留。（[设计](docs/designs/2026-10-04-private-asset-removal.md)）

### Improved

- 视频时长可直接在工具条调整，与高级选项和规格回显同步；分辨率显示档位说明，模型菜单显示提供方、部署位置及可用状态。（[设计](docs/designs/2026-10-04-composer-toolbar-gaps.md)）
- 桌面主创作界面每轮结果成组、同组候选并排，输入区底部停靠；生成设置支持连续调整，生成按钮显示文字，参数工具栏自动换行。（[设计](docs/designs/2026-10-04-creation-ui-flow.md)）
- 生成规格面板改为画幅、清晰度和数量分段选择，服务端统一拒绝超过 4 个输出的新创作请求，同时保留旧请求读取。（[设计](docs/designs/2026-10-04-creation-ui-flow.md)）
- 视频生成增加全能参考、首尾帧和智能多帧模式；首尾帧提供独立上传槽，多帧图片按顺序交给模型推演。（[设计](docs/designs/2026-10-04-creation-ui-flow.md)）

### Removed

- 创作输入卡下线「高级选项」折叠区（时长/种子/提示词增强/水印/经济模式/帧率入口）；配方字段与服务端契约保留，按默认值生成。

### Fixed

- 恢复高级选项并向上展开，限制矮窗口高度及提供滚动，避免底部停靠和工具条换行时面板被裁剪。（[复盘](docs/fixlog/2026-10-04-composer-advanced-viewport.md)）

## 2026-10-01

### Fixed

- 修复自定义图片、视频、语音接入的空路径和语音重复 API 前缀；支持编辑路径与鉴权，并区分真实模型测试和未验证状态。（[复盘](docs/fixlog/2026-10-01-media-connections.md)）

## 2026-09-30

### Fixed

- 修复管理员引导/改密预算、跨账号资产与媒体读取、可信生产控制/决策身份，以及允许兄弟域的跨源变更；合法自有和同用户跨项目行为保留。（[认证复盘](docs/fixlog/2026-09-30-audit-auth-bootstrap.md)、[Origin复盘](docs/fixlog/2026-09-30-audit-request-origin.md)）
- 修复 Agent实际审批、并发准入/失败历史、工具策略、必需提交证据、暂停调用配对与大归档可回查。（[Agent复盘](docs/fixlog/2026-09-30-audit-agent-chain.md)）
- 修复固定DNS Node传输、临时查询错误、生产与旧视频的回执恢复；永久清理保留所有其他媒体持有者并按外键顺序删除。（[媒体回执](docs/fixlog/2026-09-30-audit-media-production.md)、[清理](docs/fixlog/2026-09-30-audit-project-media-purge.md)）
- 修复生成响应丢失/刷新重试的稳定意图、晚响应覆盖新稿和晚建会话回执；破坏性确认采用原生模态、安全初焦点及关闭焦点恢复。（[提交意图](docs/fixlog/2026-09-30-audit-ui-generation-replay.md)、[模态](docs/fixlog/2026-09-30-audit-ui-modal.md)）
- 更新 pnpm10.34.5、sharp0.35.4、Vitest4.1.11及传递补丁，修复Turbo构建模式哈希/透传、发布失败恢复、标签/版本契约及Windows便携包搬移依赖。（[依赖](docs/fixlog/2026-09-30-audit-dependencies.md)、[搬移](docs/fixlog/2026-09-30-audit-auth-portable-relocation.md)）
- 完成30项发现的27项修复及候选裁决/根级验收；5921测试、两模式构建、零依赖公告、实际Chrome与完整包移位通过。平台/规则进化限制见[修复报告](audit/2026-09-30-full-repo-audit/REPAIR-REPORT.md)。


## 2026-09-26

### Added

- 新增权威开发规范目录 `docs/rules/`：产品原则、架构不变量（INV-1–INV-8）、工程规范、测试标准与开发工作流六文件，每条规则带强制力分级（HARD/GATE/REVIEW/SOFT）与验证方法，流程骨架沿用 MarkGate T0–T5。

### Changed

- 任务列表缓存键统一由 `tasksQueryKey` owner 提供（17 处散写收敛并以 tripwire 测试锁定）；资产媒体投影收敛到 `assetProjection` 单一 owner，`gameplay_clip` 在制作页按视频处理。
- 错误提示对齐稳定码契约：网络失败、派生与上传失败的稳定错误码映射为可行动三语文案，不再向用户显示内部码；批量失败兜底不再显示英文字面量。
- 版本冲突（409）后自动拉取最新版本并给出明确提示，不再无限重试；审批卡按 requestId 去重且过期不可点击；历史加载失败显示错误与重试入口而非空会话。
- 安全加固：SVG 媒体一律按活动内容隔离提供；修改密码的旧口令验证加入限流；数据命令事务内统一使用事务句柄；个人连接密钥先校验后封存，回滚不留孤儿明文。
- 画布空放建点菜单只提供后端真实接受的节点类型；广告交付页未接线的导出按钮显式禁用并提示；设置页抽屉关闭前对未保存草稿先确认。

### Fixed

- 修复 Agent 流式回合在持久化抛错后同会话永久卡死的问题（监听器与轮次登记现在随异常正确清理）。
- 修复旧库补建 baseline 表丢失全部索引（含 19 个唯一索引），导致每次启动重复写入内置库行的问题。
- 修复删除会话后空闲维护计时器仍对已删除会话发起真实 LLM 调用的问题。
- 修复保存连接后表单 dirty 状态永久卡死、测试连接被永久禁用的问题。
- 修复事件逐行确认/驳回可连点、失败无任何提示的问题；十余处静默失败的写操作现在有可见错误反馈。
- 修复派生请求把 409/422 结构化错误坍缩成内部状态码的问题；媒体预览失败自动重试封顶 3 次；生成流去重集合按请求清理避免无界增长。
- 修复资产标签多选筛选为并集、与设计定案交集语义不一致的问题。


## 2026-09-25

### Added

- 新增权威视觉规范与三层 token 体系：`docs/designs/2026-09-25-视觉规范.md`（D-001–D-020）与 `apps/web/src/app/tokens.css`（Tier-1 语义 slot / Tier-2 兼容 alias / Tier-3 不可覆盖 singleton）。界面收敛为中性灰看片台，彩色只保留给媒体内容与登记的语义色、分类色和品牌面。
- 新增媒体比例目录 `packages/shared/src/mediaFormat.ts`：六种比例与 480p/720p/1080p 像素表的唯一出处，并提供比例/分辨率/时长排序与时长格式化；比例选择器与规格 chip 顺序由此统一。
- 主题新增「跟随系统」模式：外观设置在同一入口提供 系统 / 深色 / 浅色 三态，`mal_theme` 旧值继续有效，首帧不闪烁。
- 新增源码守卫与棘轮基线 `designSystemDiscipline.test.ts` / `themeTokens.test.ts` / `designSystemBaseline.json`：拦截裸色字面量、Tailwind 原色类、非法圆角/阴影/字号与硬编码动效时长；基线只降不升。

### Changed

- 全站页面与组件迁移到 token 体系：圆角统一为 pill / 12 / 8 三档加登记形状，状态呈现统一为五态语义色，主操作改为反相中性按钮，媒体画框统一为 F0–F4 五档并由 `MediaPreview` 单一渲染。迁移只改 className 与 CSS，未改变数据流、交互与条件渲染。
- 设置、Agent 对话、画布、制作/交付/宣发、资产/分支、页面壳与队列、创作首页共 18 个 surface 完成迁移；生成对象状态色、危险操作按钮与中文字号层级在不同页面间现在保持一致。
- 媒体预览在深色与浅色主题下使用同一套画框底色与叠加色，不同比例的媒体在同一集合中边缘对齐、留边一致。

### Fixed

- 修复状态提示与 Toast 在深色主题下可读性异常：原实现使用亮色专用的深/浅配对（如 `bg-emerald-50` + `text-emerald-950`），在深色主题下渲染为亮底深字；现改为中性本体加状态图标着色。
- 修复「跟随输入」比例在某处被排到最后的问题：本地优先级表与规范的「跟随输入恒在首位」相反，且会覆盖目录排序，导致图生视频的推荐默认项落在列表末位。
- 修复交付页预览绕过统一媒体画框、自行设置 `aspect-ratio` 的问题，以及生成规格菜单中比例顺序与能力过滤不一致的问题。
- 修复设计系统守卫把合规的 `rounded-full`（规范要求的 pill 取值）误判为违规的问题；该误判会使任何含 pill 控件的文件无法通过校验。

## 2026-09-23

### Changed

- 重排 API 连接「管理」面板的布局，内容与行为不变：展开区分成「连接」「模型」两个带标题的区块，字段改为两列网格（基础 URL 占整行），「保存连接」成为主按钮并与「测试连接」「拉取模型」同排，探测结论以带底色的结果条呈现；已声明模型由内嵌两个按钮的标签改为逐行列表（模型名 + 设默认 / 移除），添加模型收敛为一个内嵌表单。仅调整排版，不改动任何请求、校验或状态语义。

### Fixed

- 恢复首页素材上传、素材选择和右侧检查器入口；上传后可在素材库中选择引用。浏览器验收锁定四档中央输入框坐标，避免视觉回归。
- 修复账户弹出面板的无障碍角色与身份文字对比度，管理员预览状态下的 axe 严重问题归零。
- 修复一键启动入口因导入不存在的 runtime-host 导出而在启动前崩溃的问题，恢复菜单和命令正常加载。详见 [修复记录](docs/fixlog/2026-09-23-一键启动导入错误.md)。
- 修复菜单 2 和桌面浏览器回退在缺少 `.next` 生产构建时直接启动 Next 的问题：启动前检查并复用有效构建，缺失或过期时先构建，不安装依赖。

## 2026-09-22

### Added

- 工作助手任务队列中的失败任务新增删除入口：卡片操作区在「重试」旁提供垃圾桶图标按钮，点击后经确认弹窗从队列历史中移除该条失败任务记录；排队中/运行中的任务不可删除。
- API 连接的「管理」面板直接提供基础 URL 和 API 密钥的填写与保存：字段按该连接声明的输入渲染，已保存的密钥回显为掩码（提交掩码或留空都表示保留原密钥），未配置的预设也可以在这里直接填入凭据完成配置。
- 小说到连续剧视觉一致性闭环：资产提取纳入故事设定并支持别名与锁定字段合并，分镜可保存场景/角色/道具引用和连续状态；页面、Agent 与 promo generation 共用准入判断，生成侧按 provider 能力规划引用或关键帧载体、冻结输入快照，并在候选选中前显示视觉证据与 stale 状态。新 candidate 的视觉 gate 指纹绑定 Data Root 内媒体实际字节，无法安全读取或校验时拒绝复用通过证据。已有资产默认“保持形象”，替换基准需显式确认；旧记录继续可读，缺少快照/引用证据时显示不可验证，不做静默回填。容量不足会阻断 required 引用缺失的生成。暂不支持账号级 provider 能力的预先证明、完整的资产候选 stale 闭包和多镜头合成视频质量快照；legacy candidate 沿用旧 gate 行为。测试使用 fake provider，未验证真实 provider 输出，也不承诺像素级一致。设计与实现边界见 [视觉一致性闭环设计](docs/designs/2026-09-21-小说到连续剧视觉一致性闭环.md)。

### Changed

- 统一资产、分镜、候选媒体和提示词预览布局：共享画框负责比例和无拉伸缩放，竖幅卡片限制高度，密集缩略图等尺寸，放大预览按实际媒体比例收紧宽度。原因为页面重复设置画框比例导致预览尺寸漂移；范围仅限展示层。设计见 [媒体预览布局契约](docs/designs/2026-09-22-media-preview-layout-contract.md)。
- **自定义接口不再「拉取模型」，改为自己添加模型**：管理面板按该连接声明的模型列表展示，可填写模型标识与显示名称逐个添加、逐个移除，并设为本分类默认。模型改动以带版本号的完整连接定义提交，因此不会误删该连接其他分类下已声明的模型；同名模型在同一分类内会给出提示而不是提交一个会被服务端拒绝的定义。
- 管理面板新增**「测试连接」**：按已保存的基础 URL 与密钥探测该连接是否可达，并显示结论与详情（连接正常／连接失败／主机可达但远程接口不做主动探测）。该探测只针对已保存版本，存在未保存改动时按钮不可用并提示先保存；内置预设同样提供该按钮。
- 内置预设保留「拉取模型」，自定义接口只提供「测试连接」——预设背后是真实厂商的模型列表接口，而自定义连接可用哪些模型由用户自己声明。
- **统一创作首页回归全局应用壳与共享 owner**：桌面端不再有一条与产品其余页面割裂的右上控制带——设置、连接状态、用户姓名/角色/管理员预览态与退出统一进入 Codex 式左栏（新增共享 `AppSidebar`，首页、项目页与项目工作区同源），连接状态位于账户区上方，退出后清理身份与用户作用域缓存并回到登录页。身份（`currentUser`）、项目摘要（`projects`）与结构化 HTTP 错误各归一个客户端 owner，401 统一按会话过期处理，项目创建/回收/恢复与首页作用域架读写同一份项目缓存。创作结果不再只是占位：候选卡经受权媒体入口显示图片/视频/音频（视频仅预加载 metadata、不自动播放），变体/延长/重制经服务端命令创建新请求而不覆盖旧结果，实时状态改用既有 SSE 续流、轮询只在断线时兜底；私有/项目作用域的上传接口已就位，前端上传入口随资产库面板一并撤下，待面板重新设计后接回。四档响应式、三语言与账户菜单键盘/焦点行为同步收口。见 [设计](docs/designs/2026-09-13-首页规范与owner回归.md)。

### Fixed

- API 连接的模型发现改为静默容错：上游服务器未接入时拉取失败不再显示「发现失败」报错，界面保留最近一次成功的模型列表。勾选「启用」后自动从服务器拉取该供应商的模型列表，无需再手动点击「拉取模型」（按钮保留用于手动刷新）。
- 点击「拉取模型」时不再在模型列表下方显示孤立的「…」占位，拉取期间由按钮自身的旋转图标指示进度。
- 移除管理面板中「内置定义不可删除。」的提示文字。

## 2026-09-21

### Added

- API 连接按**文本／图像／视频／语音**四类分类，并支持个人添加使用既有协议的供应商：设置页改为四类卡片视图（搜索、状态筛选、我的连接与折叠预设），个人可新增、编辑、启停、测试、删除自己的连接，多能力供应商共用同一连接与同一密钥。个人连接的模型会进入对应分类的模型选择器并实际参与四类生成，自定义接口只使用现有协议。设计见 [API 连接分类与个人供应商](docs/designs/2026-09-21-api-connections-design.md)。四类生成证据为 **stub 验证**（未访问真实厂商）。

### Fixed

- 修复供应商命令注入与重定向凭据泄漏、上传和登录保护，以及批量生成、任务取消和快速重启状态问题。详见 [八项修复复盘](docs/fixlog/2026-09-21-eight-fixes.md)。

## 2026-09-20

### Fixed

- 生产 Web 构建从仓库根目录记录 Git 提交与工作区状态，菜单 3 可以复用当前构建，不再因为元数据缺失而每次重复执行完整构建。
- Electron 独立窗口不再创建应用菜单或显示菜单栏，避免原生 Edit/View/Window 菜单占用界面空间。
- 修复菜单 3 的 Electron 主进程被 `windowsHide` 启动参数隐藏、后端健康但桌面窗口不可见的问题；页面 ready 和首次加载完成后会再次显式显示并聚焦窗口，后台 Node 服务仍保持隐藏运行。
- 修复菜单 1 未准备固定 Electron 运行时的问题：首次显式安装现在同时准备 Electron 44.4.3，后续只验证并复用；菜单 3 继续保持纯启动且绝不下载。
- 隔离运行时准备与启动：拉取代码不再自动安装，显式安装先准备缓存再冻结离线链接，移除强制重装与删除依赖的自动修复。下载实时显示进度、限时退出并回收子进程树，已有可用 SQLite 模块不重复下载。恢复菜单 3，导入并永久固定 Electron 44.4.3，仓库外运行时仅首次显式安装，后续拒绝升级、重装与隐式下载。窗口使用独立 Node 后端，避免 SQLite ABI 混用，并检查迁移与技能资源。见 [设计](docs/designs/2026-09-20-runtime-install-boundary.md)。
- 修复恢复严格提交门禁后暴露的回归：Windows Vitest 正确还原 `/@fs/` 盘符路径并限制 worker 数，项目页重新使用共享账户入口，生成候选恢复安全媒体预览，API 测试兼容结构化校验字段；提交校验不会自动格式化或联网下载工具。见 [修复记录](docs/fixlog/20260920-runtime-install-boundary.md)。

## 2026-09-13

### Added

- 原生音画节点制作重塑全部 7 个 Epic、51 个叶子任务实施完成（71 文件变更，628KB+）
- 新增 `video.generate.native` / `audio.reference` 操作类型，`legacyOnly` 标记淘汰旧 TTS/配音/口型创建
- 新增 `fl2va` / `ref2va` 模式到 GenerationMode，H3 本地 FL2VA/Ref2VA 工作流探测与接线
- 新增 `ComfyOutputWithAudio` 原生音轨检测，`comfyAdapt.ts` 桥接层连接编译器到 ComfyUI 注入
- 新增 Seedance 2.5 能力探针、edit/extend body、结构化错误映射与轮询重试
- 新增视听创作方案三层（意图/镜头/执行）字段到 `creativePlan.ts`，保留 shooting_plan 兼容读取
- 新增 H3 六段式语义编译（FL2VA 三段、Ref2VA 六段），对白 `<d>[原文]</d>` 格式与 S# 说话人稳定标识
- 新增 `detectNativeAudio` / `extractAudioTrack` / `assessAudioQuality` 原生音画质检函数
- 新增 5 种画布节点类型（resource/operation/gate/group/note）到 InfiniteCanvas
- 新增 `create_native_av_task` Agent 工具与 `operationTrace.ts` 追踪模块
- 新增 39 个 i18n 翻译键覆盖中英日三语言原生音画术语
- 新增 `hasNativeAudio` / `nativeOutputKind` DB schema 列与增量迁移
- 新增 `.legacy` 标记文件系统，21 个 Skill 标记为 legacy 不再引导新流程
- 新增 `SeedanceApiError` 结构化错误类与 `probeSeedanceCapability` 探针函数

### Fixed

- 修复首页开发完成后的一键提交验证阻断：Vitest 统一恢复源码读取所需的 `file:` URL，纯服务端用例回归 Node 环境，设置入口 tripwire 跟随共享 `AccountDock` owner；runtime-host 不再在模块导入时安装引用失效状态的全局异常监听器，失败重试会复用分支已有 patch bump，避免重复升版。Web 全量 405 files / 3272 tests 通过。详见 [修复复盘](docs/fixlog/20260913-提交验证海量URL与重试失败.md)。
- 无效素材引用的整集分镜刷新不再清空已有分镜、视频轨或候选媒体；系统会保留旧结果并返回可修正的引用错误。详见 [修复复盘](docs/fixlog/20260716-分镜整集刷新无效引用保留旧数据.md)。
- Improved 数据对象操作入口与 owner 治理：文档、小说、资产、分镜、轨道、项目、系统配置和 Agent 会话写入已收敛到命名 command owner；API/Agent parity 与 ownership policy 锁定等价结果、未登记 writer=0、临时 writer=0。修复远端视频在轮询期间取消后仍可能自动选中旧结果的竞争，晚到结果现在只保留为未选候选；资产/分镜 GET 不再触发维护写，旧数据修复统一在启动 warmup 执行。设计见 `docs/designs/2026-07-10-数据对象操作入口与owner治理设计.md`。

## 2026-09-12

### Improved

- Agent 工作流路由现在按任务类型、用户动作、目标作用域和页面依次裁决，并把状态/provider 缺口纳入结构化 verdict；显式 `/skill`、模型 skill、状态写入和任务入队在副作用前共享同一守卫，避免错误阶段调用或缺目标时仍写库/排队。
- Agent 活动会话注册表改为 `globalThis` 进程级单例，使 Next.js 独立 route bundle 命中同一 conversation；进程重启仍从 DB transcript 恢复。
- AI SDK 7 provider history 保留工具成功/失败语义，错误结果使用 `error-text/error-json`；稳定 lifecycle callbacks 接入 call/step/abort 摘要，观察者异常不影响模型调用，宿主继续显式控制审批、工具执行、回滚和多轮终止。
- 明确观测分层：本机 audit 保存完整模型轮次用于截断和失败取证，telemetry 与 lifecycle 只保存脱敏摘要且不携带 prompt/output/reasoning/secrets。设计见 `docs/designs/2026-07-11-agent工作流与-ai-sdk-7-复审.md`。

### Fixed

- 修复全仓校验的3个门禁错误：ErrorBoundary 装饰性 SVG 显式隐藏于辅助技术，分镜旧字段兼容转换改用解构移除旧 key，保留新字段优先契约；详见 `docs/fixlog/2026-09-13-全仓校验门禁修复.md`。
- 无效素材引用的整集分镜刷新不再清空已有分镜、视频轨或候选媒体；系统会保留旧结果并返回可修正的引用错误。详见 [修复复盘](docs/fixlog/20260716-分镜整集刷新无效引用保留旧数据.md)。
- Improved 数据对象操作入口与 owner 治理：文档、小说、资产、分镜、轨道、项目、系统配置和 Agent 会话写入已收敛到命名 command owner；API/Agent parity 与 ownership policy 锁定等价结果、未登记 writer=0、临时 writer=0。修复远端视频在轮询期间取消后仍可能自动选中旧结果的竞争，晚到结果现在只保留为未选候选；资产/分镜 GET 不再触发维护写，旧数据修复统一在启动 warmup 执行。设计见 `docs/designs/2026-07-10-数据对象操作入口与owner治理设计.md`。

### Added

- 原生音画节点制作重塑全部 7 个 Epic、51 个叶子任务实施完成（71 文件变更，628KB+）
- 新增 `video.generate.native` / `audio.reference` 操作类型，`legacyOnly` 标记淘汰旧 TTS/配音/口型创建
- 新增 `fl2va` / `ref2va` 模式到 GenerationMode，H3 本地 FL2VA/Ref2VA 工作流探测与接线
- 新增 `ComfyOutputWithAudio` 原生音轨检测，`comfyAdapt.ts` 桥接层连接编译器到 ComfyUI 注入
- 新增 Seedance 2.5 能力探针、edit/extend body、结构化错误映射与轮询重试
- 新增视听创作方案三层（意图/镜头/执行）字段到 `creativePlan.ts`，保留 shooting_plan 兼容读取
- 新增 H3 六段式语义编译（FL2VA 三段、Ref2VA 六段），对白 `<d>[原文]</d>` 格式与 S# 说话人稳定标识
- 新增 `detectNativeAudio` / `extractAudioTrack` / `assessAudioQuality` 原生音画质检函数
- 新增 5 种画布节点类型（resource/operation/gate/group/note）到 InfiniteCanvas
- 新增 `create_native_av_task` Agent 工具与 `operationTrace.ts` 追踪模块
- 新增 39 个 i18n 翻译键覆盖中英日三语言原生音画术语
- 新增 `hasNativeAudio` / `nativeOutputKind` DB schema 列与增量迁移
- 新增 `.legacy` 标记文件系统，21 个 Skill 标记为 legacy 不再引导新流程
- 新增 `SeedanceApiError` 结构化错误类与 `probeSeedanceCapability` 探针函数

## 2026-09-11

### Added

- 原生音画节点制作重塑全部 7 个 Epic、51 个叶子任务实施完成（71 文件变更，628KB+）
- 新增 `video.generate.native` / `audio.reference` 操作类型，`legacyOnly` 标记淘汰旧 TTS/配音/口型创建
- 新增 `fl2va` / `ref2va` 模式到 GenerationMode，H3 本地 FL2VA/Ref2VA 工作流探测与接线
- 新增 `ComfyOutputWithAudio` 原生音轨检测，`comfyAdapt.ts` 桥接层连接编译器到 ComfyUI 注入
- 新增 Seedance 2.5 能力探针、edit/extend body、结构化错误映射与轮询重试
- 新增视听创作方案三层（意图/镜头/执行）字段到 `creativePlan.ts`，保留 shooting_plan 兼容读取
- 新增 H3 六段式语义编译（FL2VA 三段、Ref2VA 六段），对白 `<d>[原文]</d>` 格式与 S# 说话人稳定标识
- 新增 `detectNativeAudio` / `extractAudioTrack` / `assessAudioQuality` 原生音画质检函数
- 新增 5 种画布节点类型（resource/operation/gate/group/note）到 InfiniteCanvas
- 新增 `create_native_av_task` Agent 工具与 `operationTrace.ts` 追踪模块
- 新增 39 个 i18n 翻译键覆盖中英日三语言原生音画术语
- 新增 `hasNativeAudio` / `nativeOutputKind` DB schema 列与增量迁移
- 新增 `.legacy` 标记文件系统，21 个 Skill 标记为 legacy 不再引导新流程
- 新增 `SeedanceApiError` 结构化错误类与 `probeSeedanceCapability` 探针函数

### Changed

- 全仓 14 轮审查完成（68+ agents，100%代码覆盖）
- Session/Cookie 安全加固
- 日志格式统一（[topic] 前缀规范化）
- Error 类型统一（为缺失错误码的类添加 code 字段）
- 类型导入统一（import type 风格）

### Fixed

- 无效素材引用的整集分镜刷新不再清空已有分镜、视频轨或候选媒体；系统会保留旧结果并返回可修正的引用错误。详见 [修复复盘](docs/fixlog/20260716-分镜整集刷新无效引用保留旧数据.md)。
- Improved 数据对象操作入口与 owner 治理：文档、小说、资产、分镜、轨道、项目、系统配置和 Agent 会话写入已收敛到命名 command owner；API/Agent parity 与 ownership policy 锁定等价结果、未登记 writer=0、临时 writer=0。修复远端视频在轮询期间取消后仍可能自动选中旧结果的竞争，晚到结果现在只保留为未选候选；资产/分镜 GET 不再触发维护写，旧数据修复统一在启动 warmup 执行。设计见 `docs/designs/2026-07-10-数据对象操作入口与owner治理设计.md`。

### Improved

- Agent 工作流路由现在按任务类型、用户动作、目标作用域和页面依次裁决，并把状态/provider 缺口纳入结构化 verdict；显式 `/skill`、模型 skill、状态写入和任务入队在副作用前共享同一守卫，避免错误阶段调用或缺目标时仍写库/排队。
- Agent 活动会话注册表改为 `globalThis` 进程级单例，使 Next.js 独立 route bundle 命中同一 conversation；进程重启仍从 DB transcript 恢复。
- AI SDK 7 provider history 保留工具成功/失败语义，错误结果使用 `error-text/error-json`；稳定 lifecycle callbacks 接入 call/step/abort 摘要，观察者异常不影响模型调用，宿主继续显式控制审批、工具执行、回滚和多轮终止。
- 明确观测分层：本机 audit 保存完整模型轮次用于截断和失败取证，telemetry 与 lifecycle 只保存脱敏摘要且不携带 prompt/output/reasoning/secrets。设计见 `docs/designs/2026-07-11-agent工作流与-ai-sdk-7-复审.md`。

### Added

- 原生音画节点制作重塑全部 7 个 Epic、51 个叶子任务实施完成（71 文件变更，628KB+）
- 新增 `video.generate.native` / `audio.reference` 操作类型，`legacyOnly` 标记淘汰旧 TTS/配音/口型创建
- 新增 `fl2va` / `ref2va` 模式到 GenerationMode，H3 本地 FL2VA/Ref2VA 工作流探测与接线
- 新增 `ComfyOutputWithAudio` 原生音轨检测，`comfyAdapt.ts` 桥接层连接编译器到 ComfyUI 注入
- 新增 Seedance 2.5 能力探针、edit/extend body、结构化错误映射与轮询重试
- 新增视听创作方案三层（意图/镜头/执行）字段到 `creativePlan.ts`，保留 shooting_plan 兼容读取
- 新增 H3 六段式语义编译（FL2VA 三段、Ref2VA 六段），对白 `<d>[原文]</d>` 格式与 S# 说话人稳定标识
- 新增 `detectNativeAudio` / `extractAudioTrack` / `assessAudioQuality` 原生音画质检函数
- 新增 5 种画布节点类型（resource/operation/gate/group/note）到 InfiniteCanvas
- 新增 `create_native_av_task` Agent 工具与 `operationTrace.ts` 追踪模块
- 新增 39 个 i18n 翻译键覆盖中英日三语言原生音画术语
- 新增 `hasNativeAudio` / `nativeOutputKind` DB schema 列与增量迁移
- 新增 `.legacy` 标记文件系统，21 个 Skill 标记为 legacy 不再引导新流程
- 新增 `SeedanceApiError` 结构化错误类与 `probeSeedanceCapability` 探针函数

### Changed

- 全仓 14 轮审查完成（68+ agents，100%代码覆盖）
- Session/Cookie 安全加固
- 日志格式统一（[topic] 前缀规范化）
- Error 类型统一（为缺失错误码的类添加 code 字段）
- 类型导入统一（import type 风格）

## 2026-09-09

### Fixed

- 无效素材引用的整集分镜刷新不再清空已有分镜、视频轨或候选媒体；系统会保留旧结果并返回可修正的引用错误。详见 [修复复盘](docs/fixlog/20260716-分镜整集刷新无效引用保留旧数据.md)。
- Improved 数据对象操作入口与 owner 治理：文档、小说、资产、分镜、轨道、项目、系统配置和 Agent 会话写入已收敛到命名 command owner；API/Agent parity 与 ownership policy 锁定等价结果、未登记 writer=0、临时 writer=0。修复远端视频在轮询期间取消后仍可能自动选中旧结果的竞争，晚到结果现在只保留为未选候选；资产/分镜 GET 不再触发维护写，旧数据修复统一在启动 warmup 执行。设计见 `docs/designs/2026-07-10-数据对象操作入口与owner治理设计.md`。

### Changed

- 全仓 14 轮审查完成（68+ agents，100%代码覆盖）
- Session/Cookie 安全加固
- 日志格式统一（[topic] 前缀规范化）
- Error 类型统一（为缺失错误码的类添加 code 字段）
- 类型导入统一（import type 风格）

## 2026-09-07

### Improved

- Agent 工作流路由现在按任务类型、用户动作、目标作用域和页面依次裁决，并把状态/provider 缺口纳入结构化 verdict；显式 `/skill`、模型 skill、状态写入和任务入队在副作用前共享同一守卫，避免错误阶段调用或缺目标时仍写库/排队。
- Agent 活动会话注册表改为 `globalThis` 进程级单例，使 Next.js 独立 route bundle 命中同一 conversation；进程重启仍从 DB transcript 恢复。
- AI SDK 7 provider history 保留工具成功/失败语义，错误结果使用 `error-text/error-json`；稳定 lifecycle callbacks 接入 call/step/abort 摘要，观察者异常不影响模型调用，宿主继续显式控制审批、工具执行、回滚和多轮终止。
- 明确观测分层：本机 audit 保存完整模型轮次用于截断和失败取证，telemetry 与 lifecycle 只保存脱敏摘要且不携带 prompt/output/reasoning/secrets。设计见 `docs/designs/2026-07-11-agent工作流与-ai-sdk-7-复审.md`。

### Fixed

- 无效素材引用的整集分镜刷新不再清空已有分镜、视频轨或候选媒体；系统会保留旧结果并返回可修正的引用错误。详见 [修复复盘](docs/fixlog/20260716-分镜整集刷新无效引用保留旧数据.md)。
- Improved 数据对象操作入口与 owner 治理：文档、小说、资产、分镜、轨道、项目、系统配置和 Agent 会话写入已收敛到命名 command owner；API/Agent parity 与 ownership policy 锁定等价结果、未登记 writer=0、临时 writer=0。修复远端视频在轮询期间取消后仍可能自动选中旧结果的竞争，晚到结果现在只保留为未选候选；资产/分镜 GET 不再触发维护写，旧数据修复统一在启动 warmup 执行。设计见 `docs/designs/2026-07-10-数据对象操作入口与owner治理设计.md`。

## 2026-09-06

### New

- 视频课程、系列广告、游戏视频三个场景正式可用（原为未发布模板）：它们不再声明没有表支撑的领域对象，而是运行与漫剧相同的实体链——项目简介 → 规划文档 → 单元脚本 → 导演计划 → 资产 → 分镜 → 视频轨道，一节课 / 一条广告 / 一个玩法片段各自就是一个 script episode，因此生成、任务、流式、画布与导出全部开箱可用。新增场景源材料契约 `scenarioSourceKind`（`novel` 以章节事件为前置，`brief` 以项目简介为前置，派生自对象图、不新增存储字段也不新增迁移），brief 场景缺简介时返回 `project_brief_required` 并在创建入口即拦截。新增 `packages/skills/library/scenario-workflows/` 九个场景工作流技能（课程大纲/教学策略/课节脚本、战役蓝图/投放策略/广告脚本、世界观蓝图/内容策略/片段脚本），经技能路由矩阵按「目标 + 项目类型」选中；导演计划、分镜表、衍生资产刻意不设场景行，直接复用通用技能。九个包均不进模型技能索引（仍为 43 项），冻结提示词与前缀缓存逐字节不变。剧本区三个规划文档标签按场景显示（三语言），漫剧与自定义场景文案不受影响。设计见 `docs/designs/2026-07-23-新场景可用化与对象化缺陷修复.md`。

### Improved

- Agent 工作流路由现在按任务类型、用户动作、目标作用域和页面依次裁决，并把状态/provider 缺口纳入结构化 verdict；显式 `/skill`、模型 skill、状态写入和任务入队在副作用前共享同一守卫，避免错误阶段调用或缺目标时仍写库/排队。
- Agent 活动会话注册表改为 `globalThis` 进程级单例，使 Next.js 独立 route bundle 命中同一 conversation；进程重启仍从 DB transcript 恢复。
- AI SDK 7 provider history 保留工具成功/失败语义，错误结果使用 `error-text/error-json`；稳定 lifecycle callbacks 接入 call/step/abort 摘要，观察者异常不影响模型调用，宿主继续显式控制审批、工具执行、回滚和多轮终止。
- 明确观测分层：本机 audit 保存完整模型轮次用于截断和失败取证，telemetry 与 lifecycle 只保存脱敏摘要且不携带 prompt/output/reasoning/secrets。设计见 `docs/designs/2026-07-11-agent工作流与-ai-sdk-7-复审.md`。

## 2026-09-05

### Fixed

- 无效素材引用的整集分镜刷新不再清空已有分镜、视频轨或候选媒体；系统会保留旧结果并返回可修正的引用错误。详见 [修复复盘](docs/fixlog/20260716-分镜整集刷新无效引用保留旧数据.md)。
- Improved 数据对象操作入口与 owner 治理：文档、小说、资产、分镜、轨道、项目、系统配置和 Agent 会话写入已收敛到命名 command owner；API/Agent parity 与 ownership policy 锁定等价结果、未登记 writer=0、临时 writer=0。修复远端视频在轮询期间取消后仍可能自动选中旧结果的竞争，晚到结果现在只保留为未选候选；资产/分镜 GET 不再触发维护写，旧数据修复统一在启动 warmup 执行。设计见 `docs/designs/2026-07-10-数据对象操作入口与owner治理设计.md`。

### New

- 视频课程、系列广告、游戏视频三个场景正式可用（原为未发布模板）：它们不再声明没有表支撑的领域对象，而是运行与漫剧相同的实体链——项目简介 → 规划文档 → 单元脚本 → 导演计划 → 资产 → 分镜 → 视频轨道，一节课 / 一条广告 / 一个玩法片段各自就是一个 script episode，因此生成、任务、流式、画布与导出全部开箱可用。新增场景源材料契约 `scenarioSourceKind`（`novel` 以章节事件为前置，`brief` 以项目简介为前置，派生自对象图、不新增存储字段也不新增迁移），brief 场景缺简介时返回 `project_brief_required` 并在创建入口即拦截。新增 `packages/skills/library/scenario-workflows/` 九个场景工作流技能（课程大纲/教学策略/课节脚本、战役蓝图/投放策略/广告脚本、世界观蓝图/内容策略/片段脚本），经技能路由矩阵按「目标 + 项目类型」选中；导演计划、分镜表、衍生资产刻意不设场景行，直接复用通用技能。九个包均不进模型技能索引（仍为 43 项），冻结提示词与前缀缓存逐字节不变。剧本区三个规划文档标签按场景显示（三语言），漫剧与自定义场景文案不受影响。设计见 `docs/designs/2026-07-23-新场景可用化与对象化缺陷修复.md`。

## 2026-09-03

### Improved

- Agent 工作流路由现在按任务类型、用户动作、目标作用域和页面依次裁决，并把状态/provider 缺口纳入结构化 verdict；显式 `/skill`、模型 skill、状态写入和任务入队在副作用前共享同一守卫，避免错误阶段调用或缺目标时仍写库/排队。
- Agent 活动会话注册表改为 `globalThis` 进程级单例，使 Next.js 独立 route bundle 命中同一 conversation；进程重启仍从 DB transcript 恢复。
- AI SDK 7 provider history 保留工具成功/失败语义，错误结果使用 `error-text/error-json`；稳定 lifecycle callbacks 接入 call/step/abort 摘要，观察者异常不影响模型调用，宿主继续显式控制审批、工具执行、回滚和多轮终止。
- 明确观测分层：本机 audit 保存完整模型轮次用于截断和失败取证，telemetry 与 lifecycle 只保存脱敏摘要且不携带 prompt/output/reasoning/secrets。设计见 `docs/designs/2026-07-11-agent工作流与-ai-sdk-7-复审.md`。

## 2026-09-01

### New

- 视频课程、系列广告、游戏视频三个场景正式可用（原为未发布模板）：它们不再声明没有表支撑的领域对象，而是运行与漫剧相同的实体链——项目简介 → 规划文档 → 单元脚本 → 导演计划 → 资产 → 分镜 → 视频轨道，一节课 / 一条广告 / 一个玩法片段各自就是一个 script episode，因此生成、任务、流式、画布与导出全部开箱可用。新增场景源材料契约 `scenarioSourceKind`（`novel` 以章节事件为前置，`brief` 以项目简介为前置，派生自对象图、不新增存储字段也不新增迁移），brief 场景缺简介时返回 `project_brief_required` 并在创建入口即拦截。新增 `packages/skills/library/scenario-workflows/` 九个场景工作流技能（课程大纲/教学策略/课节脚本、战役蓝图/投放策略/广告脚本、世界观蓝图/内容策略/片段脚本），经技能路由矩阵按「目标 + 项目类型」选中；导演计划、分镜表、衍生资产刻意不设场景行，直接复用通用技能。九个包均不进模型技能索引（仍为 43 项），冻结提示词与前缀缓存逐字节不变。剧本区三个规划文档标签按场景显示（三语言），漫剧与自定义场景文案不受影响。设计见 `docs/designs/2026-07-23-新场景可用化与对象化缺陷修复.md`。

### Fixed

- 无效素材引用的整集分镜刷新不再清空已有分镜、视频轨或候选媒体；系统会保留旧结果并返回可修正的引用错误。详见 [修复复盘](docs/fixlog/20260716-分镜整集刷新无效引用保留旧数据.md)。
- Improved 数据对象操作入口与 owner 治理：文档、小说、资产、分镜、轨道、项目、系统配置和 Agent 会话写入已收敛到命名 command owner；API/Agent parity 与 ownership policy 锁定等价结果、未登记 writer=0、临时 writer=0。修复远端视频在轮询期间取消后仍可能自动选中旧结果的竞争，晚到结果现在只保留为未选候选；资产/分镜 GET 不再触发维护写，旧数据修复统一在启动 warmup 执行。设计见 `docs/designs/2026-07-10-数据对象操作入口与owner治理设计.md`。

## 2026-09-04

### Fixed

- 无效素材引用的整集分镜刷新不再清空已有分镜、视频轨或候选媒体；系统会保留旧结果并返回可修正的引用错误。详见 [修复复盘](docs/fixlog/20260716-分镜整集刷新无效引用保留旧数据.md)。
- Improved 数据对象操作入口与 owner 治理：文档、小说、资产、分镜、轨道、项目、系统配置和 Agent 会话写入已收敛到命名 command owner；API/Agent parity 与 ownership policy 锁定等价结果、未登记 writer=0、临时 writer=0。修复远端视频在轮询期间取消后仍可能自动选中旧结果的竞争，晚到结果现在只保留为未选候选；资产/分镜 GET 不再触发维护写，旧数据修复统一在启动 warmup 执行。设计见 `docs/designs/2026-07-10-数据对象操作入口与owner治理设计.md`。

## 2026-08-31

### Fixed

- 无效素材引用的整集分镜刷新不再清空已有分镜、视频轨或候选媒体；系统会保留旧结果并返回可修正的引用错误。详见 [修复复盘](docs/fixlog/20260716-分镜整集刷新无效引用保留旧数据.md)。
- Improved 数据对象操作入口与 owner 治理：文档、小说、资产、分镜、轨道、项目、系统配置和 Agent 会话写入已收敛到命名 command owner；API/Agent parity 与 ownership policy 锁定等价结果、未登记 writer=0、临时 writer=0。修复远端视频在轮询期间取消后仍可能自动选中旧结果的竞争，晚到结果现在只保留为未选候选；资产/分镜 GET 不再触发维护写，旧数据修复统一在启动 warmup 执行。设计见 `docs/designs/2026-07-10-数据对象操作入口与owner治理设计.md`。

### New

- 视频课程、系列广告、游戏视频三个场景正式可用（原为未发布模板）：它们不再声明没有表支撑的领域对象，而是运行与漫剧相同的实体链——项目简介 → 规划文档 → 单元脚本 → 导演计划 → 资产 → 分镜 → 视频轨道，一节课 / 一条广告 / 一个玩法片段各自就是一个 script episode，因此生成、任务、流式、画布与导出全部开箱可用。新增场景源材料契约 `scenarioSourceKind`（`novel` 以章节事件为前置，`brief` 以项目简介为前置，派生自对象图、不新增存储字段也不新增迁移），brief 场景缺简介时返回 `project_brief_required` 并在创建入口即拦截。新增 `packages/skills/library/scenario-workflows/` 九个场景工作流技能（课程大纲/教学策略/课节脚本、战役蓝图/投放策略/广告脚本、世界观蓝图/内容策略/片段脚本），经技能路由矩阵按「目标 + 项目类型」选中；导演计划、分镜表、衍生资产刻意不设场景行，直接复用通用技能。九个包均不进模型技能索引（仍为 43 项），冻结提示词与前缀缓存逐字节不变。剧本区三个规划文档标签按场景显示（三语言），漫剧与自定义场景文案不受影响。设计见 `docs/designs/2026-07-23-新场景可用化与对象化缺陷修复.md`。

## 2026-08-28

### New

- 视频课程、系列广告、游戏视频三个场景正式可用（原为未发布模板）：它们不再声明没有表支撑的领域对象，而是运行与漫剧相同的实体链——项目简介 → 规划文档 → 单元脚本 → 导演计划 → 资产 → 分镜 → 视频轨道，一节课 / 一条广告 / 一个玩法片段各自就是一个 script episode，因此生成、任务、流式、画布与导出全部开箱可用。新增场景源材料契约 `scenarioSourceKind`（`novel` 以章节事件为前置，`brief` 以项目简介为前置，派生自对象图、不新增存储字段也不新增迁移），brief 场景缺简介时返回 `project_brief_required` 并在创建入口即拦截。新增 `packages/skills/library/scenario-workflows/` 九个场景工作流技能（课程大纲/教学策略/课节脚本、战役蓝图/投放策略/广告脚本、世界观蓝图/内容策略/片段脚本），经技能路由矩阵按「目标 + 项目类型」选中；导演计划、分镜表、衍生资产刻意不设场景行，直接复用通用技能。九个包均不进模型技能索引（仍为 43 项），冻结提示词与前缀缓存逐字节不变。剧本区三个规划文档标签按场景显示（三语言），漫剧与自定义场景文案不受影响。设计见 `docs/designs/2026-07-23-新场景可用化与对象化缺陷修复.md`。

## 2026-08-27

### New

- 视频课程、系列广告、游戏视频三个场景正式可用（原为未发布模板）：它们不再声明没有表支撑的领域对象，而是运行与漫剧相同的实体链——项目简介 → 规划文档 → 单元脚本 → 导演计划 → 资产 → 分镜 → 视频轨道，一节课 / 一条广告 / 一个玩法片段各自就是一个 script episode，因此生成、任务、流式、画布与导出全部开箱可用。新增场景源材料契约 `scenarioSourceKind`（`novel` 以章节事件为前置，`brief` 以项目简介为前置，派生自对象图、不新增存储字段也不新增迁移），brief 场景缺简介时返回 `project_brief_required` 并在创建入口即拦截。新增 `packages/skills/library/scenario-workflows/` 九个场景工作流技能（课程大纲/教学策略/课节脚本、战役蓝图/投放策略/广告脚本、世界观蓝图/内容策略/片段脚本），经技能路由矩阵按「目标 + 项目类型」选中；导演计划、分镜表、衍生资产刻意不设场景行，直接复用通用技能。九个包均不进模型技能索引（仍为 43 项），冻结提示词与前缀缓存逐字节不变。剧本区三个规划文档标签按场景显示（三语言），漫剧与自定义场景文案不受影响。设计见 `docs/designs/2026-07-23-新场景可用化与对象化缺陷修复.md`。

### Improved

- Agent 工作流路由现在按任务类型、用户动作、目标作用域和页面依次裁决，并把状态/provider 缺口纳入结构化 verdict；显式 `/skill`、模型 skill、状态写入和任务入队在副作用前共享同一守卫，避免错误阶段调用或缺目标时仍写库/排队。
- Agent 活动会话注册表改为 `globalThis` 进程级单例，使 Next.js 独立 route bundle 命中同一 conversation；进程重启仍从 DB transcript 恢复。
- AI SDK 7 provider history 保留工具成功/失败语义，错误结果使用 `error-text/error-json`；稳定 lifecycle callbacks 接入 call/step/abort 摘要，观察者异常不影响模型调用，宿主继续显式控制审批、工具执行、回滚和多轮终止。
- 明确观测分层：本机 audit 保存完整模型轮次用于截断和失败取证，telemetry 与 lifecycle 只保存脱敏摘要且不携带 prompt/output/reasoning/secrets。设计见 `docs/designs/2026-07-11-agent工作流与-ai-sdk-7-复审.md`。

## 2026-08-16

### Fixed

- 无效素材引用的整集分镜刷新不再清空已有分镜、视频轨或候选媒体；系统会保留旧结果并返回可修正的引用错误。详见 [修复复盘](docs/fixlog/20260716-分镜整集刷新无效引用保留旧数据.md)。
- Improved 数据对象操作入口与 owner 治理：文档、小说、资产、分镜、轨道、项目、系统配置和 Agent 会话写入已收敛到命名 command owner；API/Agent parity 与 ownership policy 锁定等价结果、未登记 writer=0、临时 writer=0。修复远端视频在轮询期间取消后仍可能自动选中旧结果的竞争，晚到结果现在只保留为未选候选；资产/分镜 GET 不再触发维护写，旧数据修复统一在启动 warmup 执行。设计见 `docs/designs/2026-07-10-数据对象操作入口与owner治理设计.md`。

## 2026-08-14

### Improved

- Agent 工作流路由现在按任务类型、用户动作、目标作用域和页面依次裁决，并把状态/provider 缺口纳入结构化 verdict；显式 `/skill`、模型 skill、状态写入和任务入队在副作用前共享同一守卫，避免错误阶段调用或缺目标时仍写库/排队。
- Agent 活动会话注册表改为 `globalThis` 进程级单例，使 Next.js 独立 route bundle 命中同一 conversation；进程重启仍从 DB transcript 恢复。
- AI SDK 7 provider history 保留工具成功/失败语义，错误结果使用 `error-text/error-json`；稳定 lifecycle callbacks 接入 call/step/abort 摘要，观察者异常不影响模型调用，宿主继续显式控制审批、工具执行、回滚和多轮终止。
- 明确观测分层：本机 audit 保存完整模型轮次用于截断和失败取证，telemetry 与 lifecycle 只保存脱敏摘要且不携带 prompt/output/reasoning/secrets。设计见 `docs/designs/2026-07-11-agent工作流与-ai-sdk-7-复审.md`。

## 2026-08-13

### New

- 视频课程、系列广告、游戏视频三个场景正式可用（原为未发布模板）：它们不再声明没有表支撑的领域对象，而是运行与漫剧相同的实体链——项目简介 → 规划文档 → 单元脚本 → 导演计划 → 资产 → 分镜 → 视频轨道，一节课 / 一条广告 / 一个玩法片段各自就是一个 script episode，因此生成、任务、流式、画布与导出全部开箱可用。新增场景源材料契约 `scenarioSourceKind`（`novel` 以章节事件为前置，`brief` 以项目简介为前置，派生自对象图、不新增存储字段也不新增迁移），brief 场景缺简介时返回 `project_brief_required` 并在创建入口即拦截。新增 `packages/skills/library/scenario-workflows/` 九个场景工作流技能（课程大纲/教学策略/课节脚本、战役蓝图/投放策略/广告脚本、世界观蓝图/内容策略/片段脚本），经技能路由矩阵按「目标 + 项目类型」选中；导演计划、分镜表、衍生资产刻意不设场景行，直接复用通用技能。九个包均不进模型技能索引（仍为 43 项），冻结提示词与前缀缓存逐字节不变。剧本区三个规划文档标签按场景显示（三语言），漫剧与自定义场景文案不受影响。设计见 `docs/designs/2026-07-23-新场景可用化与对象化缺陷修复.md`。

### Improved

- Agent 工作流路由现在按任务类型、用户动作、目标作用域和页面依次裁决，并把状态/provider 缺口纳入结构化 verdict；显式 `/skill`、模型 skill、状态写入和任务入队在副作用前共享同一守卫，避免错误阶段调用或缺目标时仍写库/排队。
- Agent 活动会话注册表改为 `globalThis` 进程级单例，使 Next.js 独立 route bundle 命中同一 conversation；进程重启仍从 DB transcript 恢复。
- AI SDK 7 provider history 保留工具成功/失败语义，错误结果使用 `error-text/error-json`；稳定 lifecycle callbacks 接入 call/step/abort 摘要，观察者异常不影响模型调用，宿主继续显式控制审批、工具执行、回滚和多轮终止。
- 明确观测分层：本机 audit 保存完整模型轮次用于截断和失败取证，telemetry 与 lifecycle 只保存脱敏摘要且不携带 prompt/output/reasoning/secrets。设计见 `docs/designs/2026-07-11-agent工作流与-ai-sdk-7-复审.md`。

### Improved

- Agent 工作流路由现在按任务类型、用户动作、目标作用域和页面依次裁决，并把状态/provider 缺口纳入结构化 verdict；显式 `/skill`、模型 skill、状态写入和任务入队在副作用前共享同一守卫，避免错误阶段调用或缺目标时仍写库/排队。
- Agent 活动会话注册表改为 `globalThis` 进程级单例，使 Next.js 独立 route bundle 命中同一 conversation；进程重启仍从 DB transcript 恢复。
- AI SDK 7 provider history 保留工具成功/失败语义，错误结果使用 `error-text/error-json`；稳定 lifecycle callbacks 接入 call/step/abort 摘要，观察者异常不影响模型调用，宿主继续显式控制审批、工具执行、回滚和多轮终止。
- 明确观测分层：本机 audit 保存完整模型轮次用于截断和失败取证，telemetry 与 lifecycle 只保存脱敏摘要且不携带 prompt/output/reasoning/secrets。设计见 `docs/designs/2026-07-11-agent工作流与-ai-sdk-7-复审.md`。

## 2026-08-12

### New

- Agent 会话支持按项目检索与读取归档片段、从成功轮次生成待确认决策、由用户确认或拒绝候选，并可 Pin 消息供后续召回；项目 Agent 页面提供对应入口。设计见 [产品核心工作流闭环演进](docs/designs/2026-08-12-产品核心工作流闭环演进.md)。

### Fixed

- 无效素材引用的整集分镜刷新不再清空已有分镜、视频轨或候选媒体；系统会保留旧结果并返回可修正的引用错误。详见 [修复复盘](docs/fixlog/20260716-分镜整集刷新无效引用保留旧数据.md)。
- Improved 数据对象操作入口与 owner 治理：文档、小说、资产、分镜、轨道、项目、系统配置和 Agent 会话写入已收敛到命名 command owner；API/Agent parity 与 ownership policy 锁定等价结果、未登记 writer=0、临时 writer=0。修复远端视频在轮询期间取消后仍可能自动选中旧结果的竞争，晚到结果现在只保留为未选候选；资产/分镜 GET 不再触发维护写，旧数据修复统一在启动 warmup 执行。设计见 `docs/designs/2026-07-10-数据对象操作入口与owner治理设计.md`。

### Improved

- Agent 每轮上下文按确认决策、有效 Pin、可用归档片段的固定顺序和预算组装；缺失或不可用的归档片段会显式计数。候选只在成功持久化的轮次后提取，项目删除同时清理相关决策和 Pin。
- Agent 工作流路由现在按任务类型、用户动作、目标作用域和页面依次裁决，并把状态/provider 缺口纳入结构化 verdict；显式 `/skill`、模型 skill、状态写入和任务入队在副作用前共享同一守卫，避免错误阶段调用或缺目标时仍写库/排队。
- Agent 活动会话注册表改为 `globalThis` 进程级单例，使 Next.js 独立 route bundle 命中同一 conversation；进程重启仍从 DB transcript 恢复。
- AI SDK 7 provider history 保留工具成功/失败语义，错误结果使用 `error-text/error-json`；稳定 lifecycle callbacks 接入 call/step/abort 摘要，观察者异常不影响模型调用，宿主继续显式控制审批、工具执行、回滚和多轮终止。
- 明确观测分层：本机 audit 保存完整模型轮次用于截断和失败取证，telemetry 与 lifecycle 只保存脱敏摘要且不携带 prompt/output/reasoning/secrets。设计见 `docs/designs/2026-07-11-agent工作流与-ai-sdk-7-复审.md`。

## 2026-08-10

### Improved

- Agent 工作流路由现在按任务类型、用户动作、目标作用域和页面依次裁决，并把状态/provider 缺口纳入结构化 verdict；显式 `/skill`、模型 skill、状态写入和任务入队在副作用前共享同一守卫，避免错误阶段调用或缺目标时仍写库/排队。
- Agent 活动会话注册表改为 `globalThis` 进程级单例，使 Next.js 独立 route bundle 命中同一 conversation；进程重启仍从 DB transcript 恢复。
- AI SDK 7 provider history 保留工具成功/失败语义，错误结果使用 `error-text/error-json`；稳定 lifecycle callbacks 接入 call/step/abort 摘要，观察者异常不影响模型调用，宿主继续显式控制审批、工具执行、回滚和多轮终止。
- 明确观测分层：本机 audit 保存完整模型轮次用于截断和失败取证，telemetry 与 lifecycle 只保存脱敏摘要且不携带 prompt/output/reasoning/secrets。设计见 `docs/designs/2026-07-11-agent工作流与-ai-sdk-7-复审.md`。

## 2026-08-07

### New

- 视频课程、系列广告、游戏视频三个场景正式可用（原为未发布模板）：它们不再声明没有表支撑的领域对象，而是运行与漫剧相同的实体链——项目简介 → 规划文档 → 单元脚本 → 导演计划 → 资产 → 分镜 → 视频轨道，一节课 / 一条广告 / 一个玩法片段各自就是一个 script episode，因此生成、任务、流式、画布与导出全部开箱可用。新增场景源材料契约 `scenarioSourceKind`（`novel` 以章节事件为前置，`brief` 以项目简介为前置，派生自对象图、不新增存储字段也不新增迁移），brief 场景缺简介时返回 `project_brief_required` 并在创建入口即拦截。新增 `packages/skills/library/scenario-workflows/` 九个场景工作流技能（课程大纲/教学策略/课节脚本、战役蓝图/投放策略/广告脚本、世界观蓝图/内容策略/片段脚本），经技能路由矩阵按「目标 + 项目类型」选中；导演计划、分镜表、衍生资产刻意不设场景行，直接复用通用技能。九个包均不进模型技能索引（仍为 43 项），冻结提示词与前缀缓存逐字节不变。剧本区三个规划文档标签按场景显示（三语言），漫剧与自定义场景文案不受影响。设计见 `docs/designs/2026-07-23-新场景可用化与对象化缺陷修复.md`。

### Fixed

- 无效素材引用的整集分镜刷新不再清空已有分镜、视频轨或候选媒体；系统会保留旧结果并返回可修正的引用错误。详见 [修复复盘](docs/fixlog/20260716-分镜整集刷新无效引用保留旧数据.md)。
- Improved 数据对象操作入口与 owner 治理：文档、小说、资产、分镜、轨道、项目、系统配置和 Agent 会话写入已收敛到命名 command owner；API/Agent parity 与 ownership policy 锁定等价结果、未登记 writer=0、临时 writer=0。修复远端视频在轮询期间取消后仍可能自动选中旧结果的竞争，晚到结果现在只保留为未选候选；资产/分镜 GET 不再触发维护写，旧数据修复统一在启动 warmup 执行。设计见 `docs/designs/2026-07-10-数据对象操作入口与owner治理设计.md`。

## 2026-08-06

### Fixed

- 无效素材引用的整集分镜刷新不再清空已有分镜、视频轨或候选媒体；系统会保留旧结果并返回可修正的引用错误。详见 [修复复盘](docs/fixlog/20260716-分镜整集刷新无效引用保留旧数据.md)。
- Improved 数据对象操作入口与 owner 治理：文档、小说、资产、分镜、轨道、项目、系统配置和 Agent 会话写入已收敛到命名 command owner；API/Agent parity 与 ownership policy 锁定等价结果、未登记 writer=0、临时 writer=0。修复远端视频在轮询期间取消后仍可能自动选中旧结果的竞争，晚到结果现在只保留为未选候选；资产/分镜 GET 不再触发维护写，旧数据修复统一在启动 warmup 执行。设计见 `docs/designs/2026-07-10-数据对象操作入口与owner治理设计.md`。

### Improved

- Agent 工作流路由现在按任务类型、用户动作、目标作用域和页面依次裁决，并把状态/provider 缺口纳入结构化 verdict；显式 `/skill`、模型 skill、状态写入和任务入队在副作用前共享同一守卫，避免错误阶段调用或缺目标时仍写库/排队。
- Agent 活动会话注册表改为 `globalThis` 进程级单例，使 Next.js 独立 route bundle 命中同一 conversation；进程重启仍从 DB transcript 恢复。
- AI SDK 7 provider history 保留工具成功/失败语义，错误结果使用 `error-text/error-json`；稳定 lifecycle callbacks 接入 call/step/abort 摘要，观察者异常不影响模型调用，宿主继续显式控制审批、工具执行、回滚和多轮终止。
- 明确观测分层：本机 audit 保存完整模型轮次用于截断和失败取证，telemetry 与 lifecycle 只保存脱敏摘要且不携带 prompt/output/reasoning/secrets。设计见 `docs/designs/2026-07-11-agent工作流与-ai-sdk-7-复审.md`。

## 2026-07-29

### Fixed

- 无效素材引用的整集分镜刷新不再清空已有分镜、视频轨或候选媒体；系统会保留旧结果并返回可修正的引用错误。详见 [修复复盘](docs/fixlog/20260716-分镜整集刷新无效引用保留旧数据.md)。
- Improved 数据对象操作入口与 owner 治理：文档、小说、资产、分镜、轨道、项目、系统配置和 Agent 会话写入已收敛到命名 command owner；API/Agent parity 与 ownership policy 锁定等价结果、未登记 writer=0、临时 writer=0。修复远端视频在轮询期间取消后仍可能自动选中旧结果的竞争，晚到结果现在只保留为未选候选；资产/分镜 GET 不再触发维护写，旧数据修复统一在启动 warmup 执行。设计见 `docs/designs/2026-07-10-数据对象操作入口与owner治理设计.md`。

### Improved

- Agent 工作流路由现在按任务类型、用户动作、目标作用域和页面依次裁决，并把状态/provider 缺口纳入结构化 verdict；显式 `/skill`、模型 skill、状态写入和任务入队在副作用前共享同一守卫，避免错误阶段调用或缺目标时仍写库/排队。
- Agent 活动会话注册表改为 `globalThis` 进程级单例，使 Next.js 独立 route bundle 命中同一 conversation；进程重启仍从 DB transcript 恢复。
- AI SDK 7 provider history 保留工具成功/失败语义，错误结果使用 `error-text/error-json`；稳定 lifecycle callbacks 接入 call/step/abort 摘要，观察者异常不影响模型调用，宿主继续显式控制审批、工具执行、回滚和多轮终止。
- 明确观测分层：本机 audit 保存完整模型轮次用于截断和失败取证，telemetry 与 lifecycle 只保存脱敏摘要且不携带 prompt/output/reasoning/secrets。设计见 `docs/designs/2026-07-11-agent工作流与-ai-sdk-7-复审.md`。

## 2026-07-28

### Fixed

- 无效素材引用的整集分镜刷新不再清空已有分镜、视频轨或候选媒体；系统会保留旧结果并返回可修正的引用错误。详见 [修复复盘](docs/fixlog/20260716-分镜整集刷新无效引用保留旧数据.md)。
- Improved 数据对象操作入口与 owner 治理：文档、小说、资产、分镜、轨道、项目、系统配置和 Agent 会话写入已收敛到命名 command owner；API/Agent parity 与 ownership policy 锁定等价结果、未登记 writer=0、临时 writer=0。修复远端视频在轮询期间取消后仍可能自动选中旧结果的竞争，晚到结果现在只保留为未选候选；资产/分镜 GET 不再触发维护写，旧数据修复统一在启动 warmup 执行。设计见 `docs/designs/2026-07-10-数据对象操作入口与owner治理设计.md`。

## 2026-07-23

### Fixed

- 无效素材引用的整集分镜刷新不再清空已有分镜、视频轨或候选媒体；系统会保留旧结果并返回可修正的引用错误。详见 [修复复盘](docs/fixlog/20260716-分镜整集刷新无效引用保留旧数据.md)。
- Improved 数据对象操作入口与 owner 治理：文档、小说、资产、分镜、轨道、项目、系统配置和 Agent 会话写入已收敛到命名 command owner；API/Agent parity 与 ownership policy 锁定等价结果、未登记 writer=0、临时 writer=0。修复远端视频在轮询期间取消后仍可能自动选中旧结果的竞争，晚到结果现在只保留为未选候选；资产/分镜 GET 不再触发维护写，旧数据修复统一在启动 warmup 执行。设计见 `docs/designs/2026-07-10-数据对象操作入口与owner治理设计.md`。

### New

- 视频课程、系列广告、游戏视频三个场景正式可用（原为未发布模板）：它们不再声明没有表支撑的领域对象，而是运行与漫剧相同的实体链——项目简介 → 规划文档 → 单元脚本 → 导演计划 → 资产 → 分镜 → 视频轨道，一节课 / 一条广告 / 一个玩法片段各自就是一个 script episode，因此生成、任务、流式、画布与导出全部开箱可用。新增场景源材料契约 `scenarioSourceKind`（`novel` 以章节事件为前置，`brief` 以项目简介为前置，派生自对象图、不新增存储字段也不新增迁移），brief 场景缺简介时返回 `project_brief_required` 并在创建入口即拦截。新增 `packages/skills/library/scenario-workflows/` 九个场景工作流技能（课程大纲/教学策略/课节脚本、战役蓝图/投放策略/广告脚本、世界观蓝图/内容策略/片段脚本），经技能路由矩阵按「目标 + 项目类型」选中；导演计划、分镜表、衍生资产刻意不设场景行，直接复用通用技能。九个包均不进模型技能索引（仍为 43 项），冻结提示词与前缀缓存逐字节不变。剧本区三个规划文档标签按场景显示（三语言），漫剧与自定义场景文案不受影响。设计见 `docs/designs/2026-07-23-新场景可用化与对象化缺陷修复.md`。

## 2026-07-23

### Improved

- Agent 工作流路由现在按任务类型、用户动作、目标作用域和页面依次裁决，并把状态/provider 缺口纳入结构化 verdict；显式 `/skill`、模型 skill、状态写入和任务入队在副作用前共享同一守卫，避免错误阶段调用或缺目标时仍写库/排队。
- Agent 活动会话注册表改为 `globalThis` 进程级单例，使 Next.js 独立 route bundle 命中同一 conversation；进程重启仍从 DB transcript 恢复。
- AI SDK 7 provider history 保留工具成功/失败语义，错误结果使用 `error-text/error-json`；稳定 lifecycle callbacks 接入 call/step/abort 摘要，观察者异常不影响模型调用，宿主继续显式控制审批、工具执行、回滚和多轮终止。
- 明确观测分层：本机 audit 保存完整模型轮次用于截断和失败取证，telemetry 与 lifecycle 只保存脱敏摘要且不携带 prompt/output/reasoning/secrets。设计见 `docs/designs/2026-07-11-agent工作流与-ai-sdk-7-复审.md`。

## 2026-07-16

### Fixed

- 无效素材引用的整集分镜刷新不再清空已有分镜、视频轨或候选媒体；系统会保留旧结果并返回可修正的引用错误。详见 [修复复盘](docs/fixlog/20260716-分镜整集刷新无效引用保留旧数据.md)。
- Improved 数据对象操作入口与 owner 治理：文档、小说、资产、分镜、轨道、项目、系统配置和 Agent 会话写入已收敛到命名 command owner；API/Agent parity 与 ownership policy 锁定等价结果、未登记 writer=0、临时 writer=0。修复远端视频在轮询期间取消后仍可能自动选中旧结果的竞争，晚到结果现在只保留为未选候选；资产/分镜 GET 不再触发维护写，旧数据修复统一在启动 warmup 执行。设计见 `docs/designs/2026-07-10-数据对象操作入口与owner治理设计.md`。

## 2026-07-11

### Improved

- Agent 工作流路由现在按任务类型、用户动作、目标作用域和页面依次裁决，并把状态/provider 缺口纳入结构化 verdict；显式 `/skill`、模型 skill、状态写入和任务入队在副作用前共享同一守卫，避免错误阶段调用或缺目标时仍写库/排队。
- Agent 活动会话注册表改为 `globalThis` 进程级单例，使 Next.js 独立 route bundle 命中同一 conversation；进程重启仍从 DB transcript 恢复。
- AI SDK 7 provider history 保留工具成功/失败语义，错误结果使用 `error-text/error-json`；稳定 lifecycle callbacks 接入 call/step/abort 摘要，观察者异常不影响模型调用，宿主继续显式控制审批、工具执行、回滚和多轮终止。
- 明确观测分层：本机 audit 保存完整模型轮次用于截断和失败取证，telemetry 与 lifecycle 只保存脱敏摘要且不携带 prompt/output/reasoning/secrets。设计见 `docs/designs/2026-07-11-agent工作流与-ai-sdk-7-复审.md`。

## 2026-07-10

- Fixed 完成项目安全边界全量加固：首管理员与系统级权限、可撤销不透明会话、Host/Origin/JSON/限流、Data Root 文件策略、技能 shadow、SSRF/重定向策略、附件与远程响应预算、危险 Agent 工具 durable approval、audit/telemetry 脱敏保留期、provider secret owner、Web 安全头与 SVG 隔离、桌面导航/权限和正式包探针统一落地；新增组合安全门禁并通过根级 lint/typecheck/test/build 与真实桌面目录打包。设计见 `docs/designs/2026-07-10-项目安全审计与修复规划.md`，复盘见 `docs/fixlog/20260710-项目安全边界全量加固.md`。

## 2026-07-07

- Improved 工作流任务创建开始消费对象化场景绑定：新增共享解析 helper，按 `stageGraph`、`capabilityBindings`、任务类型、对象类型和 provider kind 找到对应节点，并把 `workflowNodeId`/`workflowReviewGateId` 写入 Agent 通用任务、创作文档生成任务和视频轨道生成任务 payload。为保护旧漫画对象链，未命中绑定时保持原任务创建行为；需要强约束的入口可显式启用 `strict` 并得到 `workflow_task_unbound`。
- New 项目工作流只读视图：新增 `readProjectWorkflowView` 与 `GET /api/projects/[projectId]/workflow`，按场景对象图和节点流汇总任务 payload 中的 `workflowNodeId`/`workflowReviewGateId`，输出对象实例引用、节点任务状态计数和未绑定任务列表，为后续对象化页面渲染提供服务端契约。
- New 工作流审核门评估契约：新增 `workflowReviewGate` 服务端 owner，按项目工作流只读视图评估 `reviewGates`，只把成功的 `review_note` 任务视为通过证据，生成任务不会被误当作审核通过；当前先提供统一阻断错误 `workflow_review_gate_blocked`，未强制接入既有生成入口。
- Improved 工作流对象化兼容与可观测性：对象化字段在共享 Schema 和 DB baseline 中都有空结构默认值，任务绑定未命中时不阻断旧任务链；`auditOwner` 新增 `workflow_task_binding` 事件，记录任务类型、对象类型、provider kind、候选节点、命中节点和审核门，便于解释节点调度决策。
- New 工作流对象化基础契约：在不改变 `comic_drama` 现有导航、入口、面板挂载和提示词行为的前提下，把场景配置从一级 stage 组合扩展为 `objectGraph`、`stageGraph`、`capabilityBindings`、`reviewGates` 四层对象级契约；新增共享对象能力目录，覆盖漫画、课程视频、系列广告和游戏视频所需的项目、课节、幻灯、广告概念、游戏世界、玩法片段、视频轨道、交付资产等对象；`scenario_configs` 新增对应 JSON 字段并带空结构默认值，服务端保存时拒绝未知对象、断裂对象关系、断裂节点流、断裂能力绑定和断裂审核门。课程视频、系列广告、游戏视频改为未发布但结构完整的内置模板，创建入口仍由 `published && available` 控制。设计见 `docs/designs/2026-07-07-工作流对象化改造设计.md`。
- Improved 场景设置页与创建入口接入对象化配置：设置→场景配置在新建、编辑、放出切换时保留 `objectGraph`、`stageGraph`、`capabilityBindings`、`reviewGates`，新增对象能力目录复选、对象关系、节点、连线、能力绑定和审核门的结构化编辑区，保存前用共享 helper 做本地引用校验，避免坏配置进入 API；首页创建弹窗继续只允许已放出且可用的场景创建项目，同时把未放出的对象化模板展示为锁定预览，显示对象数与节点数但不允许选择。新增 source-level 回归测试锁定设置页不丢对象字段、创建入口不把未发布模板混入可创建列表。
- Improved UI 操作 owner 治理：把界面操作从页面散写收敛为 5 个 client owner。新增 `taskSubmission` helper 统一消费 taskIds/created/reused/deduped/failures、刷新 `tasks` query 并映射提交错误；新增 `selection` helper 统一追加/替换/清空/剪枝/readyIds；升级通用 `ConfirmDialog` 支持标题、正文、destructive、pending 与 promise API；`projectWarmup` 成为唯一 stage warmup owner，layout 不再维护第二份预热表，full key 与 summary 例外分域测试锁定；新增 `useAgentConversations` 统一 agent 页和画布命令条的会话选择、创建、删除、加载更多、localStorage 与 history invalidation。资产页、制作页、无限画布、novel 页、分集删除和 agent 删除对话已迁移到共享 owner，候选选择/批量任务失败改为局部可见反馈，画布与分集删除显示真实影响说明，skills 资源编辑文案进入三语言字典并清理 novel 乱码注释。设计见 `docs/designs/2026-07-07-ui-operation-owner-contract-design.md`。
- Improved 数据表历史包袱清理与迁移基线化：20 个迁移文件 + 17 个快照压平为单一 `0000_baseline.sql`，清除孤儿重复迁移（未登记 journal 的 `0014_dapper_archangel`，与 `0013` 逐字节重复）、快照漂移和双 `0014` 编号；删除 `projects` 表 4 个只写不读的休眠模型列（`default_text/image/video/tts_model`）及其写入路径；`approval_events` 的 status/actor 枚举 CHECK 约束从手写迁移归口到 `schema.ts`（`check()`），`provider_reference` json 列默认值归正为 SQL NULL。新增迁移完整性守护测试（journal↔.sql↔snapshot 一致、无重复 idx、单 baseline），防孤儿/重复迁移复发。经逐表列集合等价比对证明结构与压平前等价（唯一有意差异 = 删休眠列 + 常量对齐 standard→720p）。**不兼容旧库**：本地库需重建（旧库已自动备份到 `~/.markartland/_pre-baseline-backup-*`）。设计见 `docs/designs/2026-07-07-schema压平与迁移基线化.md`，复盘见 `docs/fixlog/20260707-schema压平与迁移基线化.md`。

## 2026-07-06

- New 技能路由矩阵与可控调用体系：把「哪个对象生成用哪个技能」从散落全仓的硬编码/字符串派生统一到一套可配置矩阵（`apps/web/src/lib/server/skillRouting/` + `skill_routes` 表，迁移 `0018`）。四个生成侧技能位（画风包 / 题材包 / 分镜通用技法 / 创作工作流技能）按声明的条件阶梯从最特殊到最一般逐级 first-hit 查找，条件完全相同时按优先级优选，同键同优先级在保存期即被 409 拒绝（歧义消灭在配置期），未命中一律 fail-closed 不回退整包；每次解析写入审计决策记录（`skill_route` 事件，可解释「为什么用了/没用这个技能」）。设置→技能路由新增矩阵编辑界面（按技能位分组、条件/优先级/启停/重置内置，三语言），内置行逐条复刻迁移前取值（golden 等价测试锁定），新增画风/题材/工作流的支持 = 只加一行配置、核心代码零改动。消费方 `promptGeneration.resolveStyle`/分镜通用技法、`creativeDocumentTasks`、`flowGuardConfig` 全部改经统一 resolver。设计与偏离记录见 `docs/designs/2026-07-06-技能路由矩阵与可控调用体系.md`。
- Fixed 小说阶段不再被注入画面风格技能：11 个 `style-*` 包声明归属阶段 `[production, asset, storyboard]`、12 个 `genre-*` 包声明 `[script]`，agent 会话的技能可见性/可调用裁决（`workflowPolicy.stageAllowed`，扩为多阶段）据此在小说阶段拒绝画风/制作类技能，正/负分支回归测试锁定。
- 修复一键入口打包与脚本测试契约漂移：`packageInstaller` 不再调用已被迁移走的旧 `prepareWebPackage`，打包前 web 运行时 staging 继续由桌面包 `stage-web` 统一负责；同步清理脚本测试里已不存在的导入，避免 `pnpm validate` 在脚本测试加载阶段失败。
- 完成 AI SDK 7 适配全量收口（backlog `.markgate/backlog-ai-sdk-7-adaptation/`，26 个叶子任务，CORE 25 全部 DONE）：在不替换既有 owner 的前提下把已实现行为落盘为可测试契约，并补齐关键边界。① 工具上下文最小授权：新增 `contextSchema` 字段化工具上下文，工具按需声明只读/读写字段，`read_project_state` 不再返回完整状态而是按 schema 裁剪，避免越权读取。② Durable approval 状态机：审批状态持久化到 DB（`tool_approval_states` 表），HMAC 签名 + replay 防护，重连/中断/换会话后审批状态可恢复，UI 端 `data-approval-request-id` 渲染 approve/deny 按钮，终态隐藏按钮。③ Reasoning owner 统一：`aiSdkClient` 统一消费 provider 原生 reasoning 事件（含 OpenAI 兼容 reasoning summary），过滤内联 `<think>` 思考块，`agentStreamWriter` 输出 `reasoning_delta` chunk，transcript 与 provider message history 分离持久化。④ UIMessage POST/GET 同事件契约：`agentStreamWriter.writeAgentStreamEvent` 成为直播 POST 与重连 GET 的共用写入路径，相同 `SessionEvent` 输出 byte-for-byte 一致 chunk 序列；`AgentConversation.toUIMessages` 在读边界做 v4→v5 转换（experimental_attachments→file part、content→text fallback、tool-invocation→dynamic-tool、approval→data-approval、annotations→metadata.usages）。⑤ 工具步骤块显示 output/error：`AgentConversation.StepsBlock` 升级为 dynamic-tool 三态渲染（input-available 显示 running+input，output-available 显示 output 截断到 500 字符，output-error 显示 error 红色样式 + `data-tool-error` 属性，invalid-tool-call 作为 output-error 子状态），三语言（en/zh/ja）字典 key 完整。⑥ Lifecycle callbacks & diagnostics channel：`aiSdkClient` 暴露 onStart/onFinish/onError/onToolCall 回调，新增 diagnostics channel（`aiSdkClient.*`）供 auditOwner/telemetry 订阅，旁路观察者异常隔离在自身内部不中断主 turn。⑦ Provider adapter 决策：AI SDK 7 image/video/speech/embed/rerank API 全部排除接入——image/video 走既有 task center + provider adapter 声明式实现，speech/transcription/realtime 当前无业务需求，embed/rerank 走结构化 join + LIKE 子串匹配，未来触发条件已记录在设计文档。⑧ Telemetry owner：新增本地 `telemetry.db` 记录模型调用性能摘要（耗时、首输出、tokens/sec、用量、finish/error、trace/session/task 引用），默认不记录 prompt/output 原文。设计与决策见 `docs/designs/2026-07-04-ai-sdk-7-*.md`、`docs/designs/2026-07-05-*.md`、`docs/designs/2026-07-06-*.md` 系列；剩余 `T-E07-F03-001`（统一 commit）标为 DEFERRED，由后续 goal 迭代在用户授权时消费。

## 2026-07-05

- 完成 AI SDK 7 官方 docs 特性适配排查：按本地 `ai@7.0.15` 包内 `docs/` 与 `ai-sdk.dev/docs` 对应页面逐域覆盖 Core、Agents、Harnesses、UI、Reference、Migration、Troubleshooting，区分已接入、独立自实现、部分接入但未发挥官方能力、当前不适用和后续任务；报告同步当前工作树中已落地的 finalStep、AgentUIMessage、runtime context、tool approval、performance 等 chat 专项实现状态，作为后续 SDK 原生 telemetry、contextSchema、approval hardening、provider file/skill reference、media/realtime/embedding adapter 的适配依据。排查报告见 `docs/designs/2026-07-05-ai-sdk-7官方特性适配排查报告.md`。

## 2026-07-04

- Improved 新增 AI SDK 7 telemetry owner：在不替代既有 `auditOwner` 与 `usage_records` 的前提下，新增本地 `telemetry.db` 记录模型调用性能摘要（耗时、首输出、tokens/sec、用量、finish/error、trace/session/task 引用），提供项目级只读 telemetry API；默认不记录 prompt/output 原文，并预留未来服务器多实例 sink 通道。设计见 `docs/designs/2026-07-04-ai-sdk-7-telemetry-owner-design.md`。
- Improved 文本模型运行时升级到 7.x:更新依赖、Node 运行环境和核心生成/流式 API 适配,保留 agent 对话、工具调用、reasoning、重连流和用量统计行为;新增后续增强规划 `docs/designs/2026-07-04-ai-sdk-7新能力落地规划.md`。
- 项目页新增项目删除与回收站：项目卡片右上角提供删除入口，确认弹窗按实际关联媒体显示图片/视频/音频数量并支持选择媒体清理范围；进入回收站只软删除项目并取消未完成任务，回收站可恢复或彻底删除；彻底删除统一清理项目域对话、文本、任务、资产、分镜、视频轨道、媒体候选和本地 Data Root 文件，并返回实际释放空间。设计见 `docs/designs/2026-07-04-项目删除与回收站设计.md`。

## 2026-07-03

- 模块化场景配置体系：系统从"小说→漫剧"固定流程升级为管理员可配置的场景/能力组合。新增能力目录唯一 owner `apps/web/src/lib/scenarios/catalog.ts`（8 个 stage 页面能力的五元组唯一定义点）与服务端场景解析唯一 owner `apps/web/src/lib/server/scenarios.ts`（DB 覆盖行 → 内置默认 → comic_drama 兜底，first-hit，解析永不落空）；新表 `scenario_configs`（迁移 `0014_scenario_configs`）按 id shadow 内置场景，删除覆盖行即重置为出厂默认。设置面板新增「场景配置」：可新建/编辑/删除/重置场景，配置菜单组合与顺序、每页是否挂载 Agent 面板、入口页面、注入技能集（空=全部启用技能）、Agent 角色提示词，并用「放出」开关控制项目创建入口的可见性（放出只作用于创建入口，下架不影响既有项目）。首页创建入口改由 `GET /api/scenarios` 驱动，`POST /api/projects` 服务端校验 projectType 必须已放出且有 stage；项目导航/挂载面板/入口跳转按服务端解析的场景渲染；agent 会话按场景注入 rolePrompt 与技能过滤（`scopedSkillSource`，空过滤恒等返回原技能源，comic_drama 冻结提示词与前缀缓存逐字节不变）。漫剧默认体验完全保留：导航 8 项、创建后落在小说页、预览场景以"敬请期待"禁用呈现。三语言（en/zh/ja）管理界面文案齐备。设计见 `docs/designs/2026-07-03-模块化场景配置体系.md`。
- 仓库级功能 owner 统一审计与收敛：只读审计 `apps/web/src`、`apps/desktop/src`、`packages/*/src`，定位当前仍分散、尚未收敛的重复实现（不重复标记历史已收敛项），发现 7 类重复并全部收敛。状态色块渲染新增唯一 owner `apps/web/src/components/StateChip.tsx`（`tasks`/`novel`/`production`/`assets` 四页删除各自本地 `StateChip` 定义并复用，颜色映射取历史四份实现并集，novel 页面独有的 spinner/error tooltip 通过显式 `showSpinner` prop 保留）；任务活跃态判定 `isActiveTask` 收敛进 `@/lib/client/taskButtons.ts` 共享导出。新增 `@/lib/client/promptGeneration.ts` 收敛四处（资产/衍生资产、分镜、视频轨道、无限画布）`generatePrompt` mutation 里各自重复的生成/重生成模式判定（`promptGenerationMode`）与"有旧内容才问"的确认分支逻辑（`confirmRegenerate`，各调用点原有的确认弹窗机制——自定义 dialog 或浏览器原生 `window.confirm`——保持不变，未强行统一 UI）；新增 `@/lib/client/queryInvalidation.ts` 收敛各页面本地 `invalidate()` 闭包与重复的 `tasks` 查询失效调用。设计见 `docs/designs/2026-07-03-功能owner统一审计与收敛设计.md`，修复记录见 `docs/fixlog/20260703-功能owner统一审计与收敛.md`。

## 2026-07-02

- 修复小说长文本生成被局部 token 上限和巨型视觉风格包共同截断的问题：`story_bible_generation`、`chapter_outline_generation`、`chapter_writing`、章节长度返修和章节记忆提取不再传入 4096/5696/32768 等任务级 `maxOutputTokens`，改由统一 LLM policy/provider 能力承担上限；小说长文本 prompt 只注入小说叙事题材包，不再把 `style-realpeople-modern-city` 等完整视觉生产手册拼入 system prompt。设计见 `docs/designs/2026-07-02-story-bible-prompt-budget-design.md`，修复记录见 `docs/fixlog/20260702-故事圣经生成局部上限与视觉包膨胀.md`。
- 衍生资产分析迁入确定性任务入口：`creative_document_generation` 新增 `derived_assets` 目标，制作页资产面板出现「分析衍生资产」一键按钮（有基础资产且本集无衍生资产时显示），后台任务以 `/derive-assets` 强制激活技能、写守卫只放行挂到目标集的衍生资产写入，完成判定支持「写入≥1 条」与「技能显式声明无需衍生资产」两种合法形态；derive-assets SKILL.md 写入契约补 `scriptEpisodeId`（聊天路径写入同样开始建立本集链接）。新增全链路集成回归（真实任务中心 + 真实技能会话 + 真实守卫写路径，仅 LLM 脚本化）与 FlowGuard 误触发契约测试（后台任务文案不得命中要求其他技能的守护规则）。设计见 `docs/designs/2026-07-01-技能工作流确定性入口迁移评估.md`（方案 A），修复记录见 `docs/fixlog/20260702-衍生资产确定性任务入口.md`。
- 修复视频轨道提示词入队缺关键帧预检、成批产出注定失败任务的问题（audit 中同错误 18 连发）：`resolveObjectPrompt` 的 video_track 依赖闭包新增关键帧预检，`first_frame`/`wan_2_6_single_image` 缺首帧、`first_last_frame` 缺任一帧时在入队时即以中文原因拒绝（`video_track_first_frame_missing`/`video_track_keyframes_missing`），不再创建死任务；worker 起跑复用同一检查，覆盖入队后图片被删除的窗口；`multi_reference`/`seedance_2` 等不消费关键帧的格式不受影响。修复记录见 `docs/fixlog/20260702-视频轨道提示词入队预检缺失.md`。
- 修复一键入口菜单「拉取最新 main」在本地有未提交修改且远端 main 也有新提交时直接报错、无法同步的问题：`pullLatestMain` 现在会先把未提交修改自动提交到当前分支，再走既有的 `alignMainWithOrigin` 分叉隔离机制同步 main（若提交落在 main 上导致领先 origin，会像既有逻辑一样把它安全搬到 recovery 分支）。修复记录见 `docs/fixlog/20260702-拉取main时未提交修改导致同步失败.md`。

## 2026-06-29

- 统一衍生资产展示入口：资产页与制作页不再各自手写衍生资产缩略图、状态、候选图和预览提示词逻辑，改为共享 `AssetDerivedRows` 与纯 preview 契约。多条衍生资产逐条显示，点击生成图或候选图时统一显示 `usageScenario + prompt`，制作页的衍生资产提示词生成按钮和失败提示通过插槽保留。设计见 `docs/designs/2026-06-29-衍生资产展示归口.md`。
- 修复无限画布资产节点尺寸与连线定位：资产和衍生资产改为按分镜媒体面积反推 16:9 预览宽度，竖屏项目中不再因为同宽横图显得明显小于分镜；输入/输出端口、边锚点、框选命中、适配视图和自动布局统一消费节点真实几何，连线落在组件中线而不是旧竖屏高度的空白位置。设计见 `docs/designs/2026-06-29-canvas-node-geometry-port-alignment-design.md`，修复记录见 `docs/fixlog/20260629-无限画布资产尺寸与连线定位.md`。
- 修复无限画布拖动误开属性与分镜卡片技术控件外露：节点 pointerdown 不再立即选中，只有未超过移动阈值的真实 click 才打开 Inspector，拖动只移动和保存位置；分镜节点卡片底部移除连接序号、上移、下移和叉号控件，不再把 `storyboard_asset_order` 这类技术管理入口暴露在分镜预览里。设计见 `docs/designs/2026-06-29-canvas-click-drag-and-storyboard-link-surface-design.md`，修复记录见 `docs/fixlog/20260629-无限画布拖动误开属性与分镜连接控件.md`。

## 2026-06-28

- 修复视频轨道输入引用显示再次分叉的问题：轨道引用此前虽然显示为蓝色 `@名称`，但由制作页本地 `TrackReferenceChips` 自己拼字符串和样式，绕开了统一的 `AssetMentionText`，后续容易和分镜表、无限画布连接标签漂移。现在新增 `TrackReferenceMentionChips` 作为轨道引用展示 owner，资产、衍生资产和已登记音频统一交给 `AssetMentionText` 渲染，分镜图与无登记音频保留普通标签且不暴露内部 ID。设计见 `docs/designs/2026-06-21-video-track-reference-display-design.md`，修复记录见 `docs/fixlog/20260628-视频轨道输入引用高亮统一.md`。

## 2026-06-27

- 同步远端 `main` 并统一历史设计资料目录：原历史规格与计划资料全部迁入 `docs/designs/*`，移除旧目录，并修正迁移文档中的旧路径引用；同时将旧参考资料退役文档改为中性文件名与表述，避免历史标识继续出现在新设计目录。
- 完成 Agent 能力体系逻辑审计与重设计记录：明确 specs、steering、hooks、skills、commands、MCP、tasks 的真实 owner、漂移问题和 AI 漫剧/视频制作业务阶段模型，设计见 `docs/designs/2026-06-27-agent-workflow-capability-redesign.md`。
- 完善 Agent 能力体系设计：补齐入口可用性矩阵、系统影响面、状态写入语义、行为 Harness、逻辑分支、任务入口 guard 和分阶段迁移要求，避免把 `TaskType`、worker 注册、页面入口和 agent 工具入口混为同一能力。
- 落地 Agent 能力体系第一阶段代码契约：新增共享 workflow stage 和 task capability 表，`create_generation_task`、web host `createTask`、页面 route、标准 prompt 服务、批量操作入口和章节续写 worker 内部链在进入 `TaskCenter` 前统一拒绝 `prompt_generation`、`video_prompt_generation`、`export` 等错误入口；新增 workflow policy 正反例、任务能力、agent 工具、web 入口 guard 和内置 skill hooks/overview 语义测试。

## 2026-06-26

- 修复 Agent loop 的上下文缓存和观察者隔离边界：`read_project_state` 的 unchanged 优化现在只在单个用户 turn 内生效，下一轮首次读取会重新返回完整当前状态，不再把上一轮工具结果当成当前上下文；`AgentSession.emit()` 对 `onEvent` 与每个订阅者逐个自包，审计、transcript、文档流或 SSE 监听器失败不会中断主 turn；隔离 skill loop 补齐与主 agent 一致的重复工具轮次检测，无硬提交契约时转入无工具收尾，硬提交未满足时按 stalled 失败。设计见 `docs/designs/2026-06-26-agent-loop-context-observer-isolation-design.md`，修复记录见 `docs/fixlog/20260626-agent-loop-context-observer-isolation.md`。
- 修复 Agent Loop 核心稳定性问题（skill 注入遗漏、上下文混乱、工具指纹振荡等 12 项）：（1）`activeSkillOptions` 全局单例改为 `currentTurnScope` + `compositeScope` 合并，多技能注入不再互相覆盖；工具集、模型、effort 统一绑定到当前 scope，轮次中间不再静默切换。（2）`requiredToolNudge` 增加每轮最多 2 次上限，子代理 `toolLoop` 同步加固，避免无限循环浪费 token。（3）工具轮指纹检测从 1 层扩展到 2 层深度，识别 A→B→A→B 振荡模式。（4）压缩 `recentTail` 新增 assistant(toolCalls)/tool(results) 配对完整性保护，包括跳过孤立 tool results 后回溯包含父 assistant(toolCalls)，避免压缩后 provider 拒绝孤立消息。（5）`stateReadCache` 写入失效从全量清空改为按 `kind` 粒度失效，前缀匹配加逗号边界防止 `storyboard_rows` 误中 `storyboard_rows_extended`，减少无关状态重复读取。（6）`isToolResultError` 提取到共享 `toolResult.ts`，消除主循环与子循环重复定义。（7）清理死代码 `failedTurnHistory` 和 `isQuestionLike`。（8）User Question 提前返回前先 flush pending injections，防止技能指令被静默丢弃。（9）多技能并发调用时在 3 轮后注入“已调用技能”提醒，防止模型重复调用。（10）FlowGuard 规则模式扩展：分镜表匹配增加 shot list/镜头列表，故事骨架增加剧情结构/plot structure，导演计划改为需要动作动词才触发，减少闲聊误触发。（11）`toolLoop.ts` 子代理循环同步使用共享 `isToolResultError` 并增加 nudge 上限。（12）新增单元测试覆盖 `isToolResultError`、FlowGuard 重写持久化、`recentTail` 配对保护等关键修复路径。

## 2026-06-23

- 桌面打包后续加固（CI 出 Windows 安装包）：①修复跨平台 `pnpm test`——根 `test` 脚本原依赖 shell 展开 `scripts/*.test.mjs`，Windows cmd 不展开导致 `pnpm test`（进而 `validateWorkspace` → 打包）在 Windows 上失败；改为 `node scripts/run-script-tests.mjs` 在 JS 里枚举测试文件。②原生模块重抓改用 `prebuild-install`（cwd 限定在 staged 包目录）替换 `@electron/rebuild`——后者的 `--module-dir` 会向上污染仓库根的开发态 better-sqlite3、让打完包后 `pnpm test`/`pnpm dev` 反向 `ERR_DLOPEN_FAILED`；已用「打包后根 db 测试仍全绿」证明 prebuild-install 不外溢。③`release.yml` 的 package job 新增 `actions/upload-artifact`，把 macOS/Windows 安装包作为 Actions artifact 上传（存 Actions 存储、30 天过期、不进 git 仓库、不影响 clone 体积），可在运行页或 `gh run download` 下载。修复记录见 `docs/fixlog/20260623-windows安装包运行时边界.md`。
- 统一 Mac/Windows 桌面安装包打包边界，修复安装后停在登录页报 `server_err`（后台没起来）：根因有三条，都会让后台在打开数据库时崩。（1）原方案用 Next **standalone**，但 `@markartland/db`/`@markartland/skills` 用 `import.meta.url` 读取的 drizzle 迁移与 library 资源是数据文件，Next 依赖追踪不会打进 standalone → `runMigrations` 找不到迁移目录；改用 `pnpm deploy --prod` 自洽副本 + `next start` 托管 `Resources/web` 解决。（2）误带了与 `0013_video_remote_recovery` 逐字节重复的迁移 `0014`，在已跑过 0013 的库上会因 "duplicate column name" 让迁移失败 → 已删除。（3）**决定性根因**：`extraResources` 里的 staged better-sqlite3 是按系统 Node ABI 预编译的（`NODE_MODULE_VERSION 141`），与 Electron 35 的 `133` 不匹配，而 electron-builder 不重建 extraResources，导致登录 `POST /api/auth/login` 时 `ERR_DLOPEN_FAILED` → 500 `server_error`；现在 `stage-desktop-web.mjs` 末尾用 `@electron/rebuild` 把 staged web 的 better-sqlite3 重建成 Electron ABI，并用 `ELECTRON_RUN_AS_NODE` 实测可加载（`LOAD_OK`）后才放行。Windows 侧采纳 NSIS 可选安装目录配置、依赖镜像源 fallback、打包前残留清理与 Windows 安全的 pnpm 调用；启动失败时 Electron 窗口显示中文错误页 + stderr 摘要而非黑屏；`extraResources` 裁掉 `.next/cache`/`*.map` 控体积。已对真实 `.app` 端到端验证：`POST /api/auth/login → 200` 并建库写入成功。设计见 `docs/designs/2026-06-23-windows-installer-runtime-boundary-design.md`，修复记录见 `docs/fixlog/20260623-windows安装包运行时边界.md`。
- 修复 Mac 安装包安装后启动崩溃 `A JavaScript error occurred in the main process / spawn ... ENOENT`：根因是打包配置只把桌面壳的 `dist`/`assets` 打进安装包，从未把 Next.js web 运行时放进 `Contents/Resources/web`，桌面壳启动时 `spawn next start` 的 cwd 目录不存在即崩。新增 `scripts/stage-desktop-web.mjs`，用 `pnpm deploy --prod --legacy` 生成自洽运行时（保留 workspace 包运行时读取的 drizzle 迁移与 skills 资源、N-API 的 better-sqlite3 原生模块），把 `.next` 同步进暂存目录，并将 `next.config.ts` 落地为纯 JS 的 `next.config.mjs`（避免 `next start` 解析 .ts 配置时拉取已被 `--prod` 剥离的 typescript）；`apps/desktop/package.json` 增加 `extraResources` 把暂存目录打入 `Resources/web`，打包脚本在 `electron-builder` 前执行 `stage-web`。已对打包后的真实 `.app` 启动验证：Next 服务正常起、`/api/auth/me` 与 `/` 均返回 200。修复记录见 `docs/fixlog/20260623-mac安装包启动spawn-enoent.md`。
- 统一故事骨架、改编策略、分集剧本、导演计划和分镜表的空缺首次生成入口：五类页面现在显示一致的一键生成按钮，分集剧本改为通过 LLM 后台任务生成最早空分集或下一集，不再把手动新建当作自动生成；任务复用现有 Agent Skill 与写入 owner，支持活动去重、任务栏状态、失败/取消恢复和完成后自动刷新，并在提交、执行和写入边界重复检查目标仍为空，防止等待期间的手动或 Agent 内容被覆盖。暂不提供重新生成。设计见 `docs/designs/2026-06-23-empty-creative-document-generation-design.md`，修复记录见 `docs/fixlog/20260623-空缺创作文档一键生成.md`。
- 统一资产页与制作页基础资产卡片右上角处理入口：两页现在共同复用资产卡片处理组件，保持“编辑提示词、按当前提示词重新生成、直接生成图片”的按钮、禁用状态和调用顺序一致；制作页不再为基础资产单独进入提示词生成服务，避免两套主要处理函数继续漂移。设计见 `docs/designs/2026-06-23-production-asset-card-processing-unification-design.md`，修复记录见 `docs/fixlog/20260623-制作页资产卡片处理入口不一致.md`。
- 统一非 Chatbox、非任务中心的对象生成错误生命周期：提示词、图片、视频、语音、小说正文、事件与资产提取失败后持续保留错误，重新排队、执行中、取消或中断不再提前清除；同一对象下一次成功生成后才清除。提示词界面改为按对象最近一次成功/失败终态计算，不再在成功后继续显示历史失败。设计见 `docs/designs/2026-06-23-object-generation-error-lifecycle-design.md`，修复记录见 `docs/fixlog/20260623-对象生成错误成功后未清除.md`。
- 修复 Agent 对话生成衍生资产时把模型类别 `image` 当成任务类型写入、导致模型为空且永久等待的问题：`create_generation_task` 现在直接暴露共享 `TaskType` 枚举，非法类型在工具执行前返回结构化修复提示；任务中心在数据库写入前再次校验，绕过工具层的非法调用也不能形成无 worker 的 pending 行。无限画布既有 `derived_asset_generation` 路径不变。设计见 `docs/designs/2026-06-23-agent-generation-task-type-contract-design.md`，修复记录见 `docs/fixlog/20260623-agent生成任务类型错误.md`。
- 修复兼容文本接口在资产生成、状态读取等工具场景中把有效工具参数变成 `{}` 或发出空包后难以恢复的问题：`AiSdkClient` 现在统一归一化原生 tool-call 和 DSML 文本协议参数，支持 parameter 标签、JSON 参数体、常见参数 wrapper 与字符串化 JSON 参数，再交给工具注册表做 schema 校验；工具参数无效时返回结构化 `invalid_tool_arguments`、原始入参、schema issues 和可直接重试的参数模板，`read_project_state` / `write_project_state` 不再因为参数协议形态不同或空包错误而连续卡住。设计见 `docs/designs/2026-06-23-agent-dsml-tool-call-boundary-design.md`，修复记录见 `docs/fixlog/20260623-tool-call-empty-args.md`。
- 修复本地模型在长文本流式生成中把思考过程/自检循环当正文持续输出的问题：所有文本 SDK 调用追加可见答案契约，要求最终可见输出不得包含隐藏思考、草稿、自检或 `<think>...</think>`；流式 delta 层在进入聊天和生成面板前剥离内联 `<think>` 思考块，分片标签也不会漏到 UI，同时保留 provider 原生 reasoning 事件和 DSML 工具协议过滤。小说 worker 作为首个长文本业务接入点，按故事圣经/分章大纲/章节字数/记忆提取传入明确输出预算，长度返修不再把超长循环稿完整喂回模型，而是用有界头尾样本引导重写。设计见 `docs/designs/2026-06-23-local-model-long-text-streaming-design.md`。
- 修复 FlowGuard 把补救上限当成运行时错误的问题：`agent.story_skeleton` 等 LLM 发送前守护在一次补救后仍缺少必要 skill 时，不再抛 `flowguard_rewrite_limit` 断掉会话，而是继续注入修复指令并把决策写入 `guard_rewrite` 审计事件；新增动态项目规则，故事骨架同时要求 `story-skeleton` 与项目 genre skill，导演计划同时要求 `director-plan` 与项目 art style skill，并能识别“调用了同类但不匹配项目配置的 style skill”。设计见 `docs/designs/2026-06-23-flowguard-configurable-guard-design.md`，修复记录见 `docs/fixlog/20260623-flowguard-repair-not-abort-and-project-match.md`。
- 修复 FlowGuard 守护接入的两个规格缺口：直接 `/storyboard-table ...` 激活 skill 时，现在与 `invoke_skill` 一样写入本轮已调用 skill 集合，避免守护把已激活的 skill 误判为缺失并重复注入“先调用 invoke_skill”；FlowGuard block 现在使用设计文档声明的结构化错误码（缺 skill 为 `flowguard_missing_required_skill`，缺 prompt 依赖为 `flowguard_missing_prompt_dependency`），并把 `pass/rewrite/block` 决策写入审计事件 `guard_*`，便于复盘实际拦截链路。设计见 `docs/designs/2026-06-23-flowguard-configurable-guard-design.md`，修复记录见 `docs/fixlog/20260623-flowguard-direct-skill-state-and-audit.md`。
- 修复 Agent 对话偶发泄露 `<｜｜DSML｜｜tool_calls>` 内部工具调用协议的问题：兼容 provider 若把工具调用作为 DSML 文本返回，现在由 `AiSdkClient` 统一还原为内部 `ToolCall`，`write_project_state` 等工具继续走注册表执行；流式 delta 在识别到协议 marker 后停止向聊天 UI 发送原始协议字符，原生 AI SDK `tool-call` part 路径保持不变。设计见 `docs/designs/2026-06-23-agent-dsml-tool-call-boundary-design.md`，修复记录见 `docs/fixlog/20260623-agent-dsml-tool-call-leak.md`。
- 修复分镜画面提示词的资产引用「写成 @图1、无高亮、无链接、角色名泄漏」的架构问题，从引用格式归口：分镜 `visual_prompt` 此前存的是交付期才该出现的位置 token `@图N`，并用资产名字符串替换把正文里的名字换成 `@图N`，既被全局引用 owner（`AssetMentionText`/`assetMentions.ts` 只认 `@[asset:ID]`）无法解析高亮，又因衍生资产名（背包版）≠ 脚本角色名（王大锤）导致角色名以纯文本泄漏、还自损出「@图1 为@图1角色」。现在 `visual_prompt` 统一只存规范 owner `@[asset:ID]`，`@图N` 位置标签只在交付给图片模型那一刻由 `compileStoryboardImagePrompt` 生成；衍生资产把基础身份名作为别名绑定（同行多变体歧义时不绑、交给 @图N 区分）；新增确定性 `canonicalizeStoryboardReferences` owner 函数；`repairStoryboardRows` 启动迁移把旧 `@图N` 行重写为 `@[asset:ID]` 并剥除自损标签（真实库 18/18 损坏行已验证可迁移，幂等）。设计见 `docs/designs/20260623-分镜提示词引用格式归口.md`，修复记录见 `docs/fixlog/20260623-分镜提示词引用格式归口.md`。
- 修复衍生资产生成丢失主图参考的问题：统一生成 owner 后，衍生资产保存的 `referenceImagePath` 没有进入普通生成 intent，provider 只收到文字提示词，导致新生成结果和原图关系断裂。现在 `compileImageGenerationIntent` 对衍生资产普通生成固定发送主图 `identity_ref`；带编辑指令重绘时当前衍生图排第一、主图排第二；旧衍生资产缺 reference 时回退读取 base 当前主图。设计见 `docs/designs/2026-06-23-asset-image-16-9-ratio-contract-design.md`，修复记录见 `docs/fixlog/20260623-衍生资产生成丢失主图参考.md`。
- 修复资产图片比例契约错误：角色、道具、场景和衍生资产的图片生成 intent 统一使用 16:9，并继续读取项目 `imageQuality` 计算实际像素大小；资产提示词创作声明 16:9 并拒绝保存旧画幅指令，旧 prompt 中的旧画幅片段在发送生成前替换为 16:9 canvas；资产页、制作页资产清单和无限画布的基础资产、衍生资产与候选图预览框同步改为 16:9。角色四视图、道具多视角等仍属于提示词内容，不再作为 provider 请求比例；clip、分镜和视频轨道继续按项目视频比例。设计见 `docs/designs/2026-06-23-asset-image-16-9-ratio-contract-design.md`。
- 新增根目录 `repo-stats.cmd` 与统计 owner `scripts/repository-stats.mjs`：开发者可在 Windows 直接统计 Git 已跟踪文件的代码、文档、配置、资产和其他分类数量，输出文件数、文本文件数、二进制文件数、总行数、非空行数和字节数；统计口径基于 `git ls-files`，天然排除 `.gitignore` 忽略且未跟踪的本地生成物；双击执行后窗口会停留等待按键，避免结果闪退；统计表压缩到默认命令窗口宽度内，确保最后的字节列可见。设计见 `docs/designs/2026-06-23-repository-statistics-script-design.md`，修复记录见 `docs/fixlog/20260623-repo-stats-cmd-window-flash-exit.md`。

## 2026-06-22

- 修复制作页分镜表列宽、操作区、滚动高度和资产引用展示不一致的问题：表格改为由制作页剩余高度驱动的可收缩布局，移除固定 `100vh` 减值造成的底部空白；通过统一列宽契约压缩短字段列并为操作列保留完整宽度，提示词、重绘和配音按钮保持单行；关联资产列不再自行绘制灰色标签，统一交给 `AssetMentionText` 显示蓝色 `@资产名`。设计见 `docs/designs/2026-06-22-storyboard-table-compact-layout-design.md`。
- 修复无限画布资产连接仍以普通文本显示的问题：分镜节点内的有序资产连接和右侧属性栏连接列表统一通过 `AssetMentionText` 渲染为“本地化单数类别 + 蓝色 @资产名”，基础资产使用自身类别，衍生资产继承基础资产类别；规范 `@[asset:<id>]` token 只在组件内部解析，最终 DOM 与 tooltip 均不暴露内部 ID。设计见 `docs/designs/2026-06-22-canvas-asset-connection-label-design.md`。
- 修复 Agent 生成故事骨架等文档时目标工作区长期无反应：Skill 通过校验并开始执行时立即发布文档生成开始事件，统一 generation stream 增加 `started` 生命周期，客户端在首个正文、XML 标签或完整写工具参数到达前就显示“生成中…”。故事骨架、改编策略、分集剧本和导演计划共用服务端 Skill→文档流映射，重复信号不清空已到达正文，失败、中断和页面重连继续沿用现有完成、错误与快照恢复路径。设计见 `docs/designs/2026-06-22-agent-document-generation-start-state-design.md`。
- 完成单个对象提示词生成统一设计与实施：制作页、无限画布、Agent 和四个旧 API 适配器统一进入 `prompt_generation` 服务与任务；基础资产、衍生资产、分镜和视频轨道分别解析可审计依赖闭包，每个节点声明来源、条件、顺序、消费方式和回执。必需依赖缺失、关联引用漏写、Skill 小节缺失或整包回退、目标模型能力未声明、提示词被手工修改或运行期间依赖变化时禁止保存。页面统一显示生成、重新生成确认、生成中、失败原因和完成后的新内容；Agent 与媒体 worker 不再隐式改写 Prompt。实现复用现有风格手册分段、分镜通用/专属技法、有序 `@图N` 绑定、视频风格标签和五种模型格式能力，详见 `docs/designs/2026-06-22-unified-prompt-authoring-design.md`。
- 将文本生成上下文、单次输出和整轮累计输出的宿主上限统一为 256k tokens；Agent、隔离 Skill、结构化生成、修复、资产提取、提示词、压缩和 worker 文本不再各自保留 256、4k、8k、16k 或 32k 的隐式截断点。内置及未显式声明能力的文本模型统一读取共享常量，显式请求仍可选择更短输出，调用次数和超时继续承担失控保护。设计见 `docs/designs/2026-06-22-text-generation-256k-limit-design.md`。
- 修复分集剧本生成在成功写入后重复调用同一工具的问题：单次持久化的骨架、改编策略、分集剧本和导演规划统一在隔离子 Agent 中声明 `write_project_state` 为必需提交，首次成功写入即由宿主完成当前 Skill 并把确认交回主 Agent；同时移除写工具之外的同内容 XML 捕获输出。写入失败仍可修正重试，短篇改编保留两次不同状态写入但不再复制正文，重复 Tool Call 拦截器保持不变；既有工具参数文档流和旧 XML 捕获兼容读取继续保留。设计见 `docs/designs/2026-06-22-script-tool-commit-design.md`。
- 修复制作页拍摄计划生成期间错误显示 `<scriptPlan scriptEpisodeId="…">` 标签：Agent 文档实时镜像现在与最终持久化捕获使用相同的可见正文边界，遇到重复同类型标签时等待内层开标签完整到达后再剥离协议外壳，避免 token 分片把半截 XML 当正文发布；正常单层标签、首 token 前“生成中…”、失败隔离和最终数据库写入保持不变。设计见 `docs/designs/2026-06-22-agent-document-stream-tag-boundary-design.md`。
- 修复无限画布属性栏重复显示提示词：删除与可编辑输入框并列的只读副本，只保留支持资产提及高亮、编辑和保存的 `MentionTextarea`。同步移除仅供重复展示使用的画布资产目录派生状态；横向核查资产页、制作页与媒体预览后确认其提示词分别属于互斥编辑态、只读摘要或预览上下文，不存在同屏重复编辑展示。设计见 `docs/designs/2026-06-22-canvas-prompt-editor-single-surface-design.md`。
- 修复制作页与画布页分集选择项显示为 `EP1 EP01` 的重复名称：两个页面统一复用分集选择组件，只显示记录中的正式名称，名称为空时才按分集号回退为两位 EP 名称；分集 ID、查询、排序与切换逻辑保持不变。设计见 `docs/designs/2026-06-22-episode-selector-label-design.md`。
- 统一提示词注入链，收编标准服务此前主动排除的全部入口（改变 `docs/designs/2026-06-22-unified-prompt-authoring-design.md` 的范围决策）：Agent 新建基础资产、衍生资产、分镜后自动经标准服务授权提示词，首次产物即注入项目风格小节、模型 profile 与有序 `@图N` 引用闭包（修复「风格没注入、首次裸描述」）；视频轨道在确定性五格式层之前新增 LLM 叙事合成层，基于有序分镜 `videoDesc`、时长、资产与项目视频风格合成连贯故事情节（修复「视频不讲故事、剧本白写」，叙事失败即任务失败不降级）；多轨批量视频与单轨统一走 `enqueueObjectPromptGeneration` 的依赖闭包、指纹覆盖保护与启用校验，单轨失败隔离不影响整批（修复批量绕过）；`clip`/`audio`（`assets.type`）与 `image_flow` 全部纳入标准服务分类与生成，杜绝「有 prompt 字段无注入链」的静默漏点。新增覆盖测试锁定 clip/audio/image_flow 闭包、首次创建自动注入与 skill 引用契约。设计见 `docs/designs/2026-06-22-prompt-injection-chain-unification-design.md`。
- 完成视频远端结果回收：本地轮询超时、取消或进程重启不再等同于外部视频 API 失败；视频候选现在持久化远端任务 ID、provider/model、远端状态、回收状态、提交/轮询时间和输入指纹，独立 recovery loop 可按远端 ID 继续查询并把晚到成功结果保存为候选。无已选候选且输入未变化时自动选中；已有更新候选、取消后晚到或输入变化时只保留为未选候选，避免覆盖用户后来选择。取消清理不再删除已提交远端的候选，制作页/资产页补齐远端待回收、取消后待回收、过期和忽略状态文案。设计见 `docs/designs/2026-06-22-video-remote-result-recovery-design.md`，修复记录见 `docs/fixlog/20260622-视频远端结果超时回收.md`。
- 修复批量生成的远端排队边界：generic async 图片/视频和内置视频 provider 现在都只在外部 API 返回远端任务 ID 后释放本地 provider 提交槽，并从该边界进入轮询超时窗口；本地排队和 payload 准备阶段不再被误算成远端生成等待。ComfyUI 既有 `/prompt` 返回 `prompt_id` 后释放槽行为保持不变。设计见 `docs/designs/2026-06-22-api-submission-timeout-boundary-design.md`。
- 新增统一的独立审计 owner（全链路 Agent 生成审计）：chatbox 对话与后台任务执行统一归口到一个进程内单例 `auditOwner`，每次执行分配唯一 `traceId`，可还原“用户请求 → 每轮模型调用（含完整输入/输出与 finishReason）→ skill 启停 → 工具调用与完整未截断结果 → 系统状态读取 → 写入/`state_changed` → 用量 → 终态”。审计写入用独立 `audit.db`（WAL）与主库零写锁竞争；`emit()` 仅做 O(1) 入队、后台批量落盘，不阻塞 HTTP 请求；通过 `AsyncLocalStorage` 把当前 trace 在异步链路上传播，模型调用（`llm.ts`）、状态读写（`agent.ts`）、任务执行（`workers.ts`）无需逐层透传即自动归属。模型输出被截断（`finishReason==="length"`）、turn 被打断/取消、provider 报错时，已产生的流式文本与模型输出完整落盘不丢失；审计作为旁路观察者全程自包 try/catch，绝不中断被观察的 turn/worker。`audit_events` 为 append-only、`(trace_id, seq)` 唯一保证可重放；并存 `audit_traces` rollup（含 `skillsAvailable`/`skillsInvoked` 以推导“没调用哪些 skill”）。新增只读查询 API `GET /api/projects/[projectId]/audit`。既有 `usage_records`、`agent_sessions.transcript`、`tasks`、`generationStream` 语义不变。worker_thread 写盘后端、保留期裁剪、前端审计可视化页面已设计但本期未接入。设计见 `docs/designs/2026-06-22-unified-audit-owner-design.md`。

## 2026-06-21

- 重构文本模型执行、Agent 循环与缓存契约：所有文本调用现在携带用途、单次输出上限、墙钟超时、取消信号和规范化结束原因；依据 77 条真实生成记录与本地长回复现场，将 Agent、隔离 Skill、结构化生成和通用长文本的正常单次余量提升到 32,768 tokens，并以调用次数、总输出预算和重复工具检测阻止失控。缓存 Agent 每轮重新解析当前项目/全局文本模型，切换到本地模型后不再沿用会话创建时的旧 provider。Skill 新增 `required-tools` 与 `completion=tool_commit`，结构化写入成功后由宿主直接结束，不再追加模型总结。资产提取只保留一次事实提取调用，逐资产提示词改为确定性编译，支持真实取消且禁止输出超限后的整任务原样重跑。调用审计新增用途、上限、超时、finish reason 和错误代码；架构文档已完整中文化并补充重试、错误和缓存边界。
- 修复并补全无限画布动作状态机：图片/视频节点改由单一指针捕获会话拖动，松开、取消、移出画布和组件卸载都会清理会话，原生图片拖放不再抢占事件；节点内部按钮与视频控件不再误触节点拖动，平移、框选、缩放和适配视图会保存最终 viewport。节点关系按“素材/变体 -> 分镜 -> 视频轨道”显示左右输入输出端，直线改为端口间贝塞尔曲线；输出拖到空白处可选择创建兼容的变体、分镜或视频轨道，服务端在单一事务内创建真实业务节点、关联与落点布局，失败整体回滚。设计见 `docs/designs/2026-06-21-infinite-canvas-interaction-state-design.md`。
- 优化制作页视频轨道与无限画布提示词显示：视频轨道卡片补充来源分镜、时长、模型、输入引用和完整提示词区域；轨道提示词、制作页分镜提示词和无限画布 Inspector 共用资产引用高亮显示，`@[asset:...]` 只显示为蓝色 `@资产名`，不暴露内部 ID。该调整只改变展示和引用可读性，不改变视频轨道生成、候选选择、轨道关联或无限画布保存流程。
- 对齐资产库与制作页资产清单的展示契约：资产介绍和提示词增加明确前缀，提示词摘要从两行提升到四行；制作页资产清单改用资产页同款左侧预览栏、资产比例、衍生资产缩略图、候选版本预览和完整图片 lightbox，点击缩略图时显示完整图片及对应提示词。该调整只影响资产展示层，不改变资产 API、生成任务、候选版本选用或单集资产关联逻辑。

## 2026-06-20

- 长文本生成改为流式显示：新增统一的"生成流"层（进程内 registry + 项目级
  多路复用 SSE `/api/projects/[id]/generation/stream` + 客户端
  `useGenerationStream`），让小说章节、故事圣经、分章大纲、章节事件抽取、资产抽取
  等任务在生成过程中把内容逐字/逐条显示出来，而不再是结束后一次性出现。任务中心
  会在运行中的长文本任务下方显示实时预览。JSON 类任务（大纲/事件/资产）采用增量
  结构化行：边生成边按共享 schema 校验逐条揭示。内置对话写作的故事骨架/改编策略/分集剧本/
  拍摄计划也会把进行中的 `<标签>` 文档镜像到对应面板（聊天侧本就在流式输出）。
  生成期间输出区只读、显示"生成中…"光标，完成后恢复正常查看/编辑；导航离开再回来
  通过 SSE 快照续播。画布为纯媒体（图片/视频）节点，无长文本，故不涉及。
- 新增 `小说 -> 剧本 -> 制作 -> 视频` 工作流逻辑审查清单，覆盖数据归属、
  界面状态推导和动作序列。清单记录 stale refresh、静默覆盖、部分结果、
  视频过期状态和仅检查源码文本的测试风险，方便后续实现 PR 用运行时测试修复根契约。
- 重整制作页面工作流逻辑：标签按生产管线排序（资产清单 → 分镜表 → 视频轨道 →
  拍摄计划）并默认进入资产清单；「提取资产」移入资产页且已生成后禁用；资产页支持
  逐项与批量生成；分镜表的「生图」「配音」拆为两套独立的「全选未生成」。所有会覆盖
  已有结果的重新生成（分镜重绘/配音、视频重生、资产重生、小说圣经重生、画布重绘）
  都加了二次确认；分镜图片重绘后会刷新关联视频轨道的首帧并把已生成视频标记为「源图已更新」。
- 修复选中单集剧本的显示新鲜度：markdown editor key 现在包含 episode version，
  服务端剧本更新后 view 模式会重新挂载到最新内容，同时保留编辑中草稿不被后台刷新覆盖的行为。

## 2026-06-19

- Restored asset-library card preview sizing after the asset-ratio adaptation. Visual asset cards
  now put the primary image/video in a fixed-width left preview rail shared by character, scene,
  prop, and clip tabs; the rail height can grow with candidate or derived-asset rows, and derived
  thumbnails use the same fixed-width rule at a smaller size. Click preview, candidate selection,
  and production project-ratio previews remain unchanged. Enlarged asset image previews now render
  the resolved image directly so the full original is visible without ratio-frame letterboxing, and
  derived asset thumbnails plus base/derived candidate thumbnails now open the same lightbox path
  across every asset tab.
- Tightened agent storyboard-table completion around the structured row schema. Storyboard row
  writes now reject empty batches and contentless rows; storyboard-table skills expose and require
  the same `write_storyboard_rows` contract as storyboard-panel; and an active structured
  storyboard skill cannot finish with only a text claim before the required write tool succeeds.
  Repeated unchanged `read_project_state` calls now return a lightweight unchanged marker instead
  of reinjecting the same large workspace content, while successful writes clear that cache. The
  chat composer also ignores Enter during IME composition so selecting a candidate cannot submit a
  half-written message.
- Fixed delayed batch delivery to ComfyUI by separating remote submission capacity from result
  polling. Once `/prompt` returns a prompt id, the task keeps its running state and target
  serialization while releasing the provider slot, allowing subsequent images or videos to enter
  the remote queue without waiting for earlier generations and local result downloads to finish.
  Task creation, retry, cancellation, slot release, and completion now wake the scheduler
  immediately, and cancelling a task releases its slot even when an in-progress multipart upload
  cannot terminate until the request body finishes.
- Stopped unfinished task execution across app restarts. Persisted queued/running task rows from a
  previous process are now marked cancelled during task-center startup instead of being resumed
  silently, so old generation work cannot continue in the background after the user reopens the app.
  Cancellation now also clears queued/generating owner state and temporary video candidates, so
  generation buttons do not remain stuck after the task row is cancelled. Storyboard change
  invalidation now falls back to project-scoped panel refresh when an episode scope is unavailable,
  preventing cancelled storyboard image tasks from leaving the storyboard panel stuck in generating.
- Kept cooperative task cancellation off local workflow multipart uploads while preserving
  cancellation before prompt submission and during result polling. Reference-image uploads now
  finish their request body instead of hard-closing the connection while the workflow server is
  still reading it, preventing upload-side connection reset failures during video generation.
- Moved pure video-prompt formatting out of the external video provider pool while retaining the
  per-track serialization boundary shared with video generation. Local prompt preparation no
  longer waits on video provider health, concurrency, or rate limits before the actual generation
  task can reach the workflow server.
- Fixed thinking-mode agent tool rounds by retaining provider-generated reasoning on assistant
  history entries and mapping it back into subsequent model requests. The change keeps reasoning
  protocol data in provider-facing history, not in the presentation transcript, so main and
  isolated skill tool calls no longer fail after a reasoning model emits thinking content. Signed
  and redacted reasoning parts are preserved when the provider supplies them, and OpenAI-compatible
  transports now receive the required `reasoning_content` wire field through message metadata.
- Hardened Agent conversation lifecycle and isolation at the shared runtime boundary. Canvas and
  chat cancellation now require the exact conversation ID; deleting a conversation cancels and
  waits for its active turn before removing durable state; superseded queued turns clean up their
  registry entries before settling; cached sessions reject foreign, deleted, or unknown IDs instead
  of crossing project boundaries or being silently recreated. Failed and cancelled turns retain
  accumulated usage, while exhausting the main tool-round budget now records an explicit failure
  instead of an empty successful response.
- Made the Agent conversation display durable independently from provider-facing model history.
  Submitted messages, reasoning, tool steps, partial text, attachments, usage, pending questions,
  and completed/failed/cancelled/interrupted outcomes now survive stream errors and process
  restarts. Existing tool rollback, model context, resumable GET streams, explicit cancellation,
  conversation isolation, and project `sync` invalidation contracts remain unchanged; history
  revisions also prevent stale pre-submit snapshots from erasing a locally completed turn.
- Unified image, video, and audio lifecycle idempotency across UI, task, worker, and database
  boundaries. Equivalent generation remains deduplicated while different writes to the same media
  target now serialize; deletion cancels active work and transactionally removes candidates,
  joins, references, bindings, and legacy mirrors through one shared project-scoped mutation
  boundary. Repeated selection, unchanged updates, and repeated deletes are no-ops, cancelled
  workers no longer recreate failed media state, and canvas preview controls no longer bubble into
  the close layer.
- Fixed launcher main synchronization when local and remote histories diverge: local-only commits
  are now preserved on a recovery work branch before local `main` is aligned with `origin/main`,
  and the same safe policy is shared by pull, branch creation, post-submit cleanup, and release
  flows instead of aborting on a fast-forward-only pull. Submission from a divergent `main` now
  rebases only the newly committed working-tree changes, preventing already integrated local
  history from being replayed into add/add source conflicts. Root lint also excludes local isolated
  worktrees so validation is scoped to the active checkout.
- Separated remote PR merging from local branch cleanup: the merge command no longer asks its CLI
  to delete the branch and implicitly fast-forward local `main`; the launcher now deletes the remote
  branch when it still exists, safely aligns local `main`, and only then removes the local work
  branch. Remote cleanup is idempotent when repository automation already deleted the PR branch.

## 2026-06-18

- Repaired the agent conversation runtime contract at the shared boundary: active turns are now
  isolated by conversation session instead of project-wide cancellation, session events fan out to
  multiple route subscribers, in-progress reasoning/tool/text events are buffered for route-switch
  recovery, the client waits and polls while a server turn continues, and final assistant snapshots
  are saved after the early user-message persistence pass.
- Restored the chat/runtime contracts after the dialog regressions: assistant final-text fallback
  events are forwarded through the same data-stream text channel as deltas, the composer controls
  are kept on one compact action row, the submitted-turn spinner remains visible for the full
  stream, project connection dots resolve the actual project/default provider instead of the first
  enabled provider, local compatible text endpoints are normalized before `/models` checks and
  model calls, and chapter-outline tasks avoid scheduler-level retry fan-out after their own repair
  attempt.
- Normalized the tracked text baseline to LF while retaining CRLF for Windows scripts, added an
  executable repository policy check over working-tree bytes, and made lint part of the standard
  local and release validation gate so platform Git settings cannot silently reintroduce formatter
  failures.
- Added a reusable repository line-ending normalizer to the submit and validation workflows so the
  formatter baseline is repaired before lint/tests on macOS and Windows while preserving CRLF for
  Windows launcher scripts.
- Aligned the complete built-in skill library with the live agent tool registry: every skill now
  declares canonical tools and valid object-shaped calls, activated prompts receive catalog-derived
  schemas, invalid external contracts are excluded from model invocation with diagnostics, and
  repository checks prevent obsolete names or parameter shapes from returning.
- Unified main and isolated skill execution around callable registry tools, including multi-round
  isolated tool use, per-turn policy reset across consecutive/restored conversations, structured
  unknown-tool errors, and recursion/depth protection for nested skill invocation.
- Unified system-generated result surfaces through shared semantic background and typography
  roles: prose now uses the existing content font, structured output retains interface or
  monospaced typography, and a restrained accent-tinted surface adapts to light and dark themes.
  The change is paint-only and preserves existing spacing, feature logic, loading boundaries,
  requests, caching, streaming, and media behavior.
- Added deterministic, language-model-free conflict handling for concurrent changes to
  `CHANGELOG.md` and Markdown design documents under `docs/`: the submit workflow now performs
  structural three-way merging, removes duplicate entries, preserves both unique edits, resolves
  delete/modify document cases, and continues document-only rebases automatically while leaving
  source-code conflicts outside the policy.
- Added a project-change event stream for background task results: task lifecycle changes now
  map to shared refresh domains and the project shell subscribes once to invalidate affected UI
  queries immediately when worker-generated text, assets, images, videos, or audio are persisted.
- Made agent chat turns durable across partial replies and provider failures: streamed assistant
  text and the submitted user message are retained on timeout, abort, or error while incomplete
  internal tool-call protocol is removed before saving.
- Activated and named agent conversations as soon as a turn starts, so switching routes or windows
  during an in-progress response returns to the same active conversation.
- Aligned macOS launcher cleanup with Windows: desktop startup now runs the spawned web server in
  its own process group and clears that group on shell exit while keeping the launcher/menu
  process alive, without changing the web build/start flow.
- Fixed skill routing after activation by keeping the `invoke_skill` meta-tool available whenever
  an active skill narrows the tool list, preventing providers from rejecting follow-up skill calls
  as unavailable while preserving each skill's normal project-tool restrictions.
- Changed storyboard asset mentions from raw `@[asset:...]` tokens to resolved asset names in the
  production table and panel, while preserving the normalized storyboard-asset links as the source
  of reference order and tolerating stale stored asset kinds during label lookup.
- Made novel event chronology relational and deterministic: chapter numbers now come from the
  owning novel chapter, event positions are dense within each chapter, inserts shift later events,
  moves/deletes compact affected chapters, and script/production event consumers share the same
  chapter-plus-event ordering. The migration normalizes legacy rows before adding uniqueness
  constraints.
- Flattened built-in skill categories by removing the intermediate `reference-skills` package, preserving all leaf skills under their functional category so future skill discovery and category-level changes operate on the real hierarchy.
- Reworked the skill manager tree to start collapsed, expand per node, and keep enablement beside executable skills as compact checkboxes; category overviews remain structural, search reveals matching paths, and the detail panel no longer owns enablement.

## 2026-06-17

- Added global active-task de-duplication for async generation/extraction work: API, agent, and worker-created tasks now reuse equivalent pending/running rows instead of inserting duplicate jobs, and task submission responses expose created/reused ids plus a `deduped` flag.
- Improved task button clarity in the asset, production, novel, and canvas workspaces: generation/extraction buttons now read the shared task list, show inline spinners with running labels while work is queued/running, disable when prerequisites are missing, and avoid resubmitting equivalent asset, storyboard, TTS, prompt, video, story-bible, outline, chapter-writing, event-extraction, and canvas edit tasks from another page.
- Added immediate inline pending feedback to Tasks page Stop, Stop all, and Retry controls.

## 2026-06-16

- Added task cancellation from the task center through the agent, API, and Tasks page: agents can cancel one task or all unfinished project tasks, and the UI now exposes per-task Stop plus "Stop all unfinished" actions.
- Reconnected project visual style manuals to asset, storyboard, and video generation: base and derived assets are polished through type-specific character/scene/prop manuals, storyboard frames append the style quality-lock anchor, and video prompts include art-style tags while stripping dialogue text into action-only cues to avoid burned-in subtitles.
- Threaded negative/suppression prompts and project delivery ratios through the generation pipeline, including ComfyUI negative CLIP injection, vendor video negative-prompt fields, closest aspect-ratio snapping, visual asset image sizing, and project-ratio storyboard/video output.
- Improved media and navigation performance by streaming local media with range/ETag support, lazy-decoding thumbnails, reducing canvas pan re-renders with a direct transform layer, and showing a localized project-stage loading state instead of a blank pane.
- Changed local web/desktop startup to build once and run the production Next.js server by default, preserving direct `pnpm --filter @markartland/web dev` for hot-reload development.
- Refined production UI media controls: global scrollbars are lighter and more rounded, storyboard/video candidate thumbnails can open the same enlarged preview as primary media, video previews use custom play/pause and full-width bottom progress controls instead of native browser controls, and enlarged previews only play after user interaction.
- Split video-track batch actions into prompt and video workflows, with separate "select ungenerated" and "generate selected" controls, and moved "Build tracks from storyboards" into the video-track title row.
- Fixed task rows showing `-` for model by resolving and storing the effective default model when generation/extraction tasks are queued, including project defaults, global bindings, and per-track video models.
- Fixed agent chat turns being lost when switching away mid-response by separating browser stream disconnects from explicit user cancellation; Stop now sends an explicit cancel request, while navigation/panel changes let the server-side turn finish and persist.
- Reworked the left-side model connection indicators so each service kind's own dot spins only while matching queued/running work is active, and localized Chinese labels to two-character names (`文本`, `图像`, `视频`, `语音`) instead of single-letter abbreviations.
- Moved per-storyboard actions in the storyboard panel back into each storyboard row and right-aligned the repaint/generate-image and generate-audio buttons.
- Stabilized local startup by moving runtime paths onto the Data Root, persisting the chosen storage root through a bootstrap config, and normalizing legacy absolute file references so old local installs can boot and migrate cleanly.
- Hardened the web build/startup path on Windows/Electron with a bootstrap-aware build wrapper and portable stored refs for uploads, generated media, and skill paths.
- Added automated three-number version management: merged PRs bump the patch number, manual integration runs bump the minor number and reset patch, and major version changes remain manual.
- Added a shared version bump script with tests, wired into the root test command so GitHub Actions validates the patch/minor version rules.

## 2026-06-15

- Reworked the README into an external-facing product introduction and moved
  setup, collaboration, packaging, and release workflow details into docs.
- Replaced the many one-click entry scripts with `markartland.command` and
  `markartland.cmd`, both backed by `scripts/markartland.mjs`.
- Split daily PR merging from release CI/CD: the launcher can locally validate,
  PR, merge into `origin/main`, and delete the short-lived branch, while release
  validation/packaging now runs only from tags or manual dispatch.
- Collapsed branch creation and conflict resume into the single Chinese menu
  action `提交当前工作到 main`.
- Added OS-specific desktop packaging commands for macOS and Windows installers.
- Made asset variations a first-class canvas feature (reference-style): variations (derived assets) now render clustered directly under their base with a dashed base→variation edge and a count badge, a base-asset inspector creates a variation by kind/name/prompt (inheriting the base image as reference), and a variation's inspector adds re-sync-from-base and promote-to-base actions alongside the existing edit/regenerate/instruction-edit. Backed by a re-sync flag on the derived PATCH and a new promote route.
- Made the canvas an agentic editing surface: a command bar drives the project agent on the current selection (passing episode + selected-node context, streaming inline, with the canvas auto-refreshing as the agent writes), an inspector instruction-edit field runs image-to-image refinement using the current result as the leading reference (worker reads an `instruction` payload, leaving the stored prompt untouched), and the auto-layout gained "by type" / "by scene" arrangements plus a tidy action.
- Added dialogue audio generation: a synchronous TTS transport, a tts_generation task + worker that voices each storyboard's subtitle line using the linked character's bound voice (falling back to a bio match, then the provider's first voice), per-storyboard audio state columns, a /storyboards/tts route, and a canvas inspector "Generate audio" action with inline playback.
- Fixed three issues found while reviewing the video/canvas work: the video-prompt worker never cleared the track's busy state (leaving "Generate video" permanently disabled); the canvas inspector rendered media with an empty project id; and "Add variation" seeded a derived asset's name with a UI string.
- Completed the video creation flow in the production app: a build-tracks route that turns an episode's storyboards into video tracks (one shot per clip, idempotent), a route that triggers the existing video-prompt worker, and video-tracks UI buttons to build tracks and generate prompts so the Build → Prompt → Generate → Select loop works end to end.
- Upgraded the infinite canvas into a full editing surface: node inspector with inline prompt/name editing, node deletion with join cleanup, edge unlinking, create-storyboard / add-variation / build-tracks / generate-prompt actions, a media preview lightbox, and marquee multi-select with bulk generation.
- Added canvas/storyboard/derived-asset API routes (link delete, node delete with cascade, storyboard create/patch, derived-asset patch) and multilingual labels for the new canvas actions.

## 2026-06-14

- Added configurable local storage settings with a clear-storage API, durable storage metadata, and media URL handling that respects the active storage root.
- Added project asset management improvements, including imported asset support, richer asset browsing UI, and server-side reconciliation for generated/imported media.
- Added pool-aware task scheduling and provider capability metadata so image/video generation work can be routed more predictably across available workers.
- Improved ComfyUI integration with workflow adaptation support, better prompt/status handling, and expanded provider tests for image and video workflows.
- Fixed Agent/Subagent turn handling so local OpenAI-compatible models such as LM Studio cannot freeze the workspace: LLM calls now time out, abort immediately on stop/new turns, roll back failed turns, and keep background idle prewarm/compression from interleaving with user messages.
- Hardened consecutive Agent/Subagent conversations by keeping subagent prompts isolated from main-agent history, routing subagents through the configured subagent model, preserving subagent results as tool context, and cleaning temporary compression instructions after failures.
- Added a trunk-based cross-machine workflow: `sync.sh`/`sync.cmd` (start of work — fast-forward main, conditional dependency reinstall, fresh `work/<host>-<timestamp>` branch) and `ship.sh`/`ship.cmd` (end of work — commit, local validation gate, push, open PR).
- Added `.github/workflows/ci.yml`: validates every PR on Ubuntu + Windows and squash-merges `work/**` PRs into `main` on green, deleting the branch so no long-lived branches accumulate. macOS coverage is provided by the local `ship` validation gate.
- Changed new-project genre and art-style fields to curated dropdowns, added labeled field descriptions above inputs, and limited resolution choices to 1080p, 720p, and 480p with aspect-ratio-derived output dimensions.
- Locked created project production settings after creation, leaving only project name, project intro, and model defaults editable in project settings.
- Added multilingual labels for project options and settings across English, Chinese, and Japanese.
- Added dynamic model discovery for OpenAI-compatible providers via `/models`, including DeepSeek V4 fallback models and LM Studio local model listing.
- Fixed model service selection so provider and model choices do not cross-load between DeepSeek and LM Studio, and resized the provider selector to keep the model dropdown usable.
- Fixed client hydration/runtime issues in the app shell and agent error handling.
- Added Windows-friendly install/start scripts and cross-platform helper scripts for build-time cleanup/copy operations.

## 2026-06-13

- Added root `install.sh` and `run.sh` entry points for one-step dependency setup and local web app startup.
- Fixed local web dev startup by binding the Next.js app to `127.0.0.1:4520` and allowing that dev origin.
- Moved episode scripts into the script workspace as a peer tab beside story skeleton and adaptation strategy.
- Updated the project workspace shell so the left navigation and center work area scroll independently while preserving the right panel behavior.
- Improved structured agent output parsing so story skeleton, adaptation strategy, and episode scripts are routed into the correct durable state.
- Fixed episode creation to fill missing episode numbers first, allowing EP1 to be recreated when only later episodes exist.
- Normalized agent-written episode script payloads so `<scriptItem>` wrappers are unwrapped into correct title, episode number, and clean content before saving.
- Added complete project creation settings for intro, genre, art style, target episode count, episode duration, video ratio, image quality, and project default model fields.
- Added shared project creation validation so the web API and client use the same project package defaults.
- Injected dynamic project context into each agent turn without storing that context in user-visible chat history.
- Improved project and episode production UI behavior around script workspaces, production panels, skills, markdown editing, storyboard routing, and localized labels.
- Added parsing and test coverage for storyboard input and tagged structured output edge cases.

## 2026-08-20
