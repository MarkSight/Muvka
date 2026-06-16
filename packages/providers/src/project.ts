import type {
  ContractSlot,
  GenerationIntent,
  InputContract,
  IntentMaterial,
  OutputContract,
  SlotRole,
} from "@markartland/shared";

/**
 * The adaptation engine. `project()` maps the user's role-tagged material onto
 * a target's declarative InputContract, producing the exact payload that api
 * wants — selecting, capping, snapping, and recording what didn't fit.
 *
 * Two invariants:
 *  1. NEVER up-fill. We only ever send material the user actually supplied,
 *     capped further by the user's explicit request. If the user asked for one
 *     reference image, one is sent even to a model that accepts nine.
 *  2. NEVER expose internals to end users. `coercions`/`gaps`/`dropped` are
 *     developer/agent diagnostics; the UI surfaces only simple, friendly state.
 */

export interface ProjectionResult {
  payload: Record<string, unknown>;
  /** required roles the user has no material for → drive a prep step or rejection */
  gaps: SlotRole[];
  /** material that was reduced/snapped to fit the api (LOSSY — not user-intended) */
  coercions: string[];
  /** reductions the engine made because the USER asked for less (not lossy) */
  honored: string[];
  /** material the user supplied that this api has no slot for */
  dropped: SlotRole[];
  /** false when a required slot is unfilled and not prep-fillable */
  feasible: boolean;
}

function materialFor(intent: GenerationIntent, role: SlotRole): IntentMaterial[] {
  return intent.material.filter((m) => m.role === role);
}

function encode(items: IntentMaterial[], as: ContractSlot["as"]): unknown {
  const values = items.map((i) => i.value);
  switch (as) {
    case "url_array":
    case "base64_array":
      return values;
    case "number":
      return Number(values[0]);
    default:
      return values[0];
  }
}

/** Parse a "w:h" ratio to its numeric value; null when unparseable. */
function ratioValue(ratio: string): number | null {
  const [w, h] = ratio.split(":").map(Number);
  if (!w || !h || !Number.isFinite(w) || !Number.isFinite(h)) return null;
  return w / h;
}

/**
 * Snap an aspect ratio into the api's allowed set: exact when supported, else
 * the numerically CLOSEST allowed ratio (not just the first). This matters when
 * a target asks for a ratio the api lacks — e.g. a 4:1 character turnaround
 * against {1:1,9:16,16:9,3:4,4:3} snaps to 16:9, the widest available, instead
 * of a square. Falls back to the first allowed only when ratios can't be parsed.
 */
function snapAspect(
  requested: string | null,
  allowed: string[],
  coercions: string[],
): string | undefined {
  if (allowed.length === 0) return requested ?? undefined;
  if (requested && allowed.includes(requested)) return requested;
  const want = requested ? ratioValue(requested) : null;
  let fallback = allowed[0];
  if (want !== null) {
    let best = Number.POSITIVE_INFINITY;
    for (const candidate of allowed) {
      const value = ratioValue(candidate);
      if (value === null) continue;
      const distance = Math.abs(value - want);
      if (distance < best) {
        best = distance;
        fallback = candidate;
      }
    }
  }
  if (requested) coercions.push(`aspect ${requested} not supported, using ${fallback}`);
  return fallback;
}

/**
 * Snap (duration, resolution) together against the COUPLED validity map. Picks
 * the entry whose resolution matches the request (else the first), then the
 * nearest valid duration inside it.
 */
function snapDurationResolution(
  intent: GenerationIntent,
  contract: InputContract,
  coercions: string[],
): { duration?: number; resolution?: string } {
  const map = contract.durationResolution;
  if (map.length === 0) {
    return {
      duration: intent.durationSec ?? undefined,
      resolution: intent.resolution ?? undefined,
    };
  }
  const wantRes = (intent.resolution ?? "").toLowerCase();
  const entry = map.find((e) => e.resolution.some((r) => r.toLowerCase() === wantRes)) ?? map[0];
  if (!entry) {
    return {
      duration: intent.durationSec ?? undefined,
      resolution: intent.resolution ?? undefined,
    };
  }
  const resolution =
    entry.resolution.find((r) => r.toLowerCase() === wantRes) ?? entry.resolution[0];
  if (intent.resolution && resolution?.toLowerCase() !== wantRes) {
    coercions.push(`resolution ${intent.resolution} not available, using ${resolution}`);
  }
  const wantDur = intent.durationSec ?? entry.duration[0] ?? 0;
  const seed = entry.duration[0] ?? wantDur;
  const duration = entry.duration.includes(wantDur)
    ? wantDur
    : entry.duration.reduce(
        (a, b) => (Math.abs(b - wantDur) < Math.abs(a - wantDur) ? b : a),
        seed,
      );
  if (duration !== wantDur) {
    coercions.push(`duration ${wantDur}s not available at ${resolution}, using ${duration}s`);
  }
  return { duration, resolution };
}

export function project(intent: GenerationIntent, contract: InputContract): ProjectionResult {
  const payload: Record<string, unknown> = {};
  const gaps: SlotRole[] = [];
  const coercions: string[] = [];
  const honored: string[] = [];
  const dropped: SlotRole[] = [];
  const sf = contract.scalarFields;

  // 1. fill each slot the api declares, from our material, by role
  for (const slot of contract.slots) {
    const have = materialFor(intent, slot.role);
    const userCeiling = intent.request.maxByRole[slot.role] ?? have.length;

    // effective count = min(supplied, user request, api capacity)
    const afterUser = Math.min(have.length, userCeiling);
    const effective = Math.min(afterUser, slot.max);

    if (effective < slot.min) {
      if (slot.required && !slot.prepFillable) gaps.push(slot.role);
      else if (slot.required) gaps.push(slot.role); // prep-fillable: still a gap, but recoverable upstream
      continue;
    }

    const picked = have.slice(0, effective);
    if (picked.length < have.length) {
      // distinguish: did the USER ask for fewer, or did the API force the cut?
      if (afterUser < have.length)
        honored.push(`${slot.role}: using ${picked.length} per user request`);
      else
        coercions.push(`${slot.role}: api accepts ${slot.max}, dropped ${have.length - slot.max}`);
    }
    if (picked.length > 0) payload[slot.field] = encode(picked, slot.as);
  }

  // 2. material we hold that NO slot consumes → this api can't use it
  const slotRoles = new Set(contract.slots.map((s) => s.role));
  for (const role of new Set(intent.material.map((m) => m.role)))
    if (!slotRoles.has(role)) dropped.push(role);

  // 3. scalars: prompt passthrough + snapped value domains
  payload[sf.prompt] = intent.content.text;
  // Negative prompt only when this api declares a field for one AND we have one;
  // apis without a negative slot (most async image apis) simply never see it.
  if (sf.negative && intent.content.negative) payload[sf.negative] = intent.content.negative;
  const aspect = snapAspect(intent.aspect, contract.aspectRatios, coercions);
  if (aspect !== undefined) payload[sf.aspect] = aspect;
  const dr = snapDurationResolution(intent, contract, coercions);
  if (dr.duration !== undefined) payload[sf.duration] = dr.duration;
  if (dr.resolution !== undefined) payload[sf.resolution] = dr.resolution;

  // 4. audio tri-state: only request audio when supported and the user wants it
  if (contract.audio === true) payload.generate_audio = true;
  else if (contract.audio === "optional" && intent.request.wantsVoice)
    payload.generate_audio = true;

  return { payload, gaps, coercions, honored, dropped, feasible: gaps.length === 0 };
}

/* ── tolerant response reading (adopted from the reference impl, made declarative) ── */

export function readByPath(obj: unknown, path: string): unknown {
  if (obj == null || !path) return undefined;
  const norm = path.replace(/\[(\d+)\]/g, ".$1");
  return norm.split(".").reduce<unknown>((acc, key) => {
    if (acc == null || typeof acc !== "object") return undefined;
    return (acc as Record<string, unknown>)[key];
  }, obj);
}

export function pickFirstPath(obj: unknown, paths: string[]): unknown {
  for (const p of paths) {
    const v = readByPath(obj, p);
    if (v !== undefined && v !== null && v !== "") return v;
  }
  return undefined;
}

export type PollOutcome =
  | { state: "running" }
  | { state: "succeeded"; resultUrl?: string }
  | { state: "failed"; error: string };

/** Read a poll/submit response against a declared OutputContract. */
export function readResult(data: unknown, contract: OutputContract): PollOutcome {
  const status = String(pickFirstPath(data, contract.statusPaths) ?? "running").toLowerCase();
  if (contract.failValues.includes(status)) {
    return {
      state: "failed",
      error: String(pickFirstPath(data, contract.errorPaths) ?? "generation failed"),
    };
  }
  const url = pickFirstPath(data, contract.resultPaths);
  if (contract.doneValues.includes(status) || (url && !pickFirstPath(data, contract.taskIdPaths))) {
    return { state: "succeeded", resultUrl: url ? String(url) : undefined };
  }
  return { state: "running" };
}

export function extractTaskId(data: unknown, contract: OutputContract): string | undefined {
  const id = pickFirstPath(data, contract.taskIdPaths);
  return id === undefined ? undefined : String(id);
}
