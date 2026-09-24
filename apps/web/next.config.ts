import type { NextConfig } from "next";
import { securityHeadersConfig } from "../../scripts/security-headers.mjs";

// Remote dev access (e.g. iterating directly on a deployment server over a
// private network) needs its origin allow-listed for `next dev`'s CSRF check.
// Opt-in only, mirrors MARKARTLAND_ALLOWED_HOSTS in requestSecurity.ts — see
// that file's comment for why this must never default to permissive.
const extraDevOrigins = (process.env.MARKARTLAND_ALLOWED_HOSTS ?? "")
  .split(",")
  .map((host) => host.trim())
  .filter(Boolean)
  .map((host) => `${host}:${process.env.MARKARTLAND_PORT || "4520"}`);

// A dev server can build into its own directory (MARKARTLAND_NEXT_DIST_DIR,
// e.g. ".next-dev") so it never shares `.next` with `next build` / a running
// `next start` — sharing it lets one wipe the other's manifests mid-request.
const distDir = process.env.MARKARTLAND_NEXT_DIST_DIR?.trim() || ".next";
const port = process.env.MARKARTLAND_PORT || "4520";

const nextConfig: NextConfig = {
  distDir,
  env: {
    NEXT_PUBLIC_MARKARTLAND_DEPLOYMENT:
      process.env.MARKARTLAND_DEPLOYMENT === "local" ||
      process.env.NEXT_PUBLIC_MARKARTLAND_EDITION === "trial"
        ? "local"
        : "server",
  },
  allowedDevOrigins: [`127.0.0.1:${port}`, `localhost:${port}`, ...extraDevOrigins],
  compress: true,
  poweredByHeader: false,
  async headers() {
    return securityHeadersConfig();
  },
  // Workspace packages run as real Node ESM externals (not bundled) so they
  // can self-locate data files (drizzle migrations, the skill library) via
  // import.meta.url and load the better-sqlite3 native module.
  serverExternalPackages: [
    "better-sqlite3",
    "@markartland/shared",
    "@markartland/db",
    "@markartland/agent",
    "@markartland/skills",
    "@markartland/providers",
    "@markartland/tasks",
  ],
  webpack(config) {
    config.resolve ??= {};
    config.resolve.extensionAlias = {
      ...(config.resolve.extensionAlias ?? {}),
      ".js": [".ts", ".tsx", ".js"],
      ".mjs": [".mts", ".mjs"],
    };
    return config;
  },
};

export default nextConfig;
