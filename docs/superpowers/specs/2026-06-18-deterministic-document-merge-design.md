# 确定性文档合并设计

## 目标

多端并行提交经常同时修改当天的 changelog，以及同一个架构或设计章节。提交命令必须在
不调用语言模型的情况下合并这些文档变更，并且不能因为文档冲突而中断并要求用户恢复。

本功能只负责以下路径：

- `CHANGELOG.md`
- `docs/**/*.md`

源代码、配置、生成产物以及上述范围以外的 Markdown 均不由文档合并器处理。非文档冲突
继续遵守现有版本控制冲突边界；文档合并器不得猜测源代码行为，也不得隐藏代码冲突。

## 成功标准

对于范围内的任意三方输入，合并器都必须生成确定性的 Markdown，并且不得丢弃任一方的
唯一变更。只包含范围内文档冲突的提交，必须无需用户介入即可完成变基、验证、创建评审和
合并。同一份基线、main 侧输入和提交侧输入，在所有受支持操作系统上必须生成逐字节一致的
结果。

输出必须满足：

- 不包含冲突标记；
- 保持结构有效的 Markdown；
- 包含双方所有唯一的新增或修改内容；
- 只在三方删除规则允许时移除内容；
- 不产生重复的 changelog 条目、标题、列表项、段落、表格行或相同代码块；
- 按仓库规范统一换行符。

## 总体架构

实现由三个职责明确的单元组成。

### 文档合并引擎

`scripts/document-merge.mjs` 提供纯三方合并接口。输入包括基线文本、main 侧文本、提交侧
文本和仓库相对路径。引擎将每份输入解析为无损 Markdown 块树，应用与路径对应的策略，
渲染合并树，并在返回结果前完成校验。

解析器识别 YAML frontmatter、ATX 和 Setext 标题、段落、带续行的有序和无序列表、引用、
围栏和缩进代码块、表格、分隔线以及原始 HTML 块。无法识别的内容按不透明块完整保留。
Markdown 语法本身允许不透明内容，因此任何输入都存在兜底表示，解析失败不能使合并失效。

### 底层合并驱动

`scripts/document-merge-driver.mjs` 是版本控制合并过程调用的命令行适配器。它读取三个临时
输入，调用纯合并引擎，将结果写入指定输出文件，并对所有可读取的范围内输入成功退出。

`.gitattributes` 只为 `CHANGELOG.md` 和 `docs/**/*.md` 指定该驱动。提交命令直接向变基
进程传入驱动配置，不依赖机器本地配置，从而保证 Windows 和 macOS 启动入口行为一致。

### 变基自动恢复循环

底层内容驱动不会收到所有结构性冲突，例如部分删除/修改和重命名冲突。因此，
`scripts/markartland.mjs` 需要用自动恢复循环封装变基过程。变基暂停后，循环立即枚举所有
未解决路径，从索引阶段和重命名元数据中重建范围内文档，然后以非交互方式继续变基。

循环持续运行，直到变基完成或仍存在范围外冲突。只包含文档冲突时，不得向用户暴露任何
恢复步骤。代码和文档同时冲突时，所有文档必须先自动解决，最终只保留代码冲突状态。

## 通用三方规则

每个节点都相对于其基线节点进行判断：

1. 双方均未修改时，保留基线节点。
2. 只有一方修改时，保留修改侧节点。
3. 双方作出相同修改时，只保留一份。
4. 一方删除、另一方未修改时，执行删除。
5. 一方删除、另一方修改时，保留修改后的内容。
6. 双方均删除时，执行删除。
7. 双方作出不同修改时，进入该节点的下一层结构继续递归合并。
8. 不存在更细结构时，按 main 侧、提交侧的固定顺序保留两个不同值。

节点匹配依据包括父标题路径、块类型、规范化稳定文本和相对于基线的位置。规范化只用于
判断身份；渲染时保留被选中来源的原始文本，仅统一仓库换行符并清理冗余空行。

双方在同一锚点新增内容时，固定按 main 侧新增、提交侧新增排序。规范化后相同的新增内容
只保留一份。排序只取决于合并角色，不依赖时间戳、主机名、临时路径或系统区域设置。

## 各类 Markdown 块规则

### 标题与章节

章节通过同一父路径下规范化后的标题文本匹配。共有标题只渲染一次，其子块递归合并。
同一锚点的新标题按通用固定顺序排列。如果双方以不同名称重命名同一个基线标题，main 侧
标题作为规范标题，提交侧标题以该章节首行的粗体别名保留，双方章节正文全部合并到规范
标题下。

### 段落与引用

发生修改的段落先按行合并，再按句子合并。互不重叠的修改在原位置组合。对同一句子的不同
替换全部保留，并按固定角色顺序排列。相同句子只出现一次。引用块对其引用内容应用相同
规则。

### 列表

一个列表项包含它的续行和嵌套列表。列表项通过基线身份或规范化后的首句匹配。双方独立
新增的列表项形成有序并集。同一列表项的并发修改递归合并其段落与嵌套列表。有序列表在
合并后连续重新编号；无序列表优先保留基线标记符号。

### 表格

列通过规范化表头匹配，行通过规范化后的第一列匹配。列和行都形成有序并集。同一单元格的
并发修改应用通用标量规则；不同标量按 main 侧、提交侧顺序使用 `<br>` 合并到一个单元格。
由此既不丢失任一值，也能保持矩形表格结构。

### 围栏与缩进代码块

代码块通过围栏信息字符串和相对于基线的位置匹配。相同代码块只保留一份。双方不同版本
按固定角色顺序保留为两个完整代码块。渲染器在必要时增加围栏长度，防止代码块内部的围栏
文本提前终止代码块。

### Frontmatter

Frontmatter 的键形成有序并集。映射和序列值递归合并。同一键的不同标量替换转换为固定
角色顺序的流式序列。删除/修改冲突保留修改值。重复标量只保留一份。

Frontmatter keys form an ordered union. Mapping and sequence values merge recursively. Distinct
scalar replacements become a flow sequence in stable role order. A delete/modify conflict retains
the modified value. Duplicate scalar values collapse.

### 原始块与不透明块

内容相同时只保留一份，否则按固定角色顺序完整保留两个块。这是覆盖解析器未知语法的最终
兜底规则，确保任意输入都能生成结果。

## Changelog 专用策略

`CHANGELOG.md` 在通用引擎之上增加以下结构约束：

- 二级标题标识发布或日期章节；
- 每个顶层 bullet 及其所有续行构成一条完整 changelog 条目；
- 既有章节保持原顺序，双方独立新增章节按通用锚点规则合并；
- 条目通过规范化后的完整文本或其基线身份匹配；
- 双方独立新增的条目形成有序并集；
- 同一既有条目的并发修改使用段落和嵌套列表规则；
- 即使换行或 bullet 标记不同，内容相同的条目也必须去重。

合并器不判断条目重要性，不改写措辞，也不按字母排序。它保留 main 侧顺序，然后将提交侧
唯一条目插入对应的基线锚点。

## 文件级结构冲突

自动恢复循环应用以下路径规则：

- 同路径新增/新增：使用空基线合并两份文件；
- 删除/修改：保留修改后的文件；
- 删除/删除：删除文件；
- 重命名/修改：在重命名后的路径写入合并内容；
- 双方重命名到同一路径：在目标路径正常合并；
- 双方将同一文件重命名到不同路径：main 侧路径作为规范路径，全部内容合并到该路径；提交侧
  路径生成一个指向规范相对路径的简短 Markdown 别名，避免任一预期路径无声消失；
- 重命名/新增目标冲突：目标路径保留重命名后的合并文档；独立新增文档移动到确定性的同级
  文件名，在原文件名的 `.md` 前添加 `-submitted`。

如果确定性的同级文件名已存在，则从 `-submitted-2` 开始按数字递增查找。以上规则只依赖
路径，不进行语义猜测。

## 校验与失败行为

接受输出前，引擎重新解析自己的渲染结果，并检查：

- 不存在以 `<<<<<<<`、`=======` 或 `>>>>>>>` 开头的冲突标记行；
- 围栏与 frontmatter 分隔符成对闭合；
- 表格保持矩形；
- 标题深度可表示；
- 对解析结果再次渲染时，输出必须逐字节一致；
- 要求唯一的节点身份不存在重复。

内部解析器不变量失败时，引擎将受影响区域切换为不透明块兜底并重新校验。输入读取失败或
结果写入失败属于真实进程故障，因为缺少输入字节时无法恢复内容；它们是运行环境错误，
不是合并决策失败。

提交命令只输出自动合并的文档路径摘要，不在工作区写入临时报告。变基本身的元数据已经
提供回退和恢复历史。

## 测试策略

`scripts/document-merge.test.mjs` 的单元测试覆盖每条通用规则和每种 Markdown 块，包括重复
执行以及角色顺序确定性。Changelog 测试数据覆盖同日期新增、换行差异、重复新增、同条目
并发修改和新建日期章节。

集成测试在临时仓库中执行真实变基，并通过提交变基封装器触发合并。覆盖内容/内容、
新增/新增、删除/修改、重命名/修改、重命名/重命名、多提交连续冲突、纯文档冲突自动完成，
以及代码与文档混合冲突。混合冲突测试必须证明所有文档均已解决，而代码路径仍保持未解决。

现有启动入口契约测试继续验证 Windows 和 macOS 的单击入口使用同一个共享命令实现。成功
变基后，仓库仍执行 typecheck、test 和 build 验证。

## 文档同步范围

`docs/DEVELOPMENT.md` 记录自动文档冲突策略，并且只为范围外代码冲突保留人工说明。
`docs/ARCHITECTURE.md` 记录文档合并边界、确定性排序和自动恢复循环。`CHANGELOG.md` 记录
该工作流变更的原因、范围和不依赖语言模型的设计理念。

# Deterministic Document Merge Design

## Purpose

Concurrent submissions frequently update the current changelog date and the same architecture or
design section. The submission command must merge those document changes without language-model
assistance and without stopping for document conflict recovery.

This feature owns exactly these paths:

- `CHANGELOG.md`
- `docs/**/*.md`

Source code, configuration, generated artifacts, and Markdown outside those paths are not handled
by the document merger. A non-document conflict retains the existing version-control conflict
boundary; the document merger must neither guess at source behavior nor hide that conflict.

## Success criteria

For every three-way input in scope, the merger produces deterministic Markdown and never discards
a unique change from either side. A submission containing only in-scope document conflicts proceeds
through rebase, validation, review creation, and merge without user intervention. The same base,
main-side input, and submitted-side input always produce byte-identical output on every supported
operating system.

The output must:

- contain no conflict markers;
- remain structurally valid Markdown;
- contain every unique addition or modification from both sides;
- remove content only when the three-way deletion rules permit it;
- avoid duplicate changelog entries, headings, list items, paragraphs, table rows, and identical
  fenced blocks;
- preserve line endings according to repository policy.

## Architecture

The implementation has three focused units.

### Document merge engine

`scripts/document-merge.mjs` exposes a pure three-way merge API. It receives base, main-side, and
submitted-side text plus the repository-relative path. It parses each input into a lossless
Markdown block tree, applies the path-specific policy, renders the merged tree, and verifies the
result before returning it.

The parser recognizes YAML frontmatter, ATX and setext headings, paragraphs, ordered and unordered
lists with continuation lines, block quotes, fenced and indented code, tables, thematic breaks,
and raw HTML blocks. Unrecognized content is retained as an opaque block. Markdown is permissive,
so every input has an opaque fallback and parsing cannot make the merge unavailable.

### Low-level merge driver

`scripts/document-merge-driver.mjs` is the command-line adapter used by the version-control merge
machinery. It reads the three temporary inputs, invokes the pure engine, writes the result to the
requested output file, and exits successfully for every readable in-scope input.

`.gitattributes` assigns this driver only to `CHANGELOG.md` and `docs/**/*.md`. The submission
command supplies the driver configuration directly to the rebase process, avoiding machine-local
setup and ensuring identical behavior from the Windows and macOS launchers.

### Rebase recovery loop

Content drivers do not receive every structural conflict, including some delete/modify and rename
cases. `scripts/markartland.mjs` therefore wraps rebase in an automatic recovery loop. If rebase
pauses, the loop enumerates unresolved paths and immediately resolves every in-scope document from
its index stages and rename metadata. It then resumes rebase non-interactively.

The loop continues until rebase completes or an out-of-scope conflict remains. Document-only
conflicts are never exposed as a user recovery step. When source and document conflicts occur
together, all documents are resolved first and only the source conflict remains visible.

## Common three-way rules

Every node is evaluated against its base counterpart.

1. If both sides are unchanged, retain the base node.
2. If only one side changed, retain that side.
3. If both sides made the same change, retain one copy.
4. If one side deleted an unchanged node, delete it.
5. If one side deleted a node that the other side modified, retain the modification.
6. If both sides deleted a node, delete it.
7. If both sides changed a node differently, recursively merge at the node's next structural level.
8. If no finer structure exists, retain both distinct values in main-side then submitted-side order.

Node matching uses the parent heading path, block type, normalized stable text, and base-relative
position. Normalization affects identity only; rendering preserves the selected source text except
for repository line endings and redundant blank lines.

Insertions at the same anchor use a stable order: main-side insertions first, submitted-side
insertions second. Identical normalized insertions collapse to one. This ordering is based on merge
roles rather than timestamps, host names, temporary paths, or locale.

## Block-specific rules

### Headings and sections

Sections match by normalized heading text under the same parent path. A shared heading renders once
and its child blocks merge recursively. New headings at the same anchor follow the common stable
ordering. If both sides rename the same base heading differently, the main-side heading is the
canonical heading and the submitted-side title is retained as the first bold alias line beneath it;
all section bodies are merged under that canonical section.

### Paragraphs and block quotes

Changed paragraphs merge first by line and then by sentence. Non-overlapping edits are combined in
place. Distinct replacements of the same sentence are both retained, in stable role order. An
identical sentence appears once. Block quotes apply the same rules to their quoted content.

### Lists

A list item includes its continuation lines and nested list. Items match through their base identity
or normalized leading sentence. Independently added items form an ordered union. Concurrent edits
to one item recursively merge its paragraph and nested-list content. Numbered lists are renumbered
sequentially after merging; unordered lists retain the base marker when available.

### Tables

Columns match by normalized header and rows match by the normalized first cell. Columns and rows
form ordered unions. Concurrent cell changes apply the common scalar rule; distinct scalar values
are joined inside one cell with `<br>` in main-side then submitted-side order. This preserves a
valid rectangular table without dropping either value.

### Fenced and indented code

Code blocks match by fence info string and base-relative position. Identical blocks collapse.
Different concurrent versions are retained as two complete blocks in stable role order. The
renderer expands the fence length when necessary so embedded fence text cannot terminate a block.

### Raw and opaque blocks

Identical values collapse. Otherwise both complete blocks are retained in stable role order. This
is the total fallback that guarantees a result for syntax the structural parser does not recognize.

## Changelog policy

`CHANGELOG.md` uses the common engine with an additional schema:

- level-two headings identify release/date sections;
- each top-level bullet and all continuation lines form one changelog entry;
- sections retain their existing order, with independently added sections merged by the common
  anchor rule;
- entries match by normalized complete text or their base identity;
- independently added entries form an ordered union;
- concurrent edits to an existing entry use paragraph and nested-list rules;
- duplicate entries collapse even if wrapping or bullet markers differ.

The merger does not infer importance, rewrite prose, or sort entries alphabetically. It preserves
main-side order, then inserts unique submitted-side entries at their corresponding base anchor.

## File-level structural conflicts

The recovery loop applies these path rules:

- add/add at the same path: merge an empty base with both files;
- delete/modify: retain the modified file;
- delete/delete: remove the file;
- rename/modify: write merged content at the renamed path;
- rename/rename to the same path: merge normally at that path;
- rename/rename to different paths: use the main-side path as canonical, merge all content there,
  and create the submitted-side path as a short Markdown alias linking to the canonical relative
  path so neither intended location silently disappears;
- rename/add collision: retain the renamed merged document at the target and move the independently
  added document to a deterministic sibling name formed from its original basename plus
  `-submitted` before `.md`.

If a deterministic sibling name already exists, numeric suffixes beginning at `-submitted-2` are
tested in ascending order. These rules are path-based and require no semantic guessing.

## Validation and failure behavior

Before accepting output, the engine reparses its own rendering and checks:

- no `<<<<<<<`, `=======`, or `>>>>>>>` conflict-marker line exists;
- fences and frontmatter delimiters are balanced;
- tables are rectangular;
- heading depth is representable;
- rendering the parsed result a second time is byte-identical;
- no duplicate node identity remains where the policy requires uniqueness.

If an internal parser invariant fails, the engine switches to the opaque-block fallback for the
affected region and validates again. Read or write failures remain real process failures because no
content can be recovered without the input bytes. They are operational errors, not merge decisions.

The submission command reports a concise list of automatically merged document paths. It does not
write temporary reports into the working tree. Rebase metadata already supplies rollback and
recovery history.

## Testing strategy

Unit tests in `scripts/document-merge.test.mjs` cover every common rule and each Markdown block
type, including repeated runs and role-order determinism. Changelog fixtures cover same-date
insertions, wrapping differences, duplicate additions, concurrent entry edits, and date-section
creation.

Integration tests create temporary repositories and execute real rebases through the submission
rebase wrapper. They cover content/content, add/add, delete/modify, rename/modify,
rename/rename, multiple conflicting commits, document-only completion, and mixed source/document
conflicts. The mixed case must prove that all documents are resolved while the source path remains
unresolved.

The existing launcher contract test verifies that both one-click launchers continue to use the same
shared command implementation. Repository validation remains typecheck, test, and build after a
successful rebase.

## Documentation impact

`docs/DEVELOPMENT.md` will describe the automatic document-conflict policy and retain manual
instructions only for out-of-scope source conflicts. `docs/ARCHITECTURE.md` will record the
document merge boundary, deterministic ordering, and recovery loop. `CHANGELOG.md` will record the
reason, scope, and no-language-model design of the workflow change.
