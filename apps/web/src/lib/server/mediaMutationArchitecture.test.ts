/**
 * 媒体删除与失败候选处理的架构守卫：删除必须经过项目隔离的 owner；取消后不得落失败候选、
 * 不得清掉对象上已有的错误。
 *
 * 为什么用源码断言：这两条守的是结构约束（哪个入口调用哪个删除 owner、`workers.ts` 里保留了几处取消检查点），
 * 运行时观察不到「某个 route 没有绕过 owner」；行为级覆盖在 creationBatchLifecycle、scopeTaskSubmission 等测试。
 * 扫描范围：`assets/[assetId]/route.ts`、`tracks/[trackId]/route.ts`、`canvas/node/route.ts`、`agent.ts`、
 * `dataObjects/assetCommands.ts` 与 `workers.ts`；断言按子串匹配，改这些文件时同步改本测试。
 * 来源：docs/designs/2026-07-10-数据对象操作入口与owner治理设计.md。
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

function source(relative: string): string {
  return readFileSync(fileURLToPath(new URL(relative, import.meta.url)), "utf8");
}

describe("media mutation architecture", () => {
  it("routes UI, canvas, and agent deletion through one project-scoped boundary", () => {
    const assetRoute = source("../../app/api/projects/[projectId]/assets/[assetId]/route.ts");
    const trackRoute = source("../../app/api/projects/[projectId]/tracks/[trackId]/route.ts");
    const canvasRoute = source("../../app/api/projects/[projectId]/canvas/node/route.ts");
    const agent = source("./agent.ts");

    expect(assetRoute).toContain("deleteAssets");
    expect(trackRoute).toContain("deleteTracks");
    expect(canvasRoute).toContain("deleteAssets");
    expect(canvasRoute).toContain("deleteDerivedAssets");
    expect(canvasRoute).toContain("deleteStoryboardRows");
    expect(canvasRoute).toContain("deleteVideoTrackRows");
    expect(agent).toContain('from "./mediaMutations"');
    expect(source("./dataObjects/assetCommands.ts")).toContain("deleteAssetRows");
    expect(source("./dataObjects/assetCommands.ts")).toContain("deleteDerivedAssetRows");
  });

  it("does not persist failure candidates or clear prior object errors after cancellation", () => {
    const workers = source("./workers.ts");

    // 这里只做 tripwire：锁住既有的取消检查点，不排斥以后再加守卫。
    // 排队/运行/迟到结果的真实行为由 creationBatchLifecycle 与 scopeTaskSubmission 测试覆盖。
    expect(workers.match(/if \(signal\?\.aborted\) \{/g)?.length ?? 0).toBeGreaterThanOrEqual(5);
    expect(workers).toContain('target.setState("idle")');
    expect(workers).toContain("transitionStoryboardAudio");
    expect(workers).toContain("discardVideoCandidate(db, candidateId)");
  });
});
