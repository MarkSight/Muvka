"use client";

/**
 * Generation composer (首页会话式生成与项目选择 D-009/D-012/D-016/D-017;
 * 2026-09-24 生成卡重设计 — 模型目录驱动 + 创作路线 + 参考槽位).
 *
 * A controlled editor over the standard `GenerationRecipe` (D-016). The card
 * reads top-down in the order a creator decides:
 *
 *   1. toolbar — modality (image/video), creation route (文生视频 / 首帧 /
 *      多图参考 …: the union of the chosen model family's modes, localized)
 *      and the model family picker with deployment + availability badges;
 *   2. reference stage — named frame slots / thumbnail pool for the route;
 *   3. prompt — route-aware placeholder, idea chips, Ctrl+Enter submit;
 *   4. spec pills — aspect glyph tiles, resolution tiers, a duration slider
 *      over the exact legal durations, audio policy, count, advanced panel;
 *      and the submit button.
 *
 * Every option comes from `props.capability` / `props.catalog` (zero
 * provider-name branching, D-012) and every change goes through the pure
 * catalog model, which keeps the draft a legal combination (defaults follow
 * the family's recommendation). Without a catalog the composer degrades to
 * the capability-only behaviour.
 *
 * D-009: conflicts render as one compact inline hint; the invalidated pill is
 * outlined via `data-conflict`; reference removals need explicit
 * confirmation. D-010: real buttons/inputs with i18n names and visible focus;
 * the unavailable submit state is `aria-disabled` (focusable, explainable).
 */

import {
  type CreationModelCatalogEntry,
  type ResolutionTierNote,
  catalogForModality,
} from "@/lib/creationModelCatalog";
import type { Dict } from "@/lib/i18n/dictionaries";
import { interpolateMessage } from "@/lib/i18n/interpolate";
import { useI18n } from "@/lib/i18n/provider";
import type {
  CreationGenerationMode,
  GenerationCapabilityConflict,
  GenerationInputRole,
  GenerationRecipe,
} from "@markartland/shared";
import {
  ArrowUp,
  AudioLines,
  Clapperboard,
  Clock3,
  Dices,
  Film,
  Image as ImageIcon,
  ImagePlus,
  Images,
  Layers,
  Loader2,
  Minus,
  MonitorPlay,
  Moon,
  Plus,
  Scissors,
  SlidersHorizontal,
  Sparkles,
  Timer,
  VolumeX,
  X,
} from "lucide-react";
import { type ChangeEvent, type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { ComposerPolish } from "./ComposerPolish";
import { AspectGlyphMark, ComposerPopover, RadioChoices } from "./ComposerPopover";
import { ComposerReferenceStage } from "./ComposerReferenceStage";
import { referenceRoleLabel } from "./ReferenceTray";
import {
  type ModelFamily,
  acceptForKinds,
  applyFamily,
  applyMode,
  familyForRecipe,
  modelFamilies,
  modesForModality,
  reconcileAfterRemoval,
  referenceSlotPlan,
  switchModality,
  usableModesOf,
} from "./creationCatalogModel";
import {
  type ComposerConflictField,
  type UiCapabilityProjection,
  type UiModeCapability,
  VALIDATION_DEBOUNCE_MS,
  aspectOptionsFor,
  audioControlState,
  conflictFieldKeys,
  conflictedReferenceKeys,
  conformToModeCapability,
  durationOptionsFor,
  localCapabilityConflicts,
  mergeComposerConflicts,
  moveReferenceInput,
  newGenerationRequestId,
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
  withVideoOutput,
} from "./creationComposerModel";

export interface GenerationComposerProps {
  /** Controlled standard recipe draft (D-016). */
  recipe: GenerationRecipe;
  onRecipeChange: (recipe: GenerationRecipe) => void;
  /** UI capability projection for the recipe; every option comes from here. */
  capability: UiCapabilityProjection | null;
  /**
   * Model catalog (`GET /api/generations/catalog`): `undefined` = not wired
   * (capability-only mode), `null` = still loading, `[]` = nothing offered.
   */
  catalog?: readonly CreationModelCatalogEntry[] | null;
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
   * F-015: scope-aware upload transport, owned by the parent. `slotRole` is
   * the frame slot the user clicked (absent for the reference pool). When the
   * prop is absent no upload affordance renders — never a dead control.
   */
  onUpload?: (files: FileList | null, slotRole?: GenerationInputRole) => void;
  /** Parent-owned upload in flight — disables the pickers until it settles. */
  uploadPending?: boolean;
  /** Opens the asset library drawer (reference picking from history). */
  onOpenLibrary?: () => void;
  /**
   * AI 润色: the parent calls the text model with the family's skill and
   * resolves the polished prompt, or `null` after reporting a failure itself.
   * Absent → no polish symbol.
   */
  onPolish?: (recipe: GenerationRecipe, familyId: string) => Promise<string | null>;
  /** The draft is autosaved (草稿系统) — shown quietly in the summary line. */
  draftSaved?: boolean;
}

/** i18n lookup for shared message keys (capability codes, draft issues). */
function translateKey(t: Dict, key: string): string {
  return (t as unknown as Record<string, string | undefined>)[key] ?? key;
}

const FAMILY_LABEL_KEYS: Record<string, keyof Dict> = {
  "minimax-h3-local": "generationModelFamilyMinimaxH3Local",
  "comfyui-image-local": "generationModelFamilyComfyImageLocal",
  "minimax-h3-cloud": "generationModelFamilyMinimaxH3Cloud",
  "minimax-h3-max-cloud": "generationModelFamilyMinimaxH3MaxCloud",
  "seedance-2-5": "generationModelFamilySeedance25",
  "seedance-2-0": "generationModelFamilySeedance20",
};

export function modelFamilyLabel(t: Dict, familyId: string): string {
  const key = FAMILY_LABEL_KEYS[familyId];
  return key ? String(t[key]) : (familyId.split(":")[1] ?? familyId);
}

export function modeLabel(
  t: Dict,
  mode: CreationGenerationMode,
  modality: "image" | "video",
): string {
  switch (mode) {
    case "text":
      return modality === "image"
        ? t.generationComposerModeImageText
        : t.generationComposerModeVideoText;
    case "first":
      return t.generationComposerModeFirst;
    case "last":
      return t.generationComposerModeLast;
    case "first_last":
      return t.generationComposerModeFirstLast;
    case "reference":
      return t.generationComposerModeReference;
    case "edit":
      return t.generationComposerModeEdit;
    default:
      return t.generationComposerModeExtend;
  }
}

function modeHint(t: Dict, mode: CreationGenerationMode): string {
  switch (mode) {
    case "text":
      return t.generationComposerModeTextHint;
    case "first":
      return t.generationComposerModeFirstHint;
    case "last":
      return t.generationComposerModeLastHint;
    case "first_last":
      return t.generationComposerModeFirstLastHint;
    case "reference":
      return t.generationComposerModeReferenceHint;
    case "edit":
      return t.generationComposerModeEditHint;
    default:
      return t.generationComposerModeExtendHint;
  }
}

/*
 * §7.1: the aspect picker order is owned by `sortAspects` (catalog order, with
 * `adaptive` always first) and reaches this component already sorted through
 * `aspectOptionsFor`. The local "most-used ratios first, adaptive last"
 * priority list was removed here — it re-sorted that catalog result and put
 * `adaptive` last, contradicting B2.
 */

function tierNoteLabel(t: Dict, note: ResolutionTierNote | undefined): string | undefined {
  switch (note) {
    case "draft":
      return t.generationComposerTierDraft;
    case "native":
      return t.generationComposerTierNative;
    case "hd":
      return t.generationComposerTierHd;
    case "upscaled":
      return t.generationComposerTierUpscaled;
    default:
      return undefined;
  }
}

const MODE_ICONS: Record<string, ReactNode> = {
  text: <Sparkles size={14} aria-hidden="true" />,
  first: <ImagePlus size={14} aria-hidden="true" />,
  last: <ImagePlus size={14} aria-hidden="true" />,
  first_last: <Film size={14} aria-hidden="true" />,
  reference: <Images size={14} aria-hidden="true" />,
  edit: <Scissors size={14} aria-hidden="true" />,
  extend: <Layers size={14} aria-hidden="true" />,
};

function promptPlaceholder(t: Dict, recipe: GenerationRecipe): string {
  if (recipe.modality === "image") return t.generationComposerPlaceholderImage;
  if (recipe.mode === "reference") return t.generationComposerPlaceholderVideoReference;
  if (recipe.mode === "text") return t.generationComposerPlaceholderVideoText;
  return t.generationComposerPlaceholderVideoFrames;
}

/** Highlights shown under a family in the model picker, from its capability. */
function familyHighlights(t: Dict, family: ModelFamily): string[] {
  const modes = family.entries.flatMap((entry) => usableModesOf(entry.capability));
  const bits: string[] = [];
  const durations = modes.flatMap((mode) =>
    mode.resolutionDurations.flatMap((row) => row.durationsSec),
  );
  if (family.modality === "video" && durations.length > 0) {
    bits.push(
      interpolateMessage(t.generationComposerCapabilityDuration, {
        min: String(Math.min(...durations)),
        max: String(Math.max(...durations)),
      }),
    );
  }
  const resolutions = [
    ...new Set(modes.flatMap((mode) => mode.resolutionDurations.map((row) => row.resolution))),
  ];
  if (resolutions.length > 0) bits.push(resolutions.join(" / "));
  if (modes.some((mode) => mode.audioOutput !== "none") && family.modality === "video") {
    bits.push(t.generationComposerCapabilityNativeAudio);
  }
  const maxRefs = Math.max(
    0,
    ...modes.filter((mode) => mode.mode === "reference").map((mode) => mode.maxMixedInputs),
  );
  if (maxRefs > 0) {
    bits.push(
      interpolateMessage(t.generationComposerCapabilityReferences, { count: String(maxRefs) }),
    );
  }
  return bits;
}

function appendIdea(text: string, idea: string): string {
  const trimmed = text.trimEnd();
  if (trimmed === "") return idea;
  if (/[，。,.!！?？；;、]$/.test(trimmed)) return `${trimmed}${idea}`;
  return `${trimmed}${/[　-鿿]/.test(idea) ? "，" : ", "}${idea}`;
}

export function GenerationComposer(props: GenerationComposerProps) {
  const { t } = useI18n();
  const { recipe, capability } = props;
  const catalog = props.catalog ?? null;
  const catalogWired = props.catalog !== undefined;
  const modeCapability: UiModeCapability | null =
    capability?.modes.find((mode) => mode.mode === recipe.mode) ?? null;

  const issues = useMemo(() => visibleDraftIssues(recipe), [recipe]);
  const conflicts = useMemo(() => {
    const local = capability ? localCapabilityConflicts(recipe, capability) : [];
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

  const families = useMemo(
    () => (catalog ? modelFamilies(catalog, recipe.modality) : []),
    [catalog, recipe.modality],
  );
  const family = useMemo(
    () => (catalog ? familyForRecipe(catalog, recipe) : null),
    [catalog, recipe],
  );
  const routes = useMemo<CreationGenerationMode[]>(() => {
    const offered = family
      ? family.modes
      : catalog
        ? modesForModality(catalog, recipe.modality)
        : capability
          ? usableModesOf(capability).map((mode) => mode.mode)
          : [];
    // D-009: an unsupported current route stays visible (and checked) next to
    // its conflict instead of silently vanishing from the strip.
    return offered.includes(recipe.mode) ? offered : [...offered, recipe.mode];
  }, [family, catalog, capability, recipe.modality, recipe.mode]);
  const plan = useMemo(() => referenceSlotPlan(modeCapability), [modeCapability]);

  // AI 润色 state: a burst per press, the pre-polish text for one-tap undo.
  const [polishPending, setPolishPending] = useState(false);
  const [polishBurst, setPolishBurst] = useState(0);
  const [polishUndo, setPolishUndo] = useState<string | null>(null);
  const [polishHint, setPolishHint] = useState(false);
  async function polish() {
    setPolishBurst((count) => count + 1);
    if (!props.onPolish) return;
    if (recipe.prompt.text.trim() === "") {
      setPolishHint(true);
      return;
    }
    setPolishHint(false);
    setPolishPending(true);
    const before = recipe.prompt.text;
    try {
      const polished = await props.onPolish(recipe, family?.id ?? "");
      if (polished && polished !== before) {
        setPolishUndo(before);
        change(withPromptText(recipe, polished));
      }
    } finally {
      setPolishPending(false);
    }
  }

  // The inline hint is dismissible per problem signature (a new problem re-shows it).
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

  // Auto-grow prompt, re-measured after every render.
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
    // D-002/D-009: one remote validate pass per 300ms of draft stability.
    const timer = setTimeout(() => onValidateRequest(recipe), VALIDATION_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [recipe, onValidateRequest]);

  // One hidden file input serves every slot; the clicked slot is remembered.
  const fileRef = useRef<HTMLInputElement | null>(null);
  const pendingSlot = useRef<GenerationInputRole | undefined>(undefined);
  const [accept, setAccept] = useState("image/*");
  function pickFiles(role?: GenerationInputRole) {
    pendingSlot.current = role;
    setAccept(
      role === "edit_target"
        ? "video/*"
        : role
          ? "image/*"
          : plan.pool.max > 0
            ? acceptForKinds(plan.pool.kinds)
            : "image/*",
    );
    // Let React commit the accept attribute before the dialog opens.
    setTimeout(() => fileRef.current?.click(), 0);
  }
  function handleFiles(event: ChangeEvent<HTMLInputElement>) {
    props.onUpload?.(event.target.files, pendingSlot.current);
    event.target.value = "";
  }

  const video = recipe.modality === "video" ? recipe.output.video : null;
  const audio = video
    ? audioControlState(
        modeCapability?.audioOutput ?? (capability ? "optional" : "none"),
        video.audioIntent,
      )
    : null;

  function chipConflict(field: ComposerConflictField): boolean {
    return conflictFields.has(field);
  }

  function change(next: GenerationRecipe) {
    props.onRecipeChange(next);
  }

  function selectModality(modality: "image" | "video") {
    if (modality === recipe.modality) return;
    change(
      catalog && catalog.length > 0
        ? switchModality(catalog, recipe, modality)
        : retargetRecipeModality(recipe, modality, capability),
    );
  }

  function selectMode(mode: CreationGenerationMode) {
    if (mode === recipe.mode) return;
    if (catalog && catalog.length > 0) {
      change(applyMode(catalog, recipe, mode));
      return;
    }
    const updated = withRecipeMode(recipe, mode);
    const target = capability?.modes.find((entry) => entry.mode === mode);
    change(target ? conformToModeCapability(updated, target, true).recipe : updated);
  }

  function removeReference(key: string) {
    const next = withRecipeInputs(recipe, removeReferenceInputs(recipe.inputs, [key]));
    change(catalog ? reconcileAfterRemoval(catalog, next) : next);
  }

  function handleSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (submitUnavailable) {
      // Re-surface a dismissed hint so the blocked submit explains itself.
      setDismissedSignature(null);
      return;
    }
    props.onSubmit(recipe, newGenerationRequestId());
  }

  const hintsVisible = (issues.length > 0 || conflicts.length > 0) && !hintsDismissed;
  const submitUnavailable =
    props.submitPending === true || issues.length > 0 || conflicts.length > 0;

  // §7.1/B2: `aspectOptionsFor` already returns the catalog order with
  // `adaptive` first — never re-sort here.
  const aspectChoices = modeCapability ? aspectOptionsFor(modeCapability) : [];
  const resolutionChoices = modeCapability ? resolutionOptionsFor(modeCapability) : [];
  const currentAspect = video
    ? video.aspect
    : recipe.modality === "image"
      ? recipe.output.image.aspect
      : "";
  const currentResolution = video
    ? video.resolution
    : recipe.modality === "image"
      ? recipe.output.image.resolution
      : "";
  const aspectText =
    currentAspect === "adaptive" ? t.generationComposerAspectAdaptive : currentAspect;
  const durations =
    modeCapability && video ? durationOptionsFor(modeCapability, video.resolution) : [];
  const durationIndex = video ? Math.max(0, durations.indexOf(video.durationSec)) : 0;
  const durationPresets = [
    ...new Set([durations[0], 5, 8, 10, durations[durations.length - 1]]),
  ].filter((value): value is number => value !== undefined && durations.includes(value));

  function setAspect(aspect: string) {
    change(video ? withVideoOutput(recipe, { aspect }) : withImageOutput(recipe, { aspect }));
  }
  function setResolution(resolution: string) {
    if (!video) {
      change(withImageOutput(recipe, { resolution }));
      return;
    }
    const next = modeCapability ? durationOptionsFor(modeCapability, resolution) : [];
    const durationSec =
      next.length > 0 && !next.includes(video.durationSec)
        ? (next[0] as number)
        : video.durationSec;
    change(withVideoOutput(recipe, { resolution, durationSec }));
  }

  const summaryBits = [
    family ? modelFamilyLabel(t, family.id) : null,
    modeLabel(t, recipe.mode, recipe.modality),
    video
      ? `${video.durationSec}s · ${aspectText} · ${video.resolution}`
      : recipe.modality === "image"
        ? `${interpolateMessage(t.generationComposerCountValue, { count: String(recipe.output.image.count) })} · ${aspectText} · ${recipe.output.image.resolution}`
        : null,
    video
      ? video.audioIntent === "native"
        ? t.generationComposerAudioNative
        : t.generationComposerAudioSilent
      : null,
    recipe.inputs.length > 0
      ? `${t.generationComposerReferencesLabel} ${recipe.inputs.length}`
      : null,
  ].filter((bit): bit is string => bit !== null);

  const ideas = (
    recipe.modality === "video" ? t.generationComposerCameraMoves : t.generationComposerImageStyles
  )
    .split("|")
    .filter(Boolean);

  const showStage = plan.frames.length > 0 || plan.pool.max > 0 || recipe.inputs.length > 0;
  const noModels =
    catalogWired && catalog !== null && catalogForModality(catalog, recipe.modality).length === 0;

  return (
    <form
      className="generation-composer"
      data-composer="true"
      data-modality={recipe.modality}
      data-mode={recipe.mode}
      onSubmit={handleSubmit}
    >
      {/* 1 — toolbar: modality · creation route · model */}
      <div className="gc-toolbar">
        <fieldset
          className="generation-composer-modality gc-modality"
          data-active={recipe.modality}
        >
          <legend className="sr-only">{t.generationComposerModalityLabel}</legend>
          <span className="gc-modality-thumb" aria-hidden="true" />
          <button
            type="button"
            className="generation-composer-tab gc-modality-option"
            aria-pressed={recipe.modality === "video"}
            data-modality-tab="video"
            onClick={() => selectModality("video")}
          >
            <MonitorPlay size={15} aria-hidden="true" />
            <span>{t.generationComposerModalityVideo}</span>
          </button>
          <button
            type="button"
            className="generation-composer-tab gc-modality-option"
            aria-pressed={recipe.modality === "image"}
            data-modality-tab="image"
            onClick={() => selectModality("image")}
          >
            <ImageIcon size={15} aria-hidden="true" />
            <span>{t.generationComposerModalityImage}</span>
          </button>
        </fieldset>

        {routes.length > 0 && (
          <div
            className="gc-routes"
            role="radiogroup"
            aria-label={t.generationComposerModeLabel}
            data-conflict={chipConflict("mode") ? "true" : undefined}
          >
            {routes.map((mode) => (
              <button
                key={mode}
                type="button"
                role="radio"
                aria-checked={recipe.mode === mode}
                className="gc-route"
                data-mode-route={mode}
                title={modeHint(t, mode)}
                onClick={() => selectMode(mode)}
              >
                {MODE_ICONS[mode]}
                <span>{modeLabel(t, mode, recipe.modality)}</span>
              </button>
            ))}
          </div>
        )}

        {catalogWired && (
          <div className="gc-toolbar-end">
            {catalog === null ? (
              <span className="gc-pill gc-pill-static" data-chip="model">
                <Loader2 size={14} className="gc-spin" aria-hidden="true" />
                <span className="gc-pill-value">{t.generationComposerModelLoading}</span>
              </span>
            ) : families.length > 0 && family ? (
              <ComposerPopover
                label={t.generationComposerModelLabel}
                chip="model"
                align="end"
                conflict={chipConflict("selection")}
                valueText={modelFamilyLabel(t, family.id)}
                panelClassName="gc-model-panel"
                icon={
                  <span
                    className="gc-status-dot"
                    data-availability={family.availability}
                    aria-hidden="true"
                  />
                }
                value={
                  <>
                    {modelFamilyLabel(t, family.id)}
                    <span className="gc-badge" data-deployment={family.deployment}>
                      {family.deployment === "local"
                        ? t.generationComposerModelLocal
                        : t.generationComposerModelCloud}
                    </span>
                  </>
                }
              >
                {(close) => (
                  <RadioChoices
                    label={t.generationComposerModelLabel}
                    layout="list"
                    value={family.id}
                    onChange={(familyId) => {
                      change(applyFamily(catalog, recipe, familyId));
                      close();
                    }}
                    choices={families.map((candidate) => ({
                      value: candidate.id,
                      ariaLabel: `${modelFamilyLabel(t, candidate.id)} · ${
                        candidate.availability === "unavailable"
                          ? t.generationComposerModelUnavailable
                          : t.generationComposerModelConnected
                      }`,
                      disabled: candidate.availability === "unavailable",
                      visual: (
                        <span
                          className="gc-status-dot"
                          data-availability={candidate.availability}
                          aria-hidden="true"
                        />
                      ),
                      label: (
                        <>
                          <span className="gc-model-name">{modelFamilyLabel(t, candidate.id)}</span>
                          <span className="gc-badge" data-deployment={candidate.deployment}>
                            {candidate.deployment === "local"
                              ? t.generationComposerModelLocal
                              : t.generationComposerModelCloud}
                          </span>
                        </>
                      ),
                      hint:
                        candidate.availability === "unavailable"
                          ? t.generationComposerModelConnectHint
                          : familyHighlights(t, candidate).join(" · "),
                    }))}
                  />
                )}
              </ComposerPopover>
            ) : null}
          </div>
        )}
      </div>

      {noModels && (
        <p className="gc-notice" role="status">
          {t.generationComposerModelEmpty}
        </p>
      )}
      {family && family.availability === "unavailable" && (
        <p className="gc-notice" role="status">
          {t.generationComposerModelConnectHint}
        </p>
      )}

      {/* 2 — reference stage for the route */}
      {showStage && (
        <ComposerReferenceStage
          inputs={recipe.inputs}
          plan={plan}
          conflictKeys={removalKeys}
          uploadPending={props.uploadPending}
          onPick={props.onUpload ? pickFiles : undefined}
          onOpenLibrary={props.onOpenLibrary}
          onRemove={removeReference}
          onMove={(ordinal, delta) =>
            change(withRecipeInputs(recipe, moveReferenceInput(recipe.inputs, ordinal, delta)))
          }
        />
      )}

      {/* 3 — prompt */}
      <div className="gc-prompt-row">
        <label className="generation-composer-prompt">
          <span className="sr-only">{t.generationComposerPromptLabel}</span>
          <textarea
            ref={promptRef}
            className="generation-composer-prompt-input break-words"
            rows={2}
            value={recipe.prompt.text}
            placeholder={promptPlaceholder(t, recipe)}
            aria-label={t.generationComposerPromptLabel}
            data-conflict={chipConflict("prompt") ? "true" : undefined}
            onChange={(event) => {
              // Typing after a polish makes the text the user's own again.
              if (polishUndo !== null) setPolishUndo(null);
              change(withPromptText(recipe, event.target.value));
            }}
            onKeyDown={(event) => {
              if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
                event.preventDefault();
                event.currentTarget.form?.requestSubmit();
              }
            }}
          />
        </label>
        {props.onPolish && (
          <ComposerPolish
            pending={polishPending}
            burst={polishBurst}
            canUndo={polishUndo !== null}
            onPolish={() => void polish()}
            onUndo={() => {
              if (polishUndo === null) return;
              change(withPromptText(recipe, polishUndo));
              setPolishUndo(null);
            }}
          />
        )}
      </div>
      {polishHint && recipe.prompt.text.trim() === "" && (
        <p className="gc-footnote" role="status">
          {t.generationComposerPolishEmpty}
        </p>
      )}

      {ideas.length > 0 && (
        <div className="gc-ideas" role="group" aria-label={t.generationComposerInspirationLabel}>
          <span className="gc-ideas-label" aria-hidden="true">
            <Sparkles size={12} />
            {t.generationComposerInspirationLabel}
          </span>
          {ideas.map((idea) => (
            <button
              key={idea}
              type="button"
              className="gc-idea"
              onClick={() => change(withPromptText(recipe, appendIdea(recipe.prompt.text, idea)))}
            >
              {idea}
            </button>
          ))}
        </div>
      )}

      {recipe.modality === "image" &&
        props.onUpload &&
        routes.length <= 1 &&
        recipe.inputs.length === 0 && (
          <p className="gc-footnote">{t.generationComposerImageTextOnly}</p>
        )}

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
                  <span className="gc-conflict-detail">
                    {interpolateMessage(t.generationComposerConflictActual, {
                      value: String(conflict.actual),
                    })}
                  </span>
                )}
                {conflict.allowed && conflict.allowed.length > 0 && (
                  <span className="gc-conflict-detail">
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
              className="gc-fix"
              data-suggested-fix="true"
              onClick={() => change(fix.recipe)}
            >
              {t.generationComposerSuggestedFix}
            </button>
          )}
          <button
            type="button"
            className="gc-dismiss"
            data-dismiss-hints="true"
            aria-label={t.generationComposerDismissHint}
            onClick={() => setDismissedSignature(hintSignature)}
          >
            <X size={14} aria-hidden="true" />
          </button>
        </div>
      )}

      {/* D-009: confirmed removal flow for references the route forbids. */}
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
                  #{input.ordinal + 1} · {referenceRoleLabel(t, input.role)}
                </li>
              ))}
          </ul>
          <button
            type="button"
            className="gc-fix"
            data-confirm-removal="true"
            onClick={() => {
              const next = withRecipeInputs(
                recipe,
                removeReferenceInputs(recipe.inputs, removalKeys),
              );
              change(catalog ? reconcileAfterRemoval(catalog, next) : next);
            }}
          >
            {t.generationComposerConfirmRemoval}
          </button>
        </div>
      )}

      {/* 4 — spec pills + submit */}
      <div className="generation-composer-spec" data-composer-spec="true">
        <div className="generation-composer-chips" data-composer-chips="true">
          {aspectChoices.length > 0 && (
            <ComposerPopover
              panelClassName="gc-aspect-panel"
              label={t.generationComposerAspectLabel}
              chip="aspect"
              conflict={chipConflict("aspect")}
              static={aspectChoices.length === 1 && aspectChoices[0] === currentAspect}
              valueText={aspectText}
              icon={<AspectGlyphMark aspect={currentAspect} size={16} />}
              value={aspectText}
            >
              {(close) => (
                <RadioChoices
                  label={t.generationComposerAspectLabel}
                  layout="strip"
                  value={currentAspect}
                  onChange={(aspect) => {
                    setAspect(aspect);
                    close();
                  }}
                  choices={aspectChoices.map((aspect) => ({
                    value: aspect,
                    label: aspect === "adaptive" ? t.generationComposerAspectAdaptive : aspect,
                    visual: <AspectGlyphMark aspect={aspect} size={30} />,
                  }))}
                />
              )}
            </ComposerPopover>
          )}

          {resolutionChoices.length > 0 && (
            <ComposerPopover
              label={t.generationComposerResolutionLabel}
              chip="resolution"
              conflict={chipConflict("resolution")}
              static={resolutionChoices.length === 1 && resolutionChoices[0] === currentResolution}
              title={
                resolutionChoices.length === 1
                  ? t.generationComposerResolutionSingleNote
                  : undefined
              }
              valueText={currentResolution}
              icon={<Clapperboard size={14} aria-hidden="true" />}
              value={currentResolution}
            >
              {(close) => (
                <RadioChoices
                  label={t.generationComposerResolutionLabel}
                  value={currentResolution}
                  onChange={(resolution) => {
                    setResolution(resolution);
                    close();
                  }}
                  choices={resolutionChoices.map((resolution) => ({
                    hint: tierNoteLabel(t, family?.tierNotes[resolution]),
                    value: resolution,
                    label: resolution,
                  }))}
                />
              )}
            </ComposerPopover>
          )}

          {video && durations.length > 0 && (
            <ComposerPopover
              label={t.generationComposerDurationLabel}
              chip="duration"
              conflict={chipConflict("duration")}
              static={durations.length === 1 && durations[0] === video.durationSec}
              valueText={`${video.durationSec}s`}
              icon={<Timer size={14} aria-hidden="true" />}
              value={`${video.durationSec}s`}
              panelClassName="gc-duration-panel"
            >
              {() => (
                <div className="gc-duration">
                  <output className="gc-duration-value">
                    {video.durationSec}
                    <small>s</small>
                  </output>
                  <input
                    type="range"
                    className="gc-range"
                    min={0}
                    max={Math.max(0, durations.length - 1)}
                    step={1}
                    value={durationIndex}
                    aria-label={t.generationComposerDurationLabel}
                    aria-valuetext={`${video.durationSec}s`}
                    style={{
                      ["--gc-range-fill" as string]: `${durations.length > 1 ? (durationIndex / (durations.length - 1)) * 100 : 100}%`,
                    }}
                    onChange={(event) => {
                      const durationSec = durations[Number(event.target.value)];
                      if (durationSec !== undefined)
                        change(withVideoOutput(recipe, { durationSec }));
                    }}
                  />
                  <div className="gc-range-scale" aria-hidden="true">
                    <span>{durations[0]}s</span>
                    <span>{durations[durations.length - 1]}s</span>
                  </div>
                  <RadioChoices
                    label={t.generationComposerDurationLabel}
                    value={String(video.durationSec)}
                    onChange={(value) =>
                      change(withVideoOutput(recipe, { durationSec: Number(value) }))
                    }
                    choices={durationPresets.map((value) => ({
                      value: String(value),
                      label: `${value}s`,
                    }))}
                  />
                </div>
              )}
            </ComposerPopover>
          )}

          {/* D-009 L-006: sound control follows the route's audio output policy. */}
          {audio && audio.kind === "choice" && (
            <button
              type="button"
              className="gc-pill"
              data-chip="audio"
              data-conflict={chipConflict("audio") ? "true" : undefined}
              aria-pressed={audio.intent === "native"}
              aria-label={t.generationComposerAudioLabel}
              onClick={() =>
                change(
                  withVideoOutput(recipe, {
                    audioIntent: audio.intent === "native" ? "silent" : "native",
                  }),
                )
              }
            >
              {audio.intent === "native" ? (
                <AudioLines size={14} aria-hidden="true" />
              ) : (
                <VolumeX size={14} aria-hidden="true" />
              )}
              <span className="gc-pill-value">
                {audio.intent === "native"
                  ? t.generationComposerAudioNative
                  : t.generationComposerAudioSilent}
              </span>
            </button>
          )}
          {audio && audio.kind === "locked-native" && (
            <div
              className="gc-pill gc-pill-static gc-pill-glow"
              data-chip="audio"
              data-conflict={chipConflict("audio") ? "true" : undefined}
              aria-label={`${t.generationComposerAudioNative}. ${t.generationComposerAudioAlwaysNote}`}
              title={t.generationComposerAudioAlwaysNote}
              role="img"
            >
              <AudioLines size={14} aria-hidden="true" />
              <span className="gc-pill-value">{t.generationComposerAudioNative}</span>
              <span className="sr-only" data-audio-note="always">
                {t.generationComposerAudioAlwaysNote}
              </span>
            </div>
          )}

          {recipe.modality === "image" && (
            <div
              className="gc-stepper"
              data-chip="count"
              data-conflict={chipConflict("count") ? "true" : undefined}
              role="group"
              aria-label={t.generationComposerCountLabel}
            >
              <button
                type="button"
                aria-label={`${t.generationComposerCountLabel} −`}
                disabled={recipe.output.image.count <= 1}
                onClick={() =>
                  change(
                    withImageOutput(recipe, { count: Math.max(1, recipe.output.image.count - 1) }),
                  )
                }
              >
                <Minus size={13} aria-hidden="true" />
              </button>
              <output aria-live="polite">×{recipe.output.image.count}</output>
              <button
                type="button"
                aria-label={`${t.generationComposerCountLabel} +`}
                disabled={recipe.output.image.count >= 4}
                onClick={() =>
                  change(
                    withImageOutput(recipe, { count: Math.min(4, recipe.output.image.count + 1) }),
                  )
                }
              >
                <Plus size={13} aria-hidden="true" />
              </button>
            </div>
          )}

          {/* 2026-09-24: technical knobs (seed, frame rate, negative prompt,
              enhancement checkbox) are gone from the card — H3 has no negative
              conditioning, AI 润色 replaces enhancement, and seed/frame-rate
              keep their capability defaults. Only a user-facing cost choice
              stays, and only when the model offers it. */}
          {modeCapability?.economyMode && (
            <button
              type="button"
              className="gc-pill"
              data-chip="economy"
              aria-pressed={recipe.controls.economyMode === true}
              aria-label={t.generationComposerEconomyModeLabel}
              title={t.generationComposerEconomyModeLabel}
              onClick={() =>
                change(
                  withRecipeControls(recipe, {
                    ...recipe.controls,
                    economyMode: recipe.controls.economyMode !== true,
                  }),
                )
              }
            >
              <Moon size={14} aria-hidden="true" />
              <span className="gc-pill-value">{t.generationComposerEconomyShort}</span>
            </button>
          )}
        </div>

        {/* D-010: unavailable state is aria-disabled — focusable + explainable. */}
        <button
          type="submit"
          className="generation-composer-submit"
          data-generation-submit="true"
          data-pending={props.submitPending ? "true" : undefined}
          data-unavailable={submitUnavailable ? "true" : undefined}
          aria-disabled={submitUnavailable ? "true" : undefined}
          aria-label={
            props.submitPending ? t.generationComposerSubmitting : t.generationComposerSubmit
          }
          title={t.generationComposerShortcutHint}
        >
          <span className="gc-submit-glow" aria-hidden="true" />
          {props.submitPending ? (
            <Loader2 size={18} className="gc-spin" aria-hidden="true" />
          ) : (
            <ArrowUp size={18} aria-hidden="true" />
          )}
          <span className="gc-submit-label" aria-hidden="true">
            {t.generationComposerGenerate}
          </span>
        </button>
      </div>

      {/* D-002 #5: expected-result summary before submit. */}
      <p className="generation-composer-summary break-words" data-generation-summary="true">
        <Clock3 size={12} aria-hidden="true" />
        <span>
          {t.generationComposerSummaryLabel}: {summaryBits.join(" · ")}
        </span>
        {props.draftSaved && (
          <span className="gc-draft-saved" data-draft-saved="true">
            {t.creationDraftSaved}
          </span>
        )}
      </p>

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

      {props.onUpload && (
        <input
          ref={fileRef}
          type="file"
          multiple
          accept={accept}
          className="sr-only"
          tabIndex={-1}
          aria-hidden="true"
          aria-label={t.creationHomeUploadAsset}
          onChange={handleFiles}
        />
      )}
    </form>
  );
}
