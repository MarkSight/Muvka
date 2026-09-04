import { spawnSync } from "node:child_process";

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

const result = spawnSync("next", [mode, "-H", host, "-p", port], {
  stdio: "inherit",
  shell: process.platform === "win32",
});

process.exitCode = result.status ?? 1;
