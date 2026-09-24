"use client";

/**
 * 我的空间 — the private creation space (2026-09-24).
 *
 * One place for everything the creator made privately, beside the session
 * workspace:
 *   - 记录: every generation across private sessions (status filter + search),
 *     each reopenable, retryable when it failed, and reusable as a reference;
 *   - 素材: the private media library (generated + uploaded) as a thumbnail
 *     grid — reuse as a reference or download;
 *   - 草稿: unsent composer drafts per session — continue or discard.
 *
 * Props-driven like every home region (D-012): the shell owns the queries and
 * the actions; this file renders and reports.
 */

import { mediaVersionUrl } from "@/lib/client/creationHomeClient";
import type { GenerationRecordRow } from "@/lib/client/creationHomeClient";
import type { Dict } from "@/lib/i18n/dictionaries";
import { useI18n } from "@/lib/i18n/provider";
import {
  AudioLines,
  Download,
  FileClock,
  Film,
  FolderOpen,
  ImagePlus,
  Images,
  Loader2,
  RefreshCw,
  Search,
  Trash2,
} from "lucide-react";
import type { AssetPickerItem } from "./assetPickerModel";
import { explainGenerationFailure } from "./creationFailureModel";
import { timelineStateKey } from "./creationTimelineModel";
import { formatMediaExtent, formatVersionDate } from "./mediaVersionFormat";

export type CreationSpaceTab = "records" | "assets" | "drafts";
export type CreationRecordFilter = "all" | "active" | "succeeded" | "failed";

export interface CreationSpaceDraft {
  slot: string;
  prompt: string;
  sessionTitle: string | null;
  modality: "image" | "video";
  referenceCount: number;
  updatedAt: number;
}

export interface CreationSpaceProps {
  tab: CreationSpaceTab;
  onTabChange: (tab: CreationSpaceTab) => void;

  records: GenerationRecordRow[];
  recordFilter: CreationRecordFilter;
  onRecordFilterChange: (filter: CreationRecordFilter) => void;
  recordQuery: string;
  onRecordQueryChange: (query: string) => void;
  recordsLoading: boolean;
  recordsError: boolean;
  onRecordsRetry: () => void;
  recordsHasMore: boolean;
  onRecordsLoadMore: () => void;
  onOpenSession: (threadId: string) => void;
  onRetryRecord: (record: GenerationRecordRow) => void;
  onUseRecordOutput: (mediaVersionId: string, mediaKind: string) => void;

  assets: AssetPickerItem[];
  assetsLoading: boolean;
  assetsError: boolean;
  onAssetsRetry: () => void;
  assetsHasMore: boolean;
  onAssetsLoadMore: () => void;
  onUseAsset: (asset: AssetPickerItem) => void;
  onDownloadAsset: (asset: AssetPickerItem) => void;

  drafts: CreationSpaceDraft[];
  onContinueDraft: (slot: string) => void;
  onDeleteDraft: (slot: string) => void;
}

function lookup(t: Dict, key: string): string {
  return (t as unknown as Record<string, string | undefined>)[key] ?? key;
}

function relativeTime(t: Dict, at: number): string {
  const minutes = Math.round((Date.now() - at) / 60_000);
  if (minutes < 1) return t.creationSpaceJustNow;
  if (minutes < 60) return t.creationSpaceMinutesAgo.replace("{n}", String(minutes));
  const hours = Math.round(minutes / 60);
  if (hours < 24) return t.creationSpaceHoursAgo.replace("{n}", String(hours));
  return formatVersionDate(at) ?? "";
}

const TABS: ReadonlyArray<{ id: CreationSpaceTab; key: keyof Dict; icon: typeof Images }> = [
  { id: "records", key: "creationSpaceRecords", icon: FileClock },
  { id: "assets", key: "creationSpaceAssets", icon: Images },
  { id: "drafts", key: "creationSpaceDrafts", icon: FolderOpen },
];

const FILTERS: ReadonlyArray<{ id: CreationRecordFilter; key: keyof Dict }> = [
  { id: "all", key: "creationSpaceFilterAll" },
  { id: "active", key: "creationSpaceFilterActive" },
  { id: "succeeded", key: "creationSpaceFilterSucceeded" },
  { id: "failed", key: "creationSpaceFilterFailed" },
];

function RecordThumb({ record }: { record: GenerationRecordRow }) {
  const ready = record.outputs.find((output) => output.state === "ready" && output.mediaVersionId);
  if (ready?.mediaVersionId) {
    const kind = ready.mediaKind ?? record.modality;
    if (kind === "video") {
      return (
        <video
          className="space-thumb-media"
          src={mediaVersionUrl(ready.mediaVersionId)}
          preload="metadata"
          muted
          playsInline
          tabIndex={-1}
          aria-hidden="true"
        />
      );
    }
    return (
      <img
        className="space-thumb-media"
        src={mediaVersionUrl(ready.mediaVersionId)}
        alt=""
        loading="lazy"
      />
    );
  }
  return (
    <span className="space-thumb-media space-thumb-placeholder" aria-hidden="true">
      {record.modality === "video" ? <Film size={18} /> : <Images size={18} />}
    </span>
  );
}

function ListStatus(props: {
  loading: boolean;
  error: boolean;
  empty: boolean;
  emptyText: string;
  onRetry: () => void;
}) {
  const { t } = useI18n();
  if (props.error) {
    return (
      <div className="space-status" role="alert">
        <span>{t.creationSpaceLoadFailed}</span>
        <button type="button" className="space-link" onClick={props.onRetry}>
          {t.retry}
        </button>
      </div>
    );
  }
  if (props.loading && props.empty) {
    return (
      <div className="space-status" aria-live="polite">
        <Loader2 size={16} className="gc-spin" aria-hidden="true" />
      </div>
    );
  }
  if (props.empty) return <p className="space-status">{props.emptyText}</p>;
  return null;
}

export function CreationSpace(props: CreationSpaceProps) {
  const { t } = useI18n();
  return (
    <section
      className="creation-space"
      aria-label={t.creationSpaceTitle}
      data-space-tab={props.tab}
    >
      <header className="creation-space-head">
        <div>
          <h1 className="creation-space-title">{t.creationSpaceTitle}</h1>
          <p className="creation-space-tagline">{t.creationSpaceTagline}</p>
        </div>
        <div className="creation-space-tabs" role="tablist" aria-label={t.creationSpaceTitle}>
          {TABS.map(({ id, key, icon: Icon }) => (
            <button
              key={id}
              type="button"
              role="tab"
              aria-selected={props.tab === id}
              className="creation-space-tab"
              data-space-tab-id={id}
              onClick={() => props.onTabChange(id)}
            >
              <Icon size={14} aria-hidden="true" />
              {lookup(t, key)}
              {id === "drafts" && props.drafts.length > 0 && (
                <span className="creation-space-count">{props.drafts.length}</span>
              )}
            </button>
          ))}
        </div>
      </header>

      {props.tab === "records" && (
        <div className="creation-space-panel" role="tabpanel">
          <div className="creation-space-toolbar">
            <div
              className="creation-space-filters"
              role="radiogroup"
              aria-label={t.creationSpaceFilterLabel}
            >
              {FILTERS.map(({ id, key }) => (
                <button
                  key={id}
                  type="button"
                  // biome-ignore lint/a11y/useSemanticElements: filter chips are buttons in a named radiogroup.
                  role="radio"
                  aria-checked={props.recordFilter === id}
                  className="creation-space-filter"
                  onClick={() => props.onRecordFilterChange(id)}
                >
                  {lookup(t, key)}
                </button>
              ))}
            </div>
            <label className="creation-space-search">
              <Search size={14} aria-hidden="true" />
              <input
                type="search"
                value={props.recordQuery}
                placeholder={t.creationSpaceSearchPlaceholder}
                aria-label={t.creationSpaceSearchPlaceholder}
                onChange={(event) => props.onRecordQueryChange(event.target.value)}
              />
            </label>
          </div>
          <ListStatus
            loading={props.recordsLoading}
            error={props.recordsError}
            empty={props.records.length === 0}
            emptyText={t.creationSpaceRecordsEmpty}
            onRetry={props.onRecordsRetry}
          />
          <ul className="creation-space-records">
            {props.records.map((record) => {
              const failedOutput = record.outputs.find((output) => output.state === "failed");
              const readyOutput = record.outputs.find(
                (output) => output.state === "ready" && output.mediaVersionId,
              );
              const failure =
                record.state === "failed" || failedOutput
                  ? explainGenerationFailure(failedOutput?.errorReason ?? null)
                  : null;
              return (
                <li key={record.id} className="space-record" data-record-state={record.state}>
                  <RecordThumb record={record} />
                  <div className="space-record-body">
                    <p className="space-record-prompt break-words">
                      {record.promptText.trim() || t.creationHomeUntitledSession}
                    </p>
                    <p className="space-record-meta">
                      <span className="space-state" data-state={record.state}>
                        {lookup(t, timelineStateKey(record.state))}
                      </span>
                      <span>{record.threadTitle.trim() || t.creationHomeUntitledSession}</span>
                      <span>{relativeTime(t, record.createdAt)}</span>
                    </p>
                    {failure && (
                      <p className="space-record-failure">{lookup(t, failure.messageKey)}</p>
                    )}
                  </div>
                  <div className="space-record-actions">
                    <button
                      type="button"
                      className="space-action"
                      onClick={() => props.onOpenSession(record.threadId)}
                    >
                      {t.creationSpaceOpenSession}
                    </button>
                    {readyOutput?.mediaVersionId && (
                      <button
                        type="button"
                        className="space-action"
                        onClick={() =>
                          props.onUseRecordOutput(
                            readyOutput.mediaVersionId as string,
                            readyOutput.mediaKind ?? record.modality,
                          )
                        }
                      >
                        <ImagePlus size={13} aria-hidden="true" />
                        {t.creationSpaceUseReference}
                      </button>
                    )}
                    {failedOutput && (
                      <button
                        type="button"
                        className="space-action"
                        data-tone="accent"
                        onClick={() => props.onRetryRecord(record)}
                      >
                        <RefreshCw size={13} aria-hidden="true" />
                        {t.creationTimelineRetry}
                      </button>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
          {props.recordsHasMore && (
            <button type="button" className="space-more" onClick={props.onRecordsLoadMore}>
              {t.creationSpaceLoadMore}
            </button>
          )}
        </div>
      )}

      {props.tab === "assets" && (
        <div className="creation-space-panel" role="tabpanel">
          <ListStatus
            loading={props.assetsLoading}
            error={props.assetsError}
            empty={props.assets.length === 0}
            emptyText={t.creationSpaceAssetsEmpty}
            onRetry={props.onAssetsRetry}
          />
          <ul className="creation-space-assets">
            {props.assets.map((asset) => (
              <li key={asset.id} className="space-asset" data-asset-kind={asset.mediaKind}>
                {asset.mediaKind === "image" ? (
                  <img
                    className="space-asset-media"
                    src={mediaVersionUrl(asset.id)}
                    alt=""
                    loading="lazy"
                  />
                ) : asset.mediaKind === "video" ? (
                  <video
                    className="space-asset-media"
                    src={mediaVersionUrl(asset.id)}
                    preload="metadata"
                    muted
                    playsInline
                    tabIndex={-1}
                    aria-hidden="true"
                  />
                ) : (
                  <span className="space-asset-media space-thumb-placeholder" aria-hidden="true">
                    <AudioLines size={20} />
                  </span>
                )}
                <span className="space-asset-meta">
                  {formatMediaExtent(asset) ?? asset.mediaKind}
                  {formatVersionDate(asset.createdAt)
                    ? ` · ${formatVersionDate(asset.createdAt)}`
                    : ""}
                </span>
                <span className="space-asset-actions">
                  <button
                    type="button"
                    className="space-action"
                    onClick={() => props.onUseAsset(asset)}
                  >
                    <ImagePlus size={13} aria-hidden="true" />
                    {t.creationSpaceUseReference}
                  </button>
                  <button
                    type="button"
                    className="space-icon-action"
                    aria-label={t.creationSpaceDownload}
                    title={t.creationSpaceDownload}
                    onClick={() => props.onDownloadAsset(asset)}
                  >
                    <Download size={14} aria-hidden="true" />
                  </button>
                </span>
              </li>
            ))}
          </ul>
          {props.assetsHasMore && (
            <button type="button" className="space-more" onClick={props.onAssetsLoadMore}>
              {t.creationSpaceLoadMore}
            </button>
          )}
        </div>
      )}

      {props.tab === "drafts" && (
        <div className="creation-space-panel" role="tabpanel">
          {props.drafts.length === 0 && (
            <p className="space-status">{t.creationSpaceDraftsEmpty}</p>
          )}
          <ul className="creation-space-records">
            {props.drafts.map((draft) => (
              <li key={draft.slot} className="space-record" data-draft-slot={draft.slot}>
                <span className="space-thumb-media space-thumb-placeholder" aria-hidden="true">
                  {draft.modality === "video" ? <Film size={18} /> : <Images size={18} />}
                </span>
                <div className="space-record-body">
                  <p className="space-record-prompt break-words">
                    {draft.prompt.trim() || t.creationSpaceDraftReferencesOnly}
                  </p>
                  <p className="space-record-meta">
                    <span>{draft.sessionTitle ?? t.creationSpaceNewSessionDraft}</span>
                    {draft.referenceCount > 0 && (
                      <span>
                        {t.generationComposerReferencesLabel} {draft.referenceCount}
                      </span>
                    )}
                    <span>{relativeTime(t, draft.updatedAt)}</span>
                  </p>
                </div>
                <div className="space-record-actions">
                  <button
                    type="button"
                    className="space-action"
                    data-tone="accent"
                    onClick={() => props.onContinueDraft(draft.slot)}
                  >
                    {t.creationSpaceContinueDraft}
                  </button>
                  <button
                    type="button"
                    className="space-icon-action"
                    aria-label={t.creationSpaceDeleteDraft}
                    title={t.creationSpaceDeleteDraft}
                    onClick={() => props.onDeleteDraft(draft.slot)}
                  >
                    <Trash2 size={14} aria-hidden="true" />
                  </button>
                </div>
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  );
}
