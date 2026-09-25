"use client";

/**
 * Asset picker (首页会话式生成与项目选择 D-008/D-014/C-007, T-E06-F06-036).
 *
 * Two D-014 tabs — private assets / project assets — over one props-driven
 * card grid (20260925: the upload and this-session tabs are gone; upload
 * lives in the composer chips and session outputs live in the timeline).
 * The component never fetches and never owns selection state (D-012): items,
 * active tab, the project-tab target and the already-added reference keys
 * all arrive via props, and "add as reference" only reports `(asset, role)`
 * to the parent.
 *
 * D-014: the project tab requires an authorized project picked first (the
 * select disables with a hint otherwise); cards show kind / duration-or-
 * dimensions / audio-track badge / version date / source; the role dropdown
 * defaults to the inferred role (image→reference_image, video→reference_video,
 * audio→reference_audio) and offers all six roles.
 *
 * D-011: the grid keeps two rows and scrolls horizontally inside its own
 * overflow-x container — the page itself never overflows.
 * D-010: real controls, i18n accessible names, 44px touch targets.
 */

import { mediaVersionUrl } from "@/lib/client/creationHomeClient";
import type { Dict } from "@/lib/i18n/dictionaries";
import { interpolateMessage } from "@/lib/i18n/interpolate";
import { useI18n } from "@/lib/i18n/provider";
import type { GenerationInputRole } from "@markartland/shared";
import { Film, Image as ImageIcon, Music, Plus } from "lucide-react";
import {
  type AssetPickerItem,
  type AssetPickerTab,
  type PickerProject,
  inferReferenceRole,
} from "./assetPickerModel";
import { formatMediaExtent, formatVersionDate } from "./mediaVersionFormat";

const ASSET_TABS: readonly AssetPickerTab[] = ["private", "project"];

function tabLabel(t: Dict, tab: AssetPickerTab): string {
  switch (tab) {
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
  /** Authorized projects for the project tab (D-014 先选有权项目). */
  availableProjects: PickerProject[];
  selectedProjectId: string | null;
  onProjectChange: (projectId: string | null) => void;
  /** Identity keys of the references already added to the draft. */
  selectedKeys?: ReadonlySet<string>;
  /** Reports the picked asset + role; the parent performs the dedupe-append. */
  onAddToReferences: (asset: AssetPickerItem, role: GenerationInputRole) => void;
}

export function AssetPicker(props: AssetPickerProps) {
  const { t } = useI18n();
  const projectTabLocked = props.tab === "project" && !props.selectedProjectId;

  return (
    <section className="asset-picker" aria-label={t.assetPickerHeading} data-asset-picker="true">
      {/* D-014: the two tabs — real buttons with pressed state (a11y). */}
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

      {props.tab === "project" && (
        <div className="asset-picker-project-control">
          <span className="generation-composer-field-label">{t.assetPickerProjectLabel}</span>
          {props.availableProjects.length === 0 ? (
            <span className="asset-picker-note break-words">{t.assetPickerProjectEmpty}</span>
          ) : (
            // 2026-09-24: real project chips — the old <select> rendered its
            // "pick a project" explanation as a selectable option.
            <div
              className="asset-picker-projects"
              role="radiogroup"
              aria-label={t.assetPickerProjectLabel}
            >
              {props.availableProjects.map((project) => (
                <button
                  key={project.id}
                  type="button"
                  // biome-ignore lint/a11y/useSemanticElements: project chips are buttons in a named radiogroup.
                  role="radio"
                  aria-checked={props.selectedProjectId === project.id}
                  className="asset-picker-project"
                  onClick={() => props.onProjectChange(project.id)}
                >
                  <span className="break-words">{project.name}</span>
                </button>
              ))}
            </div>
          )}
        </div>
      )}

      {projectTabLocked ? (
        <p className="asset-picker-note break-words" data-picker-locked="true">
          {t.assetPickerProjectRequired}
        </p>
      ) : (
        <>
          {props.items.length === 0 ? (
            <p className="asset-picker-empty" data-picker-empty="true">
              {props.loading === true ? t.assetPickerLoading : t.assetPickerEmpty}
            </p>
          ) : (
            /* D-011: two rows, then the tray scrolls horizontally in place. */
            <ul className="asset-picker-grid" data-asset-grid="true">
              {props.items.map((asset) => {
                // The composer's route decides the role (首帧 / 参考 …); the
                // card only offers "add" — no technical role picker.
                const inferredRole = inferReferenceRole(asset.mediaKind);
                const extent = formatMediaExtent(asset);
                const alreadyAdded = [...(props.selectedKeys ?? [])].some((key) =>
                  key.startsWith(`${asset.id}:`),
                );
                return (
                  <li
                    key={asset.id}
                    className="asset-picker-card"
                    data-asset-kind={asset.mediaKind}
                    data-asset-id={asset.id}
                  >
                    <span className="asset-picker-card-head">
                      {asset.mediaKind === "image" ? (
                        <img
                          className="asset-picker-thumb"
                          src={mediaVersionUrl(asset.id)}
                          alt=""
                          loading="lazy"
                        />
                      ) : (
                        <KindIcon mediaKind={asset.mediaKind} />
                      )}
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
                      {formatVersionDate(asset.createdAt)
                        ? ` · ${formatVersionDate(asset.createdAt)}`
                        : ""}
                    </span>
                    <button
                      type="button"
                      className="asset-picker-add"
                      data-add-reference={asset.id}
                      disabled={alreadyAdded}
                      onClick={() => props.onAddToReferences(asset, inferredRole)}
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
      )}
    </section>
  );
}
