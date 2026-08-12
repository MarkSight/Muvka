import { cpSync, existsSync, rmSync } from "node:fs";
import { relative, resolve, sep } from "node:path";

const [, , sourceArg, targetArg] = process.argv;

if (!sourceArg || !targetArg) {
  console.error("Usage: node scripts/copy-dir.mjs <source> <target>");
  process.exit(1);
}

const source = resolve(process.cwd(), sourceArg);
const target = resolve(process.cwd(), targetArg);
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
