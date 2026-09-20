import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { pullLatestMain } from "./markartland.mjs";

function git(cwd, ...args) {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (result.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed:\n${result.stdout}\n${result.stderr}`);
  }
  return result.stdout.trim();
}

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

  // Simulate a teammate pushing to origin/main from another machine.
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

  // Local has an uncommitted edit, not yet aware of the remote push.
  await writeFile(join(localDir, "shared.txt"), "local edit\n");

  const messages = [];
  pullLatestMain({
    rootDir: localDir,
    log: (message) => messages.push(message),
    runPnpm: () => assert.fail("Pulling a lockfile change must not install or build"),
  });
  assert.match(messages.join("\n"), /Choose option 1 explicitly/);

  // Main is now an exact mirror of origin/main; the pull is not blocked.
  assert.equal(git(localDir, "rev-parse", "main"), remoteTip);
  assert.equal((await readFile(join(localDir, "shared.txt"), "utf8")).trim(), "remote work");
  assert.equal(git(localDir, "status", "--porcelain"), "");

  // The uncommitted edit was not discarded: it was auto-committed and the
  // resulting local-only main commit was quarantined onto a recovery branch
  // by the existing alignMainWithOrigin divergence handling.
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

  // pull-main always leaves the workspace on main, up to date with origin.
  assert.equal(git(localDir, "branch", "--show-current"), "main");
  assert.equal(git(localDir, "rev-parse", "main"), git(localDir, "rev-parse", "origin/main"));

  // The feature branch kept its own commit; nothing was lost or mixed into main.
  git(localDir, "switch", "work/feature");
  assert.equal(git(localDir, "status", "--porcelain"), "");
  assert.equal((await readFile(join(localDir, "feature.txt"), "utf8")).trim(), "wip");
  assert.match(git(localDir, "log", "-1", "--format=%s"), /^chore: autosave before pull-main/);
});
