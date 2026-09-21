import { spawnSync } from "node:child_process";

export function captureRepositoryBuildState({ repositoryRoot, spawn = spawnSync }) {
  const gitHead = gitOutput(repositoryRoot, ["rev-parse", "HEAD"], spawn);
  if (!gitHead) return null;
  const gitStatus = gitOutput(
    repositoryRoot,
    ["status", "--porcelain", "--untracked-files=all"],
    spawn,
  );
  return {
    gitHead,
    workingTree: gitStatus === null ? "unknown" : gitStatus ? "dirty" : "clean",
  };
}

function gitOutput(cwd, args, spawn) {
  const result = spawn("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  });
  if (result.error || result.status !== 0) return null;
  return result.stdout.trim();
}
