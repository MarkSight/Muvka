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
  // Windows walkers (antivirus, indexers) briefly hold handles on files being deleted;
  // rmSync defaults to zero retries, so one transient EPERM/EBUSY would fail the launch.
  rmSync(full, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}
