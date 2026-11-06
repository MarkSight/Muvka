"use client";

/**
 * 供应商试生成控制台（docs/designs/2026-11-05-模型专属参数与配音剪辑.md D-1213）：
 * 个人连接模型行的付费试生成按钮、二次确认弹窗与历史记录折叠面板。
 *
 * 约束：
 * - 仅个人连接、必须先通过连接测试并保存、必须勾选可能收费确认。
 * - 全过程只用既有 token（无裸色值，Dark / Light 各自提供）。
 */
import { api } from "@/lib/api";
import { interpolateMessage } from "@/lib/i18n/interpolate";
import { useI18n } from "@/lib/i18n/provider";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { AlertTriangle, ChevronDown, ChevronRight, Copy, FlaskConical, X } from "lucide-react";
import type React from "react";
import { useState } from "react";

export interface RedactedExchange {
  seq: number;
  phase: string;
  method: string;
  url: string;
  status: number;
  durationMs: number;
  request: { headers: Record<string, string>; body: unknown };
  response: { headers: Record<string, string>; body: unknown };
}

export interface ProviderTrialView {
  id: string;
  modelName: string;
  kind: "image" | "video" | "tts";
  state: "queued" | "running" | "succeeded" | "failed" | "cancelled";
  createdAt: number;
  startedAt: number | null;
  finishedAt: number | null;
  requestParams: Record<string, unknown>;
  exchanges: RedactedExchange[];
  omittedExchanges: number;
  result: { url: string; mediaType: string } | null;
  error: { code: string; detail: string | null } | null;
}

/** 试生成入口次级按钮（放在连接模型行测试按钮旁） */
export function ProviderTrialButton({
  dirty,
  lastTestOk,
  enabled,
  hasActiveTrial,
  onClick,
  modelName,
}: {
  dirty: boolean;
  lastTestOk: boolean | null | undefined;
  enabled: boolean;
  hasActiveTrial: boolean;
  onClick: () => void;
  modelName?: string;
}) {
  const { t } = useI18n();

  let disabledReason: string | null = null;
  if (dirty) {
    disabledReason =
      (t as Record<string, string>)["settings.connectionTrial.needsSave"] ??
      "Save connection first";
  } else if (lastTestOk !== true) {
    disabledReason =
      (t as Record<string, string>)["settings.connectionTrial.needsTest"] ??
      "Complete connection test first";
  } else if (!enabled) {
    disabledReason = (t as Record<string, string>).connectionsModelEnable ?? "Enable model first";
  }

  const disabled = Boolean(disabledReason) || hasActiveTrial;
  const label = (t as Record<string, string>)["settings.connectionTrial.run"] ?? "Run Trial";

  return (
    <button
      type="button"
      className="btn-ghost h-7 w-7 p-0"
      disabled={disabled}
      title={disabledReason ?? label}
      aria-label={modelName ? `${label} ${modelName}` : label}
      onClick={onClick}
    >
      <FlaskConical size={13} aria-hidden="true" />
    </button>
  );
}

/** 试生成二次确认对话框（DESIGN §5.6 宽 460，带表单） */
export function ProviderTrialDialog({
  open,
  onClose,
  onConfirm,
  modelName,
  kind,
  providerId,
  loading = false,
}: {
  open: boolean;
  onClose: () => void;
  onConfirm: (prompt?: string) => void;
  modelName: string;
  kind: "image" | "video" | "tts";
  providerId: string;
  loading?: boolean;
}) {
  const { t } = useI18n();
  const [acknowledged, setAcknowledged] = useState(false);
  const [prompt, setPrompt] = useState("");

  if (!open) return null;

  const title =
    (t as Record<string, string>)["settings.connectionTrial.confirmTitle"] ?? "Run a paid trial?";
  const warningText =
    (t as Record<string, string>)["settings.connectionTrial.chargeWarning"] ??
    "Sends one real generation request with your own key. The provider may charge you. Platform credits are not used.";
  const videoSlowHint =
    kind === "video"
      ? ((t as Record<string, string>)["settings.connectionTrial.videoSlowHint"] ??
        "Video generation may take several minutes.")
      : null;
  const acknowledgeLabel =
    (t as Record<string, string>)["settings.connectionTrial.acknowledge"] ??
    "I understand the provider may charge for this request";
  const confirmActionLabel =
    (t as Record<string, string>)["settings.connectionTrial.confirmAction"] ?? "Run Paid Trial";
  const cancelLabel = (t as Record<string, string>).commonCancel ?? "Cancel";
  const promptLabel =
    (t as Record<string, string>)["settings.connectionTrial.promptLabel"] ??
    "Test prompt (optional)";

  const handleSubmit = (event: React.FormEvent) => {
    event.preventDefault();
    if (!acknowledged || loading) return;
    onConfirm(prompt.trim() || undefined);
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4"
      style={{ background: "var(--mal-media-scrim)" }}
    >
      <div
        className="w-full max-w-[460px] rounded-xl border border-line bg-panel p-5 shadow-modal text-12 text-fg"
        // biome-ignore lint/a11y/useSemanticElements: 沿用自定义遮罩弹窗结构
        role="dialog"
        aria-modal="true"
        aria-labelledby="trial-dialog-title"
      >
        <div className="flex items-center justify-between pb-3 border-b border-line">
          <h3 id="trial-dialog-title" className="text-14 font-semibold text-fg">
            {title}
          </h3>
          <button
            type="button"
            className="btn-ghost h-6 w-6 p-0 text-fg-muted hover:text-fg"
            onClick={onClose}
            aria-label={cancelLabel}
          >
            <X size={14} />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="mt-4 space-y-4">
          <div className="space-y-1 rounded-lg border border-line bg-surface p-3 text-11">
            <div className="flex justify-between">
              <span className="text-fg-subtle">Provider:</span>
              <span className="font-mono text-fg">{providerId}</span>
            </div>
            <div className="flex justify-between">
              <span className="text-fg-subtle">Model:</span>
              <span className="font-mono text-fg">{modelName}</span>
            </div>
            <div className="flex justify-between">
              <span className="text-fg-subtle">Kind:</span>
              <span className="font-medium text-fg uppercase">{kind}</span>
            </div>
          </div>

          <div className="space-y-1">
            <label
              htmlFor="trial-prompt-input"
              className="block text-11 font-medium text-fg-subtle"
            >
              {promptLabel}
            </label>
            <input
              id="trial-prompt-input"
              type="text"
              maxLength={500}
              className="input w-full"
              value={prompt}
              placeholder="e.g. A serene mountain landscape"
              onChange={(e) => setPrompt(e.target.value)}
            />
          </div>

          {/* 警示块：--mal-status-warning-soft 底 + --mal-status-warning-fg 文字 */}
          <div
            className="flex items-start gap-2.5 rounded-lg p-3 text-11"
            style={{
              background: "var(--mal-status-warning-soft)",
              color: "var(--mal-status-warning-fg)",
            }}
          >
            <AlertTriangle size={15} className="shrink-0 mt-0.5" />
            <div className="space-y-1">
              <p>{warningText}</p>
              {videoSlowHint && <p className="font-medium">{videoSlowHint}</p>}
            </div>
          </div>

          <label className="flex items-start gap-2 cursor-pointer text-12 select-none">
            <input
              type="checkbox"
              className="checkbox mt-0.5"
              checked={acknowledged}
              onChange={(e) => setAcknowledged(e.target.checked)}
            />
            <span>{acknowledgeLabel}</span>
          </label>

          <div className="flex justify-end gap-2 pt-2 border-t border-line">
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              // biome-ignore lint/a11y/noAutofocus: DESIGN §5.6 / D-1213 明确要求焦点默认在取消按钮
              autoFocus
              onClick={onClose}
              disabled={loading}
            >
              {cancelLabel}
            </button>
            <button
              type="submit"
              className="btn btn-primary btn-sm"
              disabled={!acknowledged || loading}
            >
              {loading ? "..." : confirmActionLabel}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

/** 试生成记录面板（连接卡片下方折叠区） */
export function ProviderTrialHistory({
  providerConfigId,
}: {
  providerConfigId: string;
}) {
  const { t } = useI18n();
  const queryClient = useQueryClient();
  const [expanded, setExpanded] = useState(false);
  const [openExchangeId, setOpenExchangeId] = useState<string | null>(null);

  const trialsQ = useQuery({
    queryKey: ["provider-trials", providerConfigId],
    queryFn: () =>
      api<{ trials: ProviderTrialView[] }>(`/api/me/providers/${providerConfigId}/trials`),
    enabled: expanded,
  });

  const cancelMutation = useMutation({
    mutationFn: (trialId: string) =>
      api(`/api/me/provider-trials/${trialId}/cancel`, { method: "POST" }),
    onSuccess: () => {
      queryClient.invalidateQueries({
        queryKey: ["provider-trials", providerConfigId],
      });
    },
  });

  const trials = trialsQ.data?.trials ?? [];
  const historyTitle =
    (t as Record<string, string>)["settings.connectionTrial.history"] ?? "Trial Records";
  const exchangesLabel =
    (t as Record<string, string>)["settings.connectionTrial.exchanges"] ?? "Requests and Responses";

  return (
    <div className="mt-3 rounded-lg border border-line bg-panel">
      <button
        type="button"
        className="flex w-full items-center justify-between p-2.5 text-12 font-medium text-fg hover:bg-surface rounded-lg"
        onClick={() => setExpanded((v) => !v)}
      >
        <span className="flex items-center gap-1.5">
          <FlaskConical size={13} className="text-fg-subtle" />
          <span>{historyTitle}</span>
          {trials.length > 0 && <span className="text-11 text-fg-muted">({trials.length})</span>}
        </span>
        {expanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
      </button>

      {expanded && (
        <div className="p-3 border-t border-line space-y-3">
          {trialsQ.isLoading ? (
            <p className="text-11 text-fg-muted">Loading...</p>
          ) : trials.length === 0 ? (
            <p className="text-11 text-fg-muted">No trials yet.</p>
          ) : (
            trials.map((trial) => {
              const errorDictKey = `settings.connectionTrial.error.${trial.error?.code}`;
              const errorMessage =
                (t as Record<string, string>)[errorDictKey] ?? trial.error?.code ?? "";

              return (
                <div
                  key={trial.id}
                  className="rounded-lg border border-line bg-surface p-2.5 space-y-2 text-11"
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <span className="font-mono font-medium text-fg">{trial.modelName}</span>
                      <span className="chip uppercase text-10">{trial.kind}</span>
                      <span
                        className={`chip text-10 ${
                          trial.state === "succeeded"
                            ? "bg-accent-soft text-accent-fg"
                            : trial.state === "failed"
                              ? "bg-status-danger-soft text-status-danger"
                              : "bg-surface text-fg-muted"
                        }`}
                      >
                        {trial.state}
                      </span>
                    </div>
                    {trial.state === "running" && (
                      <button
                        type="button"
                        className="btn btn-secondary btn-xs text-10"
                        onClick={() => cancelMutation.mutate(trial.id)}
                        disabled={cancelMutation.isPending}
                      >
                        {(t as Record<string, string>)["settings.connectionTrial.cancel"] ??
                          "Cancel"}
                      </button>
                    )}
                  </div>

                  {trial.error && (
                    <div className="text-status-danger text-11 space-y-0.5">
                      <p className="font-medium">{errorMessage}</p>
                      {trial.error.detail && (
                        <p className="text-fg-muted font-mono break-all text-10">
                          {trial.error.detail}
                        </p>
                      )}
                    </div>
                  )}

                  {trial.result && (
                    <div className="mt-1">
                      <a
                        href={trial.result.url}
                        target="_blank"
                        rel="noreferrer"
                        className="text-accent underline text-11"
                      >
                        View result media ({trial.result.mediaType})
                      </a>
                    </div>
                  )}

                  {/* 交换摘要 */}
                  {trial.exchanges && trial.exchanges.length > 0 && (
                    <div className="mt-1">
                      <button
                        type="button"
                        className="flex items-center gap-1 text-fg-muted hover:text-fg text-10"
                        onClick={() =>
                          setOpenExchangeId((id) => (id === trial.id ? null : trial.id))
                        }
                      >
                        {openExchangeId === trial.id ? (
                          <ChevronDown size={12} />
                        ) : (
                          <ChevronRight size={12} />
                        )}
                        <span>{exchangesLabel}</span>
                      </button>
                      {openExchangeId === trial.id && (
                        <pre
                          className="mt-1 max-h-48 overflow-auto rounded-lg p-2 text-10 font-mono"
                          style={{ background: "var(--mal-surface)" }}
                        >
                          {JSON.stringify(trial.exchanges, null, 2)}
                          {trial.omittedExchanges > 0 && (
                            <div className="text-fg-subtle pt-1">
                              {interpolateMessage(
                                (t as Record<string, string>)["settings.connectionTrial.omitted"] ??
                                  "… {count} omitted …",
                                { count: trial.omittedExchanges },
                              )}
                            </div>
                          )}
                        </pre>
                      )}
                    </div>
                  )}
                </div>
              );
            })
          )}
        </div>
      )}
    </div>
  );
}

/** 组合面板组件 */
export function ProviderTrialPanel({
  providerConfigId,
}: {
  providerConfigId: string;
}) {
  return <ProviderTrialHistory providerConfigId={providerConfigId} />;
}
