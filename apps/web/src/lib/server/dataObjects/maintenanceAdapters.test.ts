/**
 * 维护直写登记的守卫：`MAINTENANCE_WRITE_CONTRACTS` 的条目不许多、不少、不换序，每条都要有触发时机、
 * 表清单、动作与收敛条件；普通项目 route 不得调用启动期修复入口。
 *
 * 为什么用源码断言：后一条是负向契约（「没有被 import」），运行时观察不到缺失的调用，只能读 route 源文本。
 * 被扫描文件：`src/app/api/projects/[projectId]/assets/route.ts`、
 * `src/app/api/projects/[projectId]/storyboards/route.ts` 的源码里不得出现 `scheduleMaintenance`、
 * `ensureStoryboardRowsRepaired`、`ensureMediaCandidatesBackfilled`。
 * 来源：docs/designs/2026-07-10-数据对象操作入口与owner治理设计.md（维护例外只允许登记表与命名维护命令）。
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { MAINTENANCE_WRITE_CONTRACTS } from "./maintenanceAdapters";

describe("maintenance adapters", () => {
  it("documents every bypass with trigger, tables, action and settlement", () => {
    expect(MAINTENANCE_WRITE_CONTRACTS.map((row) => row.id)).toEqual([
      "legacy_rows",
      "legacy_asset_session_media",
      "data_root_refs",
      "storyboard_repair",
      "selected_video_candidate_recovery",
      "project_purge",
      "usage_append",
      "asset_mention_ids",
    ]);
    for (const row of MAINTENANCE_WRITE_CONTRACTS) {
      expect(row.path).toBeTruthy();
      expect(row.tables.length).toBeGreaterThan(0);
      expect(row.action).toBeTruthy();
      expect(row.settlement).toBeTruthy();
    }
  });
  it("keeps maintenance repair calls out of ordinary project routes", () => {
    const root = process.cwd();
    for (const path of [
      "src/app/api/projects/[projectId]/assets/route.ts",
      "src/app/api/projects/[projectId]/storyboards/route.ts",
    ]) {
      const source = readFileSync(join(root, path), "utf8");
      expect(source).not.toContain("scheduleMaintenance");
      expect(source).not.toContain("ensureStoryboardRowsRepaired");
      expect(source).not.toContain("ensureMediaCandidatesBackfilled");
    }
  });
});
