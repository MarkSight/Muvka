export type CastingRotation = "round_robin" | "random" | "weighted";

export type CastingPoolMember = string | { id: string; weight?: number };

export type CastingWeightSource = "result_feedback" | "uniform_fallback" | "not_applicable";

export interface CastingOptions {
  count: number;
  total: number;
  leadCount: number;
  supportCount: number;
  pool: readonly CastingPoolMember[];
  rotation: CastingRotation;
  seed: string;
  noRepeatWithinN?: number;
  weights?: Readonly<Record<string, number>>;
}

export interface CastingLineup {
  clipIndex: number;
  leadId: string;
  supportIds: string[];
  /** The role order is stable: the lead is first, followed by supports. */
  characterIds: string[];
}

export interface CastingAudit {
  algorithm: "casting-v1";
  seed: string;
  rotation: CastingRotation;
  count: number;
  total: number;
  leadCount: number;
  supportCount: number;
  pool: string[];
  weights: Record<string, number>;
  weightSource: CastingWeightSource;
  noRepeatWithinN: number;
  resultDigest: string;
}

export interface CastingSequence {
  lineups: CastingLineup[];
  audit: CastingAudit;
}

export type CastingErrorCode =
  | "casting_invalid_count"
  | "casting_invalid_total"
  | "casting_invalid_lead_count"
  | "casting_invalid_support_count"
  | "casting_total_mismatch"
  | "casting_invalid_seed"
  | "casting_invalid_pool"
  | "casting_pool_duplicate"
  | "casting_pool_insufficient"
  | "casting_invalid_no_repeat"
  | "casting_no_repeat_impossible"
  | "casting_invalid_weight";

export class CastingRuleError extends Error {
  readonly code: CastingErrorCode;
  readonly available?: number;
  readonly required?: number;
  readonly characterId?: string;

  constructor(
    code: CastingErrorCode,
    message: string,
    details: { available?: number; required?: number; characterId?: string } = {},
  ) {
    super(message);
    this.name = "CastingRuleError";
    this.code = code;
    this.available = details.available;
    this.required = details.required;
    this.characterId = details.characterId;
  }
}

const FNV_OFFSET = 2166136261;
const FNV_PRIME = 16777619;

function hashString(value: string): number {
  let hash = FNV_OFFSET;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, FNV_PRIME);
  }
  return hash >>> 0;
}

function digest(value: string): string {
  return hashString(value).toString(16).padStart(8, "0");
}

class SeededRandom {
  private state: number;

  constructor(seed: string) {
    this.state = hashString(seed) || 0x6d2b79f5;
  }

  next(): number {
    this.state += 0x6d2b79f5;
    let value = this.state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  }

  index(length: number): number {
    return Math.floor(this.next() * length);
  }
}

function invalid(code: CastingErrorCode, message: string): never {
  throw new CastingRuleError(code, message);
}

function normalizePool(pool: readonly CastingPoolMember[]) {
  if (!Array.isArray(pool) || pool.length === 0) {
    return invalid("casting_invalid_pool", "Casting pool must contain at least one character.");
  }

  const ids: string[] = [];
  const memberWeights: Record<string, number> = {};
  const seen = new Set<string>();
  for (const member of pool) {
    const id = typeof member === "string" ? member : member?.id;
    if (!id || typeof id !== "string") {
      return invalid("casting_invalid_pool", "Every casting pool member must have a non-empty id.");
    }
    if (seen.has(id)) {
      throw new CastingRuleError(
        "casting_pool_duplicate",
        `Casting pool contains duplicate character: ${id}.`,
        {
          characterId: id,
        },
      );
    }
    seen.add(id);
    ids.push(id);
    if (typeof member !== "string" && member.weight !== undefined) {
      memberWeights[id] = member.weight;
    }
  }
  return { ids, memberWeights };
}

function normalizeWeights(
  ids: readonly string[],
  memberWeights: Readonly<Record<string, number>>,
  suppliedWeights: Readonly<Record<string, number>> | undefined,
  rotation: CastingRotation,
) {
  const feedback = suppliedWeights ?? memberWeights;
  const hasFeedback = Object.keys(feedback).length > 0;
  const weights: Record<string, number> = {};

  for (const id of ids) {
    const value = feedback[id] ?? 1;
    if (!Number.isFinite(value) || value < 0) {
      throw new CastingRuleError(
        "casting_invalid_weight",
        `Casting weight for ${id} must be a finite non-negative number.`,
        { characterId: id },
      );
    }
    weights[id] = value;
  }

  const hasPositiveWeight = Object.values(weights).some((weight) => weight > 0);
  const weightSource: CastingWeightSource =
    rotation !== "weighted"
      ? "not_applicable"
      : hasFeedback && hasPositiveWeight
        ? "result_feedback"
        : "uniform_fallback";

  if (weightSource === "uniform_fallback") {
    for (const id of ids) weights[id] = 1;
  }

  return { weights, weightSource };
}

function pickWeighted(
  candidates: readonly string[],
  weights: Readonly<Record<string, number>>,
  random: SeededRandom,
): string {
  const totalWeight = candidates.reduce((sum, id) => sum + (weights[id] ?? 0), 0);
  if (totalWeight <= 0) return candidates[random.index(candidates.length)] as string;

  let threshold = random.next() * totalWeight;
  for (const id of candidates) {
    threshold -= weights[id] ?? 0;
    if (threshold < 0) return id;
  }
  return candidates[candidates.length - 1] as string;
}

function pickRoundRobin(
  ids: readonly string[],
  cursor: number,
  excluded: ReadonlySet<string>,
): { id: string; nextCursor: number } {
  for (let offset = 0; offset < ids.length; offset += 1) {
    const index = (cursor + offset) % ids.length;
    const id = ids[index] as string;
    if (!excluded.has(id)) {
      return { id, nextCursor: (index + 1) % ids.length };
    }
  }
  throw new CastingRuleError(
    "casting_no_repeat_impossible",
    "The casting pool cannot satisfy the noRepeatWithinN rule.",
    { available: ids.length, required: 1 },
  );
}

function pickRandomWithoutReplacement(
  candidates: readonly string[],
  random: SeededRandom,
): { id: string; remaining: string[] } {
  const index = random.index(candidates.length);
  return {
    id: candidates[index] as string,
    remaining: [...candidates.slice(0, index), ...candidates.slice(index + 1)],
  };
}

export function generateCastingSequence(input: CastingOptions): CastingSequence {
  if (!Number.isInteger(input.count) || input.count < 1) {
    return invalid("casting_invalid_count", "Casting count must be a positive integer.");
  }
  if (!Number.isInteger(input.total) || input.total < 1) {
    return invalid("casting_invalid_total", "Casting total must be a positive integer.");
  }
  if (input.leadCount !== 1) {
    return invalid(
      "casting_invalid_lead_count",
      "Casting requires exactly one lead character per lineup.",
    );
  }
  if (!Number.isInteger(input.supportCount) || input.supportCount < 0) {
    return invalid(
      "casting_invalid_support_count",
      "Casting supportCount must be a non-negative integer.",
    );
  }
  if (input.leadCount + input.supportCount !== input.total) {
    return invalid(
      "casting_total_mismatch",
      "Casting total must equal leadCount plus supportCount.",
    );
  }
  if (typeof input.seed !== "string" || input.seed.length === 0) {
    return invalid("casting_invalid_seed", "Casting seed must be a non-empty string.");
  }
  if (!Number.isInteger(input.noRepeatWithinN ?? 0) || (input.noRepeatWithinN ?? 0) < 0) {
    return invalid("casting_invalid_no_repeat", "noRepeatWithinN must be a non-negative integer.");
  }

  const normalized = normalizePool(input.pool);
  if (normalized.ids.length < input.total) {
    throw new CastingRuleError(
      "casting_pool_insufficient",
      `Casting pool has ${normalized.ids.length} characters; ${input.total} are required for each lineup.`,
      { available: normalized.ids.length, required: input.total },
    );
  }

  const noRepeatWithinN = input.noRepeatWithinN ?? 0;
  if (noRepeatWithinN > normalized.ids.length && input.count >= noRepeatWithinN) {
    throw new CastingRuleError(
      "casting_no_repeat_impossible",
      `noRepeatWithinN=${noRepeatWithinN} requires at least ${noRepeatWithinN} characters.`,
      { available: normalized.ids.length, required: noRepeatWithinN },
    );
  }

  const { ids, memberWeights } = normalized;
  const { weights, weightSource } = normalizeWeights(
    ids,
    memberWeights,
    input.weights,
    input.rotation,
  );
  const random = new SeededRandom(input.seed);
  let cursor = hashString(input.seed) % ids.length;
  const recentLeads: string[] = [];
  const lineups: CastingLineup[] = [];

  for (let clipIndex = 0; clipIndex < input.count; clipIndex += 1) {
    const leadExclusions = new Set(recentLeads);
    let leadId: string;
    if (input.rotation === "round_robin") {
      const selected = pickRoundRobin(ids, cursor, leadExclusions);
      leadId = selected.id;
      cursor = selected.nextCursor;
    } else {
      const candidates = ids.filter((id) => !leadExclusions.has(id));
      if (candidates.length === 0) {
        throw new CastingRuleError(
          "casting_no_repeat_impossible",
          "The casting pool cannot satisfy the noRepeatWithinN rule.",
          { available: ids.length, required: noRepeatWithinN },
        );
      }
      leadId =
        input.rotation === "weighted"
          ? pickWeighted(candidates, weights, random)
          : pickRandomWithoutReplacement(candidates, random).id;
    }

    const supportIds: string[] = [];
    const usedInLineup = new Set([leadId]);
    for (let supportIndex = 0; supportIndex < input.supportCount; supportIndex += 1) {
      if (input.rotation === "round_robin") {
        const selected = pickRoundRobin(ids, cursor, usedInLineup);
        supportIds.push(selected.id);
        usedInLineup.add(selected.id);
        cursor = selected.nextCursor;
        continue;
      }

      const candidates = ids.filter((id) => !usedInLineup.has(id));
      const selected =
        input.rotation === "weighted"
          ? pickWeighted(candidates, weights, random)
          : pickRandomWithoutReplacement(candidates, random).id;
      supportIds.push(selected);
      usedInLineup.add(selected);
    }

    lineups.push({
      clipIndex,
      leadId,
      supportIds,
      characterIds: [leadId, ...supportIds],
    });
    if (noRepeatWithinN > 1) {
      recentLeads.unshift(leadId);
      recentLeads.splice(noRepeatWithinN - 1);
    }
  }

  const auditWithoutDigest = {
    algorithm: "casting-v1" as const,
    seed: input.seed,
    rotation: input.rotation,
    count: input.count,
    total: input.total,
    leadCount: input.leadCount,
    supportCount: input.supportCount,
    pool: [...ids],
    weights,
    weightSource,
    noRepeatWithinN,
  };
  const resultDigest = digest(JSON.stringify({ audit: auditWithoutDigest, lineups }));

  return {
    lineups,
    audit: { ...auditWithoutDigest, resultDigest },
  };
}
