# 贡献指南

开发规则正本在 [AGENTS.md](AGENTS.md) 与 `docs/dev-rules/`、`docs/product-rules/`、`docs/design-rules/`；本文只给出最短上手路径。

## 开发环境要求

- Node.js 与 pnpm 版本以根 `package.json` 的 `engines` 与 `packageManager` 为准（当前 Node >= 22.12.0、pnpm 10.34.5）。
- 详细安装、离线依赖准备、固定版 Electron 与便携包见 [docs/dev-rules/environment-setup.md](docs/dev-rules/environment-setup.md)。

## 快速开始

```bash
git clone https://github.com/MarkSight/MarkArtLand.git
cd MarkArtLand
corepack prepare pnpm@10.34.5 --activate   # 显式准备包管理器，启动器禁止 Corepack 隐式联网
node scripts/markartland.mjs install        # 按锁文件准备缓存、离线安装与构建
pnpm --filter @markartland/web dev          # http://127.0.0.1:4520
```

## 项目结构

见 [docs/dev-rules/repo-map.md](docs/dev-rules/repo-map.md)。

## 分支与提交

- `main` 是唯一真相；所有改动在 `work/*` 分支上开发，经 PR squash 合并。
- 提交一律用启动器：`node scripts/markartland.mjs submit-merge`（或一键菜单「提交当前工作到 main」），它负责 rebase、`pnpm validate`、PR 与合并。
- 本仓不运行 CI，commit 与 PR 标题带 `[skip ci]`；合入前唯一门禁是本机 `pnpm validate`。
- 流程细节见 [docs/dev-rules/development-workflow.md](docs/dev-rules/development-workflow.md) 与 [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md)。
