#!/usr/bin/env node
/**
 * Git 三方合并驱动：`.gitattributes` 把 `CHANGELOG.md` 与 `docs/` 下的 Markdown
 * 绑到 `markartland-document` 合并驱动，两侧都改到同一处时由本脚本写出合并结果。
 *
 * 进程角色：独立 CLI，参数由 Git 传入：`%O` 基线、`%A` 当前（main）侧、`%B` 待提交侧、
 * `%P` 仓库内逻辑路径。调用方是 `package.json` 的 `postinstall`（写入 `merge.*.driver` 配置）
 * 与 `scripts/markartland.mjs` rebase 流程里的 `documentMergeGitConfig()`。
 * 边界：只处理托管路径，其他路径直接抛错、交给 Git 按普通冲突停下。
 * 结果写回 `%A`（Git 指定的结果文件）；前三个参数是临时文件的宿主文件系统路径，第四个是逻辑路径。
 */
import { readFile, writeFile } from "node:fs/promises";

import { isManagedDocumentPath, mergeDocuments } from "./document-merge.mjs";

const [, , basePath, currentPath, submittedPath, repositoryPath] = process.argv;

if (!basePath || !currentPath || !submittedPath || !repositoryPath) {
  throw new Error("Usage: document-merge-driver <base> <current> <submitted> <repository-path>");
}
// 白名单外的路径不做自动合并：抛错让 Git 保留普通冲突标记，由提交者手工处理。
if (!isManagedDocumentPath(repositoryPath)) {
  throw new Error(`Document merge path is out of scope: ${repositoryPath}`);
}

// 路径参数是 Git 给的宿主文件系统临时文件；repositoryPath 是仓库内逻辑路径，只用于白名单与合并策略。
const [base, main, submitted] = await Promise.all([
  readFile(basePath, "utf8"),
  readFile(currentPath, "utf8"),
  readFile(submittedPath, "utf8"),
]);

await writeFile(
  currentPath,
  mergeDocuments({ path: repositoryPath, base, main, submitted }),
  "utf8",
);
