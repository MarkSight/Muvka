// @vitest-environment node

import { describe, expect, it } from "vitest";
import { restoreRepositoryFileUrls } from "./vitestFileUrlTransform";

describe("Vitest repository file URL restoration", () => {
  it("regression: keeps source-reading tests on file URLs（2026-09-13 提交验证海量URL错误修复）", () => {
    // Assemble the Vite output at runtime so the config plugin does not repair
    // this fixture before the helper itself receives it.
    const locationOwner = ["self", "location"].join(".");
    const transformed = [
      `const local = new URL("/src/app/globals.css", ${locationOwner});`,
      `const external = new URL("/@fs/Volumes/work/shared.ts", ${locationOwner});`,
      `const browser = new URL("/api/projects", ${locationOwner});`,
    ].join("\n");

    expect(restoreRepositoryFileUrls(transformed, "/repo/apps/web")).toBe(
      [
        'const local = new URL("file:///repo/apps/web/src/app/globals.css");',
        'const external = new URL("file:///Volumes/work/shared.ts");',
        'const browser = new URL("/api/projects", self.location);',
      ].join("\n"),
    );
  });
});
