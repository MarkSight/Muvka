/**
 * 托管文档合并引擎（`scripts/document-merge.mjs`）与 git 合并驱动的回归守卫。
 *
 * 为什么不用源码文本断言：合并由 git 在提交流程里调用（`.gitattributes` 的
 * `merge=markartland-document` driver），只有真跑函数与真调 `git check-attr` 才能证明
 * 驱动仍被绑定在托管路径上——绑定断了合并根本不会被触发，源码断言看不出来。
 * 守护的契约：只接管 `CHANGELOG.md` 与 `docs` 下的 markdown（嵌套目录也算）；合并结果稳定、
 * 幂等、无冲突标记；driver 按 git 的 `%A` 语义就地覆写当前侧。
 * 来源：docs/designs/2026-06-18-deterministic-document-merge.md。
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  isManagedDocumentPath,
  mergeDocuments,
  validateMergedDocument,
} from "./document-merge.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

test("limits automatic merging to changelog and docs markdown", () => {
  assert.equal(isManagedDocumentPath("CHANGELOG.md"), true);
  assert.equal(isManagedDocumentPath("docs/ARCHITECTURE.md"), true);
  assert.equal(isManagedDocumentPath("docs/specs/a.md"), true);
  assert.equal(isManagedDocumentPath("README.md"), false);
  assert.equal(isManagedDocumentPath("docs/data.json"), false);
  // 路径注入负例：`..` 越界、分号与 ASCII 引号都不许通过（这些值会进 shell 与 git 参数）。
  assert.equal(isManagedDocumentPath("docs/../outside.md"), false);
  assert.equal(isManagedDocumentPath("docs/a;echo injected;.md"), false);
  assert.equal(isManagedDocumentPath('docs/a"b.md'), false);
});

test("preserves both distinct paragraph replacements in stable role order", () => {
  const merged = mergeDocuments({
    path: "docs/design.md",
    base: "# Design\n\nOriginal.\n",
    main: "# Design\n\nMain replacement.\n",
    submitted: "# Design\n\nSubmitted replacement.\n",
  });
  assert.equal(merged, "# Design\n\nMain replacement. Submitted replacement.\n");
});

test("merges same-date changelog entries without duplicates", () => {
  const base = "# Changelog\n\n## 2026-06-18\n\n- Existing.\n";
  const main = `${base}\n- Main change\n  continues here.\n`;
  const submitted = `${base}\n- Submitted change.\n- Existing.\n`;
  const merged = mergeDocuments({ path: "CHANGELOG.md", base, main, submitted });
  assert.equal(merged.match(/Existing\./g)?.length, 1);
  assert.match(merged, /Main change\n {2}continues here\.[\s\S]*Submitted change\./);
});

test("keeps independent additions under the same design section", () => {
  const base = "# Design\n\n## Flow\n\nExisting.\n";
  const main = `${base}\nMain addition.\n`;
  const submitted = `${base}\nSubmitted addition.\n`;
  const merged = mergeDocuments({ path: "docs/design.md", base, main, submitted });
  assert.match(merged, /Existing\.[\s\S]*Main addition\.[\s\S]*Submitted addition\./);
});

test("merges unordered list additions and conflicting table cells", () => {
  const base = "# D\n\n- Existing\n\n| Key | Value |\n| --- | --- |\n| mode | old |\n";
  const main = base.replace("- Existing", "- Existing\n- Main").replace("old", "main");
  const submitted = base
    .replace("- Existing", "- Existing\n- Submitted")
    .replace("old", "submitted");
  const merged = mergeDocuments({ path: "docs/d.md", base, main, submitted });
  assert.match(merged, /- Existing\n- Main\n- Submitted/);
  assert.match(merged, /\| mode \| main<br>submitted \|/);
});

test("keeps both fenced code replacements as complete blocks", () => {
  const base = "# D\n\n```txt\nold\n```\n";
  const main = base.replace("old", "main");
  const submitted = base.replace("old", "submitted");
  const merged = mergeDocuments({ path: "docs/d.md", base, main, submitted });
  assert.match(merged, /```txt\nmain\n```[\s\S]*```txt\nsubmitted\n```/);
});

test("is deterministic, idempotent, and free of conflict markers", () => {
  const input = {
    path: "docs/d.md",
    base: "# D\n\nBase.\n",
    main: "# D\n\nMain.\n",
    submitted: "# D\n\nSubmitted.\n",
  };
  const once = mergeDocuments(input);
  const twice = mergeDocuments({ ...input, base: once, main: once, submitted: once });
  assert.equal(twice, once);
  assert.doesNotThrow(() => validateMergedDocument(once, input.path));
});

test("command driver overwrites the current side with merged content", async () => {
  const dir = await mkdtemp(join(tmpdir(), "markartland-document-driver-"));
  const basePath = join(dir, "base.md");
  const currentPath = join(dir, "current.md");
  const submittedPath = join(dir, "submitted.md");
  await writeFile(basePath, "# D\n\nBase.\n");
  await writeFile(currentPath, "# D\n\nMain.\n");
  await writeFile(submittedPath, "# D\n\nSubmitted.\n");

  const result = spawnSync(
    process.execPath,
    [
      join(ROOT, "scripts", "document-merge-driver.mjs"),
      basePath,
      currentPath,
      submittedPath,
      "docs/d.md",
    ],
    { cwd: ROOT, encoding: "utf8" },
  );

  assert.equal(result.status, 0, result.stderr);
  assert.equal(await readFile(currentPath, "utf8"), "# D\n\nMain. Submitted.\n");
});

test("repository attributes bind only managed markdown paths", () => {
  const result = spawnSync(
    "git",
    ["check-attr", "merge", "--", "CHANGELOG.md", "docs/ARCHITECTURE.md", "README.md"],
    { cwd: ROOT, encoding: "utf8" },
  );
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /CHANGELOG\.md: merge: markartland-document/);
  assert.match(result.stdout, /docs\/ARCHITECTURE\.md: merge: markartland-document/);
  assert.match(result.stdout, /README\.md: merge: unspecified/);
});
