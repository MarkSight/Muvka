# 仓库地图（Repo Map）

> **读取时机**：首次接触本仓、需要定位某个功能的代码位置，或新增代码 / 依赖前判断应该放进哪个模块时

本文只做**定位导航**：每个目录一句话说明「它是干什么的、谁在用它」。事实源是各目录的 `package.json` 与文件头注释；发现本文与代码不一致时，以代码为准并顺手修正本文。依赖方向与解耦约束见 [architecture-invariants.md](architecture-invariants.md) INV-3；每个概念的 owner 见 [`_map.md`](../designs/_map.md)。

## 顶层结构

| 路径 | 说明 |
| --- | --- |
| `apps/web` | 产品本体：Next.js UI + API 路由 + 本地宿主运行时（唯一的产品表面） |
| `apps/desktop` | 固定版 Electron 桌面壳的构建产物目录（未跟踪源码，由 `scripts/desktop-main.mjs` 等启动器脚本驱动） |
| `packages/*` | 六个共享包，见下表 |
| `scripts/` | 一键启动器、运行时宿主、固定版 Electron、便携打包、文档三方合并、根级政策测试（`*.test.mjs`） |
| `docs/` | `dev-rules/` `product-rules/` `design-rules/`（规则）、`designs/`（设计文档 + `_map.md`）、`fixlog/`（复盘）、`reference/`（调研）、`ARCHITECTURE.md` `PROJECT_SYSTEM.md` `DEVELOPMENT.md` |
| `.markgate/` | MarkGate 产物：`config/project.md`（项目事实）、`tasks/`、`backlogs/`、`research/`、`regressions/`；`logs/ traces/ state/ runtime/` 不入库 |
| `markartland.cmd` / `markartland.command` | 用户双击的一键入口（Windows / macOS），转发到 `scripts/markartland.mjs` |

## apps/web/src

| 路径 | 说明 |
| --- | --- |
| `app/` | Next.js App Router：页面（`page.tsx`、`p/[projectId]/<stage>/`、`login/`、`projects/`）、`api/**/route.ts`、`layout.tsx`、`globals.css`、`tokens.css`（主题 token 数值真相）、视觉守卫与安全头测试 |
| `app/api/` | 全部 HTTP 接口；route 只做鉴权（`requireProject`）、Zod 校验与协议映射，不写库（写库走 `lib/server/dataObjects`） |
| `components/` | React 组件：`home/`（创作首页，`protected` 品牌面）、`generation/`（composer）、`canvas/`（无限画布）、`production/`、`settings/`、`shell/`、`queue/`、`feedback/`、`media/`、`agent/` 等 |
| `lib/server/` | 服务端业务：`dataObjects/`（命令 owner 与 `ownership.ts` 登记；含音色库 `voiceProfileCommands.ts`、音效素材库 `soundLibraryCommands.ts`、素材选择 `projectSoundChoiceCommands.ts`）、`soundLibrary/`（素材分类解析、环境床 / 配乐规划、入库质检与内置配方）、`voiceProfileRuntime.ts`（音色 profile 运行期解析）、`workers.ts`（任务 worker 注册表）、`llm.ts`（文本模型解析与执行）、`commerce.ts`（账本）、`promptGeneration.ts`、`agent*.ts`、`continuity*.ts`、`delivery*.ts`、`outboundPolicy.ts`、`secrets.ts`、`guard.ts`、`audit/`、`telemetry/`、`scenarios/` |
| `lib/client/` | 浏览器侧 helper：query key、任务描述模板、资产投影等 |
| `lib/i18n/` | `dictionaries.ts`（主字典 en / zh / ja）、`commerce.ts`（设置与计费字典）、`glossary.json`（术语表）、parity 与术语守卫测试、`provider.tsx` |
| `lib/scenarios/` | 场景目录与内置场景组合（`catalog.ts`、`registry.ts`、`documentLabels.ts`） |
| `lib/theme/` | 主题注册表与 provider（`themes.ts`、`provider.tsx`） |
| `middleware.ts` | 边缘中间件：试用期判定、变更请求元数据校验、CSP 与 per-request nonce |

## packages/

| 包 | 一句话用途 | 主要使用方 |
| --- | --- | --- |
| `shared` | 跨模块 Zod 领域 schema、枚举与纯函数（`enums.ts`、`taskCapabilities.ts`、`workflowStage.ts`、`mediaFormat.ts`、`canonicalJson.ts`、`generationRecipe.ts`、`provider.ts`） | 所有包与 web；唯一允许被所有包依赖的底层 |
| `db` | Drizzle ORM schema（`schema.ts` 为结构真相）、冻结迁移 `drizzle/**`、启动兼容钩子（`migrate.ts`、`migrations.ts`、`legacySchema.ts`、`commerceSchema.ts`）、Data Root（`dataRoot.ts`） | web、tasks、agent 测试 |
| `agent` | 缓存优先的 agent 运行时：`session.ts` 回合循环、`toolRegistry.ts`、`systemPrompt.ts`（冻结 prompt）、`llmExecution.ts`（预算契约）、`workflowPolicy.ts`、`skills.ts`、`compressor.ts`、`flowGuard.ts` | web |
| `skills` | 文件型创作技能库 `library/**/SKILL.md` + `loader.ts` / `contracts.ts`（工具契约静态校验） | agent、web |
| `providers` | 文本 / 图像 / 视频 / 语音 provider 适配：`builtin.ts`（声明式目录）、`productionProfiles.ts`（能力契约）、`asyncJob.ts`（提交 / 轮询）、`comfy.ts`、`vendorVideo.ts`、`textBridge.ts`、`pricing.ts`、`modelDiscovery.ts` | web |
| `tasks` | 任务中心 `center.ts`：状态机、provider 池调度、serial key、租约与重试 | web |

子路径导入（如 `@markartland/shared/projectOptions`）经包 `exports` 解析到 `dist/`，改完共享子路径模块要先 `pnpm --filter @markartland/shared build`（见 [environment-setup.md](environment-setup.md)）。

## scripts/

| 文件 | 说明 |
| --- | --- |
| `markartland.mjs` | 一键启动器：`install` `start-web` `start-desktop` `pull-main` `submit-merge` `release`；跨机同步与合并语义见 [DEVELOPMENT.md](../DEVELOPMENT.md) |
| `runtime-host.mjs` / `desktop-runtime.mjs` / `desktop-main.mjs` | 本地运行时宿主（`next start` 子进程、Data Root 锁）、桌面壳后端、Electron main |
| `electron-runtime.mjs` | 固定版 Electron 44.4.3 的路径解析与首次准备 |
| `package-portable.mjs` / `portable-launcher.mjs` | Windows x64 绿色试用包 |
| `repository-policy.mjs` / `security-headers.mjs` / `trial-policy.mjs` / `version.mjs` | 行尾与品牌政策、安全头、试用期、版本自动化（各有同名 `.test.mjs`） |
| `document-merge*.mjs` | `CHANGELOG.md` 与 `docs/**/*.md` 的确定性三方合并驱动 |
| `run-script-tests.mjs` | 根级政策测试运行器（`pnpm test` 第一步） |
| `ui-evidence-check.mjs` | UI 改动的双模式视觉证据检查（T5 收尾调用，见 [development-workflow.md](development-workflow.md)） |
| `oneoff-*.mjs` | 一次性数据修复脚本：命名带日期，跑完即历史，不得被产品代码引用 |
