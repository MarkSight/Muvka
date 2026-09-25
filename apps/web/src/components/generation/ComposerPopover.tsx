"use client";

/**
 * Spec pill + popover primitive for the generation composer (2026-09-24).
 *
 * A real `<button>` (aria-haspopup/aria-expanded, 44px target) toggles a
 * floating glass panel. The panel closes on outside pointer-down, on Escape
 * (focus returns to the pill) and when a choice calls `close()`. Choices
 * inside the panel are `role="radio"` buttons in a named `radiogroup`, so the
 * keyboard and screen-reader contract stays native-button simple.
 */

import { AspectGlyph } from "@/components/media/AspectGlyph";
import { ChevronDown } from "lucide-react";
import { type ReactNode, useEffect, useId, useRef, useState } from "react";

/**
 * §7.2/§7.10: the aspect glyph shown before a ratio value on the composer's
 * spec pill and its aspect menu tiles is the shared, spec-exact geometry
 * (outer 14×14 box, dashed square for `adaptive`/illegal values) — not a
 * locally reimplemented proportional box.
 */
export { AspectGlyph };

/**
 * §7.10 「[AspectGlyph] 值」: wraps the shared `AspectGlyph` with the ratio it
 * depicts so the chip and the menu tiles can be asserted/queried by aspect.
 * Purely presentational — the ratio text beside it stays the accessible name
 * and `AspectGlyph` itself remains `aria-hidden`.
 */
export function AspectGlyphMark({ aspect, size }: { aspect: string; size?: number }) {
  return (
    <span data-aspect-glyph={aspect}>
      <AspectGlyph aspect={aspect} size={size} />
    </span>
  );
}

export interface ComposerPopoverProps {
  /** Accessible name of the setting ("Aspect ratio"). */
  label: string;
  /** Current value as shown on the pill. */
  value: ReactNode;
  /** Text used in the pill's accessible name ("Aspect ratio: 9:16"). */
  valueText: string;
  icon?: ReactNode;
  chip: string;
  conflict?: boolean;
  /** Pill without a panel (single legal value / locked policy). */
  static?: boolean;
  title?: string;
  align?: "start" | "end";
  panelClassName?: string;
  children?: (close: () => void) => ReactNode;
}

export function ComposerPopover(props: ComposerPopoverProps) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const buttonRef = useRef<HTMLButtonElement | null>(null);
  const panelId = useId();

  useEffect(() => {
    if (!open) return;
    function onPointerDown(event: PointerEvent) {
      if (rootRef.current && !rootRef.current.contains(event.target as Node)) setOpen(false);
    }
    document.addEventListener("pointerdown", onPointerDown);
    return () => document.removeEventListener("pointerdown", onPointerDown);
  }, [open]);

  const close = () => {
    setOpen(false);
    buttonRef.current?.focus();
  };

  if (props.static) {
    return (
      <div
        className="gc-pill gc-pill-static"
        data-chip={props.chip}
        data-conflict={props.conflict ? "true" : undefined}
        title={props.title}
        aria-label={`${props.label}: ${props.valueText}`}
        role="img"
      >
        {props.icon}
        <span className="gc-pill-value">{props.value}</span>
      </div>
    );
  }

  return (
    <div
      ref={rootRef}
      className="gc-pop"
      data-chip={props.chip}
      data-conflict={props.conflict ? "true" : undefined}
      data-open={open ? "true" : undefined}
      onKeyDown={(event) => {
        if (event.key === "Escape" && open) {
          event.stopPropagation();
          close();
        }
      }}
    >
      <button
        ref={buttonRef}
        type="button"
        className="gc-pill"
        data-conflict={props.conflict ? "true" : undefined}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        aria-label={
          props.valueText === props.label ? props.label : `${props.label}: ${props.valueText}`
        }
        title={props.title}
        onClick={() => setOpen((current) => !current)}
      >
        {props.icon}
        <span className="gc-pill-value">{props.value}</span>
        <ChevronDown size={13} aria-hidden="true" className="gc-pill-caret" />
      </button>
      {open && props.children && (
        <div
          id={panelId}
          // biome-ignore lint/a11y/useSemanticElements: a non-modal anchored panel; <dialog> brings top-layer/UA modal styling this popover must not have.
          role="dialog"
          aria-label={props.label}
          className={`gc-pop-panel ${props.panelClassName ?? ""}`}
          data-align={props.align ?? "start"}
        >
          <p className="gc-pop-title">{props.label}</p>
          {props.children(close)}
        </div>
      )}
    </div>
  );
}

export interface RadioChoice {
  value: string;
  label: ReactNode;
  /** Accessible name when `label` is not plain text. */
  ariaLabel?: string;
  hint?: ReactNode;
  disabled?: boolean;
  visual?: ReactNode;
}

/** A named radiogroup of button choices (used inside popover panels). */
export function RadioChoices(props: {
  label: string;
  value: string;
  choices: readonly RadioChoice[];
  onChange: (value: string) => void;
  layout?: "grid" | "row" | "list" | "strip";
}) {
  return (
    <div
      role="radiogroup"
      aria-label={props.label}
      className="gc-choices"
      data-layout={props.layout ?? "row"}
    >
      {props.choices.map((choice) => (
        <button
          key={choice.value}
          type="button"
          // biome-ignore lint/a11y/useSemanticElements: rich radio tiles (glyph + label + hint) are real buttons in a named radiogroup; a native radio cannot host this content.
          role="radio"
          aria-checked={choice.value === props.value}
          aria-label={choice.ariaLabel}
          aria-disabled={choice.disabled ? "true" : undefined}
          className="gc-choice"
          data-value={choice.value}
          onClick={() => {
            if (!choice.disabled) props.onChange(choice.value);
          }}
        >
          {choice.visual}
          <span className="gc-choice-label">{choice.label}</span>
          {choice.hint && <span className="gc-choice-hint">{choice.hint}</span>}
        </button>
      ))}
    </div>
  );
}
