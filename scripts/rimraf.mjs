/**
 * 跨平台删除目录，替代 `rm -rf` 与 rimraf 依赖。
 *
 * 调用方：`apps/web` 的 `build` 脚本先清自己的 `.next`，避免上一次构建的清单残留。
 * 路径语义：参数是宿主文件系统路径（相对当前工作目录解析），不是 URL 或归档条目；
 * 解析后必须仍在当前工作目录内，防止参数写错删到仓库外。
 */
import { rmSync } from "node:fs";
import { relative, resolve, sep } from "node:path";

const targets = process.argv.slice(2);

if (targets.length === 0) {
  console.error("Usage: node scripts/rimraf.mjs <path> [...path]");
  process.exit(1);
}

for (const target of targets) {
  const full = resolve(process.cwd(), target);
  const rel = relative(process.cwd(), full);
  if (!rel || rel === ".." || rel.startsWith(`..${sep}`))
    throw new Error(`Refusing to remove path outside the current workspace: ${target}`);
  // Windows 的杀毒与索引进程会短暂占用待删文件；rmSync 默认不重试，
  // 一次瞬时 EPERM/EBUSY 就会让启动失败，所以给 10 次 × 200ms 的重试窗口。
  rmSync(full, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}
