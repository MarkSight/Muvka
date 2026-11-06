import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * 守卫：模板字符串里 `\0` 不得紧邻全大写常量插值（形如 `\0${SOME_CONST}`）。
 * 生产构建的压缩器会把数字常量内联进模板字符串，拼出 `\01` 这类八进制转义，
 * 而模板字符串禁止八进制转义，`next build` 收集页面数据时直接 SyntaxError；vitest 不经压缩，测不出来。
 * 需要空字符分隔时改用 `[...].join("\u0000")`。
 */
const REPO_ROOT = join(__dirname, "../../../../..");
const SCAN_ROOTS = [
  "apps/web/src",
  "packages/agent/src",
  "packages/db/src",
  "packages/providers/src",
  "packages/shared/src",
  "packages/tasks/src",
];
const CONST_AFTER_NUL = /\\0\$\{[A-Z][A-Z0-9_]*\}/;

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name === "dist") continue;
    const full = join(dir, name);
    if (statSync(full).isDirectory()) out.push(...sourceFiles(full));
    else if (/\.(ts|tsx)$/.test(name) && !/\.test\.tsx?$/.test(name)) out.push(full);
  }
  return out;
}

describe("template literal octal escape guard", () => {
  it("never places a NUL escape directly before an upper-case constant interpolation", () => {
    const offenders: string[] = [];
    for (const root of SCAN_ROOTS) {
      for (const file of sourceFiles(join(REPO_ROOT, root))) {
        readFileSync(file, "utf8")
          .split("\n")
          .forEach((line, index) => {
            if (CONST_AFTER_NUL.test(line))
              offenders.push(`${relative(REPO_ROOT, file)}:${index + 1}`);
          });
      }
    }
    expect(offenders).toEqual([]);
  });
});
