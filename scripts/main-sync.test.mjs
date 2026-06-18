import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { alignMainWithOrigin } from "./markartland.mjs";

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
