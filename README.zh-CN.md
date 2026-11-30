<div align="center">

# Muvka（幕咔）

**本地优先的 AI 剧生产工作台：把长篇小说做成短剧与漫剧视频。**

导入小说 → 抽取事件 → 规划系列 → 撰写分集剧本 → 导演、资产与分镜 → 生成视频轨 → 交付导出。

[![License: source-available](https://img.shields.io/badge/license-source--available-blue)](LICENSING.md)
[![Node](https://img.shields.io/badge/node-%E2%89%A5%2022.12-339933)](package.json)
[![Platform](https://img.shields.io/badge/platform-Windows%20%7C%20macOS-lightgrey)](#快速开始)
[![Languages](https://img.shields.io/badge/UI-English%20%7C%20%E4%B8%AD%E6%96%87%20%7C%20%E6%97%A5%E6%9C%AC%E8%AA%9E-orange)](#多语言)

[English](README.md) · **简体中文** · [日本語](README.ja.md)

</div>

---

## 为什么做 Muvka

用生成式 AI 制作连载短剧，往往要在聊天窗口、提示词文档、表格和堆满渲染结果的文件夹之间来回切换：第 3 集定下的设定到第 30 集被遗忘，
角色的脸在镜头之间漂移，没人记得哪个候选被通过。

Muvka 把一个项目当作**持续生长的生产包**，而不是一堆提示词。每个阶段都会留下可持久化的结构化状态——故事里发生了什么、谁在哪里出场、
哪些资产是标准版本、哪些变体已通过、哪些视频轨已就绪——智能体需要时随时可以读回。

## 核心特性

- **从故事到系列的流水线**：导入原文，抽取章节事件，形成故事骨架与改编策略，再拆成分集，剧本始终与原著叙事保持关联。
- **生产规划集中一处**：导演计划、拍摄计划、分镜表、资产清单和视频轨都在同一个项目里，不再散落在各个工具中。
- **连贯优先**：角色、场景、道具、服装、表情、伤痕、昼夜状态与风格规则都作为资产与变体被追踪，并带入之后的每次生成。
- **主智能体 + 文件型技能**：一个长会话智能体把工作路由到创作技能（剧本写作、改编、导演、分镜、一致性、视频提示词、配音绑定、风格控制）。
  技能是带显式工具权限和完成契约的普通 `SKILL.md` 文件，易读、易复制、易扩展。
- **缓存优先，状态不进聊天**：系统提示词在会话创建时冻结；项目状态存在 SQLite，通过工具按需读取，长会话成本低且可预期。
- **默认自动生产**：图片或视频生成完成后，结果采用、关键帧批准、连续性确认与交付评审由确定性自动化策略完成，无需逐项点击；需要亲自把关时可切到审阅模式（全局或按门）。删除、批量扣费等不可逆操作仍需先确认。
- **真正的任务中心**：长时生成任务可排队、去重、按需串行、重试、取消，重启后可恢复，并回连到所属对象。
- **自带模型**：声明式 provider 定义，支持 OpenAI 兼容接口、Anthropic Claude、DeepSeek、Kimi、MiniMax、OpenRouter、LM Studio、ComfyUI 工作流，
  以及通用图像/视频/语音接口。能力按模型协商，没有证据不会宣称支持。
- **默认本地**：项目、媒体和智能体记忆默认存放在本机 `~/.muvka`；出站网络默认拒绝，provider 密钥不会写入仓库、日志或客户端响应。
- **三种界面语言**：English、简体中文、日本語，共享同一份术语表。
- **深色 / 浅色主题**，基于统一的设计 token。

## 生产流程

```text
 小说 / 原文
     │
     ▼
 章节 ──► 事件 ──► 故事骨架 ──► 改编策略
                                  │
                                  ▼
                 分集剧本 ◄── 系列规划
                    │
                    ▼
     导演计划 ──► 资产（角色、场景、道具、变体）
                    │
                    ▼
            分镜 ──► 视频轨 ──► 音频 ──► 交付 / 导出
```

每个方框都是结构化的项目状态，而不是聊天记录。

## 快速开始

**环境要求**：Node.js ≥ 22.12，pnpm 10.34.5（以 [`package.json`](package.json) 的 `engines` / `packageManager` 为准）。
Windows 是主要开发平台；macOS 通过启动器（`muvka.command`）支持，其他平台未验证。

```bash
git clone https://github.com/MarkSight/Muvka.git
cd Muvka
corepack prepare pnpm@10.34.5 --activate   # 显式、一次性下载包管理器
node scripts/muvka.mjs install             # 按锁文件安装并准备原生模块
node scripts/muvka.mjs start-web           # 访问 http://127.0.0.1:4520
```

开发热更新：

```bash
pnpm --filter @muvka/web dev
```

桌面窗口（固定版 Electron）：`node scripts/muvka.mjs start-desktop`；自包含的 Windows 目录：`pnpm package:portable`。
全部启动器命令见 [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md)。

### 连接你的模型

在应用内打开 **设置 → 模型连接**，添加连接（例如 OpenAI 兼容的 Base URL 与 API Key，或 ComfyUI 服务器地址），运行连接测试，
再为文本、图像、视频、语音分别选择模型。密钥保存在数据目录下的密钥文件中。

### 配置

如需修改默认值，参考 [`.env.example`](.env.example)。常用变量：

| 变量 | 默认值 | 作用 |
| --- | --- | --- |
| `MUVKA_DATA_DIR` | `~/.muvka` | 项目、媒体与 SQLite 数据库所在目录 |
| `MUVKA_HOST` | `127.0.0.1` | 监听地址；除非自行加访问控制，请保持本机回环 |
| `MUVKA_PORT` | `4520` | Web 应用端口 |
| `MUVKA_ALLOWED_HOSTS` | – | 额外允许的主机名（仅开发调试） |
| `MUVKA_TRUST_PROXY` | – | 在反向代理后信任 `X-Forwarded-*` |

## 仓库结构

```text
apps/
  web/            Next.js 应用：工作区界面、API 路由、运行时宿主、国际化
packages/
  shared/         跨模块 Zod 领域 schema 与类型
  db/             Drizzle ORM + better-sqlite3、迁移、项目隔离
  agent/          缓存优先的智能体运行时与工作流路由
  skills/         文件型创作技能、导演风格、类型策略
  providers/      文本 / 图像 / 视频 / 语音 provider 适配与能力档案
  tasks/          统一异步任务中心：调度、取消、重试、恢复
scripts/          启动器、打包与仓库策略工具
docs/             架构、工程规则、产品规则与设计记录
```

设计见 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)，代码导览见 [docs/dev-rules/repo-map.md](docs/dev-rules/repo-map.md)。

## 多语言

界面提供英文（默认）、简体中文与日文。产品术语由共享术语表（`apps/web/src/lib/i18n/glossary.json`）统一管理，欢迎改进翻译。

## 文档

- [架构](docs/ARCHITECTURE.md)
- [开发与发布流程](docs/DEVELOPMENT.md)
- [项目系统说明](docs/PROJECT_SYSTEM.md)
- [贡献指南](CONTRIBUTING.md) · [治理与协作规则](GOVERNANCE.md) · [安全策略](SECURITY.md) · [行为准则](CODE_OF_CONDUCT.md)

## 项目状态

Muvka 正在积极开发中，当前聚焦本地生产流程：故事改编、资产连贯、分镜规划、任务编排与安装包。
版本之间可能有不兼容变化，详见 [更新日志](CHANGELOG.md)。

## 许可证

Muvka 是**源码公开**软件（不是 OSI 认可的开源软件），采用 [Muvka 源码公开许可证](LICENSE)：
[PolyForm Small Business License 1.0.0](https://polyformproject.org/licenses/small-business/1.0.0) 加一组补充条款。

- **免费**：个人、学生、教育者、非营利组织，以及不超过 8 人且年收入不超过 10 万美元的公司或工作室。
- **评估试用**：任何组织可连续评估 30 天。
- **需要商业授权**：更大规模的工作室与公司。
- **产出归你**：你用 Muvka 创作的剧本、分镜、图像和视频归你所有。

详情见 [通俗版 FAQ](LICENSING.md)。第三方组件保留各自许可证（[NOTICE](NOTICE)）。"Muvka"与"幕咔"为项目所有者的标识（[TRADEMARKS.md](TRADEMARKS.md)）。
贡献须同意 [CLA](CLA.md)。
