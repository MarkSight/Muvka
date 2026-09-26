/**
 * `pullLatestMain`（`scripts/markartland.mjs`）的集成守卫：拉取前先自动提交本地改动再对齐 main。
 *
 * 为什么用真实 git 与临时克隆：要证明的正是「未提交改动不会丢」——它先被自动提交成
 * `chore: autosave before pull-main`，再由 `alignMainWithOrigin` 挪到恢复分支；假 git 测不到。
 * 守护的契约：origin/main 前进后拉取既不报错也不阻塞，main 最终与 origin/main 完全一致且工作区干净；
 * 在特性分支上拉取时自动提交落在该分支上，结束时仍停在 main，特性分支提交不混进 main。
 * fixture 用一个裸仓库当 origin、一个本地克隆加一个「队友」克隆，构造真实的分叉推送。
 * `runPnpm` 被替换成断言失败：拉取流程自身不得触发安装或构建。
 * 来源：docs/ARCHITECTURE.md（提交与对齐流程）。
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { pullLatestMain } from "./markartland.mjs";

/** 跑一条 git 命令；失败即抛错并带上输出，避免后续断言在坏仓库上给出误导性结论。 */
function git(cwd, ...args) {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (result.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed:\n${result.stdout}\n${result.stderr}`);
  }
  return result.stdout.trim();
}

/** 起一个裸 origin 并克隆出本地仓库，提交一个 base 文件后推上去。 */
async function makeOriginAndClone(tmpRoot) {
  const originDir = join(tmpRoot, "origin");
  const localDir = join(tmpRoot, "local");
  git(tmpRoot, "init", "--bare", "-b", "main", originDir);
  git(tmpRoot, "clone", originDir, localDir);
  git(localDir, "config", "user.name", "Pull Main Test");
  git(localDir, "config", "user.email", "pull-main@example.invalid");
  await writeFile(join(localDir, "shared.txt"), "base\n");
  git(localDir, "add", "shared.txt");
  git(localDir, "commit", "-m", "base");
  git(localDir, "push", "origin", "main");
  return { originDir, localDir };
}

test("pullLatestMain auto-commits an uncommitted edit on main instead of erroring when origin/main has moved", async () => {
  const tmpRoot = await mkdtemp(join(tmpdir(), "markartland-pull-main-"));
  const { originDir, localDir } = await makeOriginAndClone(tmpRoot);

  // 模拟另一台机器上的队友往 origin/main 推送（顺带改 lockfile，验证拉取本身不装依赖）。
  const remoteWorkerDir = join(tmpRoot, "remote-worker");
  git(tmpRoot, "clone", originDir, remoteWorkerDir);
  git(remoteWorkerDir, "config", "user.name", "Remote Worker");
  git(remoteWorkerDir, "config", "user.email", "remote-worker@example.invalid");
  await writeFile(join(remoteWorkerDir, "shared.txt"), "remote work\n");
  await writeFile(join(remoteWorkerDir, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
  git(remoteWorkerDir, "add", "shared.txt", "pnpm-lock.yaml");
  git(remoteWorkerDir, "commit", "-m", "remote work");
  git(remoteWorkerDir, "push", "origin", "main");
  const remoteTip = git(originDir, "rev-parse", "main");

  // 本地有未提交改动，此时还不知道远端已经推送。
  await writeFile(join(localDir, "shared.txt"), "local edit\n");

  const messages = [];
  pullLatestMain({
    rootDir: localDir,
    log: (message) => messages.push(message),
    runPnpm: () => assert.fail("Pulling a lockfile change must not install or build"),
  });
  assert.match(messages.join("\n"), /Choose option 1 explicitly/);

  // main 现在与 origin/main 完全一致，拉取没有被阻塞。
  assert.equal(git(localDir, "rev-parse", "main"), remoteTip);
  assert.equal((await readFile(join(localDir, "shared.txt"), "utf8")).trim(), "remote work");
  assert.equal(git(localDir, "status", "--porcelain"), "");

  // 未提交的改动没有被丢掉：它被自动提交，随后由 alignMainWithOrigin 的分叉处理
  // 挪到恢复分支上。
  const recoveredBranch = git(localDir, "branch", "--list", "work/*")
    .replace(/^\*?\s*/, "")
    .trim();
  assert.match(recoveredBranch, /^work\/.*recovered-main/);
  assert.match(messages.join("\n"), /auto-committed/);
  assert.match(
    git(localDir, "log", "-1", "--format=%s", recoveredBranch),
    /^chore: autosave before pull-main/,
  );
  const recoveredContent = git(localDir, "show", `${recoveredBranch}:shared.txt`);
  assert.equal(recoveredContent.trim(), "local edit");
});

test("pullLatestMain commits pending changes on the current feature branch without disturbing it", async () => {
  const tmpRoot = await mkdtemp(join(tmpdir(), "markartland-pull-main-branch-"));
  const { localDir } = await makeOriginAndClone(tmpRoot);

  git(localDir, "switch", "-c", "work/feature");
  await writeFile(join(localDir, "feature.txt"), "wip\n");

  pullLatestMain({ rootDir: localDir, log: () => {} });

  // pull-main 结束后总是停在 main，并与 origin 同步。
  assert.equal(git(localDir, "branch", "--show-current"), "main");
  assert.equal(git(localDir, "rev-parse", "main"), git(localDir, "rev-parse", "origin/main"));

  // 特性分支保留了自己的提交：既没丢，也没混进 main。
  git(localDir, "switch", "work/feature");
  assert.equal(git(localDir, "status", "--porcelain"), "");
  assert.equal((await readFile(join(localDir, "feature.txt"), "utf8")).trim(), "wip");
  assert.match(git(localDir, "log", "-1", "--format=%s"), /^chore: autosave before pull-main/);
});
