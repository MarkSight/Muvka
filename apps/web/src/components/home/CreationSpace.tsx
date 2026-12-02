"use client";

/**
 * 我的空间 —— 私有创作空间（2026-09-24），会话工作区之外的归档视图。
 *
 * owner：记录 / 素材 / 草稿三个页签的 UI owner；取数、动作与草稿状态都归
 * `CreationHomeShell`（D-012），本文件只渲染并上报。
 * 数据来源：`records` 来自 `GET /api/creation/records`（shell 按状态筛选与搜索词分页拉取）、
 * `assets` 来自私有资产分页、`drafts` 由 shell 从 localStorage 的草稿槽位投影；缩略图与下载都
 * 走 `mediaVersionUrl` 的授权媒体入口，不拼存储路径。
 * 状态集合：三个列表都有 loading（首次且为空时给 spinner）/ error（错误 + 重试）/ empty；
 * 记录行显示失败原因，失败候选可「重试」，成功候选可「用作参考」，所有记录都能「打开会话」。
 * 响应式档位：单列列表 + 自适应缩略图网格，断点与几何在 creationHome.css；组件不判定档位。
 * 动画：只有 `gc-spin` 加载指示；没有常驻位移动画，也没有视频自动播放——视频缩略图
 * `preload="metadata"`、`muted`、`playsInline`。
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

/** 我的空间的三个页签。 */
export type CreationSpaceTab = "records" | "assets" | "drafts";
/** 记录筛选项：全部 / 进行中 / 成功 / 失败，直接作为服务端查询参数。 */
export type CreationRecordFilter = "all" | "active" | "succeeded" | "failed";

/** 草稿页签的一行：由 shell 从草稿槽位投影而来。 */
export interface CreationSpaceDraft {
  /** 草稿槽位，thread id 或新会话草稿的 `new`。 */
  slot: string;
  prompt: string;
  /** 会话标题；新会话草稿为 null。 */
  sessionTitle: string | null;
  modality: "image" | "video";
  /** 草稿引用数量，为 0 时只显示 prompt 或「仅引用」文案。 */
  referenceCount: number;
  /** 最后修改时间，Unix 毫秒；用于相对时间展示。 */
  updatedAt: number;
}

/** 我的空间 props：三个列表的数据、三态开关与全部动作回调。 */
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

/**
 * 按 key 取文案；字典缺这个 key 时回退成 key 本身，界面不会渲染空白。
 * 用于按 i18n key 变量取值的场景（`timelineStateKey`/失败原因的 key）。
 */
function lookup(t: Dict, key: string): string {
  return (t as unknown as Record<string, string | undefined>)[key] ?? key;
}

/** 相对时间：<1 分钟「刚刚」，<60 分钟按分钟，<24 小时按小时，再久用 UTC 日期。 */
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

/**
 * 记录缩略图：优先取第一个 ready 且已落库的输出。
 * 视频静音、不自动播放（`preload="metadata"` + `playsInline`），音频或还没有输出时给占位图标；
 * 图与视频都是装饰性的（`alt=""` / `aria-hidden`），信息由行内文字承载。
 */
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

/**
 * 列表的统一三态提示，优先级：错误（附重试）→ 首次加载中（spinner）→ 空文案；
 * 有数据时什么都不渲染，提示区不会占位。
 */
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

/**
 * 渲染我的空间的页签与当前面板（记录 / 素材 / 草稿）。
 * 三份数据、三态开关与全部动作都由 props 传入；本组件不取数、不改草稿。
 */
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
      </header>
      <div
        className="creation-space-tabs"
        role="tablist"
        aria-label={t.creationSpaceTitle}
        onKeyDown={(event) => {
          const buttons = Array.from(
            event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]'),
          );
          const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
          if (index < 0) return;
          let next: number;
          switch (event.key) {
            case "ArrowRight":
            case "ArrowDown":
              next = (index + 1) % buttons.length;
              break;
            case "ArrowLeft":
            case "ArrowUp":
              next = (index + buttons.length - 1) % buttons.length;
              break;
            case "Home":
              next = 0;
              break;
            case "End":
              next = buttons.length - 1;
              break;
            default:
              return;
          }
          event.preventDefault();
          buttons[next]?.focus();
          buttons[next]?.click();
        }}
      >
        {TABS.map(({ id, key, icon: Icon }) => (
          <button
            key={id}
            type="button"
            role="tab"
            aria-selected={props.tab === id}
            tabIndex={props.tab === id ? 0 : -1}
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
