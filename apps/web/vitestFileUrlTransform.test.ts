// @vitest-environment node

import { describe, expect, it } from "vitest";
import { restoreRepositoryFileUrls } from "./vitestFileUrlTransform";

const isWindows = process.platform === "win32";
// Vite only serves POSIX-rooted /@fs/ payloads on POSIX; on Windows a rooted
// path resolves against the current drive, so the drive comes from the process
// CWD (vitest is always invoked from the repository root or apps/web).
const windowsCwdDrive = isWindows ? process.cwd().slice(0, 3).replace(/\\/g, "/") : "";
const locationOwner = ["self", "location"].join(".");
// Vite never emits backslashes or an inner "//" in /@fs/ URLs.
const webRoot = isWindows ? "D:/pkg 中文/repo/apps/web" : "/repo/apps/web";

describe("Vitest repository file URL restoration", () => {
  it("regression: keeps source-reading tests on file URLs（2026-09-13 提交验证海量URL错误修复）", () => {
    // Assemble the Vite output at runtime so the config plugin does not repair
    // this fixture before the helper itself receives it.
    const transformed = [
      `const local = new URL("/src/app/globals.css", ${locationOwner});`,
      `const external = new URL("/@fs/Volumes/work/shared.ts", ${locationOwner});`,
      `const browser = new URL("/api/projects", ${locationOwner});`,
    ].join("\n");

    expect(restoreRepositoryFileUrls(transformed, webRoot)).toBe(
      [
        isWindows
          ? 'const local = new URL("file:///D:/pkg%20%E4%B8%AD%E6%96%87/repo/apps/web/src/app/globals.css");'
          : 'const local = new URL("file:///repo/apps/web/src/app/globals.css");',
        isWindows
          ? `const external = new URL("file:///${windowsCwdDrive}Volumes/work/shared.ts");`
          : 'const external = new URL("file:///Volumes/work/shared.ts");',
        `const browser = new URL("/api/projects", ${locationOwner});`,
      ].join("\n"),
    );
  });

  it("restores Windows drive /@fs/ paths without doubling the drive letter", () => {
    const transformed = `const db = new URL("/@fs/D:/3.开发/MarkArtLand/packages/db/drizzle", ${locationOwner});`;

    // Identical on both platforms: a drive path is absolute on Windows and a
    // rooted POSIX path; both yield a single drive in the file URL.
    expect(restoreRepositoryFileUrls(transformed, webRoot)).toBe(
      'const db = new URL("file:///D:/3.%E5%BC%80%E5%8F%91/MarkArtLand/packages/db/drizzle");',
    );
  });

  it("encodes spaces and non-ASCII characters in /@fs/ and /src/ paths", () => {
    const transformed = [
      `const shared = new URL("/@fs/D:/team assets/工作流 shared v2/file.ts", ${locationOwner});`,
      `const css = new URL("/src/app/样式 file.css", ${locationOwner});`,
    ].join("\n");

    expect(restoreRepositoryFileUrls(transformed, webRoot)).toBe(
      [
        'const shared = new URL("file:///D:/team%20assets/%E5%B7%A5%E4%BD%9C%E6%B5%81%20shared%20v2/file.ts");',
        isWindows
          ? 'const css = new URL("file:///D:/pkg%20%E4%B8%AD%E6%96%87/repo/apps/web/src/app/%E6%A0%B7%E5%BC%8F%20file.css");'
          : 'const css = new URL("file:///repo/apps/web/src/app/%E6%A0%B7%E5%BC%8F%20file.css");',
      ].join("\n"),
    );
  });

  it("round-trips restored URLs back to file paths via fileURLToPath", async () => {
    const { fileURLToPath } = await import("node:url");
    const transformed = `const db = new URL("/@fs/D:/3.开发/MarkArtLand/packages/db/drizzle", ${locationOwner});`;
    const restored = restoreRepositoryFileUrls(transformed, webRoot);
    const href = /new URL\("([^"]+)"\)/.exec(restored)?.[1];

    expect(href).toBeDefined();
    expect(fileURLToPath(href as string)).toBe(
      isWindows
        ? "D:\\3.开发\\MarkArtLand\\packages\\db\\drizzle"
        : "/D:/3.开发/MarkArtLand/packages/db/drizzle",
    );
  });
});
