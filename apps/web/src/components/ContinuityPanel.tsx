"use client";

import { useConfirm } from "@/components/ConfirmDialog";
import { api } from "@/lib/api";
import type { Dict } from "@/lib/i18n/dictionaries";
import { useI18n } from "@/lib/i18n/provider";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { continuityFindingLabel, groupContinuityFindings } from "./continuityPresentation";

type Policy = "manual" | "none" | "inherit_previous_output";
type Enforcement = "off" | "warn" | "block_deterministic";
type AuditStatus = "pass" | "warning" | "unverifiable" | "blocked" | "unavailable";

type Binding = {
  characterAssetId: string;
  boundAssetKind: "asset" | "derived_asset";
  boundAssetId: string;
};

type Continuity = {
  policy: Policy;
  enforcement: Enforcement;
  version: number;
  bindings: Binding[];
};

type AuditItem = {
  code: string;
  status: Exclude<AuditStatus, "pass">;
  shotId?: string;
  trackId?: string;
  reason: string;
  remediation: string;
};

type Audit = { status: AuditStatus; items: AuditItem[] };

const STATUS_CLASS: Record<AuditStatus, string> = {
  pass: "bg-status-success-soft text-status-success-fg",
  warning: "bg-status-warning-soft text-status-warning-fg",
  unverifiable: "bg-status-awaiting-soft text-status-awaiting-fg",
  blocked: "bg-status-danger-soft text-status-danger-fg",
  unavailable: "bg-chip text-fg-muted",
};

const STATUS_LABEL: Record<AuditStatus, keyof Dict> = {
  pass: "continuityStatusPass",
  warning: "continuityStatusWarning",
  unverifiable: "continuityStatusUnverifiable",
  blocked: "continuityStatusBlocked",
  unavailable: "continuityStatusUnavailable",
};

/**
 * Episode continuity controls deliberately consume the server read/write owners.
 * This component presents their results only; it does not derive audit findings.
 */
export function ContinuityPanel({
  projectId,
  episodeId,
}: { projectId: string; episodeId: string }) {
  const { t } = useI18n();
  const queryClient = useQueryClient();
  const { confirm, dialog } = useConfirm();
  const key = ["continuity", projectId, episodeId] as const;
  const auditKey = ["continuity-audit", projectId, episodeId] as const;
  const [isEditing, setIsEditing] = useState(false);
  const [policy, setPolicy] = useState<Policy>("manual");
  const [enforcement, setEnforcement] = useState<Enforcement>("warn");
  const [characterAssetId, setCharacterAssetId] = useState("");
  const [boundAssetId, setBoundAssetId] = useState("");
  const [boundAssetKind, setBoundAssetKind] = useState<Binding["boundAssetKind"]>("asset");

  const continuity = useQuery({
    queryKey: key,
    queryFn: () =>
      api<{ continuity: Continuity }>(
        `/api/projects/${projectId}/episodes/${episodeId}/continuity`,
      ),
  });
  const audit = useQuery({
    queryKey: auditKey,
    queryFn: () =>
      api<{ audit: Audit }>(`/api/projects/${projectId}/episodes/${episodeId}/continuity/audit`),
  });

  useEffect(() => {
    if (!continuity.data || isEditing) return;
    setPolicy(continuity.data.continuity.policy);
    setEnforcement(continuity.data.continuity.enforcement);
  }, [continuity.data, isEditing]);

  const refresh = () => {
    queryClient.invalidateQueries({ queryKey: key });
    queryClient.invalidateQueries({ queryKey: auditKey });
  };
  const saveSettings = useMutation({
    mutationFn: () =>
      api(`/api/projects/${projectId}/episodes/${episodeId}/continuity`, {
        method: "PATCH",
        json: { policy, enforcement, expectedVersion: continuity.data?.continuity.version ?? 0 },
      }),
    onSuccess: () => {
      setIsEditing(false);
      refresh();
    },
  });
  const createBinding = useMutation({
    mutationFn: () =>
      api(`/api/projects/${projectId}/episodes/${episodeId}/continuity`, {
        method: "POST",
        json: { characterAssetId, boundAssetKind, boundAssetId },
      }),
    onSuccess: () => {
      setCharacterAssetId("");
      setBoundAssetId("");
      refresh();
    },
  });
  const deleteBinding = useMutation({
    mutationFn: (id: string) =>
      api(`/api/projects/${projectId}/episodes/${episodeId}/continuity`, {
        method: "DELETE",
        json: { characterAssetId: id },
      }),
    onSuccess: refresh,
  });

  if (continuity.isLoading || audit.isLoading)
    return <div className="panel p-3 text-sm text-zinc-500">{t.continuityLoading}</div>;
  if (continuity.isError || audit.isError) {
    return <div className="panel p-3 text-sm text-status-danger-fg">{t.continuityUnavailable}</div>;
  }

  const data = continuity.data?.continuity;
  const result = audit.data?.audit;
  if (!data || !result) return null;
  const isDirty = policy !== data.policy || enforcement !== data.enforcement;

  return (
    <section className="panel space-y-4 p-3" aria-label={t.continuityPanelAria}>
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="mr-auto text-sm font-medium text-fg-heading">{t.continuityTitle}</h2>
        <span className={`chip ${STATUS_CLASS[result.status]}`}>
          {t[STATUS_LABEL[result.status]]}
        </span>
        <button
          type="button"
          className="btn-ghost"
          onClick={() => queryClient.invalidateQueries({ queryKey: auditKey })}
        >
          {t.continuityRunAuditAgain}
        </button>
      </div>

      {(saveSettings.isError || createBinding.isError || deleteBinding.isError) && (
        <p role="alert" className="text-sm text-status-danger-fg">
          {t.operationFailed}
        </p>
      )}
      <div className="grid gap-3 sm:grid-cols-2">
        <label className="space-y-1 text-xs text-fg-muted">
          {t.continuityEpisodePolicy}
          <select
            className="input w-full"
            value={policy}
            onChange={(event) => {
              setIsEditing(true);
              setPolicy(event.target.value as Policy);
            }}
          >
            <option value="manual">{t.continuityPolicyManual}</option>
            <option value="none">{t.continuityPolicyNone}</option>
            <option value="inherit_previous_output">
              {t.continuityPolicyInheritPreviousOutput}
            </option>
          </select>
        </label>
        <label className="space-y-1 text-xs text-fg-muted">
          {t.continuityAuditEnforcement}
          <select
            className="input w-full"
            value={enforcement}
            onChange={(event) => {
              setIsEditing(true);
              setEnforcement(event.target.value as Enforcement);
            }}
          >
            <option value="off">{t.continuityEnforcementOff}</option>
            <option value="warn">{t.continuityEnforcementWarn}</option>
            <option value="block_deterministic">{t.continuityEnforcementBlockDeterministic}</option>
          </select>
        </label>
      </div>
      <button
        type="button"
        className="btn-primary"
        disabled={!isDirty || saveSettings.isPending}
        onClick={() => saveSettings.mutate()}
      >
        {t.continuitySavePolicy}
      </button>

      <div className="space-y-2 border-t border-line pt-3">
        <h3 className="text-sm font-medium text-fg-heading">{t.continuityCharacterBindings}</h3>
        {data.bindings.length === 0 ? (
          <p className="text-xs text-fg-subtle">{t.continuityNoCharacterBindings}</p>
        ) : (
          data.bindings.map((binding) => (
            <div
              key={binding.characterAssetId}
              className="flex items-center gap-2 text-xs text-fg-muted"
            >
              <span className="truncate">
                {binding.characterAssetId} → {binding.boundAssetKind}:{binding.boundAssetId}
              </span>
              <button
                type="button"
                className="btn-ghost ml-auto text-status-danger-fg"
                disabled={deleteBinding.isPending}
                onClick={async () => {
                  if (
                    await confirm({
                      title: t.continuityRemoveBindingTitle,
                      message: t.continuityRemoveBindingMessage,
                      confirmLabel: t.continuityRemoveBindingAction,
                      destructive: true,
                    })
                  )
                    deleteBinding.mutate(binding.characterAssetId);
                }}
              >
                {t.continuityRemoveBindingAction}
              </button>
            </div>
          ))
        )}
        <div className="grid gap-2 sm:grid-cols-3">
          <input
            className="input"
            value={characterAssetId}
            onChange={(event) => setCharacterAssetId(event.target.value)}
            placeholder={t.continuityCharacterAssetIdPlaceholder}
          />
          <select
            className="input"
            value={boundAssetKind}
            onChange={(event) => setBoundAssetKind(event.target.value as Binding["boundAssetKind"])}
          >
            <option value="asset">{t.continuityBaseAsset}</option>
            <option value="derived_asset">{t.continuityDerivedAsset}</option>
          </select>
          <input
            className="input"
            value={boundAssetId}
            onChange={(event) => setBoundAssetId(event.target.value)}
            placeholder={t.continuityBoundAssetIdPlaceholder}
          />
        </div>
        <button
          type="button"
          className="btn-ghost"
          disabled={!characterAssetId.trim() || !boundAssetId.trim() || createBinding.isPending}
          onClick={() => createBinding.mutate()}
        >
          {t.continuitySaveBinding}
        </button>
      </div>

      <div className="space-y-2 border-t border-line pt-3">
        <h3 className="text-sm font-medium text-fg-heading">{t.continuityAuditFindings}</h3>
        {result.status === "pass" ? (
          <p className="text-xs text-status-success-fg">{t.continuityAllChecksPassed}</p>
        ) : (
          groupContinuityFindings(result.items).map(({ key, item, items }) => (
            <div key={key} className="rounded-lg border border-line p-2 text-xs">
              <div className="flex items-center gap-2">
                <span className={`chip ${STATUS_CLASS[item.status]}`}>
                  {t[STATUS_LABEL[item.status]]}
                </span>
                <span className="text-fg-muted">
                  {t.uiContinuityObjects}: {items.length}
                </span>
              </div>
              <p className="mt-1 text-fg">{continuityFindingLabel(t, item.code)}</p>
              <details className="mt-2">
                <summary className="cursor-pointer text-fg-muted">{t.uiTechnicalDetails}</summary>
                <ul className="mt-2 max-h-48 space-y-2 overflow-y-auto break-words">
                  {items.map((finding, index) => (
                    <li key={`${finding.shotId ?? ""}:${finding.trackId ?? ""}:${index}`}>
                      <code>{finding.code}</code> · {finding.shotId ?? finding.trackId ?? "—"}
                      <p>{finding.reason}</p>
                      <p>
                        {t.continuityRemediationLabel}: {finding.remediation}
                      </p>
                    </li>
                  ))}
                </ul>
              </details>
            </div>
          ))
        )}
      </div>
      {dialog}
    </section>
  );
}
