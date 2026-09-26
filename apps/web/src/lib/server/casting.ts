/**
 * 循环批次的选角：按种子确定性地为每条 clip 抽出一组角色（1 个主角 + N 个配角）。
 *
 * 数据通道：循环配方校验 → 本模块产出 lineup 序列与审计块 → 批次行随配方一起冻结，
 * 之后用同一个 seed 重放能得到同一组 lineup。
 * 边界：不读库、不写库；结果是否可用、是否落库由调用方决定。
 * 不变量：给定相同输入必得逐字节相同的结果，随机性只来自 `seed`；`audit.resultDigest`
 * 是回放比对的依据，改动抽取顺序或散列函数都会让历史批次摘要变化。
 * 失败语义：输入不合法或约束无解时抛 {@link CastingRuleError}，不返回部分结果。
 * 单位：`count` 是 clip 条数，`total` 是每条 lineup 的角色数，两者互不相干。
 */

/** 抽取方式：按池顺序轮转、等概率随机、或按权重随机。 */
export type CastingRotation = "round_robin" | "random" | "weighted";

/** 池成员：写字符串即权重为 1，写对象可自带 `weight`。 */
export type CastingPoolMember = string | { id: string; weight?: number };

/**
 * 权重的实际来源，写进审计块供回放核对：
 * `result_feedback` = 用了外部反馈权重，`uniform_fallback` = 权重不可用退回等权，
 * `not_applicable` = 当前轮转方式不用权重。
 */
export type CastingWeightSource = "result_feedback" | "uniform_fallback" | "not_applicable";

/** {@link generateCastingSequence} 的输入。 */
export interface CastingOptions {
  /** 要生成的 lineup 条数（每条 clip 一条）。 */
  count: number;
  /** 每条 lineup 的角色总数，必须等于 `leadCount + supportCount`。 */
  total: number;
  /** 每条 lineup 的主角数；当前只接受 1，传别的值直接报错。 */
  leadCount: number;
  /** 每条 lineup 的配角数，可为 0。 */
  supportCount: number;
  /** 候选角色池，不得为空，id 不得重复。 */
  pool: readonly CastingPoolMember[];
  /** 抽取方式；只有 `weighted` 会读权重。 */
  rotation: CastingRotation;
  /** 随机种子，决定整个序列；非空字符串，回放时原样传回。 */
  seed: string;
  /** 同一主角在连续 N 条 lineup 内不得重复；0 或 1 表示不限制。 */
  noRepeatWithinN?: number;
  /** 外部反馈权重（例如成片评分），优先于池成员自带的 `weight`。 */
  weights?: Readonly<Record<string, number>>;
}

/** 一条 clip 的选角结果。 */
export interface CastingLineup {
  /** clip 序号，从 0 开始。 */
  clipIndex: number;
  /** 该条 lineup 的主角 id。 */
  leadId: string;
  /** 该条 lineup 的配角 id，按抽取先后排列。 */
  supportIds: string[];
  /** 角色顺序固定：主角在前、配角随后，下游按此顺序取角色。 */
  characterIds: string[];
}

/** 结果审计块，随批次一起冻结，用于回放与对账。 */
export interface CastingAudit {
  /** 算法版本；换抽取逻辑必须换版本号，否则历史批次的回放说明会失真。 */
  algorithm: "casting-v1";
  /** 生成时用的种子（回放凭据）。 */
  seed: string;
  /** 实际使用的抽取方式。 */
  rotation: CastingRotation;
  /** 本次生成的 lineup 条数。 */
  count: number;
  /** 每条 lineup 的角色总数。 */
  total: number;
  /** 每条 lineup 的主角数。 */
  leadCount: number;
  /** 每条 lineup 的配角数。 */
  supportCount: number;
  /** 去重后的角色 id，保持池的原始顺序；顺序参与摘要计算。 */
  pool: string[];
  /** 实际参与抽取的权重，缺省项已补成 1。 */
  weights: Record<string, number>;
  /** 权重的实际来源。 */
  weightSource: CastingWeightSource;
  /** 生效的不重复窗口。 */
  noRepeatWithinN: number;
  /** `audit` 与 `lineups` 的 FNV-1a 摘要（8 位十六进制），两次生成是否一致看它。 */
  resultDigest: string;
}

/** 一次生成的完整结果。 */
export interface CastingSequence {
  lineups: CastingLineup[];
  audit: CastingAudit;
}

/**
 * 选角规则错误码。`invalid_*` 是输入有误，`*_insufficient`/`*_impossible` 是约束在当前
 * 池大小下无解，`pool_duplicate` 是池写重了；调用方按 code 决定报 400 还是提示用户改配方。
 */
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

/** 选角规则被违反时抛出；`code` 稳定，`message` 只供日志与排查。 */
export class CastingRuleError extends Error {
  readonly code: CastingErrorCode;
  /** 池内可用角色数，约束无解类错误会给出，用于提示「池太小」。 */
  readonly available?: number;
  /** 约束要求的角色数，与 `available` 成对出现。 */
  readonly required?: number;
  /** 出问题的具体角色 id：池内重复或权重非法时给出。 */
  readonly characterId?: string;

  /**
   * @param details 只填与本次失败相关的字段；未传的字段在实例上是 `undefined`。
   */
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

/** FNV-1a 32 位的偏移基准与质数；改这两个数会让所有历史 seed 的重放结果变化。 */
const FNV_OFFSET = 2166136261;
const FNV_PRIME = 16777619;

/** FNV-1a 32 位散列；用于种子初始化、轮转起点与结果摘要，不是加密散列。 */
function hashString(value: string): number {
  let hash = FNV_OFFSET;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, FNV_PRIME);
  }
  return hash >>> 0;
}

/** 取 {@link hashString} 的十六进制形式并左补零到 8 位，得到稳定的短摘要。 */
function digest(value: string): string {
  return hashString(value).toString(16).padStart(8, "0");
}

/**
 * 由种子派生的确定性伪随机数发生器。
 * 算法与常量参与结果摘要，改动会让历史 seed 抽出的 lineup 全变，不得单独调整。
 */
class SeededRandom {
  private state: number;

  /** 种子先过 FNV 散列；散列结果为 0 时换用固定常量起步，避开状态恒为 0 的退化序列。 */
  constructor(seed: string) {
    this.state = hashString(seed) || 0x6d2b79f5;
  }

  /** 返回 [0, 1) 区间的下一个随机数。 */
  next(): number {
    this.state += 0x6d2b79f5;
    let value = this.state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  }

  /** 返回 [0, length) 区间的随机下标；`length` 必须为正，否则结果是 `NaN`。 */
  index(length: number): number {
    return Math.floor(this.next() * length);
  }
}

/** 抛 {@link CastingRuleError}；返回 `never`，便于在表达式位置直接调用。 */
function invalid(code: CastingErrorCode, message: string): never {
  throw new CastingRuleError(code, message);
}

/**
 * 校验并展开角色池：接受 `string` 与 `{ id, weight }` 两种写法，id 必须是非空字符串，
 * 重复 id 报 `casting_pool_duplicate`（同一角色出现两次会让去重后的 lineup 与池对不上）。
 * 返回值中 `memberWeights` 只含成员显式给出的权重，`ids` 保持池的原始顺序。
 */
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

/**
 * 把权重补齐成池里每个角色都有一项：外部 `suppliedWeights`（结果反馈）优先，没有就用池
 * 成员自带权重，再缺的按 1 计；权重必须是有限非负数，否则报 `casting_invalid_weight`。
 * `weightSource` 只对 `weighted` 有意义：有反馈且至少一项为正记 `result_feedback`，否则整池
 * 回退为等权 1 并记 `uniform_fallback`——外部权重全为 0 时不能让抽取无解。
 */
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

/**
 * 按权重抽一个 id；缺权重的候选按 0 计。
 * 总权重不大于 0 时退回等概率抽取——正常路径下 `normalizeWeights` 已保证至少一项为正，
 * 这个分支是给单独调用本函数留的兜底。
 */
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

/**
 * 从 `cursor` 起环形查找第一个不在 `excluded` 里的 id，并给出下一个游标。
 * 游标在整段序列里连续推进，不在每个 lineup 处重置。
 * 池里所有角色都被排除时抛 `casting_no_repeat_impossible`，即 `total` 不小于池大小时无解。
 */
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

/**
 * 等概率取一个候选，并附上去掉它之后剩下的数组；不改动入参。
 * 当前调用方都只取 `id`，`remaining` 没有消费方。
 */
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

/**
 * 生成整段选角序列：`count` 条 lineup，每条 1 个主角加 `supportCount` 个配角。
 *
 * 校验顺序：先逐项检查标量参数（`count`/`total`/`leadCount`/`supportCount`/`seed`/
 * `noRepeatWithinN`），再校验池与不重复约束，最后才开始抽；任何一项不合法都抛
 * {@link CastingRuleError}，不返回半截结果。
 * 幂等性：纯函数，相同输入（含 `seed`）必得相同 `lineups` 与相同 `audit.resultDigest`。
 * 约束：`noRepeatWithinN > 1` 时同一主角在连续 N 条内不重复；窗口只保留最近 N-1 条主角，
 * 因此 `noRepeatWithinN > 池大小` 且 `count >= noRepeatWithinN` 时提前判无解，避免抽到一半
 * 才发现。同一条 lineup 内主角与配角互不重复（`usedInLineup`）。
 */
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
  // 轮转起点也由种子决定，否则同一 seed 在不同进程里会从池的不同位置开始。
  let cursor = hashString(input.seed) % ids.length;
  const recentLeads: string[] = [];
  const lineups: CastingLineup[] = [];

  for (let clipIndex = 0; clipIndex < input.count; clipIndex += 1) {
    // 主角候选先排除不重复窗口里的角色；窗口为空时等于全池可选。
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
    // 同一条 lineup 内角色不重复：主角先占位，配角逐个排除已选中的。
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
    // 窗口只存最近 N-1 条主角：下一次抽主角时它们被排除，等价于连续 N 条内不重复。
    // noRepeatWithinN 为 0 或 1 时不维护窗口，主角可以连续出现。
    if (noRepeatWithinN > 1) {
      recentLeads.unshift(leadId);
      recentLeads.splice(noRepeatWithinN - 1);
    }
  }

  // 摘要覆盖审计块与 lineup 序列，字段顺序与 `JSON.stringify` 一致，用于回放比对。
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
