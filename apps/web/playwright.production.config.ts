import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { defineConfig } from "@playwright/test";
import isolatedDesktop from "./playwright.home.config";

const port = Number(process.env.MUVKA_PRODUCTION_TEST_PORT ?? 4532);
const baseURL = `http://127.0.0.1:${port}`;
const server = isolatedDesktop.webServer;
if (!server || Array.isArray(server)) throw new Error("Expected one isolated desktop test server");

// Next rewrites its route-types reference for the isolated build. Restore only that exact change.
if (process.env.TEST_WORKER_INDEX === undefined) {
  const typesFile = resolve(__dirname, "next-env.d.ts");
  const original = readFileSync(typesFile, "utf8");
  const testTypes = original.replace(
    "./.next/types/routes.d.ts",
    "./.next-verify/types/routes.d.ts",
  );
  process.once("exit", () => {
    if (testTypes !== original && readFileSync(typesFile, "utf8") === testTypes) {
      writeFileSync(typesFile, original);
    }
  });
}

export default defineConfig({
  ...isolatedDesktop,
  testMatch: "src/app/productionFlow.e2e.test.tsx",
  outputDir: "test-results/productionFlow",
  use: { ...isolatedDesktop.use, baseURL },
  webServer: {
    ...server,
    command: `node node_modules/next/dist/bin/next dev -H 127.0.0.1 -p ${port}`,
    url: `${baseURL}/login`,
    env: { ...server.env, MUVKA_PORT: String(port), MUVKA_NEXT_DIST_DIR: ".next-verify" },
  },
});
