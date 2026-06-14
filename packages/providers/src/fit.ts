import type { GenerationCandidate, GenerationIntent, StyleTarget } from "@markartland/shared";
import { artStyleFamily } from "@markartland/shared";
import { type ProjectionResult, project } from "./project.js";

/**
 * Multi-level usability + ranking. The engine answers two questions a user
 * never has to think about:
 *
 *   tier "cannot"    → this target structurally can't make what was asked
 *   tier "can"       → it works, but with some compromise (dropped/snapped)
 *   tier "preferred" → it works cleanly AND is a strong stylistic match
 *
 * Within feasible targets, `score` ranks them. The UI shows only friendly
 * outcomes ("ready", "needs another model"); the reasons are dev/agent-facing.
 */

export type FitTier = "cannot" | "can" | "preferred";

export interface Fit {
  candidate: GenerationCandidate;
  tier: FitTier;
  score: number;
  projection: ProjectionResult;
  /** internal diagnostics — never rendered raw to end users */
  reasons: string[];
}

const W = { struct: 0.3, style: 0.45, quality: 0.2, pref: 0.05 };

/** Match against another in-family style (e.g. a 2d_* graph for a 2d_* project). */
const SAME_FAMILY_MATCH = 0.55;

/**
 * Score a target's art style against a candidate's declared style domains. A
 * domain is either a full art-style id ("realpeople_modern_city") or a bare
 * family token ("realpeople"). Routing is family-aware and general over all
 * style ids — no per-style table:
 *   exact id          → full match
 *   same family       → usable at a discount, best in-family strength wins
 *   different family  → null (gated; e.g. real-people can't serve a 2D project)
 */
function styleFit(
  target: StyleTarget | null,
  styles: GenerationCandidate["styles"],
): { match: number; strength: number } | null {
  if (!target) return { match: 1, strength: 0.6 }; // no preference → neutral, never gates
  if (styles.length === 0) return { match: 0.5, strength: 0.4 }; // untagged → usable, unranked

  const exact = styles.find((s) => s.domain === target.domain);
  if (exact) return { match: 1, strength: exact.strength };

  const family = artStyleFamily(target.domain);
  if (family) {
    const inFamily = styles
      .filter((s) => s.domain === family || artStyleFamily(s.domain) === family)
      .sort((a, b) => b.strength - a.strength)[0];
    if (inFamily) return { match: SAME_FAMILY_MATCH, strength: inFamily.strength };
  }
  return null; // cross-family / unrelated → gated out
}

export function evaluateFit(intent: GenerationIntent, candidate: GenerationCandidate): Fit {
  const reasons: string[] = [];

  // modality must match
  if (candidate.kind !== intent.modality) {
    return cannot(candidate, project(intent, candidate.input), [
      `kind ${candidate.kind} ≠ ${intent.modality}`,
    ]);
  }

  const projection = project(intent, candidate.input);

  // HARD GATE 1: a required input is missing and can't be prep-filled
  if (!projection.feasible) {
    return cannot(candidate, projection, [`missing required: ${projection.gaps.join(", ")}`]);
  }

  // HARD GATE 2: the user asked for voice the model can't produce
  if (intent.request.wantsVoice && candidate.input.audio === false) {
    return cannot(candidate, projection, ["voice requested but model has no audio"]);
  }

  // HARD GATE 3: stylistic domain unreachable
  const style = styleFit(intent.styleTarget, candidate.styles);
  if (!style) {
    return cannot(candidate, projection, [`style ${intent.styleTarget?.domain} unreachable`]);
  }

  // ── feasible: score it ──
  const lossy = projection.coercions.length > 0 || projection.dropped.length > 0;
  const structScore = lossy ? 0.6 : 1;
  const pref = candidate.pinned ? 1 : 0.5;
  const score =
    W.struct * structScore + W.style * style.match + W.quality * style.strength + W.pref * pref;

  if (projection.coercions.length) reasons.push(...projection.coercions);
  if (projection.dropped.length) reasons.push(`unused: ${projection.dropped.join(", ")}`);
  if (projection.honored.length) reasons.push(...projection.honored);

  // "preferred" = clean fit + exact style; otherwise merely "can"
  const tier: FitTier = !lossy && style.match === 1 ? "preferred" : "can";
  return { candidate, tier, score, projection, reasons };
}

function cannot(
  candidate: GenerationCandidate,
  projection: ProjectionResult,
  reasons: string[],
): Fit {
  return { candidate, tier: "cannot", score: 0, projection, reasons };
}

export interface Ranking {
  /** best feasible target, or null when nothing can do it */
  best: Fit | null;
  /** all feasible targets, best-first — used as the fallback chain */
  usable: Fit[];
  /** targets that cannot serve this intent, with reasons (diagnostics) */
  rejected: Fit[];
}

/** Rank candidates: gate the unusable, sort the rest best-first, deterministically. */
export function rankCandidates(
  intent: GenerationIntent,
  candidates: GenerationCandidate[],
): Ranking {
  const fits = candidates.map((c) => evaluateFit(intent, c));
  const usable = fits
    .filter((f) => f.tier !== "cannot")
    .sort(
      (a, b) =>
        b.score - a.score ||
        Number(b.candidate.pinned) - Number(a.candidate.pinned) ||
        a.candidate.ref.providerId.localeCompare(b.candidate.ref.providerId),
    );
  return {
    best: usable[0] ?? null,
    usable,
    rejected: fits.filter((f) => f.tier === "cannot"),
  };
}
