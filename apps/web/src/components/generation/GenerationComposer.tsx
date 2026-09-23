"use client";

/**
 * Generation composer (首页会话式生成与项目选择 D-009/D-012/D-016/D-017, T-E06-F03-033;
 * 20260912 创作首页视觉重设计 — 玻璃生成卡 + 单行规格 chips).
 *
 * A controlled editor over the standard `GenerationRecipe` (D-016). Every
 * affordance derives from `props.capability` — the
 * `projectGenerationCapabilityForUi` projection — so this file contains zero
 * provider-name branching (D-012) and zero fetching:
 *
 *   - immediate feedback: `creationComposerModel.localCapabilityConflicts`
 *     re-runs the shared capability validator locally against the projection;
 *   - remote feedback: the parent owns `POST /api/generations/validate` and is
 *     only asked for it through the debounced (300ms) `onValidateRequest`
 *     callback; its conflicts arrive via `props.remoteConflicts`;
 *   - submit: `onSubmit(recipe, requestId)` hands the draft plus a fresh
 *     `crypto.randomUUID()` request id to the parent, which performs the API
 *     calls (thread creation + `POST /api/generations`).
 *
 * D-009: invalid selections are never silently dropped — conflicts render a
 * compact inline hint with current/allowed values, the invalidated spec chip
 * is outlined via `data-conflict`, and reference removals only apply on
 * explicit user confirmation. The pristine empty draft (empty prompt, no
 * references) is the card's resting state and renders no error at all
 * (`visibleDraftIssues`).
 *
 * D-010: every control is a real button/input/select/textarea with an i18n
 * accessible name and visible focus; long strings use break-words. The
 * unavailable submit state is expressed with `aria-disabled` (still focusable
 * and explainable), never a hard `disabled`.
 */

import type { Dict } from "@/lib/i18n/dictionaries";
import { interpolateMessage } from "@/lib/i18n/interpolate";
import { useI18n } from "@/lib/i18n/provider";
import type { GenerationCapabilityConflict, GenerationRecipe } from "@markartland/shared";
import { ArrowUp, ChevronDown, SlidersHorizontal, Upload, X } from "lucide-react";
import { type ChangeEvent, useEffect, useMemo, useRef, useState } from "react";
import { ReferenceTray, referenceRoleLabel } from "./ReferenceTray";
import {
  type AudioControlState,
  type ComposerConflictField,
  type UiCapabilityProjection,
  type UiModeCapability,
  VALIDATION_DEBOUNCE_MS,
  aspectOptionsFor,
  audioControlState,
  buildGenerationSummary,
  conflictFieldKeys,
  conflictedReferenceKeys,
  conformToModeCapability,
  durationOptionsFor,
  localCapabilityConflicts,
  mergeComposerConflicts,
  moveReferenceInput,
  newGenerationRequestId,
  optionsWithCurrent,
  referenceInputKey,
  removeReferenceInputs,
  resolutionOptionsFor,
  retargetRecipeModality,
  suggestedRecipeFix,
  visibleComposerConflicts,
  visibleDraftIssues,
  withImageOutput,
  withPromptText,
  withRecipeControls,
  withRecipeInputs,
  withRecipeMode,
  withRecipeSelection,
  withVideoOutput,
} from "./creationComposerModel";

export interface GenerationComposerProps {
  /** Controlled standard recipe draft (D-016). */
  recipe: GenerationRecipe;
  onRecipeChange: (recipe: GenerationRecipe) => void;
  /** UI capability projection; every availability decision comes from here. */
  capability: UiCapabilityProjection | null;
  /** Field-level conflicts returned by the parent-owned validate API call. */
  remoteConflicts?: GenerationCapabilityConflict[];
  /** Parent-owned submit in flight — marks the submit button unavailable. */
  submitPending?: boolean;
  /** Parent-owned submit outcome other than field conflicts. */
  submitError?: "failed" | "idempotency" | null;
  /** Debounced remote-validate request; the parent performs the fetch. */
  onValidateRequest?: (recipe: GenerationRecipe) => void;
  /** Parent performs the API submit; receives the client request id. */
  onSubmit: (recipe: GenerationRecipe, requestId: string) => void;
  /**
   * F-015: scope-aware upload transport, owned by the parent (the shell posts
   * to `/api/creation/assets/upload` with the draft's scope). When absent the
   * upload affordance is not rendered at all — an unavailable capability is
   * hidden, never faked.
   */
  onUpload?: (files: FileList | null) => void;
  /** Parent-owned upload in flight — disables the picker until it settles. */
  uploadPending?: boolean;
}

/** i18n lookup for shared message keys (capability codes, draft issues). */
function translateKey(t: Dict, key: string): string {
  return (t as unknown as Record<string, string | undefined>)[key] ?? key;
}

interface ComposerChipSelectProps {
  ariaLabel: string;
  chip: string;
  conflict?: string;
  value: string;
  options: Array<{ value: string; label: string; disabled?: boolean }>;
  onChange: (value: string) => void;
}

/**
 * Compact spec selector (D-009/D-010, D4): native select styled as a pill chip.
 * Preserves real form control semantics, keyboard navigation and accessibility.
 */
function ComposerChipSelect(props: ComposerChipSelectProps) {
  return (
    <label
      className="generation-composer-chip generation-composer-chip-select"
      data-chip={props.chip}
      data-conflict={props.conflict}
    >
      <span className="sr-only">{props.ariaLabel}</span>
      <select
        aria-label={props.ariaLabel}
        value={props.value}
        onChange={(event) => props.onChange(event.target.value)}
      >
        {props.options.map((option) => (
          <option key={option.value} value={option.value} disabled={option.disabled}>
            {option.label}
          </option>
        ))}
      </select>
      <ChevronDown size={14} aria-hidden="true" />
    </label>
  );
}

/**
 * F-015 file picker chip: a real labelled button that opens the file dialog
 * (D-010/D-014: accessible name, 44px chip geometry, visible focus) plus a
 * hidden file input. The composer never fetches — the parent's `onUpload`
 * performs the scope-aware POST. Clearing the input after every change keeps
 * re-picking the same file working.
 */
function ComposerUpload({
  onUpload,
  pending,
}: {
  onUpload: (files: FileList | null) => void;
  pending?: boolean;
}) {
  const { t } = useI18n();
  const inputRef = useRef<HTMLInputElement | null>(null);
  function handleChange(event: ChangeEvent<HTMLInputElement>) {
    onUpload(event.target.files);
    event.target.value = "";
  }
  return (
    <>
      <button
        type="button"
        className="generation-composer-select-trigger generation-composer-chip-upload"
        data-composer-upload="true"
        aria-label={t.creationHomeUploadAsset}
        title={t.creationHomeUploadAsset}
        disabled={pending === true}
        onClick={() => inputRef.current?.click()}
      >
        <Upload size={15} aria-hidden="true" />
        <span aria-hidden="true">{t.creationHomeUploadAsset}</span>
      </button>
      <input
        ref={inputRef}
        type="file"
        multiple
        accept="image/*,video/*,audio/*"
        className="sr-only"
        tabIndex={-1}
        aria-label={t.creationHomeUploadAsset}
        onChange={handleChange}
      />
    </>
  );
}

export function GenerationComposer(props: GenerationComposerProps) {
  const { t } = useI18n();
  const { recipe, capability } = props;
  const modeCapability: UiModeCapability | null =
    capability?.modes.find((mode) => mode.mode === recipe.mode) ?? null;

  const issues = useMemo(() => visibleDraftIssues(recipe), [recipe]);
  const conflicts = useMemo(() => {
    const local = capability ? localCapabilityConflicts(recipe, capability) : [];
    // 20260912 fix: the pristine empty draft never renders the validate API's
    // `recipe_incomplete` complaint (空草稿无报错) — the placeholder implies it.
    return visibleComposerConflicts(
      recipe,
      mergeComposerConflicts(local, props.remoteConflicts ?? []),
    );
  }, [recipe, capability, props.remoteConflicts]);
  const conflictFields = useMemo<Set<ComposerConflictField>>(
    () => conflictFieldKeys(conflicts),
    [conflicts],
  );
  const removalKeys = useMemo(
    () => new Set(conflictedReferenceKeys(recipe, conflicts)),
    [recipe, conflicts],
  );
  const fix = useMemo(
    () => (capability ? suggestedRecipeFix(recipe, capability) : { recipe, changed: false }),
    [recipe, capability],
  );
  const summary = useMemo(() => buildGenerationSummary(recipe), [recipe]);

  // 20260912: the inline hint is dismissible. Dismissal is bound to the exact
  // problem signature — editing the draft (or receiving a new conflict set)
  // derives a fresh signature, so a stale dismissal never hides a new problem.
  const [dismissedSignature, setDismissedSignature] = useState<string | null>(null);
  const hintSignature = useMemo(
    () =>
      [
        issues.map((issue) => `${issue.messageKey}:${issue.path.join("|")}`).join(";"),
        conflicts.map((conflict) => `${conflict.code}:${conflict.path.join("|")}`).join(";"),
      ].join("|"),
    [issues, conflicts],
  );
  const hintsDismissed = dismissedSignature === hintSignature;

  // 20260912: auto-grow prompt — the textarea is frameless inside the glass
  // card and grows with its content up to the CSS max-height. Re-measured
  // after every render so any draft change (and hydration) resizes it.
  const promptRef = useRef<HTMLTextAreaElement | null>(null);
  useEffect(() => {
    const element = promptRef.current;
    if (!element) return;
    element.style.height = "auto";
    element.style.height = `${element.scrollHeight}px`;
  });

  const { onValidateRequest } = props;
  useEffect(() => {
    if (!onValidateRequest) return;
    // D-002/D-009: one remote validate pass per 300ms of draft stability —
    // the parent owns the actual API call (see header comment).
    const timer = setTimeout(() => onValidateRequest(recipe), VALIDATION_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [recipe, onValidateRequest]);

  const video = recipe.modality === "video" ? recipe.output.video : null;
  const audio: AudioControlState | null = video
    ? audioControlState(
        modeCapability?.audioOutput ?? (capability ? "optional" : "none"),
        video.audioIntent,
      )
    : null;

  /** Outlines the spec chip a conflict invalidates (D-009 field mapping). */
  function chipConflict(field: ComposerConflictField): string | undefined {
    return conflictFields.has(field) ? "true" : undefined;
  }

  function setPromptText(text: string) {
    props.onRecipeChange(withPromptText(recipe, text));
  }

  function switchModality(modality: "image" | "video") {
    if (modality !== recipe.modality) {
      props.onRecipeChange(retargetRecipeModality(recipe, modality, capability));
    }
  }

  function handleSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (props.submitPending) return;
    props.onSubmit(recipe, newGenerationRequestId());
  }

  const summaryBits = [
    summary.outputSpec,
    summary.audioIntent
      ? summary.audioIntent === "native"
        ? t.generationComposerAudioNative
        : t.generationComposerAudioSilent
      : null,
    `${t.generationComposerReferencesLabel}: ${summary.referenceCount}`,
    summary.pinnedModel ?? t.generationComposerModelPolicyAuto,
  ].filter((bit): bit is string => bit !== null);

  const hintsVisible = (issues.length > 0 || conflicts.length > 0) && !hintsDismissed;
  const submitUnavailable = props.submitPending || issues.length > 0 || conflicts.length > 0;

  return (
    <form
      className="generation-composer"
      data-composer="true"
      data-modality={recipe.modality}
      onSubmit={handleSubmit}
    >
      {/* D-002 #3: frameless auto-growing prompt editor (20260912 glass card). */}
      <label className="generation-composer-prompt">
        <span className="sr-only">{t.generationComposerPromptLabel}</span>
        <textarea
          ref={promptRef}
          className="generation-composer-prompt-input break-words"
          rows={3}
          value={recipe.prompt.text}
          placeholder={t.generationComposerPromptPlaceholder}
          aria-label={t.generationComposerPromptLabel}
          onChange={(event) => setPromptText(event.target.value)}
        />
      </label>

      {/* D-002 #2: reference tray — role + ordinal, reorder, explicit remove
          (T-E06-F06-036: extracted to the ReferenceTray owner). */}
      <ReferenceTray
        inputs={recipe.inputs}
        onMove={(ordinal, delta) =>
          props.onRecipeChange(
            withRecipeInputs(recipe, moveReferenceInput(recipe.inputs, ordinal, delta)),
          )
        }
        onRemove={(key) =>
          props.onRecipeChange(
            withRecipeInputs(recipe, removeReferenceInputs(recipe.inputs, [key])),
          )
        }
      />

      {/* D-009: one compact inline hint — never a persistent error box. */}
      {hintsVisible && (
        <div
          className="generation-composer-conflicts field-error"
          role="alert"
          data-composer-conflicts="true"
        >
          <p className="sr-only">{t.generationComposerConflictsTitle}</p>
          <ul className="generation-composer-conflict-list">
            {issues.map((issue) => (
              <li
                key={`${issue.messageKey}:${issue.path.join("|")}`}
                data-draft-issue={issue.messageKey}
              >
                {translateKey(t, issue.messageKey)}
              </li>
            ))}
            {conflicts.map((conflict) => (
              <li
                key={`${conflict.code}:${conflict.path.join("|")}`}
                data-capability-conflict={conflict.code}
              >
                <span className="break-words">{translateKey(t, conflict.messageKey)}</span>
                {conflict.actual !== undefined && (
                  <span className="ml-1.5 text-zinc-400">
                    {interpolateMessage(t.generationComposerConflictActual, {
                      value: String(conflict.actual),
                    })}
                  </span>
                )}
                {conflict.allowed && conflict.allowed.length > 0 && (
                  <span className="ml-1.5 text-zinc-400">
                    {interpolateMessage(t.generationComposerConflictAllowed, {
                      values: conflict.allowed.join(", "),
                    })}
                  </span>
                )}
              </li>
            ))}
          </ul>
          {fix.changed && (
            <button
              type="button"
              className="btn-ghost"
              data-suggested-fix="true"
              onClick={() => props.onRecipeChange(fix.recipe)}
            >
              {t.generationComposerSuggestedFix}
            </button>
          )}
          <button
            type="button"
            className="btn-icon"
            data-dismiss-hints="true"
            aria-label={t.generationComposerDismissHint}
            onClick={() => setDismissedSignature(hintSignature)}
          >
            <X size={14} aria-hidden="true" />
          </button>
        </div>
      )}

      {/* D-009: confirmed removal flow for references the mode forbids. */}
      {removalKeys.size > 0 && (
        <div className="generation-composer-removals" data-pending-removals="true">
          <p className="generation-composer-field-label">
            {t.generationComposerPendingRemovalsTitle}
          </p>
          <ul className="break-words">
            {recipe.inputs
              .filter((input) => removalKeys.has(referenceInputKey(input)))
              .map((input) => (
                <li key={referenceInputKey(input)}>
                  {input.label ?? input.mediaVersionId} · {referenceRoleLabel(t, input.role)}
                </li>
              ))}
          </ul>
          <button
            type="button"
            className="btn-ghost"
            data-confirm-removal="true"
            onClick={() =>
              props.onRecipeChange(
                withRecipeInputs(recipe, removeReferenceInputs(recipe.inputs, removalKeys)),
              )
            }
          >
            {t.generationComposerConfirmRemoval}
          </button>
        </div>
      )}

      {/*
       * 20260912: the spec row — one line of compact pill chips, each showing
       * its current value directly (D-009 values stay selectable even when
       * illegal), ending with the round accent submit button.
       */}
      <div className="generation-composer-spec" data-composer-spec="true">
        <div className="generation-composer-chips" data-composer-chips="true">
          {/* D-002 #1: modality segment — fieldset keeps the group named. */}
          <fieldset className="generation-composer-modality segmented">
            <legend className="sr-only">{t.generationComposerModalityLabel}</legend>
            <button
              type="button"
              className="generation-composer-tab segmented-option"
              aria-pressed={recipe.modality === "image"}
              data-modality-tab="image"
              onClick={() => switchModality("image")}
            >
              {t.generationComposerModalityImage}
            </button>
            <button
              type="button"
              className="generation-composer-tab segmented-option"
              aria-pressed={recipe.modality === "video"}
              data-modality-tab="video"
              onClick={() => switchModality("video")}
            >
              {t.generationComposerModalityVideo}
            </button>
          </fieldset>

          <ComposerChipSelect
            ariaLabel={t.generationComposerModeLabel}
            chip="mode"
            conflict={chipConflict("mode")}
            value={recipe.mode}
            options={optionsWithCurrent(
              capability?.modes.map((mode) => mode.mode) ?? [],
              recipe.mode,
            ).map((mode) => ({ value: mode, label: mode }))}
            onChange={(mode) => {
              const nextMode = mode as GenerationRecipe["mode"];
              const updated = withRecipeMode(recipe, nextMode);
              if (capability) {
                const targetModeCap = capability.modes.find((m) => m.mode === nextMode);
                if (targetModeCap) {
                  const fixed = conformToModeCapability(updated, targetModeCap, true);
                  props.onRecipeChange(fixed.recipe);
                  return;
                }
              }
              props.onRecipeChange(updated);
            }}
          />

          <ComposerChipSelect
            ariaLabel={t.generationComposerModelPolicyLabel}
            chip="model"
            conflict={chipConflict("selection")}
            value={recipe.selection.policy}
            options={[
              { value: "auto", label: t.generationComposerModelPolicyAuto },
              {
                value: "pinned",
                label: t.generationComposerModelPolicyPinned,
                disabled: !capability,
              },
            ]}
            onChange={(policy) =>
              props.onRecipeChange(
                withRecipeSelection(
                  recipe,
                  policy === "pinned" && capability
                    ? {
                        policy: "pinned",
                        providerId: capability.providerId,
                        modelName: capability.modelName,
                      }
                    : { policy: "auto" },
                ),
              )
            }
          />
          {recipe.selection.policy === "pinned" && (
            <span className="generation-composer-pinned-model break-words" data-pinned-model="true">
              {recipe.selection.providerId}:{recipe.selection.modelName}
            </span>
          )}

          {video && (
            <>
              <ComposerChipSelect
                ariaLabel={t.generationComposerAspectLabel}
                chip="aspect"
                conflict={chipConflict("aspect")}
                value={video.aspect}
                options={optionsWithCurrent(
                  modeCapability ? aspectOptionsFor(modeCapability) : [],
                  video.aspect,
                ).map((aspect) => ({
                  value: aspect,
                  label: aspect === "adaptive" ? t.generationComposerAspectAdaptive : aspect,
                }))}
                onChange={(aspect) => props.onRecipeChange(withVideoOutput(recipe, { aspect }))}
              />
              <ComposerChipSelect
                ariaLabel={t.generationComposerDurationLabel}
                chip="duration"
                conflict={chipConflict("duration")}
                value={String(video.durationSec)}
                options={optionsWithCurrent(
                  (modeCapability ? durationOptionsFor(modeCapability, video.resolution) : []).map(
                    String,
                  ),
                  String(video.durationSec),
                ).map((duration) => ({ value: duration, label: `${duration}s` }))}
                onChange={(duration) =>
                  props.onRecipeChange(withVideoOutput(recipe, { durationSec: Number(duration) }))
                }
              />
              <ComposerChipSelect
                ariaLabel={t.generationComposerResolutionLabel}
                chip="resolution"
                conflict={chipConflict("resolution")}
                value={video.resolution}
                options={optionsWithCurrent(
                  modeCapability ? resolutionOptionsFor(modeCapability) : [],
                  video.resolution,
                ).map((resolution) => ({ value: resolution, label: resolution }))}
                onChange={(resolution) => {
                  const nextDurations = modeCapability
                    ? durationOptionsFor(modeCapability, resolution)
                    : [];
                  const nextDuration =
                    nextDurations.length > 0 && !nextDurations.includes(video.durationSec)
                      ? nextDurations[0]
                      : video.durationSec;
                  props.onRecipeChange(
                    withVideoOutput(recipe, { resolution, durationSec: nextDuration }),
                  );
                }}
              />
            </>
          )}

          {/* D-009 L-006: sound control follows the mode's audio output policy. */}
          {audio && audio.kind === "choice" && (
            <ComposerChipSelect
              ariaLabel={t.generationComposerAudioLabel}
              chip="audio"
              conflict={chipConflict("audio")}
              value={audio.intent}
              options={[
                { value: "silent", label: t.generationComposerAudioSilent },
                { value: "native", label: t.generationComposerAudioNative },
              ]}
              onChange={(audioIntent) =>
                props.onRecipeChange(
                  withVideoOutput(recipe, {
                    audioIntent: audioIntent as "silent" | "native",
                  }),
                )
              }
            />
          )}
          {audio && audio.kind === "locked-native" && (
            <div
              className="generation-composer-chip-static"
              data-chip="audio"
              aria-label={`${t.generationComposerAudioNative}. ${t.generationComposerAudioAlwaysNote}`}
              title={t.generationComposerAudioAlwaysNote}
            >
              <span className="break-words">{t.generationComposerAudioNative}</span>
              <span className="block break-words text-xs text-zinc-400" data-audio-note="always">
                {t.generationComposerAudioAlwaysNote}
              </span>
            </div>
          )}

          {recipe.modality === "image" && (
            <>
              <ComposerChipSelect
                ariaLabel={t.generationComposerAspectLabel}
                chip="aspect"
                conflict={chipConflict("aspect")}
                value={recipe.output.image.aspect}
                options={optionsWithCurrent(
                  modeCapability
                    ? aspectOptionsFor(modeCapability)
                    : ["1:1", "16:9", "9:16", "4:3", "3:4"],
                  recipe.output.image.aspect,
                ).map((aspect) => ({
                  value: aspect,
                  label: aspect,
                }))}
                onChange={(aspect) => props.onRecipeChange(withImageOutput(recipe, { aspect }))}
              />
              <ComposerChipSelect
                ariaLabel={t.generationComposerResolutionLabel}
                chip="resolution"
                conflict={chipConflict("resolution")}
                value={recipe.output.image.resolution}
                options={optionsWithCurrent(
                  modeCapability
                    ? resolutionOptionsFor(modeCapability)
                    : ["1024x1024", "768x768", "1280x720", "720x1280"],
                  recipe.output.image.resolution,
                ).map((resolution) => ({ value: resolution, label: resolution }))}
                onChange={(resolution) =>
                  props.onRecipeChange(withImageOutput(recipe, { resolution }))
                }
              />
              <label
                className="generation-composer-chip generation-composer-chip-count"
                data-chip="count"
                data-conflict={chipConflict("count")}
              >
                <span className="sr-only">{t.generationComposerCountLabel}</span>
                <span className="generation-composer-chip-prefix" aria-hidden="true">
                  ×
                </span>
                <input
                  type="number"
                  min={1}
                  max={8}
                  aria-label={t.generationComposerCountLabel}
                  value={recipe.output.image.count}
                  onChange={(event) => {
                    const count = Number.parseInt(event.target.value, 10);
                    if (!Number.isFinite(count)) return;
                    props.onRecipeChange(
                      withImageOutput(recipe, { count: Math.min(8, Math.max(1, count)) }),
                    );
                  }}
                />
              </label>
            </>
          )}

          {/* F-015: scope-aware upload entry, appended after every spec field so
              the D-014 spec order is untouched. The parent owns the transport
              (draft scope + `/api/creation/assets/upload`); without it the
              control is not rendered rather than shown as a dead affordance. */}
          {props.onUpload && (
            <ComposerUpload onUpload={props.onUpload} pending={props.uploadPending} />
          )}
        </div>

        {/* D-009 second layer: advanced disclosure, capability-gated. Kept as sibling to chips scroll container so the panel is never clipped. */}
        <details className="generation-composer-advanced" data-advanced="true">
          <summary className="generation-composer-chip generation-composer-advanced-toggle btn-ghost">
            <SlidersHorizontal size={14} aria-hidden="true" />
            <span>{t.generationComposerAdvancedLabel}</span>
          </summary>
          <div className="generation-composer-advanced-panel popover">
            <label>
              <span className="generation-composer-field-label">
                {t.generationComposerSeedLabel}
              </span>
              <input
                type="number"
                className="input"
                min={0}
                max={4294967295}
                aria-label={t.generationComposerSeedLabel}
                placeholder={t.generationComposerSeedPlaceholder}
                value={recipe.controls.seed ?? ""}
                onChange={(event) => {
                  const raw = event.target.value.trim();
                  const parsed = raw === "" ? undefined : Number.parseInt(raw, 10);
                  const seed =
                    parsed !== undefined && Number.isFinite(parsed)
                      ? Math.min(4294967295, Math.max(0, parsed))
                      : undefined;
                  props.onRecipeChange(
                    withRecipeControls(recipe, {
                      ...recipe.controls,
                      seed,
                    }),
                  );
                }}
              />
            </label>
            <label className="generation-composer-check">
              <input
                type="checkbox"
                aria-label={t.generationComposerPromptEnhancementLabel}
                checked={recipe.controls.promptEnhancement}
                onChange={(event) =>
                  props.onRecipeChange(
                    withRecipeControls(recipe, {
                      ...recipe.controls,
                      promptEnhancement: event.target.checked,
                    }),
                  )
                }
              />
              <span>{t.generationComposerPromptEnhancementLabel}</span>
            </label>
            <label className="generation-composer-check">
              <input
                type="checkbox"
                aria-label={t.generationComposerWatermarkLabel}
                checked={recipe.controls.watermark ?? false}
                onChange={(event) =>
                  props.onRecipeChange(
                    withRecipeControls(recipe, {
                      ...recipe.controls,
                      watermark: event.target.checked,
                    }),
                  )
                }
              />
              <span>{t.generationComposerWatermarkLabel}</span>
            </label>
            {modeCapability?.economyMode && (
              <label className="generation-composer-check">
                <input
                  type="checkbox"
                  aria-label={t.generationComposerEconomyModeLabel}
                  checked={recipe.controls.economyMode ?? false}
                  onChange={(event) =>
                    props.onRecipeChange(
                      withRecipeControls(recipe, {
                        ...recipe.controls,
                        economyMode: event.target.checked,
                      }),
                    )
                  }
                />
                <span>{t.generationComposerEconomyModeLabel}</span>
              </label>
            )}
            {modeCapability && modeCapability.frameRatePolicies.length > 1 && (
              <label>
                <span className="generation-composer-field-label">
                  {t.generationComposerFrameRateLabel}
                </span>
                <select
                  aria-label={t.generationComposerFrameRateLabel}
                  className="input"
                  value={video?.frameRatePolicy ?? modeCapability.frameRatePolicies[0]}
                  onChange={(event) =>
                    props.onRecipeChange(
                      withVideoOutput(recipe, {
                        frameRatePolicy: event.target.value as "provider_native" | "24fps",
                      }),
                    )
                  }
                >
                  {modeCapability.frameRatePolicies.map((policy) => (
                    <option key={policy} value={policy}>
                      {policy}
                    </option>
                  ))}
                </select>
              </label>
            )}
          </div>
        </details>

        {/* D-010: unavailable state is aria-disabled — focusable + explainable. */}
        <button
          type="submit"
          className="generation-composer-submit btn-icon"
          data-generation-submit="true"
          data-unavailable={submitUnavailable ? "true" : undefined}
          aria-disabled={submitUnavailable ? "true" : undefined}
          aria-label={
            props.submitPending ? t.generationComposerSubmitting : t.generationComposerSubmit
          }
        >
          <ArrowUp size={20} aria-hidden="true" />
        </button>
      </div>

      {/* D-002 #5: expected-result summary before submit. */}
      <p className="generation-composer-summary break-words" data-generation-summary="true">
        {t.generationComposerSummaryLabel}: {summaryBits.join(" · ")}
      </p>

      {/* D-009: submit outcomes render as compact inline alerts. */}
      {props.submitError === "failed" && (
        <p
          className="generation-composer-submit-error field-error"
          role="alert"
          data-submit-error="failed"
        >
          {t.generationComposerSubmitFailed}
        </p>
      )}
      {props.submitError === "idempotency" && (
        <p
          className="generation-composer-submit-error field-error"
          role="alert"
          data-submit-error="idempotency"
        >
          {t.generationComposerIdempotencyConflict}
        </p>
      )}
    </form>
  );
}
