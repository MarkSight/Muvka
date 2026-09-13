import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { configDefaults, defineConfig } from "vitest/config";

// Next.js resolves the "@/…" alias from tsconfig paths; vitest needs the same
// mapping so tests can load modules that import via the alias (e.g. the
// creative-document background-skill integration test pulling in agent.ts).
export default defineConfig({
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
      "@markartland/agent": join(
        dirname(fileURLToPath(import.meta.url)),
        "../../packages/agent/src",
      ),
      "@markartland/db": join(dirname(fileURLToPath(import.meta.url)), "../../packages/db/src"),
      "@markartland/providers": join(
        dirname(fileURLToPath(import.meta.url)),
        "../../packages/providers/src",
      ),
      "@markartland/shared": join(
        dirname(fileURLToPath(import.meta.url)),
        "../../packages/shared/src",
      ),
      "@markartland/skills": join(
        dirname(fileURLToPath(import.meta.url)),
        "../../packages/skills/src",
      ),
      "@markartland/tasks": join(
        dirname(fileURLToPath(import.meta.url)),
        "../../packages/tasks/src",
      ),
    },
  },
  test: {
    testTimeout: 30_000,
    environment: "jsdom",
    // Real-browser tests are owned by Playwright; importing them into Vitest
    // would execute the wrong runner and turn browser coverage into a false red.
    exclude: [...configDefaults.exclude, "**/*.e2e.test.tsx", "**/dist/**", "**/node_modules/**"],
  },
});
