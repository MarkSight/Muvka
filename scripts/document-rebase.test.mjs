import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { rebaseOntoOriginMain } from "./markartland.mjs";

function git(cwd, ...args) {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (result.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed:\n${result.stdout}\n${result.stderr}`);
  }
  return result.stdout.trim();
}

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
