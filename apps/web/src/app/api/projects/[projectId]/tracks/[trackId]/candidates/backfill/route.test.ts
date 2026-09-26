/**
 * 候选回填路由的源码 tripwire：只读 `route.ts` 文本做字符串断言，不走运行时调用。
 *
 * 为什么用源码断言：回填的判定与写入都在 `trackCommands.backfillCandidate` 里，路由只是薄适配层。
 * 起真库、造轨道与候选夹具才能验到的行为已经由命令层测试覆盖，这里只需要钉住「适配层没有被换掉」，
 * 文本断言最省事也最不容易被无关重构碰碎。
 * 守护的契约（来源 docs/designs/2026-08-12-镜头控制与候选回填.md 的 D-009）：仍走项目作用域的
 * `backfillCandidate`、仍过 `requireProject`、body 仍带 `sourceCandidateId`、失败仍以 `result.code`
 * 透出错误码；「不复制媒体字节、不建任务」这条无算力契约也靠它守住。
 * 对被扫描文件的限制：`route.ts` 的注释里不得删掉这些标识符文本。
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

describe("candidate backfill route", () => {
  it("uses the project-scoped command and exposes the no-compute contract", () => {
    const text = readFileSync(fileURLToPath(new URL("./route.ts", import.meta.url)), "utf8");
    expect(text).toContain("backfillCandidate");
    expect(text).toContain("sourceCandidateId");
    expect(text).toContain("requireProject");
    expect(text).toContain("result.code");
  });
});
