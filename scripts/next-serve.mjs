import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";

// Wraps `next dev`/`next start` so the bind host is operator-configurable
// (MARKARTLAND_HOST) for remote deployments, without changing the default
// local-only behavior when unset. See apps/web/src/lib/server/requestSecurity.ts
// for the matching request-side allowlist (MARKARTLAND_ALLOWED_HOSTS) — both
// must be set together for a remote deployment to actually work end to end.
const mode = process.argv[2];
if (mode !== "dev" && mode !== "start") {
  console.error("Usage: node next-serve.mjs <dev|start>");
  process.exit(1);
}

const host = process.env.MARKARTLAND_HOST || "127.0.0.1";
const port = process.env.MARKARTLAND_PORT || "4520";

// Resolve next's own binary directly rather than relying on PATH: this script
// is meant to run identically whether invoked through `pnpm start` (which
// puts node_modules/.bin on PATH) or directly via `node scripts/next-serve.mjs`
// (e.g. from a tmux/systemd unit on a deployment server), where it wouldn't be.
const nextBin = join(
  process.cwd(),
  "node_modules",
  ".bin",
  process.platform === "win32" ? "next.cmd" : "next",
);
const command = existsSync(nextBin) ? nextBin : "next";

const result = spawnSync(command, [mode, "-H", host, "-p", port], {
  stdio: "inherit",
  shell: process.platform === "win32",
});

if (result.error) {
  console.error(result.error.message);
  process.exitCode = 1;
} else {
  process.exitCode = result.status ?? 1;
}
