import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defineConfig } from "@playwright/test";

const port = 4521;
const dataDir = mkdtempSync(join(tmpdir(), "markartland-home-e2e-"));

export default defineConfig({
  tsconfig: "./tsconfig.playwright.json",
  testMatch: "src/app/homeCreation.e2e.test.tsx",
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 60_000,
  expect: { timeout: 10_000 },
  outputDir: "test-results/homeCreation",
  reporter: [["line"]],
  use: {
    baseURL: `http://127.0.0.1:${port}`,
    channel: "chrome",
    headless: true,
    locale: "en-CA",
    trace: "retain-on-failure",
  },
  webServer: {
    // Launch Next directly so Playwright owns the actual listening process;
    // scripts/next-serve.mjs uses spawnSync and can orphan the child on teardown.
    command: `node node_modules/next/dist/bin/next dev -H 127.0.0.1 -p ${port}`,
    url: `http://127.0.0.1:${port}/login`,
    reuseExistingServer: false,
    timeout: 120_000,
    env: {
      ...process.env,
      MARKARTLAND_DATA_DIR: dataDir,
      MARKARTLAND_PORT: String(port),
      NEXT_TELEMETRY_DISABLED: "1",
    },
  },
});
