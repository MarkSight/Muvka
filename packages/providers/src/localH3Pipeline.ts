/**
 * MiniMax 本地 2K 重制 pipeline 的纯逻辑编排器（T-E03-F04-014）。
 *
 * 设计来源：
 * - D-018（MiniMax H3 优先合同）：本地 2K 若走 Context-IR，必须显式建模为
 *   Context-IR → H3-Base 768P → Regenerate-2K 三阶段 attempt，不伪装成一次普通
 *   provider 调用。
 * - D-025（状态机与事件）：attempt 状态终态不可逆、重试须新建行。本 pipeline 把
 *   每个阶段建模为一条独立 attempt：独立状态、独立错误、独立中间产物记录。
 *
 * 硬边界：
 * - 纯逻辑编排：本模块零依赖（没有任何模块引入），不触网、不触 DB、不触文件
 *   系统；阶段执行器（provider 调用、媒体物化等）由调用方注入，本文件只推进
 *   状态机。
 * - cloud H3 请求不得自动走本地 pipeline：本文件不接 registry / profileResolver，
 *   是否进入本地 pipeline 由调用方显式决定。
 * - 不删除中间证据：succeeded 阶段的 outputRef 在失败/取消后仍然保留在 records
 *   里，作为下一阶段（或恢复续跑）的输入证据；调用方据此重建断点。
 * - 禁止静默修复：recovered 事件只校验并原样安装持久化记录，不改写任何一行。
 *
 * D-025 attempt 语义：调用方（T022 worker 接线）须把每个阶段落为
 * generation_attempts 行，attemptOrdinal 即该阶段 attempt 的序号（新建管线从 1
 * 递增；恢复时沿用持久化值；阶段重试按 D-025 新建 attempt 行、序号顺延，不在
 * 本纯模型的单次推进内表达）。
 */

/** 本地 2K pipeline 的阶段名；D-018 固定三阶段，顺序即唯一合法推进顺序。 */
export type LocalH3PipelineStage = "context_ir" | "h3_base_768p" | "regenerate_2k";

/** 固定顺序的三阶段数组；任何推进必须沿该顺序进行，不得跳阶段。 */
export const LOCAL_H3_PIPELINE_STAGES: readonly LocalH3PipelineStage[] = [
  "context_ir",
  "h3_base_768p",
  "regenerate_2k",
];

export type LocalH3PipelineStageState =
  | "pending"
  | "running"
  | "succeeded"
  | "failed"
  | "cancelled";

export type LocalH3PipelineStageRecord = {
  stage: LocalH3PipelineStage;
  state: LocalH3PipelineStageState;
  /** 时间戳全部来自事件的 atMs（由注入的执行器提供），本模块不自行取时。 */
  startedAtMs?: number;
  completedAtMs?: number;
  /**
   * 本阶段产物引用。前一阶段 succeeded 的 outputRef 就是下一阶段的输入证据，
   * 全部留在 records 里可见——这是"可恢复中间产物"的载体。
   */
  outputRef?: string;
  errorCode?: string;
  errorMessage?: string;
  /**
   * 该阶段 attempt 的序号，新建管线按阶段顺序从 1 递增（1、2、3），对应
   * generation_attempts 行序；恢复时沿用持久化值。
   */
  attemptOrdinal?: number;
};

/** createLocalH3Pipeline 返回的状态机对象；records 是唯一的事实载体。 */
export type LocalH3Pipeline = {
  pipelineId: string;
  stages: readonly LocalH3PipelineStage[];
  records: LocalH3PipelineStageRecord[];
};

export function createLocalH3Pipeline(input: {
  pipelineId: string;
  stages?: readonly LocalH3PipelineStage[];
}): LocalH3Pipeline {
  if (input.pipelineId.trim().length === 0) {
    throw new Error("local_h3_pipeline_id_required");
  }
  const stages = input.stages ?? LOCAL_H3_PIPELINE_STAGES;
  if (!isCanonicalStageSequence(stages)) {
    throw new Error("local_h3_pipeline_stages_invalid");
  }
  const records: LocalH3PipelineStageRecord[] = stages.map((stage, index) => ({
    stage,
    state: "pending",
    attemptOrdinal: index + 1,
  }));
  return { pipelineId: input.pipelineId, stages, records };
}

export type LocalH3PipelineAdvanceEvent =
  | { type: "stage_started"; stage: LocalH3PipelineStage; atMs?: number }
  | { type: "stage_succeeded"; stage: LocalH3PipelineStage; outputRef: string; atMs?: number }
  | {
      type: "stage_failed";
      stage: LocalH3PipelineStage;
      errorCode?: string;
      errorMessage?: string;
      atMs?: number;
    }
  | { type: "cancelled"; atMs?: number }
  | {
      type: "recovered";
      /** 中断时持久化的部分 records；必须是当前管线阶段序列的严格前缀。 */
      records: readonly LocalH3PipelineStageRecord[];
    };

export type LocalH3PipelineAdvanceErrorCode =
  | "pipeline_terminal"
  | "stage_out_of_order"
  | "stage_not_pending"
  | "stage_not_running"
  | "output_ref_invalid"
  | "records_invalid"
  | "recovered_records_invalid"
  | "recovered_records_out_of_order";

export type LocalH3PipelineAdvanceResult =
  | { ok: true; records: LocalH3PipelineStageRecord[] }
  | {
      ok: false;
      records: LocalH3PipelineStageRecord[];
      error: { code: LocalH3PipelineAdvanceErrorCode; message: string };
    };

/**
 * 纯函数式推进：不修改传入 records（失败时返回内容一致的新数组），成功时返回
 * 不可变更新后的新数组。错误判定优先级：pipeline_terminal > stage_out_of_order
 * > stage_not_pending / stage_not_running / output_ref_invalid。
 * recovered 事件把校验通过的部分 records 原样安装进当前管线，并把尚未出现的
 * 阶段重建为 pending——这就是"从 records 重建断点"。
 */
export function advanceLocalH3Pipeline(
  records: readonly LocalH3PipelineStageRecord[],
  event: LocalH3PipelineAdvanceEvent,
): LocalH3PipelineAdvanceResult {
  if (event.type === "recovered") {
    if (pipelineStateOf(records) !== "running") {
      return failure(records, "pipeline_terminal", "pipeline_is_terminal_recovery_rejected");
    }
    return recoverRecords(records, event.records);
  }

  if (pipelineStateOf(records) !== "running") {
    return failure(records, "pipeline_terminal", "pipeline_is_terminal_no_further_advance");
  }

  const currentIndex = records.findIndex((record) => record.state !== "succeeded");
  const current = currentIndex >= 0 ? records[currentIndex] : undefined;
  if (!current) {
    return failure(records, "records_invalid", "records_do_not_cover_any_pipeline_stage");
  }

  if (event.type === "cancelled") {
    return {
      ok: true,
      records: records.map((record, index) =>
        index === currentIndex
          ? {
              ...record,
              state: "cancelled",
              completedAtMs: event.atMs ?? record.completedAtMs,
            }
          : record,
      ),
    };
  }

  if (event.stage !== current.stage) {
    return failure(
      records,
      "stage_out_of_order",
      `expected_stage_${current.stage}_got_${event.stage}`,
    );
  }

  if (event.type === "stage_started") {
    if (current.state !== "pending") {
      return failure(
        records,
        "stage_not_pending",
        `stage_${current.stage}_is_${current.state}_not_pending`,
      );
    }
    return {
      ok: true,
      records: records.map((record, index) =>
        index === currentIndex
          ? { ...record, state: "running", startedAtMs: event.atMs ?? record.startedAtMs }
          : record,
      ),
    };
  }

  if (current.state !== "running") {
    return failure(
      records,
      "stage_not_running",
      `stage_${current.stage}_is_${current.state}_not_running`,
    );
  }

  if (event.type === "stage_succeeded") {
    if (typeof event.outputRef !== "string" || event.outputRef.length === 0) {
      return failure(records, "output_ref_invalid", "stage_succeeded_requires_output_ref");
    }
    return {
      ok: true,
      records: records.map((record, index) =>
        index === currentIndex
          ? {
              ...record,
              state: "succeeded",
              outputRef: event.outputRef,
              completedAtMs: event.atMs ?? record.completedAtMs,
            }
          : record,
      ),
    };
  }

  return {
    ok: true,
    records: records.map((record, index) =>
      index === currentIndex
        ? {
            ...record,
            state: "failed",
            errorCode: event.errorCode,
            errorMessage: event.errorMessage,
            completedAtMs: event.atMs ?? record.completedAtMs,
          }
        : record,
    ),
  };
}

export type LocalH3PipelineSummary = {
  pipelineState: "running" | "succeeded" | "failed" | "cancelled";
  completedStages: number;
  /**
   * 2K lineage 语义：只在全部阶段 succeeded 后存在，取最后一个阶段（默认管线即
   * regenerate_2k）的 outputRef，即 2K 成片引用。
   */
  finalOutputRef?: string;
  failedStage?: string;
};

export function localH3PipelineSummary(
  records: readonly LocalH3PipelineStageRecord[],
): LocalH3PipelineSummary {
  const completedStages = records.filter((record) => record.state === "succeeded").length;
  if (records.some((record) => record.state === "cancelled")) {
    return { pipelineState: "cancelled", completedStages };
  }
  const failed = records.find((record) => record.state === "failed");
  if (failed) {
    return { pipelineState: "failed", completedStages, failedStage: failed.stage };
  }
  if (records.length > 0 && records.every((record) => record.state === "succeeded")) {
    return {
      pipelineState: "succeeded",
      completedStages,
      finalOutputRef: records.at(-1)?.outputRef,
    };
  }
  return { pipelineState: "running", completedStages };
}

const LOCAL_H3_PIPELINE_STAGE_STATES: readonly LocalH3PipelineStageState[] = [
  "pending",
  "running",
  "succeeded",
  "failed",
  "cancelled",
];

function failure(
  records: readonly LocalH3PipelineStageRecord[],
  code: LocalH3PipelineAdvanceErrorCode,
  message: string,
): LocalH3PipelineAdvanceResult {
  return { ok: false, records: [...records], error: { code, message } };
}

/** 终态判定（供 advance 与 summary 共用）：cancelled 优先于 failed 作为确定性裁决。 */
function pipelineStateOf(records: readonly LocalH3PipelineStageRecord[]) {
  if (records.some((record) => record.state === "cancelled")) {
    return "cancelled" as const;
  }
  const failed = records.find((record) => record.state === "failed");
  if (failed) {
    return "failed" as const;
  }
  if (records.length > 0 && records.every((record) => record.state === "succeeded")) {
    return "succeeded" as const;
  }
  return "running" as const;
}

/** stages 必须是 LOCAL_H3_PIPELINE_STAGES 的非空、无重复、保序子序列。 */
function isCanonicalStageSequence(stages: readonly LocalH3PipelineStage[]): boolean {
  if (stages.length === 0) {
    return false;
  }
  let cursor = 0;
  for (const stage of stages) {
    let matched = -1;
    for (let index = cursor; index < LOCAL_H3_PIPELINE_STAGES.length; index += 1) {
      if (LOCAL_H3_PIPELINE_STAGES[index] === stage) {
        matched = index;
        break;
      }
    }
    if (matched < 0) {
      return false;
    }
    cursor = matched + 1;
  }
  return true;
}

/**
 * recovered 只做形状与顺序校验后原样安装，缺失阶段重建为 pending；非法输入返回
 * 结构化错误，绝不静默修复。运行中的（running）持久化行也原样安装——调用方须先
 * 用 succeeded / failed / cancelled 事件把该阶段落到终态，不能重新开始它。
 */
function recoverRecords(
  pipelineRecords: readonly LocalH3PipelineStageRecord[],
  incoming: readonly LocalH3PipelineStageRecord[],
): LocalH3PipelineAdvanceResult {
  if (!Array.isArray(incoming) || incoming.length === 0) {
    return failure(pipelineRecords, "recovered_records_invalid", "recovered_records_empty");
  }
  for (const row of incoming) {
    const shapeError = recoveredRowShapeError(row);
    if (shapeError !== null) {
      return failure(pipelineRecords, "recovered_records_invalid", shapeError);
    }
  }
  for (const [index, row] of incoming.entries()) {
    const expected = pipelineRecords[index]?.stage;
    if (row.stage !== expected) {
      return failure(
        pipelineRecords,
        "recovered_records_out_of_order",
        `recovered_stage_${row.stage}_at_position_${index}_expected_${expected ?? "none"}`,
      );
    }
  }
  return {
    ok: true,
    records: pipelineRecords.map((record, index) => {
      const row = incoming[index];
      return row ? { ...row } : record;
    }),
  };
}

function recoveredRowShapeError(row: LocalH3PipelineStageRecord): string | null {
  if (typeof row !== "object" || row === null || Array.isArray(row)) {
    return "recovered_record_not_an_object";
  }
  if (!LOCAL_H3_PIPELINE_STAGES.includes(row.stage)) {
    return `recovered_record_unknown_stage_${String(row.stage)}`;
  }
  if (!LOCAL_H3_PIPELINE_STAGE_STATES.includes(row.state)) {
    return `recovered_record_unknown_state_${String(row.state)}`;
  }
  for (const field of ["startedAtMs", "completedAtMs"] as const) {
    const value = row[field];
    if (value !== undefined && (!Number.isFinite(value) || value < 0)) {
      return `recovered_record_invalid_${field}`;
    }
  }
  if (
    row.attemptOrdinal !== undefined &&
    (!Number.isInteger(row.attemptOrdinal) || row.attemptOrdinal < 1)
  ) {
    return "recovered_record_invalid_attempt_ordinal";
  }
  for (const field of ["outputRef", "errorCode", "errorMessage"] as const) {
    const value = row[field];
    if (value !== undefined && typeof value !== "string") {
      return `recovered_record_invalid_${field}`;
    }
  }
  if (row.state === "succeeded" && (row.outputRef === undefined || row.outputRef.length === 0)) {
    return "recovered_succeeded_missing_output_ref";
  }
  return null;
}
