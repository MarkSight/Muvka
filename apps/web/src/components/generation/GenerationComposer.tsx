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
 * D-009: invalid selections are never silently dropped — the invalidated spec
 * chip is outlined via `data-conflict` and an invalid draft gates the submit
 * (aria-disabled). 20260925 反馈：the former inline conflict-hint box and the
 * pending-reference-removal panel no longer render (红框内容不能出现) — the
 * outlined chip and the unavailable submit are the only signals left, and
 * forbidden references are removed through the thumbnails' own X buttons.
 * The pristine empty draft (empty prompt, no
 * references) is the card's resting state and renders no error at all
 * (`visibleDraftIssues`).
 *
 * D-010: every control is a real button/input/select/textarea with an i18n
 * accessible name and visible focus; long strings use break-words. The
 * unavailable submit state is expressed with `aria-disabled` (still focusable
 * and explainable), never a hard `disabled`.
 */

import { mediaVersionUrl } from "@/lib/client/creationHomeClient";
import { useI18n } from "@/lib/i18n/provider";
import type {
  GenerationCapabilityConflict,
  GenerationRecipe,
  GenerationRecipeInput,
} from "@markartland/shared";
import {
  ArrowUp,
  AtSign,
  Check,
  ChevronDown,
  Film,
  Image as ImageIcon,
  Music,
  Plus,
  SlidersHorizontal,
  Video as VideoIcon,
} from "lucide-react";
import { type ChangeEvent, type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { formatMediaExtent, formatVersionDate } from "../home/mediaVersionFormat";
import { ReferenceTray, referenceDeckStyle, referenceRoleLabel } from "./ReferenceTray";
import {
  type AudioControlState,
  type ComposerConflictField,
  type ComposerModelOption,
  type ComposerReferenceOption,
  type UiCapabilityProjection,
  type UiModeCapability,
  VALIDATION_DEBOUNCE_MS,
  aspectOptionsFor,
  audioControlState,
  buildGenerationSummary,
  composerSpecTriggerLabel,
  conflictFieldKeys,
  conformToModeCapability,
  countChoicesFor,
  durationOptionsFor,
  insertMentionText,
  localCapabilityConflicts,
  mergeComposerConflicts,
  modelOptionsByProvider,
  modelOptionsForModality,
  newGenerationRequestId,
  optionsWithCurrent,
  referenceInputKey,
  removeReferenceInputs,
  resolutionOptionsFor,
  resolveMentionCaret,
  retargetRecipeModality,
  selectedModelOption,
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
  /**
   * 20260925 工具栏重设计: the parent-owned `GET /api/me/catalog` model rows.
   * The dropdown lists the connections the user configured (`tier: "user"`)
   * plus official presets (`tier: "system"`, none shipped yet); an empty list
   * renders 暂无模型. Absent/empty never fabricates a choice.
   */
  modelOptions?: readonly ComposerModelOption[];
  /**
   * Parent-owned library assets (GET /api/creation/assets page) offered by the
   * toolbar's @ menu; absent hides the menu's options but never the button.
   */
  referenceOptions?: readonly ComposerReferenceOption[];
  /** Adds one library asset as a draft reference; role inference stays with the parent. */
  onAddReference?: (asset: ComposerReferenceOption) => void;
}

interface ComposerChipSelectProps {
  ariaLabel: string;
  chip: string;
  conflict?: string;
  value: string;
  options: Array<{ value: string; label: string; disabled?: boolean }>;
  onChange: (value: string) => void;
  /**
   * 20260925 工具栏重设计: bare selects lose the pill background — the row's
   * triggers read as plain text until hovered (参考图3 top bar).
   */
  bare?: boolean;
}

/**
 * Compact spec selector (D-009/D-010, D4): native select styled as a pill chip.
 * Preserves real form control semantics, keyboard navigation and accessibility.
 */
function ComposerChipSelect(props: ComposerChipSelectProps) {
  return (
    <label
      className={`generation-composer-chip generation-composer-chip-select${props.bare ? " generation-composer-chip-bare" : ""}`}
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
 * F-015 / 20260925 输入卡重设计: the tilted upload box from the reference
 * screenshots — a real labelled button that opens the multi-file dialog
 * (D-010/D-014: accessible name, visible focus) plus a hidden file input. The
 * composer never fetches — the parent's `onUpload` performs the scope-aware
 * POST; once uploads land, the reference tray's thumbnails lead the attachments
 * column and this box collapses to the compact "+" chip behind them
 * (20260925 图2). Clearing the input after every change keeps re-picking the
 * same file working.
 */
function ComposerUploadBox({
  onUpload,
  pending,
  caption,
  compact,
}: {
  onUpload: (files: FileList | null) => void;
  pending?: boolean;
  caption?: string | null;
  /** 20260925 图2: once references exist the box collapses to a small "+" chip
   * that trails the thumbnail column; the caption disappears with it. */
  compact?: boolean;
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
        className={compact ? "generation-composer-upload-chip" : "generation-composer-upload-box"}
        data-composer-upload="true"
        aria-label={t.creationHomeUploadAsset}
        title={t.creationHomeUploadAsset}
        disabled={pending === true}
        onClick={() => inputRef.current?.click()}
      >
        <Plus size={compact ? 15 : 20} aria-hidden="true" />
        {!compact && caption ? (
          <span className="generation-composer-upload-caption" aria-hidden="true">
            {caption}
          </span>
        ) : null}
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

/**
 * 20260925 工具栏重设计: shared trigger + popover menu. The trigger is a real
 * button with `aria-expanded`; the popover closes on outside pointerdown,
 * on Escape (focus returns to the trigger — and the keystroke stops there so
 * the shell's drawer handling never sees it), and after a pick. Options are
 * real buttons (D-010) rendered by the caller through the children callback.
 *
 * The popover renders through a portal to `document.body` with fixed
 * coordinates: the chips scroll container clips `overflow-x: auto`, so an
 * in-flow popover would be cut off (the same reason the advanced panel is a
 * sibling of that container). Clamping keeps wide panels and the docked
 * composer inside the viewport.
 */
function ComposerMenu(props: {
  /** Stable data hook + which spec chip a conflict outlines (`data-chip`). */
  id: string;
  ariaLabel: string;
  trigger: ReactNode;
  popoverClassName?: string;
  conflict?: boolean | string;
  /**
   * Single-select menus keep the listbox contract (role/option/aria-selected).
   * Multi-section popovers (the ratio panel) opt out — their choices are
   * toggle buttons grouped per section.
   */
  listbox?: boolean;
  children: (close: () => void) => ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!open) {
      setPos(null);
      return;
    }
    const rect = triggerRef.current?.getBoundingClientRect();
    if (rect) setPos({ top: rect.bottom + 6, left: rect.left });
  }, [open]);

  // Clamp the fixed popover into the viewport once its size is measurable:
  // right-align when it would overflow horizontally, flip above the trigger
  // when it would overflow the bottom (docked composer).
  useEffect(() => {
    if (!open || !pos) return;
    const el = popoverRef.current;
    if (!el) return;
    const menuRect = el.getBoundingClientRect();
    const viewportWidth = document.documentElement.clientWidth;
    const viewportHeight = document.documentElement.clientHeight;
    let { top, left } = pos;
    if (left + menuRect.width > viewportWidth - 12) {
      left = Math.max(12, viewportWidth - 12 - menuRect.width);
    }
    if (menuRect.height > 0 && top + menuRect.height > viewportHeight - 12) {
      top = Math.max(12, top - menuRect.height - 50);
    }
    if (left !== pos.left || top !== pos.top) setPos({ top, left });
  }, [open, pos]);

  useEffect(() => {
    if (!open) return;
    function handlePointerDown(event: PointerEvent) {
      const target = event.target as Node;
      if (rootRef.current?.contains(target)) return;
      if (popoverRef.current?.contains(target)) return;
      setOpen(false);
    }
    function handleKeyDown(event: KeyboardEvent) {
      if (event.key !== "Escape") return;
      // Capture phase: runs before the React root's bubble handlers, so the
      // open menu owns this Escape and the shell's drawer close never fires.
      event.stopPropagation();
      setOpen(false);
      triggerRef.current?.focus();
    }
    document.addEventListener("pointerdown", handlePointerDown);
    document.addEventListener("keydown", handleKeyDown, true);
    return () => {
      document.removeEventListener("pointerdown", handlePointerDown);
      document.removeEventListener("keydown", handleKeyDown, true);
    };
  }, [open]);

  return (
    <div ref={rootRef} className="generation-composer-menu-root">
      <button
        type="button"
        ref={triggerRef}
        className="generation-composer-trigger"
        data-composer-trigger={props.id}
        data-chip={props.id}
        data-conflict={props.conflict ? "true" : undefined}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label={props.ariaLabel}
        title={props.ariaLabel}
        onClick={() => setOpen((current) => !current)}
      >
        {props.trigger}
      </button>
      {open &&
        pos &&
        createPortal(
          <div
            ref={popoverRef}
            className={`generation-composer-menu popover${props.popoverClassName ? ` ${props.popoverClassName}` : ""}`}
            style={{ top: pos.top, left: pos.left }}
            role={props.listbox === false ? undefined : "listbox"}
            aria-label={props.ariaLabel}
            tabIndex={-1}
            data-composer-menu={props.id}
          >
            {props.children(() => setOpen(false))}
          </div>,
          document.body,
        )}
    </div>
  );
}

/** One selectable row of a composer menu: a real button with a state check. */
function ComposerMenuOption(props: {
  selected?: boolean;
  disabled?: boolean;
  title?: string;
  onSelect: () => void;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      // biome-ignore lint/a11y/useSemanticElements: the row hosts rich children (icons, meta, preset tag) a native <option> cannot render.
      role="option"
      aria-selected={props.selected === true}
      className="generation-composer-menu-option"
      data-composer-option="true"
      disabled={props.disabled}
      title={props.title}
      onClick={props.onSelect}
    >
      <span className="generation-composer-menu-option-body">{props.children}</span>
      {props.selected === true && (
        <Check size={14} aria-hidden="true" className="generation-composer-menu-check" />
      )}
    </button>
  );
}

/** Non-selectable hint row (provider group label / empty state). */
function ComposerMenuHint(props: { children: ReactNode; hint?: boolean }) {
  return (
    <p
      className={`generation-composer-menu-hint${props.hint ? " generation-composer-menu-empty" : ""}`}
    >
      {props.children}
    </p>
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
  const summary = useMemo(() => buildGenerationSummary(recipe), [recipe]);

  // 20260925 工具栏重设计: the model dropdown lists the parent-owned catalog
  // entries for the draft's modality; the spec dropdown carries aspect /
  // resolution / count / duration as one popover (image 3's bar). A conflict
  // on any of those fields outlines the spec trigger instead of a gone chip.
  const catalogOptions = useMemo(
    () => modelOptionsForModality(props.modelOptions ?? [], recipe.modality),
    [props.modelOptions, recipe.modality],
  );
  const catalogGroups = useMemo(() => modelOptionsByProvider(catalogOptions), [catalogOptions]);
  const activeModelOption = useMemo(
    () => selectedModelOption(recipe, catalogOptions),
    [recipe, catalogOptions],
  );
  const specConflictField = useMemo<ComposerConflictField | null>(() => {
    for (const field of ["aspect", "resolution", "duration", "count"] as const) {
      if (conflictFields.has(field)) return field;
    }
    return null;
  }, [conflictFields]);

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
  const image = recipe.modality === "image" ? recipe.output.image : null;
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

  // 20260925 反馈（红框内容不能出现）: conflict/draft-issue diagnostics no
  // longer render as a message box; an invalid draft only outlines the
  // affected chip and gates the submit (`submitUnavailable`).
  const submitUnavailable = props.submitPending || issues.length > 0 || conflicts.length > 0;

  // 20260925 输入卡重设计: @-mention — typing "@" opens the reference menu
  // (the draft's uploaded assets, file-name labels); selecting an entry
  // rewrites the triggering "@" into an `@{label} ` token. The mention stays
  // plain prompt text — the referenced media itself rides separately as a
  // recipe input, mirroring the screenshot's "@图片1 模仿 @视频1" copy.
  const [mention, setMention] = useState<{ trigger: number; caret: number } | null>(null);
  const [mentionActive, setMentionActive] = useState(0);
  const mentionItems = useMemo(
    () => [...recipe.inputs].sort((a, b) => a.ordinal - b.ordinal),
    [recipe.inputs],
  );

  function handlePromptChange(event: ChangeEvent<HTMLTextAreaElement>) {
    const value = event.target.value;
    setPromptText(value);
    setMention(resolveMentionCaret(value, event.target.selectionStart));
    setMentionActive(0);
  }

  function selectMention(input: GenerationRecipeInput) {
    if (!mention) return;
    props.onRecipeChange(
      withPromptText(
        recipe,
        insertMentionText(recipe.prompt.text, mention, input.label ?? input.mediaVersionId),
      ),
    );
    setMention(null);
    promptRef.current?.focus();
  }

  function handlePromptKeyDown(event: React.KeyboardEvent<HTMLTextAreaElement>) {
    if (!mention) return;
    if (event.key === "Escape") {
      // The mention menu owns this Escape — the shell's drawer close must not
      // also fire for the same keystroke.
      event.stopPropagation();
      setMention(null);
      return;
    }
    if (mentionItems.length === 0) return;
    if (event.key === "ArrowDown") {
      event.preventDefault();
      setMentionActive((index) => (index + 1) % mentionItems.length);
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      setMentionActive((index) => (index - 1 + mentionItems.length) % mentionItems.length);
    } else if (event.key === "Enter") {
      event.preventDefault();
      const item = mentionItems[mentionActive];
      if (item) selectMention(item);
    }
  }

  return (
    <form
      className="generation-composer"
      data-composer="true"
      data-modality={recipe.modality}
      onSubmit={handleSubmit}
    >
      {/*
       * 20260925 输入卡重设计 (reference screenshots): the attachments column —
       * the tilted upload box plus the reference thumbnails it turns into once
       * uploads land — sits left of the prompt editor.
       */}
      {/*
       * 20260925 反馈（图2）: references lead — the thumbnail column is the
       * body's first element and the upload affordance follows it as a compact
       * "+" chip at the column's bottom edge. With no references yet the
       * column is just the tilted upload box, unchanged.
       */}
      <div className="generation-composer-body" data-composer-body="true">
        {/* The attachments column carries the deck geometry vars so the upload
            chip can ride the tray's 图3 fan-out (see referenceDeckStyle). Its
            width is a frozen CSS gutter (creationHome.css) — the deck grows
            inside it and the prompt never moves when references are added. */}
        <div className="generation-composer-attachments" style={referenceDeckStyle(recipe.inputs)}>
          {/* D-002 #2: reference thumbnails — label, role, explicit remove
              (T-E06-F06-036: extracted to the ReferenceTray owner). */}
          <ReferenceTray
            inputs={recipe.inputs}
            onRemove={(key) =>
              props.onRecipeChange(
                withRecipeInputs(recipe, removeReferenceInputs(recipe.inputs, [key])),
              )
            }
          />
          {props.onUpload && (
            <ComposerUploadBox
              onUpload={props.onUpload}
              pending={props.uploadPending}
              caption={recipe.modality === "video" ? t.generationComposerUploadBoxHint : null}
              compact={recipe.inputs.length > 0}
            />
          )}
        </div>

        {/* D-002 #3: frameless auto-growing prompt editor. */}
        <label className="generation-composer-prompt">
          <span className="sr-only">{t.generationComposerPromptLabel}</span>
          <textarea
            ref={promptRef}
            className="generation-composer-prompt-input break-words"
            rows={5}
            value={recipe.prompt.text}
            placeholder={
              recipe.modality === "video"
                ? t.generationComposerPromptPlaceholderVideo
                : t.generationComposerPromptPlaceholderImage
            }
            aria-label={t.generationComposerPromptLabel}
            onChange={handlePromptChange}
            onKeyDown={handlePromptKeyDown}
            onBlur={(event) => {
              const next = event.relatedTarget;
              if (next instanceof Element && next.closest('[data-mention-menu="true"]')) return;
              setMention(null);
            }}
          />
        </label>

        {mention && (
          <div
            className="generation-composer-mention popover"
            // biome-ignore lint/a11y/useSemanticElements: the popover lists the draft's uploaded assets with role labels a native <select> cannot render; keyboard nav lives in the textarea.
            role="listbox"
            aria-label={t.generationComposerMentionLabel}
            // Focus stays on the textarea (keyboard nav lives in its keydown);
            // -1 keeps the listbox reachable for assistive tech programmatically.
            tabIndex={-1}
            data-mention-menu="true"
          >
            {mentionItems.length === 0 ? (
              <p className="generation-composer-mention-empty break-words">
                {t.generationComposerMentionEmpty}
              </p>
            ) : (
              mentionItems.map((input, index) => (
                <button
                  key={referenceInputKey(input)}
                  type="button"
                  // biome-ignore lint/a11y/useSemanticElements: the row shows the label plus its role tag; a native <option> cannot host both.
                  role="option"
                  aria-selected={index === mentionActive}
                  className="generation-composer-mention-option"
                  data-mention-option="true"
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => selectMention(input)}
                >
                  <span className="min-w-0 flex-1 truncate">
                    {input.label ?? input.mediaVersionId}
                  </span>
                  <span className="shrink-0 text-xs text-zinc-400">
                    {referenceRoleLabel(t, input.role)}
                  </span>
                </button>
              ))
            )}
          </div>
        )}
      </div>

      {/*
       * 20260912: the spec row — one line of compact pill chips, each showing
       * its current value directly (D-009 values stay selectable even when
       * illegal), ending with the round accent submit button.
       */}
      {/*
       * 20260925 工具栏重设计 (参考图2/图3): one borderless toolbar row —
       * 图片/视频 dropdown → mode → model dropdown (configured connections or
       * official presets, 暂无模型 when neither) → ratio/resolution/count
       * popover → @ asset menu — then the advanced disclosure and the round
       * accent submit. No pill outer frames: plain icon+text triggers.
       */}
      <div className="generation-composer-spec" data-composer-spec="true">
        <div className="generation-composer-chips" data-composer-chips="true">
          {/* #2: 图片/视频 as one dropdown (参考图2), checkmark on the active row. */}
          <ComposerMenu
            id="modality"
            ariaLabel={t.generationComposerModalityLabel}
            trigger={
              <>
                {recipe.modality === "video" ? (
                  <VideoIcon size={16} aria-hidden="true" />
                ) : (
                  <ImageIcon size={16} aria-hidden="true" />
                )}
                <span>
                  {recipe.modality === "video"
                    ? t.generationComposerModalityVideo
                    : t.generationComposerModalityImage}
                </span>
                <ChevronDown size={14} aria-hidden="true" />
              </>
            }
          >
            {(close) => (
              <>
                <ComposerMenuOption
                  selected={recipe.modality === "image"}
                  onSelect={() => {
                    close();
                    switchModality("image");
                  }}
                >
                  <ImageIcon size={16} aria-hidden="true" />
                  {t.generationComposerModalityImage}
                </ComposerMenuOption>
                <ComposerMenuOption
                  selected={recipe.modality === "video"}
                  onSelect={() => {
                    close();
                    switchModality("video");
                  }}
                >
                  <VideoIcon size={16} aria-hidden="true" />
                  {t.generationComposerModalityVideo}
                </ComposerMenuOption>
              </>
            )}
          </ComposerMenu>

          {/* D-002 #1: generation mode stays a real select (borderless) — the
              mode gates which reference roles the draft may carry. */}
          <ComposerChipSelect
            bare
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

          {/*
           * #3: model dropdown — previously configured connections first, then
           * official presets (none shipped yet); nothing configured renders
           * 暂无模型 in the trigger and the menu.
           */}
          <ComposerMenu
            id="model"
            ariaLabel={t.generationComposerModelPolicyLabel}
            conflict={chipConflict("selection")}
            trigger={
              <>
                <span
                  className={
                    activeModelOption ? undefined : "generation-composer-trigger-placeholder"
                  }
                >
                  {activeModelOption
                    ? activeModelOption.name || activeModelOption.modelName
                    : recipe.selection.policy === "pinned"
                      ? `${recipe.selection.providerId}:${recipe.selection.modelName}`
                      : catalogOptions.length === 0
                        ? t.generationComposerModelEmpty
                        : t.generationComposerModelPolicyAuto}
                </span>
                <ChevronDown size={14} aria-hidden="true" />
              </>
            }
          >
            {(close) => (
              <>
                <ComposerMenuOption
                  selected={recipe.selection.policy === "auto"}
                  onSelect={() => {
                    props.onRecipeChange(withRecipeSelection(recipe, { policy: "auto" }));
                    close();
                  }}
                >
                  {t.generationComposerModelPolicyAuto}
                </ComposerMenuOption>
                {catalogGroups.length === 0 && (
                  <ComposerMenuHint hint>{t.generationComposerModelEmpty}</ComposerMenuHint>
                )}
                {catalogGroups.map((group) => (
                  <fieldset key={group.providerId} className="generation-composer-menu-group">
                    <legend className="sr-only">{group.providerName}</legend>
                    <ComposerMenuHint>{group.providerName}</ComposerMenuHint>
                    {group.models.map((model) => (
                      <ComposerMenuOption
                        key={model.modelName}
                        selected={
                          activeModelOption?.providerId === group.providerId &&
                          activeModelOption?.modelName === model.modelName
                        }
                        onSelect={() => {
                          props.onRecipeChange(
                            withRecipeSelection(recipe, {
                              policy: "pinned",
                              providerId: model.providerId,
                              modelName: model.modelName,
                            }),
                          );
                          close();
                        }}
                      >
                        <span className="min-w-0 flex-1 truncate">
                          {model.name || model.modelName}
                        </span>
                        {model.tier === "system" && (
                          <span className="generation-composer-menu-tag" data-model-preset="true">
                            {t.generationComposerModelPreset}
                          </span>
                        )}
                      </ComposerMenuOption>
                    ))}
                  </fieldset>
                ))}
              </>
            )}
          </ComposerMenu>

          {/*
           * #4: ratio popover (参考图3) — aspect, resolution, then count
           * (image) or duration (video) under one trigger that reads like
           * `16:9 · 1024x1024 · ×2`. Every choice is a real button; a conflict
           * on any of these fields outlines the trigger.
           */}
          <ComposerMenu
            id="spec"
            ariaLabel={t.generationComposerSpecLabel}
            conflict={specConflictField !== null}
            popoverClassName="generation-composer-spec-popover"
            listbox={false}
            trigger={
              <>
                <span>{composerSpecTriggerLabel(recipe, t.generationComposerAspectAdaptive)}</span>
                <ChevronDown size={14} aria-hidden="true" />
              </>
            }
          >
            {(close) => {
              const currentAspect = video ? video.aspect : (image?.aspect ?? "");
              const aspectChoices = optionsWithCurrent(
                modeCapability ? aspectOptionsFor(modeCapability) : [],
                currentAspect,
              );
              const resolutionChoices = optionsWithCurrent(
                modeCapability ? resolutionOptionsFor(modeCapability) : [],
                video ? video.resolution : (image?.resolution ?? ""),
              );
              return (
                <>
                  <fieldset className="generation-composer-spec-section">
                    <legend className="generation-composer-spec-legend">
                      {t.generationComposerRatioSection}
                    </legend>
                    <div className="generation-composer-ratio-row">
                      {aspectChoices.map((aspect) => (
                        <button
                          key={aspect}
                          type="button"
                          className="generation-composer-ratio-option"
                          data-spec-choice={aspect}
                          aria-pressed={aspect === currentAspect}
                          onClick={() => {
                            props.onRecipeChange(
                              video
                                ? withVideoOutput(recipe, { aspect })
                                : withImageOutput(recipe, { aspect }),
                            );
                            close();
                          }}
                        >
                          <span
                            className="generation-composer-ratio-icon"
                            aria-hidden="true"
                            style={
                              aspect === "adaptive"
                                ? undefined
                                : { aspectRatio: aspect.replace(":", " / ") }
                            }
                          >
                            {aspect === "adaptive" ? <SlidersHorizontal size={12} /> : null}
                          </span>
                          <span className="generation-composer-ratio-label">
                            {aspect === "adaptive" ? t.generationComposerAspectAdaptive : aspect}
                          </span>
                        </button>
                      ))}
                    </div>
                  </fieldset>

                  <fieldset className="generation-composer-spec-section">
                    <legend className="generation-composer-spec-legend">
                      {t.generationComposerResolutionSection}
                    </legend>
                    <div className="generation-composer-choice-row">
                      {resolutionChoices.map((resolution) => (
                        <button
                          key={resolution}
                          type="button"
                          className="generation-composer-choice-option"
                          data-spec-choice={resolution}
                          aria-pressed={
                            resolution === (video ? video.resolution : image?.resolution)
                          }
                          onClick={() => {
                            if (video) {
                              const nextDurations = modeCapability
                                ? durationOptionsFor(modeCapability, resolution)
                                : [];
                              const nextDuration =
                                nextDurations.length > 0 &&
                                !nextDurations.includes(video.durationSec)
                                  ? nextDurations[0]
                                  : video.durationSec;
                              props.onRecipeChange(
                                withVideoOutput(recipe, { resolution, durationSec: nextDuration }),
                              );
                            } else {
                              props.onRecipeChange(withImageOutput(recipe, { resolution }));
                            }
                            close();
                          }}
                        >
                          {resolution}
                        </button>
                      ))}
                    </div>
                  </fieldset>

                  {video ? (
                    <fieldset className="generation-composer-spec-section">
                      <legend className="generation-composer-spec-legend">
                        {t.generationComposerDurationSection}
                      </legend>
                      <div className="generation-composer-choice-row">
                        {optionsWithCurrent(
                          (modeCapability
                            ? durationOptionsFor(modeCapability, video.resolution)
                            : []
                          ).map(String),
                          String(video.durationSec),
                        ).map((duration) => (
                          <button
                            key={duration}
                            type="button"
                            className="generation-composer-choice-option"
                            data-spec-choice={duration}
                            aria-pressed={duration === String(video.durationSec)}
                            onClick={() => {
                              props.onRecipeChange(
                                withVideoOutput(recipe, { durationSec: Number(duration) }),
                              );
                              close();
                            }}
                          >
                            {duration}s
                          </button>
                        ))}
                      </div>
                    </fieldset>
                  ) : image ? (
                    <fieldset className="generation-composer-spec-section">
                      <legend className="generation-composer-spec-legend">
                        {t.generationComposerCountSection}
                      </legend>
                      <div className="generation-composer-choice-row">
                        {countChoicesFor(image.count).map((count) => (
                          <button
                            key={count}
                            type="button"
                            className="generation-composer-choice-option"
                            data-spec-choice={String(count)}
                            aria-pressed={count === image.count}
                            onClick={() => {
                              props.onRecipeChange(withImageOutput(recipe, { count }));
                              close();
                            }}
                          >
                            {count}
                          </button>
                        ))}
                      </div>
                    </fieldset>
                  ) : null}
                </>
              );
            }}
          </ComposerMenu>

          {/* D-009 L-006: sound control follows the mode's audio output policy. */}
          {audio && audio.kind === "choice" && (
            <ComposerChipSelect
              bare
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

          {/*
           * #5: the @ button — a dropdown of the parent-owned library assets;
           * picking one appends it as a draft reference (the shell infers the
           * role). Empty library renders the shared 暂无素材 hint.
           *
           * 20260925 反馈: rows show the asset's image thumbnail and original
           * file name (mediaType fallback for generated outputs) instead of
           * the bare mime type.
           */}
          <ComposerMenu
            id="mention"
            ariaLabel={t.generationComposerAssetMentionLabel}
            popoverClassName="generation-composer-asset-menu"
            trigger={<AtSign size={16} aria-hidden="true" />}
          >
            {(close) => (
              <>
                {(props.referenceOptions ?? []).length === 0 && (
                  <ComposerMenuHint hint>{t.generationComposerMentionEmpty}</ComposerMenuHint>
                )}
                {(props.referenceOptions ?? []).map((asset) => {
                  const extent = formatMediaExtent(asset);
                  const date = formatVersionDate(asset.createdAt);
                  const name = asset.displayName ?? asset.mediaType;
                  return (
                    <ComposerMenuOption
                      key={asset.id}
                      title={name}
                      onSelect={() => {
                        props.onAddReference?.(asset);
                        close();
                      }}
                    >
                      {asset.mediaKind === "image" ? (
                        // Same authorized media entry the reference tray uses;
                        // browser-scaled, lazy so a long library stays cheap.
                        <img
                          className="generation-composer-asset-thumb"
                          src={mediaVersionUrl(asset.id)}
                          alt=""
                          loading="lazy"
                        />
                      ) : (
                        <span className="generation-composer-asset-icon" aria-hidden="true">
                          {asset.mediaKind === "video" ? (
                            <Film size={16} />
                          ) : asset.mediaKind === "audio" ? (
                            <Music size={16} />
                          ) : (
                            <ImageIcon size={16} />
                          )}
                        </span>
                      )}
                      <span className="min-w-0 flex-1 truncate">{name}</span>
                      <span className="generation-composer-menu-meta">
                        {[extent, date].filter((bit) => bit !== null).join(" · ")}
                      </span>
                    </ComposerMenuOption>
                  );
                })}
              </>
            )}
          </ComposerMenu>

          {/* F-015: the scope-aware upload entry lives in the attachments
              column left of the prompt (20260925 输入卡重设计). */}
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
