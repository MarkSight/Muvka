/**
 * `rebaseOntoOriginMain`（`scripts/markartland.mjs`）的集成守卫：在临时仓库里跑真实 git 变基。
 *
 * 为什么不用源码文本断言：变基行为由 git 决定，只有真仓库能验证「文档冲突自动合并后继续、
 * 代码冲突仍然报错」这条边界；伪造 git 状态反而测不到。
 * 守护的契约：托管文档冲突就地合并并继续变基、不留冲突标记；非文档冲突抛错并附人工指引，
 * 不猜测处理；提交方删掉基础文件时保留提交侧内容；从分歧的本地 main 提交时只重放新提交。
 * fixture 里的临时仓库文件都是最小文本，断言只比较合并后的字面内容。
 * 来源：docs/designs/2026-06-18-deterministic-document-merge.md。
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { rebaseOntoOriginMain } from "./markartland.mjs";

/** 跑一条 git 命令；失败即抛错并带上输出，避免后续断言在坏仓库上给出误导性结论。 */
function git(cwd, ...args) {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (result.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed:\n${result.stdout}\n${result.stderr}`);
  }
  return result.stdout.trim();
}

/**
 * 造一个「main 与 work 都改了 docs/design.md」的仓库；`mixed` 再加一处 `code.txt` 改动，
 * 用来验证非文档冲突不被吞掉。`work` 分支在函数返回时已检出。
 */
async function createConflictRepository({ mixed = false } = {}) {
  const dir = await mkdtemp(join(tmpdir(), "markartland-document-rebase-"));
  git(dir, "init", "-b", "main");
  git(dir, "config", "user.name", "Merge Test");
  git(dir, "config", "user.email", "merge-test@example.invalid");
  await writeFile(
    join(dir, ".gitattributes"),
    "* text=auto eol=lf\n/docs/**/*.md merge=markartland-document\n",
  );
  await writeFile(join(dir, "code.txt"), "base\n");
  await import("node:fs/promises").then(({ mkdir }) => mkdir(join(dir, "docs")));
  await writeFile(join(dir, "docs", "design.md"), "# Design\n\nBase.\n");
  git(dir, "add", "-A");
  git(dir, "commit", "-m", "base");
  git(dir, "switch", "-c", "work");
  await writeFile(join(dir, "docs", "design.md"), "# Design\n\nSubmitted.\n");
  if (mixed) await writeFile(join(dir, "code.txt"), "submitted\n");
  git(dir, "commit", "-am", "submitted");
  git(dir, "switch", "main");
  await writeFile(join(dir, "docs", "design.md"), "# Design\n\nMain.\n");
  if (mixed) await writeFile(join(dir, "code.txt"), "main\n");
  git(dir, "commit", "-am", "main");
  git(dir, "update-ref", "refs/remotes/origin/main", "HEAD");
  git(dir, "switch", "work");
  return dir;
}

test("rebases a document-only conflict without exposing recovery steps", async () => {
  const dir = await createConflictRepository();

  const result = rebaseOntoOriginMain("work", { rootDir: dir, log: () => {} });

  assert.equal(result.completed, true);
  assert.equal(git(dir, "diff", "--name-only", "--diff-filter=U"), "");
  assert.equal(
    await readFile(join(dir, "docs", "design.md"), "utf8"),
    "# Design\n\nMain. Submitted.\n",
  );
});

test("resolves documents before reporting an out-of-scope code conflict", async () => {
  const dir = await createConflictRepository({ mixed: true });

  assert.throws(() => rebaseOntoOriginMain("work", { rootDir: dir, log: () => {} }), /code\.txt/);

  assert.equal(git(dir, "diff", "--name-only", "--diff-filter=U"), "code.txt");
  assert.equal(
    await readFile(join(dir, "docs", "design.md"), "utf8"),
    "# Design\n\nMain. Submitted.\n",
  );
});

test("keeps a submitted document modification when main deleted the base file", async () => {
  const dir = await createConflictRepository();
  git(dir, "switch", "main");
  git(dir, "rm", "docs/design.md");
  git(dir, "commit", "-m", "delete design");
  git(dir, "update-ref", "refs/remotes/origin/main", "HEAD");
  git(dir, "switch", "work");

  const result = rebaseOntoOriginMain("work", { rootDir: dir, log: () => {} });

  assert.equal(result.completed, true);
  assert.equal(await readFile(join(dir, "docs", "design.md"), "utf8"), "# Design\n\nSubmitted.\n");
});

test("rebases only the new work commit when submission starts from divergent main", async () => {
  const dir = await mkdtemp(join(tmpdir(), "markartland-divergent-main-submit-"));
  git(dir, "init", "-b", "main");
  git(dir, "config", "user.name", "Merge Test");
  git(dir, "config", "user.email", "merge-test@example.invalid");
  await writeFile(join(dir, "base.txt"), "base\n");
  git(dir, "add", "base.txt");
  git(dir, "commit", "-m", "base");
  const commonBase = git(dir, "rev-parse", "HEAD");

  await writeFile(join(dir, "local-history.txt"), "old local history\n");
  git(dir, "add", "local-history.txt");
  git(dir, "commit", "-m", "old local history");
  const divergentMain = git(dir, "rev-parse", "HEAD");

  git(dir, "switch", "--detach", commonBase);
  await writeFile(join(dir, "remote.txt"), "remote history\n");
  git(dir, "add", "remote.txt");
  git(dir, "commit", "-m", "remote history");
  git(dir, "update-ref", "refs/remotes/origin/main", "HEAD");

  git(dir, "switch", "main");
  git(dir, "switch", "-c", "work");
  await writeFile(join(dir, "current-work.txt"), "current work\n");
  git(dir, "add", "current-work.txt");
  git(dir, "commit", "-m", "current work");

  rebaseOntoOriginMain("work", {
    rootDir: dir,
    log: () => {},
    upstreamBase: divergentMain,
  });

  assert.equal(git(dir, "rev-parse", "main"), divergentMain);
  assert.equal(
    await readFile(join(dir, "remote.txt"), "utf8").then((value) => value.trim()),
    "remote history",
  );
  assert.equal(
    await readFile(join(dir, "current-work.txt"), "utf8").then((value) => value.trim()),
    "current work",
  );
  assert.equal(
    spawnSync("git", ["cat-file", "-e", "HEAD:local-history.txt"], { cwd: dir }).status,
    128,
  );
});
