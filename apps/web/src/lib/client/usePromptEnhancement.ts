/**
 * 提示词「增强」的候选闭环：提交一次 `reviewMode` 生成，跟着候选流走，用户接受时才经调用方的
 * 写回钩子落库。
 *
 * 设计来源 `docs/designs/2026-08-12-提示词可控编辑与增强.md`（D-004～D-009、D-014、D-020、D-023）。
 * 数据通道：`GenerationBar` 提交 → `POST /api/projects/<projectId>/prompts/generate` 建任务 →
 * worker 把候选推进 `prompt_review:<kind>:<id>` 流 → `useGenerationStream` 订阅 → 本 hook 状态机。
 * 隔离键：`prompt_review:<kind>:<id>`，同一项目下不同目标各订阅各的；候选态不持久化，任务结束或
 * 离开页面后自然消失，数据库才是事实来源。
 * 清理：流的订阅由 `useGenerationStream` 在卸载时退订，流本身归项目级 `GenerationStreamProvider`；
 * 候选、快照与提交参数是组件内状态，切项目（布局重建）后重置。
 * LLM 侧：本 hook 只建任务，不解析模型、不调 LLM、不持有提示词模板。模型解析在服务端
 * （全局默认绑定 → 首个启用 provider，无项目级层，见
 * `docs/fixlog/20260622-模型解析折叠为单一全局默认.md`）；输出上限、超时与 `AbortSignal` 也都在
 * 服务端任务里。请求只把生成条选中的模型当 `authoringModel` 传过去，null 表示用服务端解析结果。
 */

import type { GenerationBarSubmission } from "@/components/GenerationBar";
import { api } from "@/lib/api";
import type { PromptTargetKind } from "@markartland/shared";
import { joinNegativeSegment } from "@markartland/shared";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { pushHistory } from "./genBarHistory";
import { writeGenerationBarMemory } from "./generationBarState";
import { useGenerationStream } from "./generationStream";
import type { ReviewStatus } from "./promptReviewState";

/** 被增强的字段：种类决定流键前缀与写回端点，id 是该对象的服务端 id。 */
export interface PromptEnhancementTarget {
  kind: PromptTargetKind;
  id: string;
}

/** 调用方要给全的信息：目标、当前值、写回钩子，以及成功后要失效的查询。 */
export interface PromptEnhancementOptions {
  projectId: string;
  target: PromptEnhancementTarget;
  /** 字段当前值；既当 D-009 的 before 快照，也参与负面提示词拼接。 */
  value: string;
  /** 把用户接受的文本写回去；由调用方提供（通常是既有 PATCH owner），允许抛错。 */
  commitPrompt: (finalText: string) => Promise<void>;
  /** 写回成功后要失效的 react-query key 列表。 */
  invalidateKeys?: unknown[][];
  /** D-023：上一次提交要的输出语言（译文预览）；提交未带时用它兜底。 */
  translateTo?: "en" | "zh" | null;
}

interface ReviewSliceView {
  status: ReviewStatus;
  /** 流里已经积累的候选文本。 */
  after: string;
  /** 失败原因，仅 error 状态有值。 */
  error: string | null;
}

/**
 * 把实时流切片映射到评审状态机，纯函数便于直接测。
 *
 * 没有切片返回 null，调用方保持现状（继续 idle）；`done` 一律进 ready，哪怕文本为空；
 * `error` 进 error 并带上原因，缺省 `generation_failed`；其余按生成中处理，透传已积累的文本。
 */
export function reviewSliceView(
  slice: { status: string; text: string; error?: string } | null,
): ReviewSliceView | null {
  if (!slice) return null;
  if (slice.status === "error") {
    return { status: "error", after: slice.text, error: slice.error ?? "generation_failed" };
  }
  if (slice.status === "done") {
    return { status: "ready", after: slice.text, error: null };
  }
  return { status: "generating", after: slice.text, error: null };
}

/** D-020：接受前把非空负面提示词拼进正文；留空时原样返回，不生成空段。 */
export function applyNegativePrompt(finalText: string, negativePrompt: string): string {
  return negativePrompt.trim() ? joinNegativeSegment(finalText, negativePrompt) : finalText;
}

/**
 * 单个提示词字段的增强流程：提交候选生成、订阅候选流、接受时写回。
 *
 * 状态迁移：提交成功后 reviewMode 路径进 generating，候选经流到齐进 ready（用户可改文本后接受）；
 * 直写路径直接回 idle，由页面自行失效查询。写回失败留在 error 且保留候选，用户可以重试接受；
 * `discard` 丢弃候选且不写库。
 * 记忆与历史只在写回成功后写（D-002 / D-014），失败不改用户的默认参数。
 * `beforeSnapshot` 是提交候选时的字段值，暴露给调用方备用；`streamKey` 暴露出来便于外部排障。
 */
export function usePromptEnhancement({
  projectId,
  target,
  value,
  commitPrompt,
  invalidateKeys,
  translateTo,
}: PromptEnhancementOptions) {
  const queryClient = useQueryClient();
  // 与 worker 的发布点同一个键模板：服务端 reviewMode 分支按 target 组键推候选。
  const streamKey = `prompt_review:${target.kind}:${target.id}`;
  const slice = useGenerationStream(streamKey);
  const [status, setStatus] = useState<ReviewStatus>("idle");
  const [after, setAfter] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [beforeSnapshot, setBeforeSnapshot] = useState<string>("");
  // 最近一次提交的参数：接受时要拿它拼负面提示词，成功后还要写记忆与历史。
  const [lastParams, setLastParams] = useState<GenerationBarSubmission | null>(null);

  // 只有走过候选路径（有 lastParams）才让流驱动状态机；否则直写路径的残留切片会把状态翻成 ready。
  useEffect(() => {
    if (!lastParams) return;
    const view = reviewSliceView(slice);
    if (!view) return;
    if (view.status === "ready") {
      setStatus("ready");
      setAfter(view.after);
      setError(null);
    } else if (view.status === "error") {
      setStatus("error");
      setError(view.error);
      setAfter("");
    } else {
      setStatus("generating");
      setAfter(view.after);
      setError(null);
    }
  }, [slice, lastParams]);

  // 每次提交都新建一个任务：请求只带目标、模式与用户选的模型；`authoringModel` 为空表示交给服务端解析。
  const submitMutation = useMutation({
    mutationFn: (submission: GenerationBarSubmission) =>
      api(`/api/projects/${projectId}/prompts/generate`, {
        method: "POST",
        json: {
          target: { kind: target.kind, id: target.id },
          mode: "generate",
          reviewMode: submission.reviewMode,
          translateTo: submission.translateTo ?? translateTo ?? null,
          authoringModel: submission.params.modelRef || null,
        },
      }),
    onSuccess: (_data, submission) => {
      if (submission.reviewMode) {
        // 候选经流回来，接受之前一次库都不写。
        setBeforeSnapshot(value);
        setLastParams(submission);
        setStatus("generating");
      } else {
        // 直写路径：写入由任务自己做，这里只让调用方的查询失效。
        setStatus("idle");
        setLastParams(null);
        for (const key of invalidateKeys ?? []) queryClient.invalidateQueries({ queryKey: key });
      }
    },
    // 提交失败就进错误态并清掉候选参数：没有候选可接受，重试要走重新提交。
    onError: (submitError: unknown) => {
      setStatus("error");
      setError(submitError instanceof Error ? submitError.message : "generation_failed");
      setLastParams(null);
    },
  });

  /**
   * 接受候选：拼上负面提示词后写回（唯一落库出口是调用方的 `commitPrompt`）。
   *
   * 写回成功才写记忆与历史，并失效调用方给的键；失败留在 error 且不清 `lastParams`，
   * 用户可以再点一次接受。没有候选参数（没走过候选路径）时直接返回，不误写。
   */
  const accept = async (finalText: string) => {
    if (!lastParams) return;
    const negative = lastParams.params.negativePrompt;
    const textToCommit = applyNegativePrompt(finalText, negative);
    try {
      await commitPrompt(textToCommit);
      const p = lastParams.params;
      writeGenerationBarMemory(projectId, target.kind, {
        aspect: p.aspect,
        durationOrCount: p.durationOrCount,
        modelRef: p.modelRef,
        candidateCount: p.candidateCount,
        enhanceMode: p.enhanceMode,
        negativePromptEnabled: Boolean(p.negativePrompt),
      });
      pushHistory(projectId, target.kind, textToCommit);
      for (const key of invalidateKeys ?? []) queryClient.invalidateQueries({ queryKey: key });
      setStatus("idle");
      setLastParams(null);
      setAfter("");
    } catch (commitError) {
      setStatus("error");
      setError(commitError instanceof Error ? commitError.message : "commit_failed");
    }
  };

  // 丢弃候选：回到 idle 并清掉候选与错误；不写库，也不动字段当前值。
  const discard = () => {
    setStatus("idle");
    setLastParams(null);
    setAfter("");
    setError(null);
  };

  return {
    streamKey,
    status,
    after,
    error,
    beforeSnapshot,
    submit: submitMutation.mutate,
    submitPending: submitMutation.isPending,
    accept,
    discard,
  };
}
