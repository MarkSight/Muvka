import type { NextConfig } from "next";
import { securityHeadersConfig } from "../../scripts/security-headers.mjs";

const nextConfig: NextConfig = {
  allowedDevOrigins: ["127.0.0.1:4520"],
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
