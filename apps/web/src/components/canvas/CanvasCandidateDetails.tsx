"use client";

/**
 * 画布节点的候选详情：挑一个候选，把它生成时用的提示词与当前提示词并排对比，可接受后覆盖。
 *
 * 数据通道：候选数组与当前提示词都是 props；`onApply` 把用户接受的文本交回调用方写入，
 *   本组件不发请求、不落库。
 * 边界：只做历史提示词的对比与接受；候选的展示、切换与选中状态在调用方与候选条。
 * 状态：没有候选时整体返回 null；选了候选但取不到历史提示词时显示「无快照」；
 *   取到才渲染 `PromptDiffReview`。
 * 响应式：不分档，随检查器面板宽度收缩。
 * 动画：无。
 */
import type { MediaCandidate } from "@/components/MediaCandidateStrip";
import { PromptDiffReview } from "@/components/PromptDiffReview";
import { useI18n } from "@/lib/i18n/provider";
import { useState } from "react";

/**
 * 指令改图的来源候选：当前选中、成功且有文件的图片候选；没有则 null（入口按钮据此禁用）。
 * 精修路由按候选 id 取来源，所以「改的是哪张图」只认已采用的那张，不猜最新一张。
 */
export function refineEditCandidate(
  candidates: MediaCandidate[] | undefined,
): MediaCandidate | null {
  return (
    candidates?.find(
      (candidate) =>
        candidate.selected &&
        candidate.state === "succeeded" &&
        !!candidate.filePath &&
        (candidate.mediaKind ?? "image") === "image",
    ) ?? null
  );
}

/** 标记重绘（无标记文件）的精修请求体：`spec` 只含模式、说明与模型，路由要求 multipart。 */
export function buildMarkEditForm(instruction: string, model: string | null): FormData {
  const form = new FormData();
  form.set("spec", JSON.stringify({ mode: "mark_edit", instruction, model }));
  return form;
}

/**
 * 取一个候选「当时用的提示词」：优先候选行上的 `prompt`，否则解析 `generationSnapshotRef`。
 *
 * `generationSnapshotRef` 是生成时整份快照的 JSON 文本，只认 `prompt.final` 字段；
 * 返回 null 表示没有可对比的历史提示词（字段缺失、快照损坏或结构不符）。
 * 注意空字符串会原样返回，它表示「当时确实没有提示词」，与 null 不是一回事。
 */
export function candidatePrompt(candidate: MediaCandidate): string | null {
  if (candidate.prompt != null) return candidate.prompt;
  if (!candidate.generationSnapshotRef) return null;
  try {
    const snapshot: unknown = JSON.parse(candidate.generationSnapshotRef);
    if (!snapshot || typeof snapshot !== "object" || !("prompt" in snapshot)) return null;
    const prompt = snapshot.prompt;
    return prompt &&
      typeof prompt === "object" &&
      "final" in prompt &&
      typeof prompt.final === "string"
      ? prompt.final
      : null;
  } catch {
    return null;
  }
}

/**
 * 渲染候选下拉框与提示词对比区。
 *
 * `candidateId` 为空串表示未选中任何候选；接受一个对比结果后同样清空选择，
 * 避免同一候选被重复接受。
 */
export function CanvasCandidateDetails({
  candidates,
  prompt,
  onApply,
}: {
  candidates: MediaCandidate[];
  prompt: string;
  onApply: (prompt: string) => void;
}) {
  const { t } = useI18n();
  const [candidateId, setCandidateId] = useState("");
  const candidate = candidates.find((item) => item.id === candidateId);
  if (!candidates.length) return null;
  const historical = candidate ? candidatePrompt(candidate) : null;
  return (
    <div className="space-y-2">
      <label className="block space-y-1 text-12">
        <span>{t.canvasCandidateDetails}</span>
        <select
          className="input w-full"
          value={candidateId}
          onChange={(event) => setCandidateId(event.target.value)}
        >
          <option value="">{t.canvasComparePrompt}</option>
          {candidates.map((item, index) => (
            <option key={item.id} value={item.id}>
              {index + 1} · {item.model ?? item.remoteModel ?? t.canvasUnknownModel}
              {item.selected ? " ✓" : ""}
            </option>
          ))}
        </select>
      </label>
      {candidate && (
        <>
          <p className="break-all text-10 text-fg-muted">
            {candidate.model ??
              ([candidate.remoteProviderId, candidate.remoteModel].filter(Boolean).join("::") ||
                t.canvasUnknownModel)}
          </p>
          {historical !== null ? (
            <PromptDiffReview
              before={prompt}
              after={historical}
              status="ready"
              onAccept={(value) => {
                onApply(value);
                setCandidateId("");
              }}
              onDiscard={() => setCandidateId("")}
            />
          ) : (
            <p className="text-12 text-fg-subtle">{t.canvasNoPromptSnapshot}</p>
          )}
        </>
      )}
    </div>
  );
}
