# Windows 安装包打包方案 (工作区中文版)

将基于 Electron 的桌面应用 MarkArtLand 打包为完整的 Windows 安装包 (.exe)。为了保证打包后的应用能成功启动本地的 Next.js 服务，我们需要把 Web 应用（`apps/web`）及其所有工作区依赖和外部依赖正确打包到 Electron 安装包的 `process.resourcesPath/web` 目录下。

## 用户审核项

> [!NOTE]
> 打包脚本会自动执行 `pnpm deploy` 来为 `@markartland/web` 生成轻量级的生产环境部署包，然后将其打包到安装包的 resources 目录下。这有助于最小化最终安装包的体积。

## 拟议变更

---

### [组件：桌面应用配置]

修改 `electron-builder` 配置，使其将我们部署准备好的 `web` 目录拷贝到安装包的 resources 路径下。

#### [修改] [package.json](file:///c:/File/MarkArtLand/apps/desktop/package.json)
- 在 `"build"` 字段中添加 `"extraResources"` 配置，指向 `"./web"` 目录（将其拷贝至安装包内的 `web` 目录）。

---

### [组件：打包脚本]

修改打包脚本，在调用 `electron-builder` 之前自动生成 Next.js Web 应用的生产环境部署目录，并拷贝编译后的文件。

#### [修改] [markartland.mjs](file:///c:/File/MarkArtLand/scripts/markartland.mjs)
- 实现 `prepareWebPackage()` 方法：清理 `apps/desktop/web`，执行 `pnpm deploy`，以及使用 `cpSync` 手动拷贝 `.next`、`public` 和各个依赖包的 `dist` 目录。
- 在 `packageInstaller()` 方法中，调用 `electron-builder` 之前先调用 `prepareWebPackage()`。

---

### [组件：Git 配置]

#### [修改] [.gitignore](file:///c:/File/MarkArtLand/.gitignore)
- 将 `apps/desktop/web/` 临时部署目录加入忽略列表，避免提交垃圾文件。

## 验证计划

### 手动验证
1. 执行 `node scripts/markartland.mjs package` 命令进行编译、验证、部署和打包。
2. 确认 `apps/desktop/release/` 下生成了 `MarkArtLand Setup *.exe` 安装包。
3. 检查未打包的输出目录 `apps/desktop/release/win-unpacked`，确认其 `resources/web` 结构是否完整。
