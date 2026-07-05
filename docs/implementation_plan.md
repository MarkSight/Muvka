# Windows 安装包打包方案

本文件保留为工作区入口说明；当前生效设计见：

- `docs/designs/2026-06-23-windows-installer-runtime-boundary-design.md`

核心边界：

- Web 资源必须来自 Next standalone 输出，不允许把 `apps/web/src`、测试、`.turbo`、`.next/cache` 或 pnpm store 打进安装包。
- Windows 安装器必须允许选择安装目录和取消退出，卸载不得删除用户数据目录。
- 安装版继续使用默认 `~/.markartland` 或用户显式设置的 `MARKARTLAND_DATA_DIR`，不得把数据目录改到安装目录。
- 一键安装入口必须按镜像源顺序尝试依赖与 Electron 组件下载。
