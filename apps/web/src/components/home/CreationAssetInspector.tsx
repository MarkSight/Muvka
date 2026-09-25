"use client";

/**
 * Asset inspector (首页会话式生成与项目选择 D-008/D-011/D-013/D-015,
 * T-E06-F08-038).
 *
 * Right-column asset detail, purely props-driven (D-012 — the inspector owns
 * no fetch and no archive business logic):
 *   - metadata of the selected version (MediaVersionSummaryDto fields),
 *     sourceKind, audio-track and the membership scopes it lives in;
 *   - archive-to-project flow: pick a target project → request the C-008
 *     preview through `onArchivePreview` → the plan arrives via `props.preview`
 *     (new membership / no-byte-copy declaration / lineage count) → the
 *     confirm button calls `onArchiveConfirm(versionId, projectId)`. A plan
 *     with `newMembership: false` reads "已是项目资产" instead of offering a
 *     second commit;
 *   - the dangerous "remove from private assets" action is a two-step button
 *     (移除… → 确认移除？). It renders only when the parent passed the
 *     callback — no fake affordances;
 *   - the AssetPicker is injected as a slot by the Shell (D-012 tree).
 *
 * Persistence (wide column vs overlay/drawer) belongs to the Shell + CSS.
 * The DTO carries no physical paths or provider secrets, and this component
 * additionally never renders any.
 */

import { interpolateMessage } from "@/lib/i18n/interpolate";
import { useI18n } from "@/lib/i18n/provider";
import { Trash2 } from "lucide-react";
import type { ReactNode } from "react";
import { useState } from "react";
import type { AssetPickerItem, PickerProject } from "./assetPickerModel";
import {
  type ArchivePreviewState,
  type InspectorMembership,
  type RemoveConfirmState,
  archivePreviewCopy,
  canRequestPreview,
} from "./creationAssetInspectorModel";
import {
  formatByteLength,
  formatDimensions,
  formatDurationMs,
  formatMediaExtent,
  formatVersionDate,
} from "./mediaVersionFormat";

export interface CreationAssetInspectorProps {
  /** Selected version DTO; `null` renders the empty state. */
  version: AssetPickerItem | null;
  /** Scopes the version currently lives in (membership 归属). */
  memberships?: InspectorMembership[];
  /** Authorized archive targets (D-008 显式归档到项目). */
  availableProjects: PickerProject[];
  /** Controlled archive target; the parent owns it (D-012) and the plan. */
  selectedProjectId: string | null;
  onProjectChange: (projectId: string | null) => void;
  /** Parent-fetched C-008 preview plan for the current version+target. */
  preview: ArchivePreviewState | null;
  previewPending?: boolean;
  commitPending?: boolean;
  /** Parent reported a failed preview/commit call (renders an honest error). */
  archiveError?: boolean;
  onArchivePreview?: (versionId: string, projectId: string) => void;
  onArchiveConfirm?: (versionId: string, projectId: string) => void;
  /**
   * Two-step dangerous action; the parent owns the actual membership removal.
   * Absent → the section does not render at all.
   */
  onRemoveFromPrivate?: (versionId: string) => void;
  removePending?: boolean;
  /** Asset picker slot composed by the Shell (D-012). */
  picker?: ReactNode;
}

export function CreationAssetInspector(props: CreationAssetInspectorProps) {
  const { t } = useI18n();
  const version = props.version;
  const targetProjectId = props.selectedProjectId;

  const previewMatches =
    props.preview !== null &&
    version !== null &&
    props.preview.mediaVersionId === version.id &&
    props.preview.targetProjectId === targetProjectId;
  const previewCopy = previewMatches && props.preview ? archivePreviewCopy(props.preview) : null;
  const canPreview = canRequestPreview(version, targetProjectId);

  const dimensions = version ? formatDimensions(version.width, version.height) : null;
  const duration = version ? formatDurationMs(version.durationMs) : null;
  const extent = version
    ? formatMediaExtent({
        mediaKind: version.mediaKind,
        durationMs: version.durationMs,
        width: version.width,
        height: version.height,
      })
    : null;

  return (
    <section
      className="creation-inspector-panel"
      aria-label={t.creationInspectorHeading}
      data-asset-inspector="true"
    >
      {props.picker && <div className="creation-inspector-picker">{props.picker}</div>}

      {!version ? (
        <p className="creation-inspector-empty" data-inspector-empty="true">
          {t.creationInspectorEmpty}
        </p>
      ) : (
        <>
          {/* Metadata (D-013: 来源可见) — technical fields only. */}
          <div className="creation-inspector-section" data-inspector-metadata="true">
            <p className="generation-composer-field-label">{t.creationInspectorMetadataHeading}</p>
            <dl className="creation-inspector-meta">
              <div>
                <dt>{t.creationInspectorKindLabel}</dt>
                <dd className="break-words">
                  {version.mediaType}
                  {extent ? ` · ${extent}` : ""}
                </dd>
              </div>
              {dimensions && (
                <div>
                  <dt>{t.creationInspectorDimensionsLabel}</dt>
                  <dd>{dimensions}</dd>
                </div>
              )}
              {duration && (
                <div>
                  <dt>{t.creationInspectorDurationLabel}</dt>
                  <dd>{duration}</dd>
                </div>
              )}
              {version.fps !== null && (
                <div>
                  <dt>{t.creationInspectorFpsLabel}</dt>
                  <dd>{version.fps}</dd>
                </div>
              )}
              <div>
                <dt>{t.creationInspectorByteLabel}</dt>
                <dd>{formatByteLength(version.byteLength) ?? `${version.byteLength} B`}</dd>
              </div>
              <div>
                <dt>{t.creationInspectorAudioLabel}</dt>
                <dd>
                  {version.hasAudioTrack ? t.creationInspectorAudioYes : t.creationInspectorAudioNo}
                </dd>
              </div>
              {formatVersionDate(version.createdAt) && (
                <div>
                  <dt>{t.creationInspectorCreatedLabel}</dt>
                  <dd>{formatVersionDate(version.createdAt)}</dd>
                </div>
              )}
              {version.sourceKind && (
                <div>
                  <dt>{t.creationInspectorSourceLabel}</dt>
                  <dd className="break-words">{version.sourceKind}</dd>
                </div>
              )}
            </dl>
          </div>

          {(props.memberships?.length ?? 0) > 0 && (
            <div className="creation-inspector-section" data-inspector-memberships="true">
              <p className="generation-composer-field-label">
                {t.creationInspectorMembershipsLabel}
              </p>
              <ul className="creation-inspector-memberships">
                {props.memberships?.map((membership) => (
                  <li key={`${membership.scopeKind}:${membership.label}`} className="break-words">
                    {membership.scopeKind === "private"
                      ? t.assetPickerTabPrivate
                      : t.assetPickerTabProject}
                    {": "}
                    {membership.label}
                  </li>
                ))}
              </ul>
            </div>
          )}

          {/* D-008 explicit archive flow with the C-008 preview step. */}
          <div className="creation-inspector-section" data-inspector-archive="true">
            <p className="generation-composer-field-label">{t.creationInspectorArchiveHeading}</p>
            <label className="asset-picker-project-control">
              <span className="generation-composer-field-label">
                {t.creationInspectorArchiveTargetLabel}
              </span>
              <select
                aria-label={t.creationInspectorArchiveTargetLabel}
                data-archive-target="true"
                value={targetProjectId ?? ""}
                onChange={(event) => props.onProjectChange(event.target.value || null)}
              >
                <option value="">{t.creationInspectorArchiveTargetRequired}</option>
                {props.availableProjects.map((project) => (
                  <option key={project.id} value={project.id}>
                    {project.name}
                  </option>
                ))}
              </select>
            </label>

            {props.onArchivePreview && (
              <button
                type="button"
                className="creation-inspector-archive-preview"
                data-archive-preview="true"
                disabled={!canPreview || props.previewPending === true}
                onClick={() => {
                  if (version && targetProjectId)
                    props.onArchivePreview?.(version.id, targetProjectId);
                }}
              >
                {t.creationInspectorArchivePreviewButton}
              </button>
            )}

            {props.archiveError && (
              <p
                className="creation-inspector-archive-error break-words text-status-danger-fg"
                role="alert"
                data-archive-error="true"
              >
                {t.creationInspectorArchiveFailed}
              </p>
            )}

            {previewCopy && props.preview && (
              <div
                className="creation-inspector-archive-plan"
                data-archive-plan={previewCopy.status}
              >
                <p className="break-words">
                  {previewCopy.status === "new"
                    ? t.creationInspectorArchiveNewMembership
                    : t.creationInspectorArchiveExisting}
                </p>
                {previewCopy.noByteCopy && (
                  <p className="break-words">{t.creationInspectorArchiveNoByteCopy}</p>
                )}
                {previewCopy.lineageCount !== null && previewCopy.lineageCount > 0 && (
                  <p className="break-words">
                    {interpolateMessage(t.creationInspectorArchiveLineage, {
                      count: String(previewCopy.lineageCount),
                    })}
                  </p>
                )}
                {previewCopy.status === "new" && props.onArchiveConfirm && (
                  <button
                    type="button"
                    className="creation-inspector-archive-confirm"
                    data-archive-confirm="true"
                    disabled={props.commitPending === true}
                    onClick={() => {
                      if (version && targetProjectId)
                        props.onArchiveConfirm?.(version.id, targetProjectId);
                    }}
                  >
                    {props.commitPending === true
                      ? t.creationInspectorArchivePending
                      : t.creationInspectorArchiveConfirm}
                  </button>
                )}
              </div>
            )}
          </div>

          {/* D-015/D-008 dangerous action: two-step confirm, callback-gated.
              Keyed by the version id so arming resets on a new inspection. */}
          {props.onRemoveFromPrivate && version && (
            <InspectorDangerSection
              key={version.id}
              versionId={version.id}
              removePending={props.removePending === true}
              onRemove={props.onRemoveFromPrivate}
            />
          )}
        </>
      )}
    </section>
  );
}

function InspectorDangerSection({
  versionId,
  removePending,
  onRemove,
}: {
  versionId: string;
  removePending: boolean;
  onRemove: (versionId: string) => void;
}) {
  const { t } = useI18n();
  const [removeState, setRemoveState] = useState<RemoveConfirmState>("idle");
  return (
    <div
      className="creation-inspector-section creation-inspector-danger"
      data-inspector-danger="true"
    >
      <p className="creation-inspector-note break-words">{t.creationInspectorRemoveHint}</p>
      {removeState === "idle" ? (
        <button
          type="button"
          className="creation-inspector-remove"
          data-remove-step="arm"
          onClick={() => setRemoveState("armed")}
        >
          <Trash2 size={13} aria-hidden="true" />
          {t.creationInspectorRemovePrivate}
        </button>
      ) : (
        <span className="creation-inspector-remove-confirm">
          <button
            type="button"
            className="creation-inspector-remove"
            data-remove-step="confirm"
            disabled={removePending}
            onClick={() => {
              setRemoveState("idle");
              onRemove(versionId);
            }}
          >
            {t.creationInspectorRemoveConfirm}
          </button>
          <button
            type="button"
            className="creation-inspector-remove-cancel"
            data-remove-step="cancel"
            onClick={() => setRemoveState("idle")}
          >
            {t.creationInspectorRemoveCancel}
          </button>
        </span>
      )}
    </div>
  );
}
