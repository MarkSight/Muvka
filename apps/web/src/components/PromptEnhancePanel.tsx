"use client";

/**
 * 单个提示词字段的「增强」面板：生成条 + 候选流 + 提交前 diff 三段拼在一起。
 *
 * UI owner：增强入口的组合与错误行；生成条的控件归 `GenerationBar`，diff 归 `PromptDiffReview`。
 * 数据通道：`usePromptEnhancement`（`lib/client/usePromptEnhancement.ts`）持有候选流与写回，
 * 本组件只把 props 转发进去；`commitPrompt` 由调用方提供，是唯一的落库出口。
 * 本处不持有提示词模板（模板归 `promptGeneration`）；生成调用与预算在 hook 与生成条里。
 * 渲染状态：idle（只有生成条）、generating（diff 显示实时预览）、ready（逐段勾选）、error（错误行）。
 * 副作用：接受候选时经 `enhance.accept` 写回并触发调用方给的失效键；记忆与历史的写入在 hook 内完成。
 * 响应式：纵向堆叠，无断点分支；无自有动画（转圈在 `PromptDiffReview` 里）。
 * 行为契约见 `docs/designs/2026-08-12-提示词可控编辑与增强.md`（D-002 默认值、D-005 `reviewMode`、D-014 历史）。
 */

import { usePromptEnhancement } from "@/lib/client/usePromptEnhancement";
import { useI18n } from "@/lib/i18n/provider";
import type { PromptTargetKind } from "@markartland/shared";
import {
  GenerationBar,
  type GenerationBarModelOption,
  type GenerationCapabilities,
} from "./GenerationBar";
import { PromptDiffReview, type PromptDiffStatus } from "./PromptDiffReview";

/**
 * 渲染增强面板。
 *
 * `commitPrompt` 的失败由调用方处理（hook 侧把错误放进 `enhance.error`），本组件不 catch；
 * 只有 hook 处于 generating/ready 时才挂 diff，error 时上面单独出一行错误提示。
 */
export function PromptEnhancePanel({
  projectId,
  target,
  value,
  models,
  defaultModelRef,
  capabilities,
  commitPrompt,
  invalidateKeys,
}: {
  projectId: string;
  target: { kind: PromptTargetKind; id: string };
  value: string;
  models: GenerationBarModelOption[];
  defaultModelRef: string;
  capabilities: GenerationCapabilities | null;
  commitPrompt: (finalText: string) => Promise<void>;
  invalidateKeys?: unknown[][];
}) {
  const { t } = useI18n();
  const enhance = usePromptEnhancement({
    projectId,
    target,
    value,
    commitPrompt,
    invalidateKeys,
  });

  // hook 的四态映射到 diff 的两态：error/idle 不挂 diff，错误单独在下面出提示。
  const diffStatus: PromptDiffStatus | null =
    enhance.status === "generating" ? "generating" : enhance.status === "ready" ? "ready" : null;

  return (
    <div className="space-y-2">
      <GenerationBar
        projectId={projectId}
        target={target}
        value={value}
        models={models}
        defaultModelRef={defaultModelRef}
        capabilities={capabilities}
        onSubmit={enhance.submit}
        onApplyText={(text) => void commitPrompt(text)}
      />
      {enhance.status === "error" && (
        <p className="text-12 text-status-danger-fg">{enhance.error ?? t.operationFailed}</p>
      )}
      {diffStatus && (
        <PromptDiffReview
          before={value}
          after={enhance.after}
          status={diffStatus}
          onAccept={(finalText) => void enhance.accept(finalText)}
          onDiscard={enhance.discard}
        />
      )}
    </div>
  );
}
