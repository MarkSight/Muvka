# 确定性文档合并实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 让 `submit-merge` 对 `CHANGELOG.md` 与 `docs/**/*.md` 的所有内容和文件级冲突执行确定性三方合并，纯文档冲突不再中断提交流程。

**Architecture:** 新增一个纯 Markdown 三方合并引擎和一个底层驱动适配器，并由 `markartland.mjs` 在变基失败时执行文件级自动恢复循环。内容冲突优先由合并驱动直接解决，删除和重命名等结构冲突由恢复循环读取索引三阶段后解决；代码冲突保持现有边界。

**Tech Stack:** Node.js 20 ESM、`node:test`、版本控制三方索引、现有 pnpm/turbo 验证链。

---

## 文件职责

- 新建 `scripts/document-merge.mjs`：路径范围判断、Markdown 块解析、三方节点匹配、专用 changelog 合并、渲染与验证。
- 新建 `scripts/document-merge-driver.mjs`：读取 `%O/%A/%B/%P` 参数并把合并结果写回 `%A`。
- 新建 `scripts/document-merge.test.mjs`：合并引擎和命令行驱动单元测试。
- 新建 `scripts/document-rebase.test.mjs`：临时仓库中的真实变基集成测试。
- 修改 `scripts/markartland.mjs`：向变基注入驱动配置、自动解决结构性文档冲突并继续变基。
- 修改 `.gitattributes`：只把 `CHANGELOG.md` 与 `docs/**/*.md` 绑定到文档驱动。
- 修改 `scripts/test-one-click-scripts.sh`：检查文档驱动契约仍由共享命令实现。
- 修改 `docs/ARCHITECTURE.md`、`docs/DEVELOPMENT.md`、`CHANGELOG.md`：同步架构边界、使用流程和演进原因。

### 任务 1：建立路径范围和通用三方标量规则

**Files:**
- Create: `scripts/document-merge.mjs`
- Create: `scripts/document-merge.test.mjs`

- [ ] **步骤 1：先写失败测试**

在 `scripts/document-merge.test.mjs` 中直接导入目标 API，并断言路径范围、单侧修改、相同修改、删除/修改和双方不同修改：

```js
import assert from "node:assert/strict";
import test from "node:test";
import { isManagedDocumentPath, mergeDocuments } from "./document-merge.mjs";

test("limits automatic merging to changelog and docs markdown", () => {
  assert.equal(isManagedDocumentPath("CHANGELOG.md"), true);
  assert.equal(isManagedDocumentPath("docs/ARCHITECTURE.md"), true);
  assert.equal(isManagedDocumentPath("docs/specs/a.md"), true);
  assert.equal(isManagedDocumentPath("README.md"), false);
  assert.equal(isManagedDocumentPath("docs/data.json"), false);
});

test("preserves both distinct replacements in stable role order", () => {
  const merged = mergeDocuments({
    path: "docs/design.md",
    base: "# Design\n\nOriginal.\n",
    main: "# Design\n\nMain replacement.\n",
    submitted: "# Design\n\nSubmitted replacement.\n",
  });
  assert.equal(merged, "# Design\n\nMain replacement. Submitted replacement.\n");
});
```

- [ ] **步骤 2：运行测试并确认因模块不存在而失败**

Run: `node --test scripts/document-merge.test.mjs`

Expected: FAIL，错误包含 `ERR_MODULE_NOT_FOUND`。

- [ ] **步骤 3：实现最小范围判断、规范化和三方标量合并**

在 `scripts/document-merge.mjs` 中实现并导出：

```js
export function isManagedDocumentPath(path) {
  const normalized = path.replaceAll("\\", "/");
  return normalized === "CHANGELOG.md" || /^docs\/.+\.md$/i.test(normalized);
}

export function normalizeIdentity(value) {
  return value.replace(/\s+/g, " ").trim().toLocaleLowerCase("en-US");
}

export function mergeScalar(base, main, submitted) {
  if (main === submitted) return main;
  if (main === base) return submitted;
  if (submitted === base) return main;
  if (main == null) return submitted === base ? null : submitted;
  if (submitted == null) return main === base ? null : main;
  return normalizeIdentity(main) === normalizeIdentity(submitted)
    ? main
    : `${main.trim()} ${submitted.trim()}`;
}
```

`mergeDocuments` 先以标题章节和段落为最小结构调用 `mergeScalar`，统一输出 LF 和单个末尾换行。

- [ ] **步骤 4：运行测试并确认通过**

Run: `node --test scripts/document-merge.test.mjs`

Expected: 所有当前测试 PASS。

- [ ] **步骤 5：提交该任务**

```bash
git add scripts/document-merge.mjs scripts/document-merge.test.mjs
git commit -m "feat: add deterministic document merge core"
```

### 任务 2：补齐 Markdown 块树和 Changelog 专用策略

**Files:**
- Modify: `scripts/document-merge.mjs`
- Modify: `scripts/document-merge.test.mjs`

- [ ] **步骤 1：为每类结构写失败测试**

测试必须分别覆盖：同日期 changelog 多行条目并集和去重、同章节并发新增、标题并发重命名、
列表并集、表格单元格并发修改、代码块双版本、frontmatter 标量双版本、原始 HTML 块双版本、
删除/修改保留修改，以及二次合并幂等。代表性断言：

```js
test("merges same-date changelog entries without duplicates", () => {
  const base = "# Changelog\n\n## 2026-06-18\n\n- Existing.\n";
  const main = `${base}- Main change\n  continues here.\n`;
  const submitted = `${base}- Submitted change.\n- Existing.\n`;
  const merged = mergeDocuments({ path: "CHANGELOG.md", base, main, submitted });
  assert.equal(merged.match(/Existing\./g)?.length, 1);
  assert.match(merged, /Main change\n  continues here\.[\s\S]*Submitted change\./);
});

test("merges conflicting table cells inside one rectangular row", () => {
  const base = "# D\n\n| Key | Value |\n| --- | --- |\n| mode | old |\n";
  const main = base.replace("old", "main");
  const submitted = base.replace("old", "submitted");
  const merged = mergeDocuments({ path: "docs/d.md", base, main, submitted });
  assert.match(merged, /\| mode \| main<br>submitted \|/);
});
```

- [ ] **步骤 2：运行测试并确认结构能力缺失**

Run: `node --test scripts/document-merge.test.mjs`

Expected: 新增测试 FAIL，失败内容显示缺少条目去重、表格单元格合并或块级稳定顺序。

- [ ] **步骤 3：实现块解析、递归合并和渲染**

在 `scripts/document-merge.mjs` 中增加以下明确接口：

```js
export function parseDocument(text, path) {}
export function mergeNodeLists(baseNodes, mainNodes, submittedNodes, context) {}
export function mergeChangelog(baseTree, mainTree, submittedTree) {}
export function renderDocument(tree) {}
export function validateMergedDocument(text, path) {}
```

节点统一为 `{ type, identity, raw, children, meta }`。解析按 frontmatter、标题章节、代码块、
表格、列表、引用、HTML、段落的优先级扫描；任何未匹配区域生成 `opaque`。节点列表以基线
位置为锚点：先输出 main 侧唯一插入，再输出 submitted 侧唯一插入；双方对同一基线节点的
修改调用类型专用合并。验证拒绝冲突标记、不闭合围栏、非矩形表格和非幂等渲染；受影响块
改为 `opaque` 后重新渲染。

- [ ] **步骤 4：运行全部文档合并单元测试**

Run: `node --test scripts/document-merge.test.mjs`

Expected: 所有文档结构测试 PASS，输出无警告。

- [ ] **步骤 5：提交该任务**

```bash
git add scripts/document-merge.mjs scripts/document-merge.test.mjs
git commit -m "feat: merge markdown structures deterministically"
```

### 任务 3：接入底层合并驱动

**Files:**
- Create: `scripts/document-merge-driver.mjs`
- Modify: `scripts/document-merge.test.mjs`
- Modify: `.gitattributes`

- [ ] **步骤 1：先写驱动失败测试**

测试在临时目录写入 base、main、submitted 三个文件，通过 `spawnSync(process.execPath, ...)`
执行驱动，断言退出码为零、main 临时文件被覆盖且包含双方唯一内容。另用
`git check-attr merge -- CHANGELOG.md docs/ARCHITECTURE.md README.md` 断言只有两个范围内路径
返回 `markartland-document`。

- [ ] **步骤 2：运行测试并确认驱动不存在**

Run: `node --test scripts/document-merge.test.mjs`

Expected: FAIL，错误包含 `document-merge-driver.mjs` 不存在或属性未配置。

- [ ] **步骤 3：实现驱动并绑定属性**

`scripts/document-merge-driver.mjs` 使用以下参数契约：

```js
const [, , basePath, currentPath, submittedPath, repositoryPath] = process.argv;
```

读取三个文件，调用
`mergeDocuments({ path: repositoryPath, base, main: current, submitted })`，以 UTF-8 写回
`currentPath`。缺少参数、读取失败或范围外路径退出非零；所有可读取范围内输入必须写出结果
并退出零。

在 `.gitattributes` 增加：

```gitattributes
/CHANGELOG.md merge=markartland-document
/docs/**/*.md merge=markartland-document
```

- [ ] **步骤 4：运行驱动测试和属性检查**

Run: `node --test scripts/document-merge.test.mjs`

Expected: 所有测试 PASS。

- [ ] **步骤 5：提交该任务**

```bash
git add .gitattributes scripts/document-merge-driver.mjs scripts/document-merge.test.mjs
git commit -m "feat: register document merge driver"
```

### 任务 4：让变基自动恢复所有范围内结构冲突

**Files:**
- Modify: `scripts/markartland.mjs:445-540`
- Create: `scripts/document-rebase.test.mjs`

- [ ] **步骤 1：写真实临时仓库失败测试**

每个测试创建 bare origin 和两个工作副本，设置本地提交身份，在 main 与工作分支制造冲突，
然后调用导出的 `rebaseOntoOriginMain`。覆盖：内容/内容、新增/新增、删除/修改、重命名/修改、
双方不同重命名、连续两个冲突提交、纯文档自动完成、代码与文档混合冲突。混合冲突断言文档
不再出现在 `git diff --name-only --diff-filter=U`，但代码文件仍在未解决列表。

代表性测试调用：

```js
const result = rebaseOntoOriginMain("work/test", {
  rootDir: worktree,
  runCommand: gitRunner(worktree),
  log: () => {},
});
assert.equal(result.completed, true);
assert.equal(git(worktree, "diff", "--name-only", "--diff-filter=U"), "");
```

- [ ] **步骤 2：运行测试并确认现有变基会停止**

Run: `node --test scripts/document-rebase.test.mjs`

Expected: 文档冲突场景 FAIL，现有实现抛出 `Rebase stopped`。

- [ ] **步骤 3：实现驱动配置和恢复循环**

从 `scripts/markartland.mjs` 导出并实现：

```js
export function documentMergeGitConfig(rootDir) {
  const driver = `"${process.execPath}" "${resolve(rootDir, "scripts/document-merge-driver.mjs")}" %O %A %B %P`;
  return ["-c", "merge.markartland-document.name=MarkArtLand document merge", "-c", `merge.markartland-document.driver=${driver}`];
}

export function rebaseOntoOriginMain(branch, dependencies = {}) {}
```

恢复循环每轮执行：

1. 用同一组 `-c` 配置运行 `rebase origin/main` 或 `rebase --continue`。
2. 非零退出时用 `git diff --name-only --diff-filter=U -z` 读取冲突路径。
3. 对每个范围内路径读取 `:1:`、`:2:`、`:3:` 阶段；缺失阶段表示删除。
4. 依据状态与重命名元数据选择规范路径，调用 `mergeDocuments`，写入或删除结果。
5. 更新索引后再次读取未解决路径。
6. 没有范围外冲突时，如果索引为空则 `rebase --skip`，否则以非交互编辑器执行
   `rebase --continue`，然后进入下一轮。
7. 仍有范围外冲突时，抛出只列出代码路径的现有恢复说明。

每轮必须有进度守卫：`HEAD`、rebase 当前提交和未解决路径集合三者完全不变时立即报运行故障，
防止无限循环。

- [ ] **步骤 4：运行变基集成测试**

Run: `node --test scripts/document-rebase.test.mjs`

Expected: 所有纯文档场景 PASS；混合冲突场景只报告代码冲突。

- [ ] **步骤 5：运行脚本测试全集**

Run: `node --test scripts/*.test.mjs`

Expected: 全部 PASS。

- [ ] **步骤 6：提交该任务**

```bash
git add scripts/markartland.mjs scripts/document-rebase.test.mjs
git commit -m "feat: auto-resolve document conflicts during rebase"
```

### 任务 5：同步入口契约、架构和开发说明

**Files:**
- Modify: `scripts/test-one-click-scripts.sh`
- Modify: `docs/ARCHITECTURE.md`
- Modify: `docs/DEVELOPMENT.md`
- Modify: `CHANGELOG.md`

- [ ] **步骤 1：先扩展入口契约检查**

在 `scripts/test-one-click-scripts.sh` 增加对以下字符串的检查：

```bash
assert_contains "$ROOT_DIR/.gitattributes" "/CHANGELOG.md merge=markartland-document"
assert_contains "$ROOT_DIR/.gitattributes" "/docs/**/*.md merge=markartland-document"
assert_contains "$ROOT_DIR/scripts/markartland.mjs" "documentMergeGitConfig"
```

- [ ] **步骤 2：运行入口契约并确认文档尚未同步**

Run: `bash scripts/test-one-click-scripts.sh`

Expected: 脚本契约 PASS；随后 `rg -n "确定性文档合并|document conflict" docs/ARCHITECTURE.md docs/DEVELOPMENT.md CHANGELOG.md` 无完整架构说明。

- [ ] **步骤 3：更新三份项目文档**

`docs/ARCHITECTURE.md` 增加“确定性文档合并”章节，说明处理范围、三方结构合并、底层驱动、
结构冲突恢复循环和代码冲突边界。`docs/DEVELOPMENT.md` 把现有“任何变基冲突都人工处理”改为
“changelog 与 docs Markdown 自动处理，只有代码冲突需要恢复”。`CHANGELOG.md` 在当天章节新增
一条，记录多端文档冲突的原因、覆盖范围和不依赖语言模型的设计。

- [ ] **步骤 4：运行文档与契约检查**

Run: `bash scripts/test-one-click-scripts.sh`

Expected: PASS。

Run: `git diff --check`

Expected: 无输出，退出码 0。

- [ ] **步骤 5：提交该任务**

```bash
git add scripts/test-one-click-scripts.sh docs/ARCHITECTURE.md docs/DEVELOPMENT.md CHANGELOG.md
git commit -m "docs: document automatic markdown conflict handling"
```

### 任务 6：完成全仓验证和残留扫描

**Files:**
- Verify only; no planned production changes.

- [ ] **步骤 1：运行定向测试**

Run: `node --test scripts/document-merge.test.mjs scripts/document-rebase.test.mjs scripts/markartland.test.mjs`

Expected: 全部 PASS。

- [ ] **步骤 2：运行脚本测试全集**

Run: `node --test scripts/*.test.mjs`

Expected: 全部 PASS。

- [ ] **步骤 3：运行项目最强验证门禁**

Run: `corepack pnpm validate`

Expected: typecheck、test、build 全部退出码 0。

- [ ] **步骤 4：扫描冲突标记、范围泄漏和临时产物**

Run: `rg -n "^(<<<<<<<|=======|>>>>>>>)" CHANGELOG.md docs scripts`

Expected: 无输出。

Run: `git status --short`

Expected: 只包含本实施计划明确修改的文件以及用户原有的 `.superpowers/` 未跟踪目录；不得出现
临时仓库、测试脚本副本或调试日志。
