import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defineConfig } from "@playwright/test";

const port = 4521;

/**
 * Cross-process Data Root pin (T-E05-F02-022).
 *
 * Playwright re-evaluates this config file inside every worker process, so a
 * bare `mkdtempSync` at module scope hands the runner and the workers two
 * different directories: the dev server migrates and writes one database while
 * the active-generation fixture opens the other and dies with
 * `SqliteError: no such table: creation_threads` (observed 2026-09-22).
 * Pinning the first resolved value in an env var (workers inherit the runner's
 * environment) keeps one Data Root for the server and for the fixture.
 */
const DATA_DIR_ENV = "MARKARTLAND_HOME_E2E_DATA_DIR";
const dataDir =
  process.env[DATA_DIR_ENV] ??
  (() => {
    const created = mkdtempSync(join(tmpdir(), "markartland-home-e2e-"));
    process.env[DATA_DIR_ENV] = created;
    return created;
  })();

// The test process itself needs the same Data Root: the active-generation
// fixture seeds one queued request row into this run's isolated database,
// because the deployment has no provider connection and the submit API
// therefore rejects every real submission before it persists.
process.env.MARKARTLAND_DATA_DIR = dataDir;

export default defineConfig({
  tsconfig: "./tsconfig.playwright.json",
  testMatch: "src/app/homeCreation.e2e.test.tsx",
  fullyParallel: false,
  workers: 1,
  retries: 0,
  // `next dev` compiles routes on first request and a single cold route can
  // take >20s here; the suite warms them in `beforeAll` and still needs room
  // for the real 4-tier × 2-theme sweep inside one test.
  timeout: 240_000,
  expect: { timeout: 20_000 },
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
      NEXT_PUBLIC_MARKARTLAND_DEPLOYMENT: "server",
      NEXT_PUBLIC_MARKARTLAND_EDITION: "global",
      // 仅用于上方独占临时 Data Root；登录不再自动建号，显式引导验收管理员。
      MARKARTLAND_BOOTSTRAP_ADMIN_NAME: "Mark",
      MARKARTLAND_BOOTSTRAP_ADMIN_PASSWORD: "HomeUiTest123",
    },
  },
});
