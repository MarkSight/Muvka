// @vitest-environment node

import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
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

    const webRoot = resolve("/repo/apps/web");
    expect(restoreRepositoryFileUrls(transformed, webRoot)).toBe(
      [
        `const local = new URL(${JSON.stringify(pathToFileURL(resolve(webRoot, "src/app/globals.css")).href)});`,
        `const external = new URL(${JSON.stringify(pathToFileURL(resolve("/Volumes/work/shared.ts")).href)});`,
        'const browser = new URL("/api/projects", self.location);',
      ].join("\n"),
    );
  });

  it("removes Vite's leading slash before a Windows drive path", () => {
    const locationOwner = ["self", "location"].join(".");
    const transformed = `const migration = new URL("/@fs/D:/repo/packages/db/drizzle", ${locationOwner});`;
    expect(restoreRepositoryFileUrls(transformed, "D:/repo/apps/web")).toBe(
      'const migration = new URL("file:///D:/repo/packages/db/drizzle");',
    );
  });
});
