import { cpSync, existsSync, rmSync } from "node:fs";
import { resolve } from "node:path";

const [, , sourceArg, targetArg] = process.argv;

if (!sourceArg || !targetArg) {
  console.error("Usage: node scripts/copy-dir.mjs <source> <target>");
  process.exit(1);
}

const source = resolve(process.cwd(), sourceArg);
const target = resolve(process.cwd(), targetArg);

if (!existsSync(source)) {
  console.error(`Source directory does not exist: ${source}`);
  process.exit(1);
}

rmSync(target, { recursive: true, force: true });
cpSync(source, target, { recursive: true });
