import type { LlmClient } from "@markartland/agent";
import { type MarkArtLandDb, assets, derivedAssets } from "@markartland/db";
import { now } from "@markartland/shared";
import { eq } from "drizzle-orm";
import { buildRecordingLlmClient, defaultTextModelName } from "./llm";
import { type ArtManualAssetType, artManualForProject } from "./styleManual";

const ASSET_TYPE_LABEL: Record<string, string> = {
  character: "character",
  scene: "scene",
  prop: "prop",
};

export function isArtManualAssetType(type: string): type is ArtManualAssetType {
  return type === "character" || type === "scene" || type === "prop";
}

function looksLikeTurnaround(prompt: string): boolean {
  return /character design sheet|turnaround|multi-?view|\b(?:three|four)\s+views?\b|front view|side view|back view|三视图|四视图|多视图/i.test(
    prompt,
  );
}

function looksLikePropSheet(prompt: string): boolean {
  return /道具设定图|prop design sheet|object design sheet|pure still life|纯道具静物|front view|side view|back view|detail closeup|四宫格|2×2|2x2/i.test(
    prompt,
  );
}

function looksLikeSceneConcept(prompt: string): boolean {
  return /场景主视图|场景概念图|scene concept|single (?:view|image)|hero shot|representative angle|前\/中\/后景|前中后景|no characters|严禁出现任何人物/i.test(
    prompt,
  );
}

export function promptLooksPolished(type: string, prompt: string): boolean {
  if (type === "character") return looksLikeTurnaround(prompt);
  if (type === "prop") return looksLikePropSheet(prompt);
  if (type === "scene") return looksLikeSceneConcept(prompt);
  return true;
}

/** Type-specific reinforcement appended to the polish request — the manual's
 * hardest rules, restated so free-text source prose can't suppress them. */
function assetDirective(type: string): string {
  if (type === "character") {
    return " You MUST state the character's height and head-to-body ratio (use the manual's default range for the character's gender/age when the description does not give them) and keep face, hair, outfit and proportions identical across all four views.";
  }
  if (type === "scene") {
    return " This is an empty environment: NO people, no human figures or silhouettes. Render ONE single representative view (never a grid, multi-view or split screen) with clear foreground, midground and background depth.";
  }
  if (type === "prop") {
    return " Render the object ALONE as a still life — no characters, no hands, not held or worn — on a neutral background, with clear material, silhouette and scale cues.";
  }
  return "";
}

export async function polishAssetImagePrompt(opts: {
  llm: LlmClient;
  model: string | undefined;
  manual: string | null;
  type: string;
  name: string;
  description: string;
  concise: string;
}): Promise<string> {
  const fallback = fallbackAssetPrompt(opts.type, opts.description || opts.concise);

  // Assets must become reusable object-level visuals. The manual is the
  // system prompt, matching the imported art skill plus specific visual manual
  // flow; the original short scene prose is only source material.
  const manual = opts.manual ?? fallbackAssetSystem(opts.type);
  if (!manual) return fallback;

  const label = ASSET_TYPE_LABEL[opts.type] ?? opts.type;
  // Setups arrive as free-text, so each manual's hard mandates are easy for the
  // model to drop. Restate the type-specific ones the source prose most often
  // omits, keeping the sheets deterministic and faithful to the manual.
  const directive = assetDirective(opts.type);
  try {
    const response = await opts.llm.call({
      system: manual,
      messages: [
        {
          role: "user",
          content: `Generate the image prompt for this ${label} following the manual's templates and rules. Output ONLY the prompt text.${directive}\n\n- name: ${opts.name}\n- description: ${opts.description || opts.concise}`,
        },
      ],
      tools: [],
      model: opts.model ?? undefined,
      purpose: "asset_prompt",
    });
    const text = response.text.trim();
    if (!text) return fallback;
    // Deterministic OUTPUT contract — never trust the model to self-enforce the
    // manual. The skill's hard structural mandate (design sheet / multi-view /
    // full body / neutral background / no in-scene action) must hold even when
    // the model ignores the manual and returns thin scene prose like
    // "female, ancient Chinese attire, … carrying a wooden tray". When the
    // output fails the same check the rest of the pipeline uses, wrap the
    // model's description with the mandatory scaffolding so the structure is
    // guaranteed while the per-style wording is preserved.
    return promptLooksPolished(opts.type, text) ? text : enforceAssetStructure(opts.type, text);
  } catch {
    return fallback;
  }
}

/** Force the manual's hard structural tokens onto a prompt that the polish
 * model returned without them, reusing the model's descriptive text as the
 * core. Guarantees {@link promptLooksPolished} holds for manual asset types. */
function enforceAssetStructure(type: string, modelText: string): string {
  if (!isArtManualAssetType(type)) return modelText;
  return fallbackAssetPrompt(type, modelText);
}

export async function polishProjectAssetPrompt(
  db: MarkArtLandDb,
  projectId: string,
  opts: {
    type: string;
    name: string;
    description: string;
    prompt: string;
    derivative?: boolean;
    source?: string;
  },
): Promise<string> {
  if (!isArtManualAssetType(opts.type)) return opts.prompt || opts.description;
  if (promptLooksPolished(opts.type, opts.prompt)) return opts.prompt;

  return polishAssetImagePrompt({
    llm: buildRecordingLlmClient(db, projectId, opts.source ?? "asset_prompt_polish"),
    model: defaultTextModelName(db, projectId) ?? undefined,
    manual: artManualForProject(db, projectId, opts.type, opts.derivative ?? false),
    type: opts.type,
    name: opts.name,
    description: opts.description,
    concise: opts.prompt,
  });
}

export async function ensureAssetPromptPolished(
  db: MarkArtLandDb,
  assetId: string,
  projectId: string,
): Promise<void> {
  const row = db.select().from(assets).where(eq(assets.id, assetId)).get();
  if (!row || !isArtManualAssetType(row.type) || promptLooksPolished(row.type, row.prompt)) {
    return;
  }

  const polished = await polishProjectAssetPrompt(db, projectId, {
    type: row.type,
    name: row.name,
    description: row.description,
    prompt: row.prompt,
    source: "task:asset_prompt_polish",
  });
  if (polished && polished !== row.prompt) {
    db.update(assets)
      .set({ prompt: polished, updatedAt: now() })
      .where(eq(assets.id, assetId))
      .run();
  }
}

export async function ensureDerivedAssetPromptPolished(
  db: MarkArtLandDb,
  derivedAssetId: string,
  projectId: string,
): Promise<void> {
  const row = db.select().from(derivedAssets).where(eq(derivedAssets.id, derivedAssetId)).get();
  if (!row) return;
  const base = db.select().from(assets).where(eq(assets.id, row.baseAssetId)).get();
  if (!base || !isArtManualAssetType(base.type) || promptLooksPolished(base.type, row.prompt)) {
    return;
  }

  const polished = await polishProjectAssetPrompt(db, projectId, {
    type: base.type,
    name: `${base.name} · ${row.name}`,
    description: [base.description, row.usageScenario, row.prompt].filter(Boolean).join("\n"),
    prompt: row.prompt,
    derivative: true,
    source: "task:asset_prompt_polish",
  });
  if (polished && polished !== row.prompt) {
    db.update(derivedAssets)
      .set({ prompt: polished })
      .where(eq(derivedAssets.id, derivedAssetId))
      .run();
  }
}

function fallbackAssetSystem(type: string): string | null {
  if (type === "character") {
    return `You generate reusable character image prompts for image models.
Output one polished prompt only. Required:
- character design sheet / character turnaround, not a scene still
- portrait close-up plus front view, side view, and back view in one image
- complete head-to-toe full-body views, no cropping
- consistent face, hair, costume, proportions, material, color palette
- neutral clean background
- no text, no labels, no subtitles, no watermark, no UI`;
  }
  if (type === "prop") {
    return `You generate reusable prop/object image prompts for image models.
Output one polished prompt only. Required:
- prop design sheet / object design sheet, isolated object, not an in-scene action
- clean 2x2 layout: hero view, front view, side/back view, detail close-up
- clear material, silhouette, color, scale cues, fine craftsmanship
- neutral clean background
- no characters, no hands holding it
- no text, no labels, no subtitles, no watermark, no UI`;
  }
  if (type === "scene") {
    return `You generate reusable environment concept prompts for image models.
Output one polished prompt only. Required:
- scene concept art / environment key visual, a single representative view
- wide establishing composition with foreground, midground, background
- architectural layout, atmosphere, lighting, color palette, visual motifs
- no characters unless the source explicitly requires scale silhouettes
- no text, no labels, no subtitles, no watermark, no UI`;
  }
  return null;
}

/** Deterministically compile a reusable asset prompt without another LLM call. */
export function compileAssetImagePrompt(type: string, source: string): string {
  const cleaned = source.trim();
  if (type === "character") {
    return [
      "character design sheet, character turnaround",
      cleaned,
      "portrait close-up + front view + side view + back view in one image",
      "full body head to toe, complete head and feet, consistent face, hair, outfit and proportions",
      "neutral clean background, soft cinematic lighting",
      "no text, no labels, no subtitles, no watermark, no UI",
      "图中不要有任何文字",
    ]
      .filter(Boolean)
      .join(", ");
  }
  if (type === "prop") {
    return [
      "prop design sheet, object design sheet, isolated pure still life",
      cleaned,
      "2x2 layout: hero view, front view, side/back view, detail close-up",
      "clear silhouette, material, color and scale cues, neutral clean background",
      "no characters, no hands, no text, no labels, no subtitles, no watermark, no UI",
      "图中不要有任何文字",
    ]
      .filter(Boolean)
      .join(", ");
  }
  if (type === "scene") {
    return [
      "scene concept art, environment key visual, single representative wide view",
      cleaned,
      "foreground midground background depth, architecture and atmosphere clearly shown",
      "cinematic lighting, coherent color palette",
      "no text, no labels, no subtitles, no watermark, no UI",
      "图中不要有任何文字",
    ]
      .filter(Boolean)
      .join(", ");
  }
  return cleaned;
}

function fallbackAssetPrompt(type: string, source: string): string {
  return compileAssetImagePrompt(type, source);
}
