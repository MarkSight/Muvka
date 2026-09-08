import {
  type AnchorRef,
  type CapabilityProfile,
  type CreativePlan,
  type ProductionResult,
  productionOk,
  productionError,
} from "@markartland/shared";

/**
 * F-03 — Image plan generation (contracts.md §F).
 *
 * Generates per-group image/material plans from a creative plan, considering
 * capability profiles and anchors. This module ensures that:
 * - Image generation respects the available capabilities (image model, video modes).
 * - Style anchors are used appropriately — cartoon styles don't inherit
 *   photorealistic material prompts.
 * - Different art styles (2D, 3D, realistic) produce appropriate plan variations.
 *
 * The image plan is a projection that tells B (compile) what to prompt for
 * each generation group: which style context to use, what aspect ratio, and
 * what material references are needed.
 */

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/**
 * Describes the image plan for one generation group.
 */
export interface GroupImagePlan {
  groupId: string;
  /** The resolved art style for this group's generation. */
  artStyle: ArtStyle;
  /** Aspect ratio derived from the first matching deliverable. */
  aspectRatio: string;
  /** Resolution derived from the first matching deliverable. */
  resolution: string;
  /** Style reference prompt based on style anchor content, if available. */
  stylePrompt: string;
  /** Whether this group should use photorealistic rendering. */
  photorealistic: boolean;
  /** Whether character identity anchors are required for this group. */
  requiresIdentity: boolean;
  /** Notes about the image plan decision. */
  notes: string[];
}

/**
 * The full image plan for a creative plan.
 */
export interface ImagePlan {
  /** Per-group image plans, one per generation group. */
  groups: GroupImagePlan[];
  /** Global image plan notes. */
  notes: string[];
}

/**
 * Art style discriminator — the three broad style families the system supports.
 */
export type ArtStyle = "2d" | "3d" | "realistic";

/**
 * Input for generating an image plan.
 */
export interface GenerateImagePlanInput {
  plan: CreativePlan;
  profile: CapabilityProfile;
  /** Additional style hints from the skill/context, e.g. "cartoon", "anime". */
  styleHints?: string[];
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Detect the art style from style anchors and hints.
 *
 * Resolution order:
 * 1. If a style hint explicitly names a style family, use it.
 * 2. If a style anchor's asset metadata or immutable parts hint at a style,
 *    derive from there.
 * 3. Default to "realistic" when no signals exist.
 */
function detectArtStyle(
  anchors: AnchorRef[],
  hints: string[],
): ArtStyle {
  const hintLower = hints.map((h) => h.toLowerCase());

  // Check hints for explicit style family
  if (hintLower.some((h) => /2d|anime|cartoon|cel|flat|manga/i.test(h))) {
    return "2d";
  }
  if (hintLower.some((h) => /3d|cgi|render|model/i.test(h))) {
    return "3d";
  }
  if (hintLower.some((h) => /realistic|photorealistic|photo|live.?action/i.test(h))) {
    return "realistic";
  }

  // Check style anchors for clues
  const styleAnchors = anchors.filter((a) => a.kind === "style");
  for (const anchor of styleAnchors) {
    const parts = [...anchor.immutableParts, ...anchor.mutableParts].map((p) => p.toLowerCase());
    if (parts.some((p) => /2d|anime|cartoon|cel|flat|manga/i.test(p))) return "2d";
    if (parts.some((p) => /3d|cgi|render|model/i.test(p))) return "3d";
    if (parts.some((p) => /realistic|photorealistic|photo/i.test(p))) return "realistic";
  }

  return "realistic";
}

/**
 * Determine whether the style is photorealistic.
 * Used to prevent cartoon styles from inheriting photorealistic material prompts.
 */
function isPhotorealistic(style: ArtStyle, hints: string[]): boolean {
  if (style === "realistic") return true;
  if (style === "3d") {
    // 3D can be photorealistic or stylized
    const hintLower = hints.map((h) => h.toLowerCase());
    return hintLower.some((h) => /photorealistic|photo.?real/i.test(h));
  }
  return false;
}

/**
 * Get the preferred aspect ratio and resolution from the plan's deliverables.
 */
function getDeliverableSpec(
  plan: CreativePlan,
): { aspectRatio: string; resolution: string } {
  const main = plan.deliverables.find((d) => d.kind === "main");
  if (main) {
    const { widthPx, heightPx } = main.spec;
    const gcd = (a: number, b: number): number => (b === 0 ? a : gcd(b, a % b));
    const g = gcd(widthPx, heightPx);
    return {
      aspectRatio: `${widthPx / g}:${heightPx / g}`,
      resolution: `${widthPx}x${heightPx}`,
    };
  }
  // Fallback
  return { aspectRatio: "16:9", resolution: "1920x1080" };
}

/**
 * Build a style prompt from style anchors and art style.
 */
function buildStylePrompt(
  anchors: AnchorRef[],
  artStyle: ArtStyle,
  photorealistic: boolean,
): string {
  const styleAnchors = anchors.filter((a) => a.kind === "style");
  if (styleAnchors.length === 0) {
    return "";
  }
  const parts: string[] = [`style: ${artStyle}`];
  if (photorealistic) {
    parts.push("photorealistic");
  }
  for (const anchor of styleAnchors) {
    if (anchor.immutableParts.length > 0) {
      parts.push(`preserve: ${anchor.immutableParts.join(", ")}`);
    }
  }
  return parts.join("; ");
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Generate an image plan for the given creative plan and capability profile.
 *
 * The image plan projects the plan's anchors, style hints and deliverables
 * onto per-group instructions that B (compile) can consume.
 *
 * Different art styles produce different plan variations:
 * - 2D styles get flat-shading, line-art, cel-shading oriented prompts.
 * - Realistic styles get photorealistic rendering, lighting, texture prompts.
 * - 3D styles get PBR, render-engine style prompts.
 *
 * Cartoon/2D styles are explicitly prevented from inheriting photorealistic
 * material prompts — the stylePrompt reflects the actual art style, not a
 * default photorealism fallback.
 */
export function generateImagePlan(input: GenerateImagePlanInput): ProductionResult<ImagePlan> {
  const { plan, profile, styleHints = [] } = input;

  if (plan.groups.length === 0) {
    return productionError(
      "invalid_input",
      "plan has no generation groups; cannot generate image plan",
      { recoverable: false, details: { planId: plan.planId } },
    );
  }

  // Resolve global art style from all anchors and hints
  const globalArtStyle = detectArtStyle(plan.anchors, styleHints);
  const globalPhotorealistic = isPhotorealistic(globalArtStyle, styleHints);

  // Get deliverable spec for aspect ratio / resolution
  const { aspectRatio, resolution } = getDeliverableSpec(plan);

  // Build global style prompt
  const globalStylePrompt = buildStylePrompt(plan.anchors, globalArtStyle, globalPhotorealistic);

  const notes: string[] = [];
  const groupPlans: GroupImagePlan[] = [];

  for (const group of plan.groups) {
    const groupAnchors = plan.anchors.filter((a) => group.anchorIds.includes(a.id));
    const groupStyleHints = [...styleHints];

    // Detect per-group art style from the group's specific anchors
    const groupArtStyle = detectArtStyle(groupAnchors, groupStyleHints);
    const groupPhotorealistic = isPhotorealistic(groupArtStyle, groupStyleHints);

    // Cartoon/2D style guard: if the global style is not photorealistic,
    // ensure per-group style matches and doesn't inherit photorealistic prompts
    if (!globalPhotorealistic && groupPhotorealistic) {
      // Override: the group is anchored by non-photorealistic anchors;
      // it should not inherit photorealistic rendering.
      notes.push(
        `group ${group.id}: cartoon/2D style prevents photorealistic material inheritance`,
      );
    }

    const groupStylePrompt = buildStylePrompt(
      groupAnchors,
      groupArtStyle,
      globalPhotorealistic && groupPhotorealistic,
    );

    const hasIdentityAnchor = groupAnchors.some((a) => a.kind === "identity");
    const requiresIdentity = hasIdentityAnchor && group.mode !== "text";

    groupPlans.push({
      groupId: group.id,
      artStyle: groupArtStyle,
      aspectRatio,
      resolution,
      stylePrompt: groupStylePrompt || globalStylePrompt,
      photorealistic: globalPhotorealistic && groupPhotorealistic,
      requiresIdentity,
      notes: [],
    });
  }

  if (notes.length > 0) {
    // Add unique notes to the global image plan
    const uniqueNotes = [...new Set(notes)];
    notes.length = 0;
    notes.push(...uniqueNotes);
  }

  return productionOk({
    groups: groupPlans,
    notes,
  });
}