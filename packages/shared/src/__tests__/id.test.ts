/**
 * `id.ts` 的 ID 生成、时钟与客户端打包安全守护。
 *
 * 为何最后一条用源码断言而不是运行时断言：`id.ts` 必须能进浏览器 bundle，而
 * 「客户端 bundle 里出现 `node:crypto`」是构建期才暴露的问题（2026-07-07 Windows 构建
 * 直接失败），运行时测不出来——只能读源码断言没有 `node:` 前缀的 import。
 * 守护的契约：`newId` 输出 `前缀_` + 20 位十六进制且 50 次调用不重复；`now()` 是毫秒
 * 时间戳且落在调用前后两次 `Date.now()` 之间；`id.ts` 不得 import 任何 `node:` 模块。
 * 来源：docs/fixlog/20260707-windows-build-node-crypto-client-bundle.md。
 * 对被扫描文件的要求：`packages/shared/src/id.ts` 的 import 不得出现 `node:` 前缀，
 * 随机数只能走 Web Crypto。
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { newId, now } from "../id.js";

describe("newId", () => {
  it("returns prefix + underscore + 20 hex chars", () => {
    const id = newId("ast");
    expect(id).toMatch(/^ast_[0-9a-f]{20}$/);
  });

  it("produces unique ids across calls", () => {
    const ids = new Set(Array.from({ length: 50 }, () => newId("x")));
    expect(ids.size).toBe(50);
  });
});

describe("now", () => {
  it("returns a positive integer close to Date.now()", () => {
    const before = Date.now();
    const result = now();
    const after = Date.now();
    expect(result).toBeGreaterThanOrEqual(before);
    expect(result).toBeLessThanOrEqual(after);
  });
});

describe("id module must stay client-bundle safe (regression: Windows build failed on node:crypto in client bundle, 2026-07-07)", () => {
  it("does not import any node: scheme module", () => {
    const idPath = fileURLToPath(new URL("../id.ts", import.meta.url));
    const source = readFileSync(idPath, "utf8");
    expect(source).not.toMatch(/^\s*import\s.*from\s+["']node:/m);
  });
});
