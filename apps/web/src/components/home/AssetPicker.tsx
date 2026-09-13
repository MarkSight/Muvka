"use client";

/**
 * Asset picker (首页会话式生成与项目选择 D-008/D-014/C-007, T-E06-F06-036).
 *
 * The four D-014 tabs — upload / this session / private assets / project
 * assets — over one props-driven card grid. The component never fetches and
 * never owns selection state (D-012): items, active tab, the project-tab
 * target and the already-added reference keys all arrive via props, and
 * "add as reference" only reports `(asset, role)` to the parent.
 *
 * D-014: the project tab requires an authorized project picked first (the
 * select disables with a hint otherwise); cards show kind / duration-or-
 * dimensions / audio-track badge / version date / source; the role dropdown
 * defaults to the inferred role (image→reference_image, video→reference_video,
 * audio→reference_audio) and offers all six roles.
 *
 * Upload is transport-injected: the file input reports `FileList` through
 * `onUpload` — there is deliberately no upload API here. When the parent
 * provides no transport the input renders disabled with an explanation
 * instead of pretending to work.
 *
 * D-011: the grid keeps two rows and scrolls horizontally inside its own
 * overflow-x container — the page itself never overflows.
 * D-010: real controls, i18n accessible names, 44px touch targets.
 */

import { referenceRoleLabel } from "@/components/generation/ReferenceTray";
import type { Dict } from "@/lib/i18n/dictionaries";
import { interpolateMessage } from "@/lib/i18n/interpolate";
import { useI18n } from "@/lib/i18n/provider";
import type { GenerationInputRole } from "@markartland/shared";
import { Film, Image as ImageIcon, Music, Plus, Upload } from "lucide-react";
import type { ChangeEvent } from "react";
import {
  type AssetPickerItem,
  type AssetPickerTab,
  type PickerProject,
  pickerSelectionKey,
  roleOptionsForAsset,
} from "./assetPickerModel";
import { formatMediaExtent, formatVersionDate } from "./mediaVersionFormat";

const ASSET_TABS: readonly AssetPickerTab[] = ["upload", "session", "private", "project"];

function tabLabel(t: Dict, tab: AssetPickerTab): string {
  switch (tab) {
    case "upload":
      return t.assetPickerTabUpload;
    case "session":
      return t.assetPickerTabSession;
    case "private":
      return t.assetPickerTabPrivate;
    case "project":
      return t.assetPickerTabProject;
  }
}

function KindIcon({ mediaKind }: { mediaKind: string }) {
  if (mediaKind === "video") return <Film size={18} aria-hidden="true" />;
  if (mediaKind === "audio") return <Music size={18} aria-hidden="true" />;
  return <ImageIcon size={18} aria-hidden="true" />;
}

export interface AssetPickerProps {
  /** Active tab; the parent owns it because the fetch is keyed by it. */
  tab: AssetPickerTab;
  onTabChange: (tab: AssetPickerTab) => void;
  /** Loaded items of the active tab (parent-merged cursor pages, C-007). */
  items: AssetPickerItem[];
  loading?: boolean;
  hasMore?: boolean;
  loadMorePending?: boolean;
  onLoadMore?: () => void;
  /** Session tab requirement: outputs of the active thread. */
  threadId: string | null;
  /** Authorized projects for the project tab (D-014 先选有权项目). */
  availableProjects: PickerProject[];
  selectedProjectId: string | null;
  onProjectChange: (projectId: string | null) => void;
  /**
   * Upload transport, injected by the host (no upload API in this owner).
   * Absent → the file input renders disabled with an explanation.
   */
  onUpload?: (files: FileList | null) => void;
  uploadPending?: boolean;
  /** Identity keys of the references already added to the draft. */
  selectedKeys?: ReadonlySet<string>;
  /** Reports the picked asset + role; the parent performs the dedupe-append. */
  onAddToReferences: (asset: AssetPickerItem, role: GenerationInputRole) => void;
}

export function AssetPicker(props: AssetPickerProps) {
  const { t } = useI18n();
  const projectTabLocked = props.tab === "project" && !props.selectedProjectId;
  const sessionTabLocked = props.tab === "session" && !props.threadId;
  const tabUnavailable = projectTabLocked || sessionTabLocked;
  const uploadAvailable = typeof props.onUpload === "function";

  function handleUpload(event: ChangeEvent<HTMLInputElement>) {
    props.onUpload?.(event.target.files);
    // Allow re-picking the same file after a handled (or cleared) selection.
    event.target.value = "";
  }

  return (
    <section className="asset-picker" aria-label={t.assetPickerHeading} data-asset-picker="true">
      {/* D-014: the four tabs — real buttons with pressed state (a11y). */}
      <fieldset className="asset-picker-tabs">
        <legend className="sr-only">{t.assetPickerHeading}</legend>
        <div className="flex gap-1">
          {ASSET_TABS.map((tab) => (
            <button
              key={tab}
              type="button"
              className="asset-picker-tab"
              data-asset-tab={tab}
              aria-pressed={props.tab === tab}
              onClick={() => props.onTabChange(tab)}
            >
              {tabLabel(t, tab)}
            </button>
          ))}
        </div>
      </fieldset>

      {props.tab === "upload" && (
        <div className="asset-picker-upload" data-upload-panel="true">
          <label className="asset-picker-upload-control">
            <span className="generation-composer-field-label">{t.assetPickerUploadLabel}</span>
            <input
              type="file"
              multiple
              aria-label={t.assetPickerUploadLabel}
              disabled={!uploadAvailable || props.uploadPending === true}
              onChange={handleUpload}
            />
          </label>
          <p className="asset-picker-note break-words">
            {uploadAvailable ? t.assetPickerUploadHint : t.assetPickerUploadUnavailable}
          </p>
        </div>
      )}

      {props.tab === "project" && (
        <label className="asset-picker-project-control">
          <span className="generation-composer-field-label">{t.assetPickerProjectLabel}</span>
          <select
            aria-label={t.assetPickerProjectLabel}
            value={props.selectedProjectId ?? ""}
            onChange={(event) => props.onProjectChange(event.target.value || null)}
          >
            <option value="">{t.assetPickerProjectRequired}</option>
            {props.availableProjects.map((project) => (
              <option key={project.id} value={project.id}>
                {project.name}
              </option>
            ))}
          </select>
          {props.availableProjects.length === 0 && (
            <span className="asset-picker-note break-words">{t.assetPickerProjectEmpty}</span>
          )}
        </label>
      )}

      {tabUnavailable ? (
        <p className="asset-picker-note break-words" data-picker-locked="true">
          {projectTabLocked ? t.assetPickerProjectRequired : t.assetPickerSessionRequired}
        </p>
      ) : props.tab !== "upload" ? (
        <>
          {props.items.length === 0 ? (
            <p className="asset-picker-empty" data-picker-empty="true">
              {props.loading === true ? t.assetPickerLoading : t.assetPickerEmpty}
            </p>
          ) : (
            /* D-011: two rows, then the tray scrolls horizontally in place. */
            <ul className="asset-picker-grid" data-asset-grid="true">
              {props.items.map((asset) => {
                const roleOptions = roleOptionsForAsset(asset.mediaKind);
                const inferredRole = roleOptions[0] ?? "reference_image";
                const extent = formatMediaExtent(asset);
                const addedKey = pickerSelectionKey(asset.id, inferredRole);
                const alreadyAdded = props.selectedKeys?.has(addedKey) === true;
                return (
                  <li
                    key={asset.id}
                    className="asset-picker-card"
                    data-asset-kind={asset.mediaKind}
                    data-asset-id={asset.id}
                  >
                    <span className="asset-picker-card-head">
                      <KindIcon mediaKind={asset.mediaKind} />
                      <span className="break-words text-xs">{asset.mediaType}</span>
                      {asset.hasAudioTrack && (
                        <span
                          className="asset-picker-badge"
                          role="img"
                          aria-label={t.assetPickerAudioBadge}
                        >
                          {t.assetPickerAudioBadge}
                        </span>
                      )}
                    </span>
                    <span className="asset-picker-card-meta break-words">
                      {extent ?? asset.mediaKind}
                      {asset.sourceKind ? ` · ${asset.sourceKind}` : ""}
                      {formatVersionDate(asset.createdAt)
                        ? ` · ${formatVersionDate(asset.createdAt)}`
                        : ""}
                    </span>
                    <label className="asset-picker-card-role">
                      <span className="generation-composer-field-label">
                        {t.assetPickerRoleLabel}
                      </span>
                      <select
                        data-role-select={asset.id}
                        aria-label={interpolateMessage(t.assetPickerRoleSelectAria, {
                          id: asset.id,
                        })}
                        defaultValue={inferredRole}
                      >
                        {roleOptions.map((role) => (
                          <option key={role} value={role}>
                            {referenceRoleLabel(t, role)}
                          </option>
                        ))}
                      </select>
                    </label>
                    <button
                      type="button"
                      className="asset-picker-add"
                      data-add-reference={asset.id}
                      disabled={alreadyAdded}
                      onClick={(event) => {
                        const select =
                          event.currentTarget.parentElement?.querySelector<HTMLSelectElement>(
                            "select[data-role-select]",
                          );
                        const role =
                          (select?.value as GenerationInputRole | undefined) ?? inferredRole;
                        props.onAddToReferences(asset, role);
                      }}
                    >
                      <Plus size={13} aria-hidden="true" />
                      {t.assetPickerAddReference}
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
          {props.hasMore && (
            <button
              type="button"
              className="asset-picker-load-more"
              data-load-more="true"
              disabled={props.loadMorePending === true}
              onClick={props.onLoadMore}
            >
              {t.assetPickerLoadMore}
            </button>
          )}
        </>
      ) : null}
    </section>
  );
}
