import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

// Next.js resolves the "@/…" alias from tsconfig paths; vitest needs the same
// mapping so tests can load modules that import via the alias (e.g. the
// creative-document background-skill integration test pulling in agent.ts).
export default defineConfig({
  resolve: {
    alias: {
      "@": join(dirname(fileURLToPath(import.meta.url)), "src"),
    },
  },
});
