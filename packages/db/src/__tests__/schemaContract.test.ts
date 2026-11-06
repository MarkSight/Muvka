import { getTableConfig } from "drizzle-orm/sqlite-core";
import { describe, expect, expectTypeOf, it } from "vitest";
import {
  agentQueuedInputs,
  mediaCandidateSources,
  mediaCandidates,
  referenceBreakdownShots,
  referenceBreakdowns,
  storyboardReferenceSuggestions,
} from "../schema.js";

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

describe("能力升级三期新表契约", () => {
  const indexNames = (table: Parameters<typeof getTableConfig>[0]) =>
    getTableConfig(table).indexes.map((index) => index.config.name);
  const cascadeColumns = (table: Parameters<typeof getTableConfig>[0]) =>
    getTableConfig(table)
      .foreignKeys.filter((key) => key.onDelete === "cascade")
      .map((key) =>
        key
          .reference()
          .columns.map((column) => column.name)
          .join(","),
      );

  it("media_candidate_sources：复合主键、候选级联、来源候选无外键、父反查索引", () => {
    const config = getTableConfig(mediaCandidateSources);
    expect(config.primaryKeys[0]?.columns.map((column) => column.name)).toEqual([
      "candidate_id",
      "ordinal",
    ]);
    expect(cascadeColumns(mediaCandidateSources)).toEqual(["candidate_id"]);
    expect(config.foreignKeys).toHaveLength(1);
    expect(indexNames(mediaCandidateSources)).toContain("media_candidate_sources_parent_idx");
  });

  it("media_candidates：衍生三列可空，幂等键唯一索引覆盖 project_id + derivation_key", () => {
    const table = getTableConfig(mediaCandidates);
    for (const name of ["derivation_kind", "derivation_params", "derivation_key"]) {
      expect(table.columns.find((column) => column.name === name)?.notNull).toBe(false);
    }
    const index = table.indexes.find(
      (entry) => entry.config.name === "media_candidates_derivation_key_idx",
    );
    expect(index?.config.unique).toBe(true);
    expect(index?.config.columns.map((column) => (column as { name: string }).name)).toEqual([
      "project_id",
      "derivation_key",
    ]);
  });

  it("拉片三表：镜头随拉片级联、建议随分镜 / 拉片 / 镜头级联、待处理建议是部分唯一索引", () => {
    expect(cascadeColumns(referenceBreakdownShots)).toEqual(["breakdown_id"]);
    expect(cascadeColumns(storyboardReferenceSuggestions).sort()).toEqual([
      "breakdown_id",
      "shot_id",
      "storyboard_id",
    ]);
    const restrictKey = getTableConfig(referenceBreakdowns).foreignKeys[0];
    expect(restrictKey?.onDelete).toBe("restrict");
    expect(indexNames(referenceBreakdownShots)).toContain("reference_breakdown_shots_ord_unique");
    const pending = getTableConfig(storyboardReferenceSuggestions).indexes.find(
      (entry) => entry.config.name === "storyboard_reference_suggestions_pending_unique",
    );
    expect(pending?.config.unique).toBe(true);
    expect(pending?.config.where).toBeDefined();
  });

  it("agent_queued_inputs：项目与会话级联、会话内 seq 唯一、steer 受 CHECK 约束", () => {
    const config = getTableConfig(agentQueuedInputs);
    expect(cascadeColumns(agentQueuedInputs).sort()).toEqual(["project_id", "session_id"]);
    expect(indexNames(agentQueuedInputs)).toContain("agent_queued_inputs_session_seq_unique");
    expect(config.checks.map((check) => check.name)).toContain("agent_queued_inputs_steer_check");
  });
});
