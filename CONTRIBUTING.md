# 贡献指南

## 开发环境要求
- Node.js >= 22.12.0
- pnpm 10.6.2

## 快速开始

```bash
git clone <repo>
cd MarkArtLand
corepack prepare pnpm@10.6.2 --activate # 显式准备包管理器
node scripts/markartland.mjs install   # 按锁文件准备缓存、离线安装与构建
pnpm dev           # 启动开发服务
```

## 项目结构
见 [CLAUDE.md](CLAUDE.md) 的 Monorepo layout 章节。

## 分支策略
- `main` — 稳定发布分支
- `work/*` — 功能开发分支
- 通过 `pnpm validate` 后合并到 main

## 提交流程
```bash
node scripts/markartland.mjs submit-merge
```
此命令自动执行：保护变更 → 更新main → rebase → 验证 → 推送 → PR → squash-merge

## 代码规范
- TypeScript strict 模式
- Biome 格式化 + lint (`pnpm lint:fix` 自动修复)
- 所有文件行尾 LF（.cmd 文件使用 CRLF）
- 命名导出优先

## 测试
```bash
pnpm test          # 运行所有测试
pnpm typecheck     # 类型检查
```

## 设计文档
新功能需先在 `docs/designs/` 创建设计文档，超过200行代码的变更应有对应的 fixlog 和测试。
