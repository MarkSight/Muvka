import assert from "node:assert/strict";
import test from "node:test";
import { captureRepositoryBuildState } from "./build-metadata.mjs";

test("captures repository identity before a production build starts", () => {
  const calls = [];
  const state = captureRepositoryBuildState({
    repositoryRoot: "repo-root",
    spawn: (_command, args, options) => {
      calls.push({ args, cwd: options.cwd });
      return { status: 0, stdout: args[0] === "rev-parse" ? "abc123\n" : "" };
    },
  });
  assert.deepEqual(state, { gitHead: "abc123", workingTree: "clean" });
  assert.deepEqual(calls, [
    { args: ["rev-parse", "HEAD"], cwd: "repo-root" },
    { args: ["status", "--porcelain", "--untracked-files=all"], cwd: "repo-root" },
  ]);
});

test("keeps portable builds valid when no Git repository is available", () => {
  const state = captureRepositoryBuildState({
    repositoryRoot: "portable-root",
    spawn: () => ({ status: 128, stdout: "" }),
  });
  assert.equal(state, null);
});
