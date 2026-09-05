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
