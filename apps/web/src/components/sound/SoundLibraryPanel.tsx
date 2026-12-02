"use client";

/** 分类、标题和试听选中项都是本地视图；上传、配方安装与移除仍使用项目级数据通道。 */
import { useConfirm } from "@/components/ConfirmDialog";
import { resolveMediaSrc } from "@/components/MediaPreview";
import { CHIP_TONE_CLASSES, type ChipTone } from "@/components/chipTone";
import { PageToolbar } from "@/components/shell/PageToolbar";
import { actionFailureText, submitAction, useServerAction } from "@/lib/client/serverActions";
import {
  type SoundEntryView,
  formatSoundDuration,
  soundCategoryLabel,
  soundEntryTitle,
  soundLibraryQueryKey,
  useSoundLibrary,
} from "@/lib/client/soundLibrary";
import type { Dict } from "@/lib/i18n/dictionaries";
import { interpolateMessage } from "@/lib/i18n/interpolate";
import { dictLookup } from "@/lib/i18n/lookup";
import { useI18n } from "@/lib/i18n/provider";
import { useQueryClient } from "@tanstack/react-query";
import { AudioLines, ChevronDown, Music2, Pause, Play, Search, Upload, Waves } from "lucide-react";
import { useCallback, useId, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { SoundInstallButton } from "./SoundInstallButton";
import { SoundUploadDialog } from "./SoundUploadDialog";

const LAYERS = [
  { id: "ambient", label: "soundLayerAmbient", Icon: Waves },
  { id: "sfx", label: "soundLayerSfx", Icon: AudioLines },
  { id: "music", label: "soundLayerMusic", Icon: Music2 },
] as const;

const SOURCE_KEY: Record<SoundEntryView["source"], keyof Dict> = {
  procedural: "soundSourceProcedural",
  user_recorded: "soundSourceUserRecorded",
  licensed_upload: "soundSourceLicensed",
  local_model: "soundSourceLocalModel",
};

const LICENSE_KEY: Record<SoundEntryView["license"]["kind"], keyof Dict> = {
  own: "soundLicenseOwn",
  cc0: "soundLicenseCc0",
  cc_by: "soundLicenseCcBy",
  commercial_license: "soundLicenseCommercial",
};

const REVIEW: Record<SoundEntryView["listeningReview"], { key: keyof Dict; tone: ChipTone }> = {
  unreviewed: { key: "soundReviewPending", tone: "neutral" },
  approved: { key: "soundReviewApproved", tone: "success" },
  rejected: { key: "soundReviewRejected", tone: "danger" },
};

export function SoundLibraryPanel({ projectId }: { projectId: string }) {
  const { t, locale } = useI18n();
  const queryClient = useQueryClient();
  const library = useSoundLibrary(projectId);
  const action = useServerAction();
  const { confirm, dialog: confirmDialog } = useConfirm();
  const entriesHeading = useRef<HTMLHeadingElement>(null);
  const [uploading, setUploading] = useState(false);
  const [layer, setLayer] = useState<SoundEntryView["layer"] | null>(null);
  const [query, setQuery] = useState("");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [playingId, setPlayingId] = useState<string | null>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const entries = library.data?.entries ?? [];
  const keyword = query.trim().toLocaleLowerCase(locale);
  const visibleEntries = entries.filter((entry) => {
    if (layer && entry.layer !== layer) return false;
    if (!keyword) return true;
    return [soundEntryTitle(entry, t), soundCategoryLabel(entry.category, t), entry.category].some(
      (value) => value.toLocaleLowerCase(locale).includes(keyword),
    );
  });
  const selectedEntry = visibleEntries.find((entry) => entry.id === selectedId);
  const counts = { ambient: 0, sfx: 0, music: 0 };
  for (const entry of entries) counts[entry.layer] += 1;
  const recipes = library.data?.recipes ?? [];
  const installedCount = recipes.filter((recipe) => recipe.installed).length;
  const bindAudio = useCallback((audio: HTMLAudioElement | null) => {
    if (!audio) return;
    audioRef.current = audio;
    return () => {
      if (!audio.paused) audio.pause();
      audioRef.current = null;
    };
  }, []);

  function selectEntry(id: string | null) {
    setPlayingId(null);
    setSelectedId(id);
  }

  function filterEntries(nextLayer: typeof layer, nextQuery: string) {
    setLayer(nextLayer);
    setQuery(nextQuery);
    selectEntry(null);
  }

  function toggleAudition(entry: SoundEntryView) {
    if (selectedEntry?.id !== entry.id) {
      // Mount the new player during the input event, before browser user activation is lost.
      flushSync(() => selectEntry(entry.id));
    }
    const audio = audioRef.current;
    if (!audio) return;
    if (audio.paused) void audio.play().catch(() => {});
    else audio.pause();
  }

  async function remove(entry: SoundEntryView) {
    const ok = await confirm({
      title: soundEntryTitle(entry, t),
      message: t.soundDeleteConfirm,
      confirmLabel: t.soundDelete,
      destructive: true,
    });
    if (!ok) return;
    const done = await action.run(() =>
      submitAction(`/api/projects/${projectId}/sound-library/${entry.id}`, { method: "DELETE" }),
    );
    if (done) {
      // Move focus before removing a focused action; don't steal it if the user has moved on.
      const row = document.getElementById(`sound-row-${entry.id}`);
      if (row?.contains(document.activeElement) || document.activeElement === document.body) {
        entriesHeading.current?.focus();
      }
      setSelectedId((current) => (current === entry.id ? null : current));
      setPlayingId((current) => (current === entry.id ? null : current));
      await queryClient.invalidateQueries({ queryKey: soundLibraryQueryKey(projectId) });
    }
  }

  return (
    <div className="sound-library-page">
      <PageToolbar
        title={t.soundLibraryTitle}
        bleed
        className="sound-library-toolbar"
        actions={
          <button type="button" className="btn" onClick={() => setUploading(true)}>
            <Upload size={16} aria-hidden="true" />
            {t.soundUploadAction}
          </button>
        }
      />
      <div className="sound-library-workbench">
        <section
          className="panel sound-library-categories"
          aria-labelledby="sound-category-heading"
        >
          <h2 id="sound-category-heading" className="sr-only">
            {t.soundColCategory}
          </h2>
          <div
            className="sound-library-layers"
            role="group"
            aria-labelledby="sound-category-heading"
          >
            {LAYERS.map(({ id, label, Icon }) => (
              <button
                key={id}
                type="button"
                className="btn btn-secondary sound-library-layer"
                aria-pressed={layer === id}
                aria-controls="sound-library-entries"
                onClick={() => filterEntries(layer === id ? null : id, query)}
              >
                <Icon size={16} aria-hidden="true" />
                <span>{t[label]}</span>
                {library.data && (
                  <span className="chip bg-chip text-fg-muted tabular-nums" aria-hidden="true">
                    {counts[id]}
                  </span>
                )}
              </button>
            ))}
          </div>
          <div className="sound-library-query">
            <div className="sound-library-search">
              <Search size={16} aria-hidden="true" />
              <input
                type="search"
                className="input"
                value={query}
                aria-label={`${t.termReplaceSearch}: ${t.soundEntriesTitle}`}
                placeholder={t.termReplaceSearch}
                aria-controls="sound-library-entries"
                onChange={(event) => filterEntries(layer, event.target.value)}
              />
            </div>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              disabled={!layer && !query}
              onClick={() => filterEntries(null, "")}
            >
              {t.clearFilter}
            </button>
          </div>
        </section>

        <section
          id="sound-library-entries"
          className="sound-library-entries"
          aria-labelledby="sound-entries-heading"
        >
          <h2
            id="sound-entries-heading"
            ref={entriesHeading}
            tabIndex={-1}
            className="sound-library-heading sound-library-entries-heading text-fg-heading"
          >
            {t.soundEntriesTitle}{" "}
            {library.data && (
              <span className="chip bg-chip text-fg-muted tabular-nums">
                {visibleEntries.length}
              </span>
            )}
          </h2>
          {action.failure && (
            <p
              role="alert"
              className="sound-library-message rounded-lg border border-status-danger-border bg-status-danger-soft text-13 text-status-danger-fg"
            >
              {actionFailureText(action.failure, t)}
            </p>
          )}
          {library.isError && (
            <div className="panel sound-library-message sound-library-feedback">
              <p role="alert" className="text-13 text-status-danger-fg">
                {t.creationSpaceLoadFailed}
              </p>
              <button
                type="button"
                className="btn btn-outline btn-sm"
                disabled={library.isFetching}
                onClick={() => void library.refetch()}
              >
                {t.retry}
              </button>
            </div>
          )}
          {library.isLoading && (
            <output className="panel sound-library-message text-13 text-fg-muted">
              {t.loading}
            </output>
          )}
          {library.data && visibleEntries.length === 0 && (
            <output className="panel sound-library-message text-14 text-fg-muted">
              {entries.length === 0
                ? t.soundEmpty
                : keyword
                  ? t.workflowSearchEmpty
                  : t.soundChoiceNoEntries}
            </output>
          )}
          {visibleEntries.length > 0 && (
            // biome-ignore lint/a11y/useSemanticElements: Safari needs the explicit list role with list-style: none.
            // biome-ignore lint/a11y/noRedundantRoles: Keep the list exposed to Safari/VoiceOver.
            <ul className="sound-library-list" role="list">
              {visibleEntries.map((entry) => (
                <SoundEntryRow
                  key={entry.id}
                  projectId={projectId}
                  entry={entry}
                  selected={selectedEntry?.id === entry.id}
                  playing={selectedEntry?.id === entry.id && playingId === entry.id}
                  bindAudio={bindAudio}
                  onPlaybackChange={(playing) =>
                    setPlayingId((current) =>
                      playing ? entry.id : current === entry.id ? null : current,
                    )
                  }
                  onAudition={() => toggleAudition(entry)}
                  onSelect={() => selectEntry(selectedEntry?.id === entry.id ? null : entry.id)}
                  busy={action.busy}
                  onRemove={() => void remove(entry)}
                />
              ))}
            </ul>
          )}
        </section>

        <section
          className="panel sound-library-management"
          aria-labelledby="sound-management-heading"
        >
          <div className="sound-library-management-header">
            <h2 id="sound-management-heading" className="sound-library-heading text-fg-heading">
              {t.soundRecipesTitle}
            </h2>
            <SoundInstallButton projectId={projectId} />
          </div>
          <p className="text-13 text-fg-muted">{t.soundRecipesHint}</p>
          {recipes.length > 0 && (
            <details className="sound-library-recipes">
              <summary className="cursor-pointer text-13 font-medium text-fg-heading">
                {t.soundRecipesTitle} · {installedCount}/{recipes.length}
              </summary>
              <ul className="sound-library-recipe-list">
                {recipes.map((recipe) => (
                  <li key={`${recipe.id}@${recipe.version}`}>
                    <span>
                      {dictLookup(t, recipe.titleKey) ?? soundCategoryLabel(recipe.category, t)}
                    </span>
                    <span
                      className={`chip ${CHIP_TONE_CLASSES[recipe.installed ? "success" : "neutral"]}`}
                    >
                      {recipe.installed ? t.soundRecipeInstalled : t.soundRecipeNotInstalled}
                    </span>
                  </li>
                ))}
              </ul>
            </details>
          )}
        </section>
      </div>
      {uploading && <SoundUploadDialog projectId={projectId} onClose={() => setUploading(false)} />}
      {confirmDialog}
    </div>
  );
}

function SoundEntryRow({
  projectId,
  entry,
  selected,
  playing,
  bindAudio,
  onPlaybackChange,
  onAudition,
  onSelect,
  busy,
  onRemove,
}: {
  projectId: string;
  entry: SoundEntryView;
  selected: boolean;
  playing: boolean;
  bindAudio: (audio: HTMLAudioElement | null) => void | (() => void);
  onPlaybackChange: (playing: boolean) => void;
  onAudition: () => void;
  onSelect: () => void;
  busy: boolean;
  onRemove: () => void;
}) {
  const { t } = useI18n();
  const selectButton = useRef<HTMLButtonElement>(null);
  const title = soundEntryTitle(entry, t);
  const review = REVIEW[entry.listeningReview];
  const layerLabel = LAYERS.find(({ id }) => id === entry.layer)?.label;
  const detailsId = useId();
  const src = resolveMediaSrc(projectId, entry.mediaPath);
  return (
    <li id={`sound-row-${entry.id}`} className="sound-library-entry" data-selected={selected}>
      <div className="sound-library-row">
        <div className="sound-library-play-slot">
          <button
            type="button"
            className="btn btn-secondary sound-library-play"
            data-playing={playing}
            disabled={!src}
            aria-label={`${playing ? t.pauseVideo : t.playVideo}: ${title}`}
            onClick={onAudition}
          >
            {playing ? (
              <Pause size={17} aria-hidden="true" />
            ) : (
              <Play size={17} aria-hidden="true" />
            )}
          </button>
        </div>
        <div className="sound-library-entry-copy">
          <h3 className="font-medium text-fg-heading">
            <button
              type="button"
              ref={selectButton}
              className="sound-library-entry-select"
              aria-expanded={selected}
              aria-controls={selected ? detailsId : undefined}
              onClick={onSelect}
            >
              <span>{title}</span>
              <ChevronDown size={14} aria-hidden="true" />
            </button>
          </h3>
          <p className="text-12 text-fg-muted">
            {layerLabel && <>{t[layerLabel]} · </>}
            <span>{soundCategoryLabel(entry.category, t)}</span>
            {!src && <> · {t.noProjectMediaFiles}</>}
          </p>
        </div>
        <span className="sound-library-duration tabular-nums">
          <span className="sr-only">{t.soundColLength}: </span>
          {formatSoundDuration(entry.durationMs)}
        </span>
      </div>
      {selected && (
        <div id={detailsId} className="sound-library-entry-management">
          {src && (
            <div className="sound-library-audio-slot">
              {/* biome-ignore lint/a11y/useMediaCaption: sound effects have no caption track */}
              <audio
                key={src}
                ref={bindAudio}
                controls
                preload="none"
                aria-label={title}
                src={src}
                onPlay={() => onPlaybackChange(true)}
                onPause={() => onPlaybackChange(false)}
                onEnded={() => onPlaybackChange(false)}
                onError={() => onPlaybackChange(false)}
              />
            </div>
          )}
          <dl className="sound-library-metadata">
            <div>
              <dt>{t.soundColSource}</dt>
              <dd>
                <span className="chip bg-chip text-fg-muted">{t[SOURCE_KEY[entry.source]]}</span>
              </dd>
            </div>
            <div>
              <dt>{t.soundColLicense}</dt>
              <dd>
                <span className="chip bg-chip text-fg-muted">
                  {t[LICENSE_KEY[entry.license.kind]]}
                </span>
              </dd>
            </div>
            <div>
              <dt>{t.soundColReview}</dt>
              <dd>
                <span className={`chip ${CHIP_TONE_CLASSES[review.tone]}`}>{t[review.key]}</span>
                {entry.qaState === "failed" && (
                  <span className={`chip ${CHIP_TONE_CLASSES.danger}`}>{t.soundQaFailedChip}</span>
                )}
              </dd>
            </div>
          </dl>
          {entry.license.kind === "cc_by" && entry.license.attribution && (
            <p className="text-12 text-fg-muted">
              {interpolateMessage(t.soundAttributionLine, { name: entry.license.attribution })}
            </p>
          )}
          <div className="sound-library-entry-actions">
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={() => {
                selectButton.current?.focus();
                onSelect();
              }}
            >
              {t.clearSelection}
            </button>
            <button
              type="button"
              className="btn btn-danger btn-sm"
              disabled={busy}
              onClick={onRemove}
            >
              {t.soundDelete}
              <span className="sr-only">: {title}</span>
            </button>
          </div>
        </div>
      )}
    </li>
  );
}
