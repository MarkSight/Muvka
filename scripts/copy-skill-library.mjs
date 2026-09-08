import { cpSync, existsSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { dirname, relative, resolve, sep } from "node:path";

// Build the runtime skill library from the editable library.  Some SKILL.md
// files are deliberately marked `production_v1: source-only`: they are kept
// as source material for migrations and tests, but must never ship in the
// model-facing runtime catalog.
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

// A running dev server can keep a file below dist open on Windows.  Keep the
// destination directory in that case and reconcile its contents below; a
// subsequent build can still remove source-only entries without silently
// shipping them because replacing the directory was denied by the OS.
try {
  rmSync(target, { recursive: true, force: true });
} catch (error) {
  if (!(error instanceof Error) || !/EPERM|EACCES/.test(error.message)) throw error;
}
cpSync(source, target, { recursive: true });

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
