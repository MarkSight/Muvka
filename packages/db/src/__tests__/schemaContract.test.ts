import { getTableConfig } from "drizzle-orm/sqlite-core";
import { describe, expect, expectTypeOf, it } from "vitest";
import { mediaCandidates } from "../schema.js";

describe("media candidate frozen-input schema contract", () => {
  it("declares nullable snapshot and fingerprint columns aligned with video candidates", () => {
    const table = getTableConfig(mediaCandidates);
    for (const name of ["generation_snapshot_ref", "input_fingerprint"]) {
      const column = table.columns.find((entry) => entry.name === name);
      expect(column, `${name} column`).toBeDefined();
      expect(column?.notNull).toBe(false);
    }
  });

  it("keeps legacy inserts source-compatible without the new nullable fields", () => {
    const legacyInsert: typeof mediaCandidates.$inferInsert = {
      id: "candidate_legacy",
      projectId: "project_1",
      targetKind: "asset",
      targetId: "asset_1",
      mediaKind: "image",
      createdAt: 1,
    };
    expectTypeOf(legacyInsert.generationSnapshotRef).toEqualTypeOf<string | null | undefined>();
    expectTypeOf(legacyInsert.inputFingerprint).toEqualTypeOf<string | null | undefined>();
    expect(legacyInsert).not.toHaveProperty("generationSnapshotRef");
    expect(legacyInsert).not.toHaveProperty("inputFingerprint");
  });
});
