# 开发环境与依赖准备

> **状态**：权威开发规则（authoritative）
> **读取时机**：首次克隆、修复依赖、安装命令失败、准备桌面壳或便携包、切换 Node / pnpm 版本时

## 环境要求

- Node.js 与 pnpm 版本以根 `package.json` 的 `engines`（Node >= 22.12.0）和 `packageManager`（pnpm 10.34.5）为准；文档里出现的版本号与之冲突时以 `package.json` 为准并修正文档。
- Git；`gh` CLI（`submit-merge` 开 PR 与合并需要）。
- 系统 `ffmpeg` / `ffprobe`（视频合成、抽帧与交付探测；缺失时 `ffmpeg.ts` 抛 `FfmpegNotFoundError`，不自动安装）。
- Python 3 + `pip install fonttools brotli`：只在改字体（`scripts/fonts/manifest.json`、字符集）并重跑 `pnpm fonts:build` 时需要，日常开发、测试与 `pnpm validate` 不依赖。

## 安装

```bash
corepack prepare pnpm@10.34.5 --activate   # 一次性显式准备；启动器禁止 Corepack 隐式联网
node scripts/markartland.mjs install        # 等价于一键菜单 1「安装或修复依赖」
```

- `install` 先按锁文件在隔离目录准备 pnpm 缓存，再执行冻结、离线、跳过生命周期脚本的安装；每个源最多 120 秒，可 Ctrl+C；**不会**通过删除依赖或 force 重装来恢复。失败只报错，由用户决定下一步。
- 已有可用的 SQLite 原生模块不重复下载；同一次安装会准备固定版 Electron 运行时（见 [launcher-and-desktop-shell.md](launcher-and-desktop-shell.md)）。
- 菜单 2 / 3 与 `pull-main` 不安装依赖；拉取后锁文件变化时显式再跑一次菜单 1。
- `postinstall` 只注册文档三方合并驱动（`git config merge.markartland-document.driver`），不下载任何二进制。

## 日常命令

```bash
pnpm --filter @markartland/web dev        # 仅 Web，http://127.0.0.1:4520
pnpm dev                                  # turbo run dev（全部包）
node scripts/markartland.mjs start-desktop # 生产服务 + 固定版 Electron 窗口
pnpm --filter @markartland/db generate    # packages/db schema 变更后
pnpm --filter @markartland/shared build   # 改了 shared 子路径模块后
pnpm lint / pnpm lint:fix                 # biome check .
pnpm typecheck                            # turbo run typecheck
pnpm test                                 # 根级政策测试 + 各包 vitest
pnpm validate                             # 行尾规范化 → lint → typecheck → test → build（合入前唯一门禁）
pnpm package:portable                     # Windows x64 绿色试用包
pnpm fonts:build                          # 按 scripts/fonts/manifest.json 重建 public/fonts（需 Python 3 + fonttools，不属于 validate）
```

- 数据默认在 `~/.markartland`，用 `MARKARTLAND_DATA_DIR` 覆盖；Data Root 唯一 owner 是 `packages/db/src/dataRoot.ts`，测试与脚本不得自己拼默认路径。
- 本地开发与测试用独立 Data Root（`MARKARTLAND_DATA_DIR=<临时目录>`），不要让测试碰开发机上的正式库与密钥文件。

## 已知陷阱（[HARD] 或已被真实事故证明）

- **子路径导入看不到新模块**：`apps/web/tsconfig.json` 把裸 `@markartland/*` 映射到各包 `src/`，但子路径导入（`@markartland/shared/projectOptions`）经包 `exports` 解析到 `dist/`。新增或修改共享子路径模块后必须 `pnpm --filter @markartland/shared build`，否则 web 的 typecheck / 测试看不到它。
- **better-sqlite3 原生绑定**：DB 测试需要它；跳过生命周期脚本安装的全新克隆会报 `Could not locate the bindings file`，用 `node scripts/markartland.mjs install` 准备，不手动 `npm rebuild`。
- **turbo 缓存假绿**：行为类改动收尾用 `TURBO_FORCE=true pnpm validate`；`.next` 产物陈旧会让 provider / route 改动不可见（`scripts/next-build.mjs` 按 clean HEAD 判断复用，脏工作区会重建）。
- **UTF-8 无 BOM**：Windows PowerShell 的 `Set-Content` / `Out-File` 默认编码曾把 CJK 写成乱码。写文本文件用编辑器工具或 `-Encoding utf8NoBOM` 等价写法，提交前检查 diff 没有乱码。
- **行尾**：跟踪文本一律 LF，`.cmd/.bat/.ps1` 为 CRLF（`.gitattributes` + `repository-policy` 测试强制）；编辑器引入混合行尾时跑 `pnpm normalize-line-endings`，不加每机器例外。
- **MarkGate 脚本在 Windows**：安装目录下的 `.sh` 可能是 CRLF，Git Bash 可直接运行；需要 WSL 时先复制到隔离临时目录并规范为 LF，不修改已安装技能副本。
- **`.worktrees/` 与 `.claude/worktrees/`**：被根级 lint / format 扫描排除；每个 worktree 从自己的根验证；用完即删（见 [development-workflow.md](development-workflow.md)）。

## 不变量

- 固定版 Electron 44.4.3 只允许首次准备，禁止升级、重装与自动下载；版本唯一来源是 `scripts/electron-runtime.mjs` 的 `ELECTRON_VERSION`，`runtime-dependency-policy.test.mjs` 锁定 `package.json` / `pnpm-lock.yaml` 同版本。
- 凭证不入仓：provider 密钥、会话密钥、审批签名密钥都只在 Data Root 下（`secrets.ts`、`approvalHost.ts`），测试只用明显无效的假值。
- 不新增全局安装步骤：所有工具通过 `pnpm` 与仓库脚本提供，不要求贡献者改系统 PATH（ffmpeg 除外，已在上文声明）。
