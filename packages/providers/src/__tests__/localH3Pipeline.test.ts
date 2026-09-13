import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  LOCAL_H3_PIPELINE_STAGES,
  type LocalH3PipelineStage,
  type LocalH3PipelineStageRecord,
  advanceLocalH3Pipeline,
  createLocalH3Pipeline,
  localH3PipelineSummary,
} from "../localH3Pipeline.js";

const STAGE_OUTPUT_REFS: Record<LocalH3PipelineStage, string> = {
  context_ir: "contextir://pipeline/context-ir",
  h3_base_768p: "asset://h3-base-768p",
  regenerate_2k: "asset://2k-remaster-final",
};

function driveStages(
  pipelineId: string,
  stageCount: number,
  baseMs = 1_000,
): LocalH3PipelineStageRecord[] {
  let records = createLocalH3Pipeline({ pipelineId }).records;
  let tick = baseMs;
  for (const stage of LOCAL_H3_PIPELINE_STAGES.slice(0, stageCount)) {
    const started = advanceLocalH3Pipeline(records, { type: "stage_started", stage, atMs: tick });
    if (!started.ok) throw new Error(started.error.code);
    tick += 10;
    const succeeded = advanceLocalH3Pipeline(started.records, {
      type: "stage_succeeded",
      stage,
      outputRef: STAGE_OUTPUT_REFS[stage],
      atMs: tick,
    });
    if (!succeeded.ok) throw new Error(succeeded.error.code);
    records = succeeded.records;
    tick += 10;
  }
  return records;
}

function failH3BaseStage(baseMs = 1_000): LocalH3PipelineStageRecord[] {
  const partial = driveStages("pipeline-fail", 1, baseMs);
  const started = advanceLocalH3Pipeline(partial, {
    type: "stage_started",
    stage: "h3_base_768p",
    atMs: baseMs + 20,
  });
  if (!started.ok) throw new Error(started.error.code);
  const failed = advanceLocalH3Pipeline(started.records, {
    type: "stage_failed",
    stage: "h3_base_768p",
    errorCode: "h3_base_generation_failed",
    errorMessage: "provider returned non-2xx",
    atMs: baseMs + 30,
  });
  if (!failed.ok) throw new Error(failed.error.code);
  return failed.records;
}

describe("createLocalH3Pipeline", () => {
  it("creates the three D-018 stages all pending with 1-based attempt ordinals", () => {
    const pipeline = createLocalH3Pipeline({ pipelineId: "pipeline-create" });
    expect(pipeline.pipelineId).toBe("pipeline-create");
    expect(pipeline.records.map((record) => record.stage)).toEqual([
      "context_ir",
      "h3_base_768p",
      "regenerate_2k",
    ]);
    expect(pipeline.records.map((record) => record.state)).toEqual([
      "pending",
      "pending",
      "pending",
    ]);
    expect(pipeline.records.map((record) => record.attemptOrdinal)).toEqual([1, 2, 3]);
    const summary = localH3PipelineSummary(pipeline.records);
    expect(summary.pipelineState).toBe("running");
    expect(summary.completedStages).toBe(0);
    expect(summary.finalOutputRef).toBeUndefined();
  });

  it("accepts a canonical stage subset and rejects non-canonical orders", () => {
    const subset = createLocalH3Pipeline({
      pipelineId: "pipeline-subset",
      stages: ["context_ir", "h3_base_768p"],
    });
    expect(subset.records.map((record) => record.attemptOrdinal)).toEqual([1, 2]);
    expect(() =>
      createLocalH3Pipeline({
        pipelineId: "pipeline-bad-order",
        stages: ["regenerate_2k", "context_ir"],
      }),
    ).toThrow("local_h3_pipeline_stages_invalid");
    expect(() =>
      createLocalH3Pipeline({ pipelineId: "pipeline-dup", stages: ["context_ir", "context_ir"] }),
    ).toThrow("local_h3_pipeline_stages_invalid");
    expect(() => createLocalH3Pipeline({ pipelineId: "" })).toThrow(
      "local_h3_pipeline_id_required",
    );
  });
});

describe("local 2K pipeline three-stage success (T-E03-F04-014, D-018)", () => {
  it("drives all three stages to success and exposes the 2K lineage output", () => {
    const records = driveStages("pipeline-success", 3);
    const summary = localH3PipelineSummary(records);
    expect(summary.pipelineState).toBe("succeeded");
    expect(summary.completedStages).toBe(3);
    expect(summary.failedStage).toBeUndefined();
    // 2K lineage: finalOutputRef 只在三阶段全 succeeded 后存在，且是 regenerate_2k 产物。
    expect(summary.finalOutputRef).toBe(STAGE_OUTPUT_REFS.regenerate_2k);
    expect(records.map((record) => record.state)).toEqual(["succeeded", "succeeded", "succeeded"]);
    expect(records.map((record) => record.attemptOrdinal)).toEqual([1, 2, 3]);
    // 前一阶段 outputRef 作为下一阶段输入证据：链条在 records 里可见。
    expect(records.map((record) => record.outputRef)).toEqual([
      STAGE_OUTPUT_REFS.context_ir,
      STAGE_OUTPUT_REFS.h3_base_768p,
      STAGE_OUTPUT_REFS.regenerate_2k,
    ]);
    // 时间戳来自事件 atMs，不由模块自行取时。
    expect(records[0]?.startedAtMs).toBe(1_000);
    expect(records[0]?.completedAtMs).toBe(1_010);
    expect(records[1]?.startedAtMs).toBe(1_020);
    expect(records[1]?.completedAtMs).toBe(1_030);
    expect(records[2]?.startedAtMs).toBe(1_040);
    expect(records[2]?.completedAtMs).toBe(1_050);
  });
});

describe("second-stage failure keeps intermediate evidence", () => {
  it("fails at h3_base_768p while context_ir outputRef survives", () => {
    const records = failH3BaseStage();
    const summary = localH3PipelineSummary(records);
    expect(summary.pipelineState).toBe("failed");
    expect(summary.failedStage).toBe("h3_base_768p");
    expect(summary.completedStages).toBe(1);
    expect(summary.finalOutputRef).toBeUndefined();
    // 中间证据不删：context_ir 的 outputRef 仍然保留。
    expect(records[0]?.state).toBe("succeeded");
    expect(records[0]?.outputRef).toBe(STAGE_OUTPUT_REFS.context_ir);
    expect(records[1]?.state).toBe("failed");
    expect(records[1]?.errorCode).toBe("h3_base_generation_failed");
    expect(records[1]?.errorMessage).toBe("provider returned non-2xx");
    expect(records[1]?.completedAtMs).toBe(1_030);
  });
});

describe("recovery resumes from persisted partial records", () => {
  it("installs two succeeded rows and finishes regenerate_2k", () => {
    const persisted = driveStages("pipeline-persisted", 2).slice(0, 2);
    expect(persisted).toHaveLength(2);
    const fresh = createLocalH3Pipeline({ pipelineId: "pipeline-recovered" });
    const recovered = advanceLocalH3Pipeline(fresh.records, {
      type: "recovered",
      records: persisted,
    });
    expect(recovered.ok).toBe(true);
    if (!recovered.ok) return;
    expect(recovered.records).toHaveLength(3);
    // 恢复的行原样保留（含 outputRef、attemptOrdinal、时间戳），不静默改写。
    expect(recovered.records[0]).toEqual(persisted[0]);
    expect(recovered.records[1]).toEqual(persisted[1]);
    expect(recovered.records[2]?.state).toBe("pending");
    expect(recovered.records[2]?.attemptOrdinal).toBe(3);
    const started = advanceLocalH3Pipeline(recovered.records, {
      type: "stage_started",
      stage: "regenerate_2k",
      atMs: 9_000,
    });
    expect(started.ok).toBe(true);
    if (!started.ok) return;
    const succeeded = advanceLocalH3Pipeline(started.records, {
      type: "stage_succeeded",
      stage: "regenerate_2k",
      outputRef: STAGE_OUTPUT_REFS.regenerate_2k,
      atMs: 9_100,
    });
    expect(succeeded.ok).toBe(true);
    if (!succeeded.ok) return;
    const summary = localH3PipelineSummary(succeeded.records);
    expect(summary.pipelineState).toBe("succeeded");
    expect(summary.completedStages).toBe(3);
    expect(summary.finalOutputRef).toBe(STAGE_OUTPUT_REFS.regenerate_2k);
  });
});

describe("cancellation keeps terminal evidence", () => {
  it("cancels a running stage while keeping the succeeded stage outputRef", () => {
    const partial = driveStages("pipeline-cancel", 1);
    const started = advanceLocalH3Pipeline(partial, {
      type: "stage_started",
      stage: "h3_base_768p",
      atMs: 1_020,
    });
    expect(started.ok).toBe(true);
    if (!started.ok) return;
    const cancelled = advanceLocalH3Pipeline(started.records, { type: "cancelled", atMs: 1_030 });
    expect(cancelled.ok).toBe(true);
    if (!cancelled.ok) return;
    const summary = localH3PipelineSummary(cancelled.records);
    expect(summary.pipelineState).toBe("cancelled");
    expect(summary.completedStages).toBe(1);
    expect(summary.finalOutputRef).toBeUndefined();
    expect(cancelled.records[0]?.state).toBe("succeeded");
    expect(cancelled.records[0]?.outputRef).toBe(STAGE_OUTPUT_REFS.context_ir);
    expect(cancelled.records[1]?.state).toBe("cancelled");
    expect(cancelled.records[2]?.state).toBe("pending");
  });

  it("cancels a pipeline before any stage starts", () => {
    const fresh = createLocalH3Pipeline({ pipelineId: "pipeline-cancel-fresh" });
    const cancelled = advanceLocalH3Pipeline(fresh.records, { type: "cancelled", atMs: 500 });
    expect(cancelled.ok).toBe(true);
    if (!cancelled.ok) return;
    expect(localH3PipelineSummary(cancelled.records).pipelineState).toBe("cancelled");
    expect(cancelled.records[0]?.state).toBe("cancelled");
  });
});

describe("illegal advances return exact error codes", () => {
  it("rejects skipping ahead with stage_out_of_order and does not mutate input", () => {
    const fresh = createLocalH3Pipeline({ pipelineId: "pipeline-skip" });
    const snapshot = fresh.records.map((record) => ({ ...record }));
    const result = advanceLocalH3Pipeline(fresh.records, {
      type: "stage_started",
      stage: "h3_base_768p",
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe("stage_out_of_order");
    expect(result.records).toEqual(snapshot);
    expect(fresh.records).toEqual(snapshot);
  });

  it("rejects duplicate advance of a running stage with stage_not_pending", () => {
    const fresh = createLocalH3Pipeline({ pipelineId: "pipeline-dup-advance" });
    const started = advanceLocalH3Pipeline(fresh.records, {
      type: "stage_started",
      stage: "context_ir",
      atMs: 1_000,
    });
    expect(started.ok).toBe(true);
    if (!started.ok) return;
    const duplicate = advanceLocalH3Pipeline(started.records, {
      type: "stage_started",
      stage: "context_ir",
      atMs: 1_010,
    });
    expect(duplicate.ok).toBe(false);
    if (duplicate.ok) return;
    expect(duplicate.error.code).toBe("stage_not_pending");
  });

  it("rejects succeed-before-start with stage_not_running", () => {
    const fresh = createLocalH3Pipeline({ pipelineId: "pipeline-early-success" });
    const result = advanceLocalH3Pipeline(fresh.records, {
      type: "stage_succeeded",
      stage: "context_ir",
      outputRef: STAGE_OUTPUT_REFS.context_ir,
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe("stage_not_running");
  });

  it("rejects any event after terminal success with pipeline_terminal", () => {
    const done = driveStages("pipeline-terminal", 3);
    const reStart = advanceLocalH3Pipeline(done, {
      type: "stage_started",
      stage: "regenerate_2k",
    });
    expect(reStart.ok).toBe(false);
    if (reStart.ok) return;
    expect(reStart.error.code).toBe("pipeline_terminal");
    const cancel = advanceLocalH3Pipeline(done, { type: "cancelled" });
    expect(cancel.ok).toBe(false);
    if (cancel.ok) return;
    expect(cancel.error.code).toBe("pipeline_terminal");
    const recover = advanceLocalH3Pipeline(done, {
      type: "recovered",
      records: done.slice(0, 1),
    });
    expect(recover.ok).toBe(false);
    if (recover.ok) return;
    expect(recover.error.code).toBe("pipeline_terminal");
  });

  it("rejects advancing after terminal failure with pipeline_terminal", () => {
    const failed = failH3BaseStage();
    const result = advanceLocalH3Pipeline(failed, {
      type: "stage_started",
      stage: "regenerate_2k",
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe("pipeline_terminal");
  });

  it("rejects out-of-order recovered records with recovered_records_out_of_order", () => {
    const fresh = createLocalH3Pipeline({ pipelineId: "pipeline-recover-order" });
    const skippedFirst = advanceLocalH3Pipeline(fresh.records, {
      type: "recovered",
      records: [
        {
          stage: "h3_base_768p",
          state: "succeeded",
          outputRef: STAGE_OUTPUT_REFS.h3_base_768p,
          attemptOrdinal: 2,
        },
      ],
    });
    expect(skippedFirst.ok).toBe(false);
    if (skippedFirst.ok) return;
    expect(skippedFirst.error.code).toBe("recovered_records_out_of_order");
    const gapped = advanceLocalH3Pipeline(fresh.records, {
      type: "recovered",
      records: [
        { stage: "context_ir", state: "succeeded", outputRef: STAGE_OUTPUT_REFS.context_ir },
        { stage: "regenerate_2k", state: "succeeded", outputRef: STAGE_OUTPUT_REFS.regenerate_2k },
      ],
    });
    expect(gapped.ok).toBe(false);
    if (gapped.ok) return;
    expect(gapped.error.code).toBe("recovered_records_out_of_order");
  });

  it("rejects malformed recovered records with recovered_records_invalid", () => {
    const fresh = createLocalH3Pipeline({ pipelineId: "pipeline-recover-shape" });
    const empty = advanceLocalH3Pipeline(fresh.records, { type: "recovered", records: [] });
    expect(empty.ok).toBe(false);
    if (empty.ok) return;
    expect(empty.error.code).toBe("recovered_records_invalid");
    const unknownStage = advanceLocalH3Pipeline(fresh.records, {
      type: "recovered",
      records: [
        {
          stage: "teleport",
          state: "succeeded",
          outputRef: "asset://x",
        } as unknown as LocalH3PipelineStageRecord,
      ],
    });
    expect(unknownStage.ok).toBe(false);
    if (unknownStage.ok) return;
    expect(unknownStage.error.code).toBe("recovered_records_invalid");
    // succeeded 行缺 outputRef 会破坏证据链，必须拒绝而不是静默修复。
    const noOutputRef = advanceLocalH3Pipeline(fresh.records, {
      type: "recovered",
      records: [{ stage: "context_ir", state: "succeeded" }],
    });
    expect(noOutputRef.ok).toBe(false);
    if (noOutputRef.ok) return;
    expect(noOutputRef.error.code).toBe("recovered_records_invalid");
  });
});

describe("module stays pure (no network/db/fs, deterministic)", () => {
  it("exposes only the pure orchestration surface", async () => {
    const module = await import("../localH3Pipeline.js");
    expect(Object.keys(module).sort()).toEqual([
      "LOCAL_H3_PIPELINE_STAGES",
      "advanceLocalH3Pipeline",
      "createLocalH3Pipeline",
      "localH3PipelineSummary",
    ]);
  });

  it("has zero module imports and no network/db/fs/determinism hazards (tripwire)", () => {
    const sourcePath = fileURLToPath(new URL("../localH3Pipeline.ts", import.meta.url));
    const source = readFileSync(sourcePath, "utf8");
    // 零模块引入：结构性排除 db / web / Node 内置依赖。
    expect(source).not.toMatch(/^\s*import[\s(]/m);
    expect(source).not.toMatch(/\brequire\s*\(/);
    expect(source).not.toMatch(/\bfetch\s*\(/);
    expect(source).not.toMatch(/node:/);
    // 确定性：时间由事件 atMs 注入，模块内不得自行取时或取随机。
    expect(source).not.toMatch(/\bDate\.now\b/);
    expect(source).not.toMatch(/\bMath\.random\b/);
  });
});
