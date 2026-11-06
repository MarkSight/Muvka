/**
 * 台词识别 worker（D-810）：按块 checkpoint 逐块「规整 → 识别 → 落块 → 删 wav」，全部完成后挂回拉片。
 *
 * 持久化经注入的 `SpeechTranscriptionStore`（生产实现落在拉片命令 owner，由 worker 注册节点接线），
 * 本模块不直接写库，所以能用内存替身验证 checkpoint 语义。
 * 续跑：已 `done` 的块不重复请求；任一块失败，已完成的块保留（store 已逐块落盘）。
 * 清理：每块 wav 在落块后立即删除，任何退出路径（完成 / 失败 / 取消）都再扫一遍本次产生的文件。
 * 重试分类：`rejected` / `language_unsupported` / `audio_too_large` / `provider_missing` /
 * `target_unsupported` 不重试；`unreachable` / `response_invalid` / 规整失败可重试。
 * 不计费、不记用量：识别调用不经 `withCreditCharge`，不调用量记录（设计 §5 R-7）。
 */
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { TranscriptionError } from "@muvka/providers";
import type { TranscriptChunk } from "@muvka/shared";
import type { TaskRow } from "@muvka/tasks";
import {
  type TranscriptionChunkPlan,
  normalizeAudioChunk,
  transcribeChunk,
} from "./speechTranscription";
import type { ResolvedJobProvider } from "./workers";

/** worker 只依赖任务行的这四个字段。 */
export type SpeechTranscriptionTask = Pick<TaskRow, "id" | "projectId" | "model" | "relatedObject">;

/** 一次识别需要的拉片输入快照。 */
export interface SpeechTranscriptionInput {
  /** 参考片的宿主路径。 */
  sourcePath: string;
  /** 块 wav 的工作目录（`storage/intermediate/breakdowns/<id>/speech/`）。 */
  workDir: string;
  /** 当前块 checkpoint，含建任务时规划好的全部块。 */
  chunks: TranscriptChunk[];
  language?: string;
}

export type SpeechTranscriptionWriteResult = { ok: true } | { ok: false; code: "task_superseded" };

export interface SpeechTranscriptionStore {
  /** 拉片不存在返回 null。 */
  load(breakdownId: string): SpeechTranscriptionInput | null;
  /** 单事务写一块 `done + lines`；带过期 taskId 返回 `task_superseded`。 */
  recordChunk(
    breakdownId: string,
    taskId: string,
    chunk: TranscriptChunk,
  ): SpeechTranscriptionWriteResult;
  /** 全部块完成后把台词分配到镜头并置 `recognized`。 */
  attach(
    breakdownId: string,
    taskId: string,
    info: { providerName: string; modelName: string },
  ): SpeechTranscriptionWriteResult;
}

export interface SpeechTranscriptionDeps {
  store: SpeechTranscriptionStore;
  /** 按任务冻结的模型 ref 解析识别 provider；抛错即「provider 缺失」。 */
  resolveProvider: (modelRef: string | null) => ResolvedJobProvider;
  normalizeChunk?: typeof normalizeAudioChunk;
  transcribe?: typeof transcribeChunk;
}

/** 带稳定 `code` 的类型化失败；`retry` 固定为 false，任务中心据此不重试。 */
class SpeechTranscriptionError extends Error {
  readonly retry = { retry: false as const };

  constructor(readonly code: string) {
    super(code);
    this.name = "SpeechTranscriptionError";
  }
}

const NON_RETRYABLE = new Set([
  "transcription_rejected",
  "transcription_language_unsupported",
  "transcription_audio_too_large",
]);

/** 不重试的识别失败转成带 `retry: false` 的错误；其余原样抛出（可重试）。 */
function classify(error: unknown): unknown {
  if (error instanceof TranscriptionError && NON_RETRYABLE.has(error.code)) {
    return Object.assign(error, { retry: { retry: false as const } });
  }
  return error;
}

export async function runSpeechTranscription(
  task: SpeechTranscriptionTask,
  signal: AbortSignal,
  deps: SpeechTranscriptionDeps,
): Promise<void> {
  const target = task.relatedObject;
  if (target?.kind !== "reference_breakdown") {
    throw new SpeechTranscriptionError("transcription_target_unsupported");
  }
  let resolved: ResolvedJobProvider;
  try {
    resolved = deps.resolveProvider(task.model);
  } catch {
    throw new SpeechTranscriptionError("transcription_provider_missing");
  }
  const input = deps.store.load(target.id);
  if (!input) throw new SpeechTranscriptionError("transcription_target_unsupported");

  const normalize = deps.normalizeChunk ?? normalizeAudioChunk;
  const transcribe = deps.transcribe ?? transcribeChunk;
  const written: string[] = [];
  try {
    for (const chunk of input.chunks) {
      if (chunk.done) continue;
      if (signal.aborted) throw new DOMException("aborted", "AbortError");
      const plan: TranscriptionChunkPlan = {
        index: chunk.index,
        startMs: chunk.startMs,
        endMs: chunk.endMs,
      };
      const wavPath = join(input.workDir, `chunk-${chunk.index}.wav`);
      written.push(wavPath);
      await normalize({ sourcePath: input.sourcePath, chunk: plan, outputPath: wavPath, signal });
      let result: TranscriptChunk;
      try {
        result = await transcribe({
          resolved,
          wavPath,
          chunk: plan,
          ...(input.language !== undefined ? { language: input.language } : {}),
          signal,
        });
      } catch (error) {
        throw classify(error);
      }
      const recorded = deps.store.recordChunk(target.id, task.id, result);
      await rm(wavPath, { force: true });
      // 被更新的任务取代：本任务的结果作废，安静退出，不挂回台词。
      if (!recorded.ok) return;
    }
    const attached = deps.store.attach(target.id, task.id, {
      providerName: resolved.def.name,
      modelName: resolved.modelName,
    });
    if (!attached.ok) return;
  } finally {
    await Promise.all(
      written.flatMap((path) => [rm(path, { force: true }), rm(`${path}.part`, { force: true })]),
    );
  }
}
