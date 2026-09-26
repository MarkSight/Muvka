/**
 * 技能库的构建复制器：把可编辑的 `library` 复制成运行时分发目录，并剔除标记为
 * `production_v1: source-only` 的技能包。
 *
 * 进程角色：构建辅助 CLI，由 `packages/skills` 的 `build` 脚本调用
 * （`node ../../scripts/copy-skill-library.mjs library dist/library`）。
 * 边界：只负责复制与剔除；技能的 frontmatter 契约由 `packages/skills` 的加载器和策略测试守护。
 * 不变量：`source-only` 的包只作迁移与测试的素材，绝不能出现在模型可见的运行时目录里；
 * 参数路径必须落在当前工作目录内，防止误删工作区外的目录。
 */
import { cpSync, existsSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { dirname, relative, resolve, sep } from "node:path";

const [, , sourceArg, targetArg] = process.argv;

if (!sourceArg || !targetArg) {
  console.error("Usage: node scripts/copy-skill-library.mjs <source> <target>");
  process.exit(1);
}

const source = resolve(process.cwd(), sourceArg);
const target = resolve(process.cwd(), targetArg);
for (const [label, path] of [
  ["source", source],
  ["target", target],
]) {
  const rel = relative(process.cwd(), path);
  if (!rel || rel === ".." || rel.startsWith(`..${sep}`)) {
    throw new Error(`Refusing ${label} path outside the current workspace: ${path}`);
  }
}

if (!existsSync(source)) {
  console.error(`Source directory does not exist: ${source}`);
  process.exit(1);
}

// Windows 上运行中的开发服务器可能仍持有 dist 下某个文件的句柄，删除目录会报 EPERM/EACCES。
// 这时保留目标目录、继续走复制与对账：这一次删不掉的 source-only 条目仍会被下面的遍历删除，
// 不会因为系统拒绝替换目录而被静默发出去。
try {
  rmSync(target, { recursive: true, force: true });
} catch (error) {
  if (!(error instanceof Error) || !/EPERM|EACCES/.test(error.message)) throw error;
}
cpSync(source, target, { recursive: true });

/**
 * 删除目标目录里所有标了 `production_v1: source-only` 的技能包。
 *
 * 只看包内 SKILL.md 中独占一行的该标记，命中即删除该包所在目录（含 references 素材）。
 * 目录不存在时直接返回；重复运行结果一致。
 */
function removeSourceOnlySkills(dir) {
  if (!existsSync(dir)) return;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = resolve(dir, entry.name);
    if (entry.isDirectory()) {
      removeSourceOnlySkills(path);
      continue;
    }
    if (!entry.isFile() || entry.name !== "SKILL.md") continue;
    const raw = readFileSync(path, "utf8");
    if (/^# production_v1:\s*source-only\s*$/m.test(raw)) {
      rmSync(dirname(path), { recursive: true, force: true });
    }
  }
}

removeSourceOnlySkills(target);
