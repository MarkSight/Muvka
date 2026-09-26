/**
 * 目录整体替换的构建辅助：把 `<source>` 复制成 `<target>`，复制前先删掉 `<target>`。
 *
 * 进程角色：独立 CLI（`node scripts/copy-dir.mjs <source> <target>`），不导出函数。
 * 调用方：仓库内当前没有调用方（`packages/skills` 的构建走 `copy-skill-library.mjs`），
 * 保留给便携打包等手工步骤。
 * 边界：两个参数都相对当前工作目录解析并解析为宿主文件系统绝对路径；任一路径落在工作目录外
 * 直接拒绝，避免误删工作区外的目录。
 * 不变量：`<target>` 不存在或与 `<source>` 无关也没关系，但它里面不在 `<source>` 中的内容
 * 会随删除一起消失（这是「替换」而不是「合并」）。
 */
import { cpSync, existsSync, rmSync } from "node:fs";
import { relative, resolve, sep } from "node:path";

const [, , sourceArg, targetArg] = process.argv;

if (!sourceArg || !targetArg) {
  console.error("Usage: node scripts/copy-dir.mjs <source> <target>");
  process.exit(1);
}

const source = resolve(process.cwd(), sourceArg);
const target = resolve(process.cwd(), targetArg);
// 复制前会先递归删除 target，所以这一步是安全检查：拒绝工作目录之外的路径，
// 防止参数写错时删掉工作区外的目录。
for (const [label, path] of [
  ["source", source],
  ["target", target],
]) {
  const rel = relative(process.cwd(), path);
  if (!rel || rel === ".." || rel.startsWith(`..${sep}`))
    throw new Error(`Refusing ${label} path outside the current workspace: ${path}`);
}

if (!existsSync(source)) {
  console.error(`Source directory does not exist: ${source}`);
  process.exit(1);
}

rmSync(target, { recursive: true, force: true });
cpSync(source, target, { recursive: true });
