import { defineConfig } from "@playwright/test";
import home from "./playwright.home.config";

// Run against a production build and the browser fixture's isolated database.
const port = Number(process.env.MUVKA_TASKS_TEST_PORT ?? 4537);
const baseURL = `http://127.0.0.1:${port}`;
const server = home.webServer;
if (!server || Array.isArray(server)) throw new Error("Expected one isolated test server");

export default defineConfig({
  ...home,
  testMatch: "src/app/tasksDelete.e2e.test.tsx",
  outputDir: "test-results/tasksDelete",
  use: { ...home.use, baseURL },
  webServer: {
    ...server,
    command: `node node_modules/next/dist/bin/next start -H 127.0.0.1 -p ${port}`,
    url: `${baseURL}/login`,
    env: { ...server.env, MUVKA_PORT: String(port) },
  },
});
