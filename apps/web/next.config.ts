import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  allowedDevOrigins: ["127.0.0.1:4520"],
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
};

export default nextConfig;
