import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { configDefaults, defineConfig } from "vitest/config";
import { vitestTempEnv } from "../../scripts/vitest-temp-root.mjs";
import { restoreRepositoryFileUrls } from "./vitestFileUrlTransform";

// Next.js resolves the "@/…" alias from tsconfig paths; vitest needs the same
// mapping so tests can load modules that import via the alias (e.g. the
// creative-document background-skill integration test pulling in agent.ts).
export default defineConfig({
  plugins: [
    {
      name: "preserve-test-file-urls",
      configResolved(config) {
        const plugins = config.plugins as Array<(typeof config.plugins)[number]>;
        const ownIndex = plugins.findIndex((plugin) => plugin.name === "preserve-test-file-urls");
        if (ownIndex < 0) return;
        const [plugin] = plugins.splice(ownIndex, 1);
        if (plugin) plugins.push(plugin);
      },
      transform(source, id) {
        if (
          !/\.(?:test|spec)\.[cm]?[jt]sx?(?:\?|$)/.test(id) ||
          !source.includes("self.location")
        ) {
          return null;
        }
        const code = restoreRepositoryFileUrls(source, dirname(fileURLToPath(import.meta.url)));
        return code === source ? null : { code, map: null };
      },
      enforce: "post",
    },
  ],
  // Next.js compiles JSX with the automatic runtime (tsconfig "jsx": "preserve" +
  // SWC), so components don't `import React`. esbuild's default is the classic
  // transform, which makes real rendering in tests throw "React is not defined";
  // mirror the app's automatic runtime here.
  esbuild: {
    jsx: "automatic",
  },
  resolve: {
    alias: {
      "@": join(dirname(fileURLToPath(import.meta.url)), "src"),
      "@muvka/agent": join(dirname(fileURLToPath(import.meta.url)), "../../packages/agent/src"),
      "@muvka/db": join(dirname(fileURLToPath(import.meta.url)), "../../packages/db/src"),
      "@muvka/providers": join(
        dirname(fileURLToPath(import.meta.url)),
        "../../packages/providers/src",
      ),
      "@muvka/shared": join(dirname(fileURLToPath(import.meta.url)), "../../packages/shared/src"),
      "@muvka/skills": join(dirname(fileURLToPath(import.meta.url)), "../../packages/skills/src"),
      "@muvka/tasks": join(dirname(fileURLToPath(import.meta.url)), "../../packages/tasks/src"),
    },
  },
  test: {
    // 测试里的 os.tmpdir() 统一落在内存盘或 CALLIOPE_TEMP_ROOT，不读写 C 盘（见 scripts/vitest-temp-root.mjs）。
    env: vitestTempEnv(),
    testTimeout: 30_000,
    // Keep Windows worker IPC below the saturation point. The full suite can
    // otherwise finish every assertion and still report an onTaskUpdate RPC
    // timeout while many jsdom workers flush results at once.
    maxWorkers: 4,
    environment: "jsdom",
    // Server-side suites (real SQLite, workers, dataObjects, API routes) never
    // touch the DOM and keep running under plain Node by default; component
    // tests keep jsdom. This replaces per-file environment workarounds.
    projects: [
      {
        extends: true,
        test: {
          name: "server",
          environment: "node",
          include: [
            "src/lib/server/**/*.{test,spec}.{ts,tsx}",
            "src/app/api/**/*.{test,spec}.{ts,tsx}",
          ],
        },
      },
      {
        extends: true,
        test: {
          name: "ui",
          environment: "jsdom",
          exclude: [
            ...configDefaults.exclude,
            "src/lib/server/**",
            "src/app/api/**",
            "**/*.e2e.test.tsx",
            "**/dist/**",
          ],
        },
      },
    ],
    setupFiles: ["./vitest.setup.ts"],
    // Real-browser tests are owned by Playwright; importing them into Vitest
    // would execute the wrong runner and turn browser coverage into a false red.
    exclude: [...configDefaults.exclude, "**/*.e2e.test.tsx", "**/dist/**", "**/node_modules/**"],
  },
});
