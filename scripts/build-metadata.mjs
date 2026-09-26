/**
 * 采集构建时的仓库身份，供启动器判断生产构建是否还能复用。
 *
 * 数据流：`scripts/next-build.mjs`（`@markartland/web` 的 `build` 脚本）在 Next 编译前调用本模块，
 * 结果写进 `.next/markartland-build.json`，启动器与 `scripts/markartland.mjs` 读取它。
 * 边界：只读 Git 状态，不写文件、不判断构建新鲜度，也不做路径解析。
 * 失败语义：Git 不可用或命令出错时返回 `null`；调用方不得把 `null` 当成工作区干净。
 */
import { spawnSync } from "node:child_process";

/**
 * 采集仓库根目录的 Git HEAD 与工作区状态。
 *
 * 返回 `{ gitHead, workingTree }`，其中 `workingTree` 取 `clean`、`dirty` 或 `unknown`
 * （`unknown` 表示 HEAD 可读但 `git status` 失败，与「干净」不是一回事）。
 * `repositoryRoot` 是宿主文件系统路径（仓库根），不是 data root 相对路径。
 * `spawn` 仅供测试注入；Git 整体不可用时返回 `null`。
 */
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

/**
 * 执行一条 Git 命令并返回裁剪后的 stdout。
 *
 * `cwd` 是宿主文件系统路径（仓库根）；stderr 丢弃，因为「读不到值」在调用方只有一种处理。
 * 命令失败、spawn 出错或 Git 不存在时返回 `null`；stdout 为空字符串表示命令成功但没有输出。
 */
function gitOutput(cwd, args, spawn) {
  const result = spawn("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  });
  if (result.error || result.status !== 0) return null;
  return result.stdout.trim();
}
