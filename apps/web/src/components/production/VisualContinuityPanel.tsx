"use client";

import { useConfirm } from "@/components/ConfirmDialog";
import { api, requestJson } from "@/lib/api";
import { useI18n } from "@/lib/i18n/provider";
import type {
  VisualContinuityCandidateView,
  VisualContinuityCarrierView,
  VisualContinuityItemView,
  VisualContinuityTargetKind,
} from "@/lib/server/visualContinuityView";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import {
  CARRIER_CHIP_CLASS,
  GATE_CHIP_CLASS,
  STALE_CHIP_CLASS,
  carrierLabelName,
  codeText,
  gateStatusLabelName,
  selectionLabelName,
  shortFingerprint,
  staleStatusLabelName,
  visualContinuityText,
} from "./visualContinuityPresentation";

/**
 * Visual-consistency panel for the production page (T-E06-F03-036).
 *
 * It shows, per item, what the continuity owners already decided: the required
 * and optional subjects of the effective closure, the carrier each subject was
 * actually sent as (frozen snapshot), optional materials that were reduced, the
 * visual gate state, hash-based staleness with its minimal regeneration
 * frontier, and the repair entry for rows that cannot be verified. It computes
 * nothing itself — no hash, no similarity, no capacity — never regenerates
 * automatically, and never hides a failed candidate.
 */

export interface VisualContinuityActionOutcome {
  ok: boolean;
  /** Stable server code when the action failed (409 bodies carry it). */
  code?: string;
  message?: string;
}

export interface VisualContinuityActions {
  preserveIdentity(): Promise<VisualContinuityActionOutcome>;
  replaceIdentity(expectedSelectedCandidateId: string): Promise<VisualContinuityActionOutcome>;
  regenerate(): Promise<VisualContinuityActionOutcome>;
  selectCandidate(
    candidateId: string,
    options: { confirmed: boolean },
  ): Promise<VisualContinuityActionOutcome>;
}

const ASSET_KINDS: ReadonlySet<VisualContinuityTargetKind> = new Set(["asset", "derived_asset"]);

/** Stable kind tokens double as the card's kind chip. */
function kindToken(kind: VisualContinuityTargetKind): string {
  return kind;
}

function CarrierRow({ carrier }: { carrier: VisualContinuityCarrierView }) {
  const { t } = useI18n();
  const sent = carrier.sent;
  return (
    <li
      className="flex flex-wrap items-center gap-x-2 gap-y-1 break-words text-xs text-zinc-300"
      data-carrier={carrier.carrier}
      data-required={carrier.required ? "true" : "false"}
      data-material-id={carrier.materialId}
    >
      <span className={`chip ${CARRIER_CHIP_CLASS[carrier.carrier]}`}>
        {visualContinuityText(t, carrierLabelName(carrier.carrier))}
      </span>
      <span className="text-zinc-500">
        {visualContinuityText(t, carrier.required ? "required" : "optional")}
      </span>
      <span className="text-zinc-500">{carrier.semanticRole}</span>
      <code className="break-all">{carrier.materialId}</code>
      <span>
        {visualContinuityText(t, "subjects")}:{" "}
        {carrier.subjectIds.length > 0 ? carrier.subjectIds.join(", ") : "—"}
      </span>
      {sent && (
        <span className="text-zinc-400">
          {visualContinuityText(t, "carrier")}: {sent.providerRole ?? sent.semanticRole}
          {" · "}
          <code>{shortFingerprint(sent.contentHash)}</code>
        </span>
      )}
      {carrier.reduced && (
        <span className="text-amber-300">
          {codeText(t, carrier.reductionReason ?? "reduction_reason_unrecorded")}
        </span>
      )}
    </li>
  );
}

function CandidateRow({
  candidate,
  disabled,
  pending,
  onSelect,
}: {
  candidate: VisualContinuityCandidateView;
  disabled: boolean;
  pending: boolean;
  onSelect: () => void;
}) {
  const { t } = useI18n();
  const blocked = candidate.selection === "blocked" || candidate.selection === "already_selected";
  return (
    <li
      className="flex flex-wrap items-center gap-x-2 gap-y-1 break-words border-t border-edge py-1 text-xs text-zinc-300 first:border-t-0"
      data-candidate-id={candidate.candidateId}
      data-selection={candidate.selection}
    >
      <span className={`chip ${GATE_CHIP_CLASS[candidate.gateStatus]}`}>
        {visualContinuityText(t, gateStatusLabelName(candidate.gateStatus))}
      </span>
      <code className="break-all">{candidate.candidateId}</code>
      <span className="text-zinc-500">{candidate.state}</span>
      <span className="text-zinc-500">
        {visualContinuityText(t, selectionLabelName(candidate.selection))}
      </span>
      {candidate.mode && <span className="text-zinc-500">{candidate.mode}</span>}
      {candidate.sentCarrierCount !== null && (
        <span className="text-zinc-500">
          {visualContinuityText(t, "carrier")}: {candidate.sentCarrierCount}
        </span>
      )}
      {shortFingerprint(candidate.expectedFingerprint) && (
        <span className="text-zinc-500">
          <code>{shortFingerprint(candidate.expectedFingerprint)}</code>
        </span>
      )}
      {candidate.codes.length > 0 && (
        <span className="flex flex-wrap gap-1">
          {candidate.codes.map((code) => (
            <code key={code} data-code={code} className="text-zinc-400">
              {codeText(t, code)}
            </code>
          ))}
        </span>
      )}
      <button
        type="button"
        className="btn-ghost ml-auto px-2 py-0.5 text-xs disabled:opacity-50"
        disabled={disabled || blocked || pending}
        aria-label={`${visualContinuityText(t, "selectCandidate")} ${candidate.candidateId}`}
        onClick={onSelect}
      >
        {visualContinuityText(t, "selectCandidate")}
      </button>
      {blocked && (
        <p className="w-full text-xs text-red-300" data-select-blocked={candidate.selection}>
          {visualContinuityText(t, "selectionBlocked")}
        </p>
      )}
    </li>
  );
}

/** One product item: an asset, a derived asset, a storyboard row or a video track. */
export function VisualContinuityItemCard({
  item,
  actions,
}: {
  item: VisualContinuityItemView;
  actions: VisualContinuityActions;
}) {
  const { t } = useI18n();
  const { confirm, dialog } = useConfirm();
  const [outcome, setOutcome] = useState<VisualContinuityActionOutcome | null>(null);
  const [pending, setPending] = useState<string | null>(null);
  const headingId = `visual-continuity-${item.targetKind}-${item.targetId}`;

  const run = async (tag: string, action: () => Promise<VisualContinuityActionOutcome>) => {
    setPending(tag);
    setOutcome(null);
    try {
      setOutcome(await action());
    } finally {
      setPending(null);
    }
  };

  const isAsset = ASSET_KINDS.has(item.targetKind);
  const canReplace = isAsset && item.effectiveCandidateId !== null;

  const onPreserve = () => run("preserve", () => actions.preserveIdentity());
  const onReplace = async () => {
    const expected = item.effectiveCandidateId;
    if (!expected) return;
    const accepted = await confirm({
      title: visualContinuityText(t, "replaceConfirmTitle"),
      message: `${visualContinuityText(t, "replaceConfirmMessage")}\n${item.label} · ${expected}`,
      destructive: true,
    });
    if (!accepted) return;
    await run("replace", () => actions.replaceIdentity(expected));
  };
  const onRegenerate = () => run("regenerate", () => actions.regenerate());
  const onRepair = () => run("repair", () => actions.regenerate());
  const onSelect = (candidate: VisualContinuityCandidateView) => {
    if (candidate.selection === "confirmation_required") {
      void (async () => {
        const accepted = await confirm({
          title: visualContinuityText(t, "gateHeading"),
          message: codeText(t, "visual_gate_confirmation_required"),
        });
        if (!accepted) return;
        await run("select", () =>
          actions.selectCandidate(candidate.candidateId, { confirmed: true }),
        );
      })();
      return;
    }
    void run("select", () => actions.selectCandidate(candidate.candidateId, { confirmed: false }));
  };

  return (
    <article
      className="panel min-w-0 space-y-2 p-3"
      aria-labelledby={headingId}
      data-target-kind={item.targetKind}
      data-target-id={item.targetId}
      data-gate-status={item.gateStatus}
      data-legacy={item.legacy ? "true" : "false"}
    >
      <div className="flex flex-wrap items-center gap-2">
        <h3 id={headingId} className="mr-auto min-w-0 break-words text-sm font-medium text-white">
          {item.label}
        </h3>
        <span className="chip bg-zinc-800 text-zinc-400">{kindToken(item.targetKind)}</span>
        <span
          className={`chip ${GATE_CHIP_CLASS[item.gateStatus]}`}
          data-gate-chip={item.gateStatus}
          aria-label={`${visualContinuityText(t, "gateHeading")}: ${visualContinuityText(
            t,
            gateStatusLabelName(item.gateStatus),
          )}`}
        >
          {visualContinuityText(t, gateStatusLabelName(item.gateStatus))}
        </span>
        {item.stale && (
          <span
            className={`chip ${STALE_CHIP_CLASS[item.stale.status]}`}
            data-stale-chip={item.stale.status}
          >
            {visualContinuityText(t, staleStatusLabelName(item.stale.status))}
          </span>
        )}
      </div>

      {item.legacy && (
        <p
          className="rounded border border-edge p-2 text-xs text-violet-300"
          data-legacy-note="true"
        >
          {visualContinuityText(t, "legacyNote")}
        </p>
      )}

      {item.blocked && (
        <p
          className="rounded border border-red-500/40 bg-red-950/30 p-2 text-xs text-red-200"
          role="alert"
          data-blocked-code={item.blocked.code}
        >
          <span className="font-medium">{visualContinuityText(t, "blocked")}: </span>
          <code className="break-all">{codeText(t, item.blocked.code)}</code>
          {item.blocked.detail && <span className="block break-words">{item.blocked.detail}</span>}
        </p>
      )}

      {item.closureCode && (
        <p className="text-xs text-amber-300" data-closure-code={item.closureCode}>
          <code>{codeText(t, item.closureCode)}</code>
        </p>
      )}

      {item.codes.length > 0 && (
        <ul className="flex flex-wrap gap-1" aria-label={visualContinuityText(t, "gateHeading")}>
          {item.codes.map((code) => (
            <li key={code}>
              <code data-code={code} className="chip bg-zinc-800 text-zinc-300">
                {codeText(t, code)}
              </code>
            </li>
          ))}
        </ul>
      )}

      <div className="space-y-1">
        <h4 className="text-xs font-medium text-zinc-200">
          {visualContinuityText(t, "subjects")} / {visualContinuityText(t, "carrier")}
        </h4>
        {item.carriers.length === 0 ? (
          <p className="text-xs text-zinc-500" data-carriers-empty="true">
            {visualContinuityText(t, "noCandidates")}
          </p>
        ) : (
          <ul className="space-y-1">
            {item.carriers.map((carrier) => (
              <CarrierRow key={carrier.materialId} carrier={carrier} />
            ))}
          </ul>
        )}
      </div>

      {item.uncheckedRequiredSubjectIds.length > 0 && (
        <p className="text-xs text-red-300" data-unchecked-subjects="true">
          {visualContinuityText(t, "uncheckedSubjects")}:{" "}
          {item.uncheckedRequiredSubjectIds.join(", ")}
        </p>
      )}

      <div className="space-y-1">
        <h4 className="text-xs font-medium text-zinc-200">
          {visualContinuityText(t, "reductions")}
        </h4>
        {item.reductions.length === 0 ? (
          <p className="text-xs text-zinc-500">{visualContinuityText(t, "noReductions")}</p>
        ) : (
          <ul className="space-y-1">
            {item.reductions.map((reduction) => (
              <li
                key={reduction.materialId}
                className="flex flex-wrap items-center gap-2 break-words text-xs text-amber-300"
                data-reduction-material-id={reduction.materialId}
              >
                <code className="break-all">{reduction.materialId}</code>
                <span className="text-zinc-500">{reduction.semanticRole}</span>
                <code>{codeText(t, reduction.reason ?? "reduction_reason_unrecorded")}</code>
              </li>
            ))}
          </ul>
        )}
      </div>

      {item.stale && (
        <details
          className="rounded border border-edge p-2 text-xs"
          open={item.stale.status === "stale"}
        >
          <summary className="cursor-pointer text-zinc-200">
            {visualContinuityText(t, "staleHeading")}:{" "}
            {visualContinuityText(t, staleStatusLabelName(item.stale.status))}
          </summary>
          <div className="mt-2 space-y-1 text-zinc-300">
            {item.stale.reasons.length > 0 && (
              <p className="flex flex-wrap gap-1">
                <span className="text-zinc-500">{visualContinuityText(t, "staleReasons")}:</span>
                {item.stale.reasons.map((reason) => (
                  <code key={reason} data-stale-reason={reason}>
                    {codeText(t, reason)}
                  </code>
                ))}
              </p>
            )}
            {item.stale.changedMaterialIds.length > 0 && (
              <p className="break-words" data-changed-materials="true">
                <span className="text-zinc-500">
                  {visualContinuityText(t, "changedMaterials")}:
                </span>{" "}
                <code className="break-all">{item.stale.changedMaterialIds.join(", ")}</code>
              </p>
            )}
            {item.stale.addedMaterialIds.length > 0 && (
              <p className="break-words" data-added-materials="true">
                <code className="break-all">{item.stale.addedMaterialIds.join(", ")}</code>
              </p>
            )}
            {item.stale.removedMaterialIds.length > 0 && (
              <p className="break-words" data-removed-materials="true">
                <code className="break-all">{item.stale.removedMaterialIds.join(", ")}</code>
              </p>
            )}
          </div>
        </details>
      )}

      {item.regeneration.length > 0 && (
        <div className="space-y-1" data-regeneration="true">
          <h4 className="text-xs font-medium text-zinc-200">
            {visualContinuityText(t, "regeneration")}
          </h4>
          <ul className="space-y-1">
            {item.regeneration.map((node) => (
              <li
                key={`${node.kind}:${node.id}`}
                className="flex flex-wrap items-center gap-2 break-words text-xs text-zinc-300"
              >
                <code className="break-all">
                  {node.kind}:{node.id}
                </code>
                <span className="text-zinc-500">{node.reason}</span>
                {node.materialIds.map((materialId) => (
                  <code key={materialId} className="break-all text-zinc-400">
                    {materialId}
                  </code>
                ))}
              </li>
            ))}
          </ul>
        </div>
      )}

      <details className="rounded border border-edge p-2 text-xs">
        <summary className="cursor-pointer text-zinc-200">
          {visualContinuityText(t, "candidates")}: {item.candidates.length}
        </summary>
        {item.candidates.length === 0 ? (
          <p className="mt-2 text-zinc-500">{visualContinuityText(t, "noCandidates")}</p>
        ) : (
          <ul className="mt-1">
            {item.candidates.map((candidate) => (
              <CandidateRow
                key={candidate.candidateId}
                candidate={candidate}
                disabled={pending !== null}
                pending={pending === "select"}
                onSelect={() => onSelect(candidate)}
              />
            ))}
          </ul>
        )}
      </details>

      <div className="flex flex-wrap items-center gap-2" data-actions="true">
        {isAsset && (
          <>
            <button
              type="button"
              className="btn px-2 py-1 text-xs"
              disabled={pending !== null}
              onClick={onPreserve}
              title={visualContinuityText(t, "preserveIdentity")}
            >
              {visualContinuityText(t, "preserveIdentity")}
            </button>
            <button
              type="button"
              className="btn bg-red-600 px-2 py-1 text-xs text-white hover:bg-red-500
                disabled:opacity-50"
              disabled={pending !== null || !canReplace}
              onClick={onReplace}
              title={visualContinuityText(t, "replaceIdentity")}
            >
              {visualContinuityText(t, "replaceIdentity")}
            </button>
          </>
        )}
        {!isAsset && (
          <button
            type="button"
            className="btn px-2 py-1 text-xs"
            disabled={pending !== null}
            onClick={onRegenerate}
          >
            {visualContinuityText(t, "regeneration")}
          </button>
        )}
        {item.repair.available && (
          <button
            type="button"
            className="btn-ghost px-2 py-1 text-xs"
            disabled={pending !== null || item.repair.kind === null}
            onClick={onRepair}
          >
            {visualContinuityText(t, "repairLegacy")}
          </button>
        )}
      </div>

      {outcome && !outcome.ok && (
        <p
          className="text-xs text-red-300"
          role="alert"
          data-action-error={outcome.code ?? "action_failed"}
        >
          <code className="break-all">
            {codeText(t, outcome.code ?? visualContinuityText(t, "failedAction"))}
          </code>
          {outcome.message && <span className="block break-words">{outcome.message}</span>}
        </p>
      )}

      {dialog}
    </article>
  );
}

/* ── data + actions container ────────────────────────────────────────────── */

async function submit(
  path: string,
  body: Record<string, unknown>,
  method: "POST" | "PATCH" = "POST",
): Promise<VisualContinuityActionOutcome> {
  const result = await requestJson<
    Record<string, unknown>,
    { code?: string; error?: string; message?: string }
  >(path, { method, json: body });
  if (result.ok) return { ok: true };
  const failure = result.failure.body;
  return {
    ok: false,
    code: failure?.code ?? failure?.error ?? `request_failed_${result.failure.status}`,
    ...(failure?.message ? { message: failure.message } : {}),
  };
}

/**
 * Episode-scoped panel: reads the page's current rows and renders one card per
 * item. The query key is the row projection, so switching tabs (or the rows
 * themselves) refetches exactly what is displayed.
 */
export function VisualContinuityPanel({
  projectId,
  kind,
  targetIds,
  className = "",
}: {
  projectId: string;
  kind: VisualContinuityTargetKind;
  targetIds: readonly string[];
  className?: string;
}) {
  const { t } = useI18n();
  const queryClient = useQueryClient();
  const idsKey = [...targetIds].join(",");
  const query = useQuery({
    queryKey: ["visual-continuity", projectId, kind, idsKey],
    enabled: targetIds.length > 0,
    queryFn: () =>
      api<{ items: VisualContinuityItemView[] }>(
        `/api/projects/${projectId}/visual-continuity?kind=${encodeURIComponent(kind)}` +
          `&id=${encodeURIComponent(idsKey)}`,
      ),
  });

  const invalidate = () => {
    queryClient.invalidateQueries({ queryKey: ["visual-continuity", projectId] });
    queryClient.invalidateQueries({ queryKey: ["episode-assets", projectId] });
    queryClient.invalidateQueries({ queryKey: ["assets", projectId] });
    queryClient.invalidateQueries({ queryKey: ["episode-storyboard-table", projectId] });
    queryClient.invalidateQueries({ queryKey: ["episode-tracks", projectId] });
    queryClient.invalidateQueries({ queryKey: ["tasks", projectId] });
  };

  const actionsFor = (item: VisualContinuityItemView): VisualContinuityActions => {
    const assetIds = item.targetKind === "asset" ? { assetIds: [item.targetId] } : {};
    const derivedAssetIds =
      item.targetKind === "derived_asset" ? { derivedAssetIds: [item.targetId] } : {};
    const batch = { ...assetIds, ...derivedAssetIds };
    return {
      preserveIdentity: async () => {
        const outcome = await submit(`/api/projects/${projectId}/assets/generate`, {
          ...batch,
          promptMode: "reuse",
          generationMode: "preserve_identity",
        });
        if (outcome.ok) invalidate();
        return outcome;
      },
      replaceIdentity: async (expectedSelectedCandidateId) => {
        const outcome = await submit(`/api/projects/${projectId}/assets/generate`, {
          ...batch,
          promptMode: "reuse",
          generationMode: "replace_identity",
          confirmed: true,
          expectedSelectedCandidateId,
        });
        if (outcome.ok) invalidate();
        return outcome;
      },
      regenerate: async () => {
        const outcome =
          item.targetKind === "storyboard"
            ? await submit(`/api/projects/${projectId}/storyboards/generate`, {
                storyboardIds: [item.targetId],
                promptMode: "reuse",
              })
            : item.targetKind === "video_track"
              ? await submit(`/api/projects/${projectId}/tracks/generate`, {
                  trackIds: [item.targetId],
                })
              : await submit(`/api/projects/${projectId}/assets/generate`, {
                  ...batch,
                  promptMode: "reuse",
                });
        if (outcome.ok) invalidate();
        return outcome;
      },
      selectCandidate: async (candidateId, options) => {
        const outcome = options.confirmed
          ? await submit(`/api/projects/${projectId}/media-candidates/${candidateId}/select`, {
              confirmed: true,
              actor: "user",
              reason: "page_visual_gate_confirmation",
            })
          : await submit(`/api/projects/${projectId}/media-candidates/${candidateId}`, {}, "PATCH");
        if (outcome.ok) invalidate();
        return outcome;
      },
    };
  };

  if (targetIds.length === 0) return null;
  if (query.isLoading) {
    return (
      <section
        className={`panel p-3 text-sm text-zinc-500 ${className}`}
        aria-label={t.continuityPanelAria}
      >
        {t.continuityLoading}
      </section>
    );
  }
  if (query.isError) {
    return (
      <section
        className={`panel p-3 text-sm text-red-300 ${className}`}
        aria-label={t.continuityPanelAria}
      >
        {t.continuityUnavailable}
      </section>
    );
  }

  const items = query.data?.items ?? [];
  if (items.length === 0) return null;
  return (
    <section className={`space-y-3 ${className}`} aria-label={t.continuityPanelAria}>
      <h2 className="text-sm font-medium text-white">{t.continuityTitle}</h2>
      <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
        {items.map((item) => (
          <VisualContinuityItemCard
            key={`${item.targetKind}:${item.targetId}`}
            item={item}
            actions={actionsFor(item)}
          />
        ))}
      </div>
    </section>
  );
}
