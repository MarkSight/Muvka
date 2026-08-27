export const DEFAULT_PROMO_EXPORT_FILENAME_TEMPLATE =
  "{gameName}_{sequence}_{narrativeStyle}_{durationSec}s_{aspect}.mp4";

/** Browser-local key used by the project settings page for the export template. */
export const PROMO_EXPORT_FILENAME_TEMPLATE_STORAGE_KEY =
  "markartland.promo.exportFilenameTemplate";

export type PromoExportAspect = "16:9" | "9:16";
export type PromoExportLocale = "zh" | "en";

type PromoExportFilenameInput = {
  gameName: string;
  sequence: number;
  narrativeStyle: string;
  durationSec: number;
  aspect: PromoExportAspect;
  locale: PromoExportLocale;
  template?: string;
};

const TEMPLATE_FIELDS = new Set([
  "gameName",
  "sequence",
  "narrativeStyle",
  "durationSec",
  "aspect",
  "locale",
]);

function safeExportSegment(value: string): string {
  return (
    value
      .trim()
      .replace(/[^\p{L}\p{N}]+/gu, "_")
      .replace(/^_+|_+$/g, "") || "promo"
  );
}

function safeFilename(value: string): string {
  const withoutControlCharacters = [...value]
    .map((character) => {
      const code = character.charCodeAt(0);
      return code <= 0x1f || code === 0x7f ? "_" : character;
    })
    .join("");
  return (
    withoutControlCharacters.replace(/[<>:"/\\|?*]/g, "_").replace(/[ .]+$/g, "") || "promo.mp4"
  );
}

function normalizeTemplate(template: string | undefined): string {
  const value = template?.trim() || DEFAULT_PROMO_EXPORT_FILENAME_TEMPLATE;
  for (const match of value.matchAll(/\{([^{}]+)\}/g)) {
    const field = match[1];
    if (!field || !TEMPLATE_FIELDS.has(field)) {
      throw new Error("promo_export_filename_template_invalid");
    }
  }
  return /\.mp4$/i.test(value) ? value : `${value}.mp4`;
}

/** Standard-format editing-project export, sharing the promo naming sanitizers (D-017). */
export interface EditingProjectFilenameInput {
  timelineKey: string;
}

export function buildEditingProjectFileName(input: EditingProjectFilenameInput): string {
  return `${safeExportSegment(input.timelineKey)}.fcpxml`;
}

export function buildPromoExportFileName(input: PromoExportFilenameInput): string {
  const sequence = Math.max(0, Math.trunc(input.sequence)).toString().padStart(3, "0");
  const duration = Math.max(0, Math.trunc(input.durationSec));
  const values: Record<string, string> = {
    gameName: safeExportSegment(input.gameName),
    sequence,
    narrativeStyle: safeExportSegment(input.narrativeStyle),
    durationSec: String(duration),
    aspect: input.aspect === "16:9" ? "16x9" : "9x16",
    locale: input.locale,
  };
  const rendered = normalizeTemplate(input.template).replace(/\{([^{}]+)\}/g, (_, field) => {
    const value = values[field];
    if (value === undefined) throw new Error("promo_export_filename_template_invalid");
    return value;
  });
  return safeFilename(rendered);
}
