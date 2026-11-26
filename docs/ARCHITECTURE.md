# Muvka 架构

Muvka 是一个本地优先、缓存优先的 AI 漫剧创作智能体工作区，覆盖从小说导入、章节事件提取、剧本规划、漫剧改编、资产生成、分镜制作、视频生成到导出的完整生产链路。

## 顶层设计

系统采用“一个主智能体 + 多个创作技能 + 工作流状态机”的总体结构。

- **主智能体**负责理解目标、维护长会话、派发工具并保留上下文。系统提示词在项目会话创建时冻结，不随项目标题、风格参数或模型切换改变。
- **创作能力**包括剧本写作、改编、导演规划、分镜、角色一致性、视频提示词、配音绑定和风格控制，均位于文件型 Skill 中，通过统一的 `invoke_skill` 元工具调用，不直接固化到核心工具 schema。
- **工作流**以 SQLite 中的结构化项目状态为基础，描述“章节 → 事件 → 故事骨架 → 改编策略 → 分集剧本 → 导演计划 → 资产 → 分镜 → 视频”的状态推进。

## Monorepo 结构

```text
apps/
  web/            Next.js 界面、工作区和中英日国际化
packages/
  shared/         跨模块 Zod 领域 schema 与类型
  db/             Drizzle ORM、better-sqlite3、迁移和项目隔离
  agent/          缓存优先的智能体运行时
  skills/         文件型创作技能、导演风格和类型策略
  providers/      文本、图像、视频和语音 provider 适配中心
  tasks/          统一异步任务中心、调度、取消和重试
```

## 确定性文档合并

提交工作流负责自动处理 `CHANGELOG.md` 与 `docs/**/*.md` 的并发修改。`.gitattributes` 将内容冲突交给 `scripts/document-merge-driver.mjs`；驱动读取 merge base、当前 `main` 和待提交版本，再调用 `scripts/document-merge.mjs` 进行结构化三方合并。

合并器识别标题、段落、列表、表格、代码块和不透明回退块，保留每一项独立修改、删除归一化重复项，并按“主分支内容在前、提交内容在后”的规则排列并发新增。

部分文件级冲突不会触发内容驱动。`scripts/muvka.mjs` 的 rebase 包装层会读取未解决文档的三个 index stage，应用相同的删除/修改保留规则，更新文档并自动继续 rebase。源码和配置冲突不在自动处理范围内。

## 本地 main 同步

`origin/main` 是仓库历史的来源。启动器在同步前先 fetch：

- 本地 `main` 无独有提交时，仅快进。
- 本地 `main` 有独有提交时，先保存到带时间戳的恢复分支，再对齐 `origin/main`。
- 从分叉的本地 `main` 提交时，只 rebase 新产生的工作提交，不重复回放历史提交。

远端 PR 合并和本地清理分开执行：先完成远端 squash merge，再按需删除远端工作分支，随后 fetch、对齐本地 `main`，最后删除本地工作分支。

`.worktrees/` 下的隔离 checkout 不进入仓库校验边界，避免一个工作区污染另一个工作区的格式化或 lint。

## Agent 运行时

### 缓存策略

1. **冻结系统提示词**：由角色、基础规则和短 Skill 索引组成。项目状态、模型选择和当前任务不进入系统提示词。
2. **双缓存标记**：工具定义/系统块形成稳定前缀；历史尾部设置滚动标记。支持显式缓存的 provider 可复用前缀，兼容接口则依赖相同字节前缀的服务端缓存。
3. **插入后压缩**：压缩指令插入现有会话，使压缩调用复用当前前缀；结果替换为“系统 + 摘要 + 最近消息”，旧内容归档到文件。
4. **空闲压缩和预热**：空闲期压缩历史并执行低成本预热。
5. **状态不进入会话**：剧本、分镜、资产、世界观、事件和轨道存于 SQLite，通过工具按需读取。
6. **可检索创作记忆**：偏好、一致性规则和修改反馈通过项目状态检索，不写入系统提示词。

缓存正确性必须独立于缓存命中。缓存键必须区分 provider、模型、提示协议、核心提示词、基础工具目录、Skill 版本、风格配方和响应 schema。

### Agent 归档、决策与上下文召回 owner

| 职责 | 唯一 owner | 消费方向 |
| --- | --- | --- |
| 会话归档的受控检索与读取 | `apps/web/src/lib/server/agentArchive.ts` | `agent.ts` 的 archive 工具、agent-memory API 和召回上下文读取已授权片段 |
| 临时决策候选与人工确认 | `apps/web/src/lib/server/dataObjects/decisionCommands.ts`；候选提取由 `agentDecisionExtraction.ts` 负责 | 成功持久化的 turn 产生候选；用户确认后经既有 narrative command 写入 `creativeMemory`，模型不能代替确认 |
| 消息 Pin | `apps/web/src/lib/server/dataObjects/contextPinCommands.ts` | agent-memory API 与 Agent 界面按 project/session/episode 作用域读写 |
| 确定性召回 | `apps/web/src/lib/server/agentRecallContext.ts` | `promptInjectionPolicy.ts:buildProjectAgentTurnContext` 组装确认决策、有效 Pin、可用归档片段，按固定顺序和 token 预算注入 turn |
| 成功边界与会话状态 | `apps/web/src/app/api/projects/[projectId]/agent/stream/route.ts`、`apps/web/src/lib/server/agent.ts` | stream 在成功 turn 持久化后接线候选；失败、取消和未完成 turn 不产生候选 |
| 用户操作 | `apps/web/src/app/api/projects/[projectId]/agent-memory/route.ts`、`apps/web/src/components/agent/AgentConversation.tsx`、`apps/web/src/app/p/[projectId]/agent/page.tsx` | API 消费上述 command/query；界面提供搜索、决策确认和 Pin 入口，不直接写表 |
| 项目删除 | `apps/web/src/lib/server/projectDeletion.ts` | 同一项目删除事务清理候选、Pin、已确认记忆与会话，成功后清理关联归档文件 |

`creativeMemory` 中的 LIKE 创作偏好仍由 narrative command 管理；归档原文仍由会话 chunk 与 `agentArchive.ts` 管理。两者具有不同的来源和生命周期，不互相充当写入 owner。数据库表、迁移和写入登记见 `packages/db/src/schema.ts`、`packages/db/src/migrate.ts` 与 `apps/web/src/lib/server/dataObjects/ownership.ts`。

### 统一 LLM 执行契约

Agent、subagent 和所有文本 worker 必须共享统一执行层。每次调用明确声明：

- 调用用途；
- 实际 provider/model；
- 响应模式和 schema；
- 单次输出 token/字符上限；
- 调用超时、总调用次数和总输出预算；
- `AbortSignal`；
- 稳定前缀哈希、输入哈希和响应 schema 哈希。

规范化结束原因包括正常停止、合法结构提前闭合、完整工具调用、输出超限、取消、超时、provider 错误、非法输出和预算耗尽。宿主负责终止和判定完成，不能依赖模型主动停止。

容量基线来自真实生成历史：完成量 P95 为 3,362 tokens、历史最大为 7,682 tokens，故障现场的本地模型单次生成超过 23,000 tokens。因此 Agent、隔离 Skill、结构化生成和通用长文本的默认单次余量为 32,768 tokens；防失控由总预算、调用次数、停滞检测和超时共同承担，而不是把正常单次输出压到历史峰值附近。

### Skill 和工具契约

`ToolRegistry` 是模型可见工具名、描述、JSON schema 和执行器的唯一运行时来源。生产 registry 由核心工具和 Skill gateway 工具构建，文件型 Skill 使用同一目录进行校验。

每个内置 `SKILL.md` 显式声明：

- `allowed-tools`：允许调用的工具；
- `required-tools`：完成前必须成功提交的工具；
- `completion=tool_commit`：必需工具首次成功后由宿主结束当前隔离 Skill，并把确认交回主 Agent；禁止模型再发同一写入或追加同类型捕获文本；
- `completion`：文本完成（`model_response`）或工具提交完成（`tool_commit`）；
- 执行模式：主会话注入或隔离执行；
- 轮次、调用和输出预算。

`allowed-tools` 仅表示权限，不得再推导为完成条件。结构化任务在 required tool 提交成功后由宿主直接完成，不再让模型复述完整结果。

无效的用户或项目 Skill 仍可在管理界面查看诊断，但在契约修复前不得参与模型发现和调用。嵌套隔离调用携带 Skill 栈，拒绝循环和超过深度四的调用。

兼容 provider 若把工具调用以文本协议返回，provider 归一化层必须先把协议块还原为内部 `ToolCall`，并在流式输出中从协议 marker 开始屏蔽后续原始字符。协议参数可来自 DSML parameter 标签、完整 JSON 参数对象、常见参数 wrapper 或原生 `tool-call` 的字符串化参数，归一化后再交给工具注册表做 schema 校验。工具参数无效时，注册表必须返回结构化 `invalid_tool_arguments`，包含收到的参数、schema issues 和可重试模板，让下一轮模型能修正而不是只收到不可操作的错误字符串。主 Agent、隔离 Skill 和 UI 只消费统一后的 `toolCalls`、普通文本和工具结果；用户可见 transcript、generation stream 和聊天 delta 不得保存或展示工具协议原文。

### Agent workflow router 与能力策略

工作流阶段和任务可用性不由 `TaskType`、worker 注册或页面按钮各自推导。`packages/shared/src/workflowStage.ts` 定义小说、剧本、制作、资产、画布和任务等阶段的角色与允许任务；`packages/shared/src/taskCapabilities.ts` 定义每类任务的可用性、可创建入口和是否允许 agent 直接创建。`TaskCenter` 只消费已通过业务策略的任务，负责调度、去重、串行和重试，不再承担业务可创建性判断。

`packages/agent/src/workflowPolicy.ts` 是 agent runtime 的工作流路由 owner。每个 live `AgentSession` turn 会结合用户文本、页面 surface、目标对象和显式 task type 解析 `WorkflowRoute`，并注入一条用户不可见的 route 指令。缺少分集、资产、轨道等前置目标时，路由必须返回可恢复缺口，不得猜测最近对象。

路由按“显式 task type → 动作意图 → 目标作用域 → 页面 surface → project fallback”产生带 `evidence` 的确定性结论；`script_episode` 只是 production/storyboard/video/audio 共用作用域，不再把所有动作强制归到 production。host 可附带已存在状态与本轮 provider/task capability，缺口进入同一 verdict。用户 `/skill`、模型 `invoke_skill`、`write_project_state`/`write_storyboard_rows` 与 `create_generation_task` 在副作用前消费该 verdict；工具参数已经显式携带 `scriptEpisodeId`、video track 或 voice profile 时，可满足对应缺口，但不得猜测目标。

Skill catalog 按 route 收窄。`visibleSkillsForRoute` 只把当前阶段、角色和完成契约兼容的 skill 暴露给模型；`invoke_skill` 在执行前调用 `assertSkillInvocable`，对声明了显式 `muvka` 或 `metadata.muvka` 的 skill 做错误阶段、错误角色、完成契约不兼容和 disabled/overview 拦截。未迁移的 legacy skill 只参与可见性推断，不作为硬拦截依据，以保留迁移窗口。

文件型 Skill 的 `muvka` frontmatter 支持 `stage`、`role`/`roles`、`skillKind` 和 `completion`。loader 会解析该显式 metadata，同时保留旧 `metadata` 字段。`allowed-tools` 和 `required-tools` 仍是工具权限与完成提交的硬契约，workflow metadata 只能进一步收窄业务语义，不能放宽工具权限。

skill 融合后的治理边界是三级分离：入库、进模型索引、可执行。`execution`、`novel-skills`、`production-skills` 的运行链 leaf skill 必须声明 `muvka` 元数据；只读知识、技法和 pipeline 包在适配前必须保持 disabled 或 `disable-model-invocation`，只能被显式读取为材料，不能进入自主模型 skill index。生成侧 slot 只在有真实消费方时扩展；当前仍由 `style_pack`、`genre_pack`、`general_technique`、`workflow_skill` 四个已接线 slot 承担生产选择。

新建任务入口必须在进入 `TaskCenter` 前通过 `assertTaskCreatable` 或 `assertTaskEntrypoint`。`prompt_generation` 只能经标准提示词服务创建；`video_prompt_generation` 只允许旧 worker 排空，不允许新入口创建；`export` 在 worker 真正可用前保持 disabled。Agent 工具、web host、页面 route、批量入口和 worker 内部续写链路共用同一套 policy。

活动 `AgentSession` 注册表由 `apps/web/src/lib/server/agent.ts` 挂到 `globalThis.__malAgentSessions`，保证 Next.js 独立 route bundle 在同一进程共享会话；DB transcript 仍是进程重启和跨进程恢复的唯一权威来源。

AI SDK 7 只负责单轮 `generateText`/`streamText` provider 适配，审批、工具执行、状态写入、回滚和多轮终止继续由宿主显式控制。内部 tool message 用 `toolError` 明确成功/失败，provider history 分别映射为 SDK `text/json/error-text/error-json`；仅旧 transcript 允许按历史顶层 `error` 判别兼容。SDK 稳定 lifecycle callbacks 记录 call/step/abort 摘要，观察者异常被隔离；真实工具执行耗时仍由 `AgentSession` 记录，不伪装成 SDK 自动执行。

观测分三层：本机 `audit.db` 的 `model_call` 保存完整输入/输出/reasoning 用于失败取证；`telemetry.db` 只保存性能摘要；`model_lifecycle` 只保存 call/step/tool/abort/finish 摘要。后两层禁止正文和 secrets，不改变前者的取证契约。

### Agent 循环状态机

主 turn 依次经过：

```text
route → prepare → read_state → model_call → validate → tool_commit → completed
```

运行时同时限制轮次、模型调用次数、输入/输出 token、墙钟时间和重复工具调用。连续相同状态读取返回 unchanged；连续相同工具参数或连续两轮无状态推进判定为 stalled。

provider-facing messages 与用户可见 transcript 是两个持久化域。模型历史继续保留 reasoning/tool protocol；展示 transcript 保存用户消息、推理、工具步骤、局部文本、附件、usage、待回答问题和最终状态，但不反向作为模型历史来源。

## 数据模型

所有项目级表均带 `projectId`，用户通过项目所有权实现隔离。

- `users`、`projects`、`settings`
- `novels`、`chapters`、`chapterEvents`
- `scriptWorkspaces`：项目级故事骨架和改编策略
- `scriptEpisodes`：分集剧本
- `episodeProductionWorkspaces`：分集导演计划、分镜表等文档
- `assets`、`derivedAssets`、`scriptEpisodeAssets`
- `storyboards`、`storyboardAssets`
- `videoTracks`、`videoTrackStoryboards`、`videoTrackReferences`、`videoCandidates`
- `imageFlows`
- `voiceProfiles`（项目音色库）、`soundLibraryEntries`（项目音效素材库）、`projectSoundChoices`（项目级素材选择）；`audioBindings` 已在迁移 0017 退役
- `tasks`、`providerConfigs`、`modelBindings`
- `directorStyles`、`genreStrategies`、`creativeMemory`、`versionSnapshots`
- `agentSessions`、`usageRecords`

无限画布是这些真实业务行的图视图，不保存另一份节点业务数据。图方向固定为
`assets/derivedAssets -> storyboards -> videoTracks`：节点左侧是输入端、右侧是输出端，
边分别落到 `storyboardAssets` 与 `videoTrackStoryboards`。从输出端拖到空白处创建下游节点时，
`POST /canvas/node` 在同一事务内创建业务行、关联行和 `infinite_canvas` workspace 中的位置；
任一步失败必须整体回滚，不能留下孤立节点或只有画布可见的伪关联。

章节事件写入共享一个事务排序边界。插入、移动和删除会保持章节内连续顺序；小说页、Agent 剧本阶段和生产回退路径统一按章节序号、事件序号和 ID 排序。

### 项目和全局设置

小说、剧本、生产数据、资产、分镜、轨道、项目模型、风格和分集计划属于项目。全局独立区域为：

- Agent 编排参数；
- 系统级和用户级 Skill；
- provider 连接、全局模型服务绑定和工作流 API 文件。

文本模型解析只有两层：项目覆盖 → 全局默认；两者均不可用时才选择第一个已启用文本 provider。每次调用重新解析实际模型。

## Provider

Provider 配置是声明式且经过 Zod 校验的，不执行用户提供的任意代码。每个 provider 声明输入项、模型能力、传输类型和端点映射。

文本模型通过共享 SDK 适配器连接兼容接口或原生接口。图像、视频和语音适配器提供统一提交、轮询和结果获取状态。

文本模型的上下文能力、单次输出预算和整轮累计输出预算统一使用 `TEXT_GENERATION_TOKEN_LIMIT`，当前为 256k tokens。SDK 请求仍取显式请求值、模型能力和共享执行策略三者最小值，因此调用方可以主动请求更短结果，但任何生成用途和内置文本模型都不得隐式把完整对象截断在 256k 以下。动态发现模型沿用所属连接的文本能力声明，不能绕过这一共享上限。

视频提示词构建器只转换结构化 `videoDesc`，不得创造资产、台词、镜头或剧情。

## 任务中心

每个异步工作成为 `tasks` 行，记录类型、关联对象、模型、描述、状态、时间、失败原因和 scheduler 重试次数。

任务执行属于当前应用进程。任务中心把 `pending` 视为可恢复的持久队列：启动与租约回收后，`pending` 任务会重新被认领执行；`running` 任务由租约（`workerOwner` + `workerHeartbeatAt`）持有，过期租约先标记为 `cancelled`，再由任务类型对应的恢复路径决定下一步——有的通过持久化步骤检查点重新进入，有的（如 production_operation）依据已持久化的远端 receipt 走恢复查询，而不是盲目重新提交外部调用。恢复分支与对应行为测试：TaskCenter pending 恢复与过期租约回收见 `packages/tasks` 的 center 测试；`creation_generation` 的 worker 重派与"不重复提交"回归见 `apps/web/src/lib/server/__tests__/creationBatchLifecycle.test.ts` 与 `scopeTaskSubmission.test.ts`；production_operation 的 receipt 恢复与重试拒绝见 `apps/web/src/lib/server/productionRun.integration.test.ts`（D-006 组）；派生提交的"冻结后入队前中断"自愈见 `apps/web/src/app/api/generations/derive/route.test.ts`（D-002 组）。

任务类型以共享 `TaskType` 枚举为唯一契约。Agent 的 `create_generation_task` 工具在调用宿主前按该枚举校验，任务中心在数据库写入前再次校验；`image`、`video` 等模型类别不能作为任务类型持久化。参数错误通过结构化工具结果反馈给模型修正，不能产生没有对应 worker、模型为空并永久等待的任务。

故事骨架、改编策略、分集剧本、导演计划和分镜表的空缺首次生成统一使用
`creative_document_generation` 任务。页面只提交目标，worker 通过临时 Agent 会话复用现有
Skill、工具和持久化 owner；临时会话不进入聊天历史。route、worker 开始和每次目标写入都会
重新检查内容仍为空，等待期间由手动编辑或聊天 Agent 先写入的内容优先，后台任务不得覆盖。
分镜表只有在结构化行和人读工作区都持久化后才算完成。本入口不承担重新生成。

### 去重、并发和串行

- `createOrReuseActive` 对项目、类型、对象、模型和 payload 相同的活动任务去重。
- 空缺创作文档按项目、目标类型和分集形成串行键，同一目标只能有一个活动写入者。
- provider 池限制并发、速率和健康状态。
- 写同一媒体目标的任务共享串行键。
- 远端任务提交成功后可以释放 provider 提交槽，但仍保留目标串行键直到结果完成。

### 步骤检查点和重试

长文本任务拆成可恢复步骤，每一步记录 input hash、状态、attempt、结果引用和错误代码。

- 已成功且 input hash 未变的步骤不重复执行。
- 网络或 5xx 瞬时错误只重试当前幂等步骤一次。
- 认证、禁用 provider、确定性输入错误、输出超限和预算耗尽不原样自动重试。
- 非法结构最多执行一次短 repair。
- scheduler 重试与模型 repair 分开计数。
- 取消保留已提交检查点，不继续下一步骤。

资产提取采用“事实提取 → 确定性提示词编译 → 批量事务写入”，不得对每个资产追加一次模型调用。可选语言润色失败时使用确定性结果，不得使整个提取失败。

## 自动生产策略

生成完成后的采用、关键帧批准、连续性确认与交付评审默认由**确定性的自动生产策略**完成，人工确认降级为可选模式。设计见 [自动生产与零人工确认](designs/2026-11-26-自动生产与零人工确认.md)。

| 职责 | 唯一 owner |
| --- | --- |
| 策略 schema、默认值、门判据（哪些门状态允许自动） | `packages/shared/src/automationPolicy.ts` |
| 策略读写（`settings` 表 `automation_policy` 行）与失败回退 | `apps/web/src/lib/server/automationPolicy.ts` |
| 候选自动采用（图片 / 视频） | `apps/web/src/lib/server/mediaCandidates.ts`（helper）+ `workers.ts` 生成成功路径 |
| 连续性自动确认 | `apps/web/src/lib/server/continuityGenerationConsumers.ts` |
| 关键帧自动身份 / 角色设定板自动确认 | `tracks/generate/route.ts` + `automationSheetConfirmation.ts` |
| 交付自动评审放行 | `apps/web/src/lib/server/deliveryGateAssertion.ts` |
| Agent 自动模式（`request_user_feedback` 不停回合） | `packages/agent/src/session.ts`、`systemPrompt.ts` |
| 设置入口 | `apps/web/src/components/settings/AutomationSection.tsx`、`/api/settings/automation` |

不变量：

- 自动决定只处理**已经生成出来的结果**与**没有硬失败的门**。视觉门 `fail`、指纹过期、连续性 `blocked` / `unavailable`、交付门 `fail` / `stale` / `unchecked` 永远不因策略放行；`review` 模式恢复逐项人工确认。
- 自动决定写进既有证据表（候选门人工决定、连续性 ack、交付门人工决定），执行者固定为 `automation:auto-production`，理由带策略版本；不新增日志表、不改变读模型字段。
- 生成成功是主事实，自动采用是旁路：旁路失败不把生成任务改为失败，候选保持未选中并保留人工采用入口。
- 策略不允许自动发起新的计费生成、删除、替换或取消全部；这些仍走任务入口策略与人工审批。
- 坏策略数据（非法 JSON / schema 不过）回退 `review`（fail-safe），不猜用户想要自动化。

## 单对象提示词生成

基础资产、衍生资产、分镜和视频轨道的单对象提示词生成统一进入
`POST /api/projects/:projectId/prompts/generate` 和 `prompt_generation` 任务。制作页、无限画布、
Agent 的 `generate_object_prompt` 以及四个旧 route 适配器不得各自持有模板或直接写提示词。
批量视频提示词仍保留原批量入口，但单轨动作必须进入统一服务。

统一服务在任务创建和保存前各解析一次完整依赖闭包。每个依赖节点必须声明来源、必需性、
顺序、内容指纹和消费回执；必需依赖缺失、Skill 小节缺失或整包回退、目标模型能力未声明、
引用未消费、提示词被手工修改或依赖指纹变化时，任务失败且不覆盖当前内容。

四类闭包边界：

- 基础资产只消费对象自身、项目风格、对象专属 Skill 小节、文本模型和图片模型能力，不注入剧集或衍生资产。
- 衍生资产同时消费基础身份和变化量，未声明变化的身份、材质、比例和风格保持不变。
- 分镜消费当前结构化行、所属剧集、同场连续性、可用制作工作区、通用分镜技法、风格专属分镜小节和全部有序资产引用。引用前缀、正文和媒体绑定共享同一 `@图N` 映射。
- 视频轨道消费 `video_track_storyboards` 的有序成员、成员结构化 `videoDesc`、有序引用、视频风格标签、导演风格补充和目标 `promptFormat`；主关系为空时才允许 legacy `storyboardId` 回退。

任务 payload 保存 `expectedPromptFingerprint`、`dependencyFingerprint` 和 dependency manifest。
同一对象的提示词任务使用串行键；保存事务重新校验两个指纹。任务变更发布项目级事件，
页面从共享任务列表恢复“生成中”、失败原因和完成后的新内容。图片或视频生成 worker 不再隐式
润色或重写提示词。

## 流式生成和项目刷新

长文本生成写入进程共享 generation stream。客户端通过项目级 SSE 接收快照和增量；任务完成后发布项目变更事件，项目 shell 使用统一 query invalidation 表刷新相关界面。

generation stream 使用显式生命周期 `started -> delta/item -> done|error`。后台任务在 worker 开始时发布 `started`；Agent 文档由 Skill 激活事件发布 `started`，不能等待 XML 开标签、首个正文或完整工具参数后再推断生成开始。这样故事骨架、改编策略、分集剧本和导演计划在首 token 前即可显示“生成中…”，页面重连也能从 snapshot 恢复空正文的运行状态。Skill 到文档 stream key 的映射由服务端文档桥统一持有，页面不得根据聊天文本或按钮状态重复猜测。

除 Chatbox 和任务中心各自保留的消息历史外，对象生成界面的错误遵循统一生命周期：失败原因属于该对象最近一次尚未被成功覆盖的失败；排队、生成中、取消和中断只改变运行状态，不清除错误；再次失败用新原因覆盖；同一对象对应生成成功后才清除。对象表错误字段和从任务历史推导的提示词错误必须遵守同一规则。

流式 JSON 在顶层结构闭合并通过 schema 后可以提前终止 provider 请求，结束原因记录为 `completed_early`。超限但结构未闭合时返回明确错误，不保存半结构化结果。

Agent 文档实时镜像与最终持久化捕获必须采用相同的可见正文边界。同类型捕获标签被模型重复包裹时，实时桥在内层开标签完整到达前不得发布其 token；开标签闭合后剥离协议外壳，只把正文写入 generation stream，避免流式预览短暂暴露 XML 标签。

## Usage、调用审计与错误消息

每个文本调用记录 token、缓存读写、provider、模型、用途和成本。调用审计还记录：

- task/session/call ID；
- prompt 协议版本；
- 稳定前缀、输入和 schema 哈希；
- 预算；
- step、round、attempt；
- finish reason、错误代码和是否允许重试。

用户可见错误必须说明失败步骤、错误代码、是否重试、当前/最大次数、已保留结果和建议操作。不得只显示“执行失败”。

## Agent 对话界面

`/api/projects/:id/agent/stream` 运行一个 `AgentSession` turn，并输出 reasoning、文本、工具调用/结果、usage 和项目同步数据。

会话开始时立即持久化用户消息并设为项目活动对话。失败、超时、取消和流中断保留已提交的用户消息和可见文本，清理不完整工具协议。

活动 turn 由共享运行时按项目和会话 ID 隔离。切换页面后可以通过历史基线和活动流缓冲恢复；进程重启后未完成 turn 归档为 interrupted。

Agent 在 Skill 通过存在性、启用状态、递归深度和工具契约校验后发布 `skill_started`。该事件不进入用户可见 transcript，但由 stream route 转交给文档桥，作为目标工作区生成生命周期的开始信号；无效或被拒绝的 Skill 不得发布。

模型选择不属于冻结会话状态。每轮以请求覆盖、项目默认和全局默认重新计算。

## UI 与桌面

Next.js 应用由独立 Node 本地服务宿主运行，健康检查通过后由菜单 2 的系统浏览器或菜单 3 的固定 Electron 44.4.3 窗口访问同一回环 origin。Electron 只负责窗口，SQLite 保持在服务 Node 内运行；首次准备与禁止升级/重装的边界见[运行时设计](designs/2026-09-20-runtime-install-boundary.md)。主要工作区包括：

- 小说和章节事件；
- 剧本：故事骨架、改编策略和分集剧本；
- 制作：导演计划、资产清单、分镜表、分镜面板和视频轨道；
- 资产、画布、任务、技能和设置。

客户端使用集中式本地/查询状态、模式校验表单、数据表格、自定义有向节点图、代码/提示词编辑和媒体合成流水线。

异步按钮读取共享任务状态，显示排队/运行状态并避免重复提交。任务页应显示当前步骤、调用计数、输入输出预算、缓存命中和重试状态。

媒体预览状态只属于 UI，不写项目数据。选择、删除和生成通过明确的项目级 mutation 边界执行。

资产、分镜和视频的展示比例由 `apps/web/src/components/MediaPreview.tsx` 统一实现，布局几何由 `mediaPreviewLayout.ts` 提供。生成比例仍由资产或项目视频契约决定；页面只传入该比例与可用空间，不得另套 `aspect-ratio` 画框或复制比例解析。资产卡片通过 `AdaptiveMediaRail` 在媒体载入后改用真实像素比例，竖幅资产栏限制高度；密集表格与候选比较使用等尺寸方形视口及 `object-contain`。放大预览按媒体实际像素比例调整宽度并保留完整画面，提示词在独立区域换行和滚动。任何新预览必须复用这些 owner，禁止用 `object-fill`、固定宽高拉伸媒体或无明确编辑目的的裁切。

### 系统生成结果视觉层

系统生成内容使用语义化结果角色，而不是为每个页面单独复制视觉规则。`result-surface` 标记生成结果容器，`result-content` 标记长文本结果，`result-structured` 标记表格、卡片和媒体等结构化结果。用户输入、设置、任务控制、空状态和画布 Inspector 保持中性界面角色。

这些角色严格属于 paint-only 视觉层：不得定义间距、尺寸、布局、滚动、圆角或字体度量，不得改变组件树、懒加载边界或数据请求。浅色和深色主题只通过现有主题变量改变背景、边框和强调色；应用该视觉角色不会产生 no additional request，也不会增加运行时异步样式工作。

## 验证原则

- Agent stream 和 worker pipeline 使用 mock compatible endpoint 与临时数据目录做 E2E，不消耗真实额度。
- 结构化任务验证正常结束、无限流、无结束标记、非法 JSON、提前闭合、取消、断网、5xx、输出超限和部分恢复。
- 修改 web 后重建生产运行时，并在系统浏览器入口验证停止、切模型、恢复和缓存观测。
- build/typecheck 只能证明静态完整性，不能替代运行时分支验证。
