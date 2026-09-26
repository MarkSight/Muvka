/**
 * `alignMainWithOrigin`（`scripts/markartland.mjs`）的集成守卫：在临时仓库里跑真实 git。
 *
 * 为什么用真实 git 而不是源码文本断言：这里守的是「本地 main 领先时不许静默丢提交」，
 * 只有真仓库能证明恢复分支确实指向原 tip、main 确实对齐了 origin/main。
 * 守护的契约：无领先提交走 `--ff-only` 快进；有本地独有提交则先在原 tip 建恢复分支
 * （`recoveryBranch` 可指定名字），再硬重置 main，并把分支名写进日志。
 * fixture 的 base/remote/local 三个提交刻意做成同源分叉，用来构造非快进场景。
 * 来源：docs/ARCHITECTURE.md（提交与对齐流程）。
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { alignMainWithOrigin } from "./markartland.mjs";

/** 跑一条 git 命令；失败即抛错并带上输出，避免后续断言在坏仓库上给出误导性结论。 */
function git(cwd, ...args) {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (result.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed:\n${result.stdout}\n${result.stderr}`);
  }
  return result.stdout.trim();
}

test("preserves divergent local main commits before aligning main with origin/main", async () => {
  const dir = await mkdtemp(join(tmpdir(), "markartland-main-sync-"));
  git(dir, "init", "-b", "main");
  git(dir, "config", "user.name", "Main Sync Test");
  git(dir, "config", "user.email", "main-sync@example.invalid");
  await writeFile(join(dir, "shared.txt"), "base\n");
  git(dir, "add", "shared.txt");
  git(dir, "commit", "-m", "base");
  const base = git(dir, "rev-parse", "HEAD");

  await writeFile(join(dir, "local.txt"), "local work\n");
  git(dir, "add", "local.txt");
  git(dir, "commit", "-m", "local work");
  const localTip = git(dir, "rev-parse", "HEAD");

  git(dir, "switch", "--detach", base);
  await writeFile(join(dir, "remote.txt"), "remote work\n");
  git(dir, "add", "remote.txt");
  git(dir, "commit", "-m", "remote work");
  const remoteTip = git(dir, "rev-parse", "HEAD");
  git(dir, "update-ref", "refs/remotes/origin/main", remoteTip);
  git(dir, "switch", "main");

  const messages = [];
  const result = alignMainWithOrigin({
    rootDir: dir,
    recoveryBranch: "work/test-recovered-main",
    log: (message) => messages.push(message),
  });

  assert.deepEqual(result, {
    aligned: true,
    recoveryBranch: "work/test-recovered-main",
  });
  assert.equal(git(dir, "rev-parse", "main"), remoteTip);
  assert.equal(git(dir, "rev-parse", "work/test-recovered-main"), localTip);
  assert.equal((await readFile(join(dir, "remote.txt"), "utf8")).trim(), "remote work");
  assert.match(messages.join("\n"), /work\/test-recovered-main/);
});
