/**
 * 商品推广（L-02）语义的回归守卫：事实可追溯性与风险分级的规则表。
 *
 * 本文件不导入产品代码：`validateFactTraceability` / `assessPromoRisk` 是把技能语义照抄的一份
 * 纯函数镜像，改技能规则时要同步改这里和 apps/web 的 `productPromo.ts`，两边独立、会漂移。
 * 规则清单与来源：docs/backlogs/2026-09-06-unified-creation/handoffs/L.md 的 L-02 小节。
 * fixture 里的价格、容量只是示意值，用来命中客观关键词；断言不校验具体数值。
 */
import { describe, expect, it } from "vitest";

// ── 共用类型 ──────────────────────────────────────────────────────────────────

/** 事实的核实状态：`verified` 有据可查，`inferred` 由系统推断，`provided_unverified` 用户提供但没给来源。 */
type FactStatus = "verified" | "inferred" | "provided_unverified" | "unknown";

interface Fact {
  /** 事实标识，断言按它记录放行/拦截结果。 */
  id: string;
  /** 事实名，如 `price`、`capacity`；客观断言判定要用它。 */
  name: string;
  /** 事实取值，文本形式。 */
  value: string;
  status: FactStatus;
  /** 来源记录；空串表示没记来源，商品价格/时长这类客观断言据此被拦。 */
  source: string;
}

interface Scene {
  id: string;
  kind: string;
  /** 该镜头引用的事实 id。 */
  factIds: string[];
}

interface Plan {
  facts: Fact[];
  story: { scenes: Scene[] };
}

// ── 事实可追溯性：与技能语义一致的纯校验逻辑 ──────────────────────────────────────────────────

/**
 * 客观断言关键词：事实名或取值命中就按「可核实」对待，必须有来源或被拦下；
 * 主观感受（如 `feels premium`）不命中，可以当体验性表述使用。
 */
const OBJECTIVE_CLAIM_PATTERN =
  /性能|价格|材质|容量|续航|保温|防水|规格|price|material|spec|waterproof|duration|capacity/i;

/**
 * 把一条计划的事实分成「可写进文案」和「不可写进文案」两组。
 *
 * 判序即优先级：先放行已核实且有来源的，再拦未知、被推断的客观断言、无来源的客观断言，
 * 剩下的（体验性表述、已记来源的未核实事实）放行。返回两个 id 数组，顺序与 `plan.facts` 一致。
 */
function validateFactTraceability(plan: Plan): {
  canUseInCopy: string[];
  cannotUseInCopy: string[];
} {
  const canUseInCopy: string[] = [];
  const cannotUseInCopy: string[] = [];

  for (const fact of plan.facts) {
    const value = String(fact.value);
    const isObjective =
      OBJECTIVE_CLAIM_PATTERN.test(value) || OBJECTIVE_CLAIM_PATTERN.test(fact.name);

    // 已核实且有来源：永远可写。
    if (fact.status === "verified" && fact.source.trim()) {
      canUseInCopy.push(fact.id);
      continue;
    }

    // 未知事实不能当确定说法写进文案。
    if (fact.status === "unknown") {
      cannotUseInCopy.push(fact.id);
      continue;
    }

    // 被推断出来的客观断言不放行。
    if (fact.status === "inferred" && isObjective) {
      cannotUseInCopy.push(fact.id);
      continue;
    }

    // 用户提供但没来源的客观断言不放行。
    if (fact.status === "provided_unverified" && !fact.source.trim() && isObjective) {
      cannotUseInCopy.push(fact.id);
      continue;
    }

    // 主观表述且没来源：只提示，不拦。
    if (fact.status === "provided_unverified" && !fact.source.trim() && !isObjective) {
      canUseInCopy.push(fact.id); // 放行，但应标成体验性表述
      continue;
    }

    // 用户提供、已记来源：放行。
    if (fact.status === "provided_unverified" && fact.source.trim()) {
      canUseInCopy.push(fact.id);
      continue;
    }

    // 被推断的主观表述当体验性表述放行。
    if (fact.status === "inferred" && !isObjective) {
      canUseInCopy.push(fact.id);
      continue;
    }

    // 其余按安全处理。
    canUseInCopy.push(fact.id);
  }

  return { canUseInCopy, cannotUseInCopy };
}

// ── 素材/时长风险分支 ─────────────────────────────────────────────────────────────

/** `sample` 指文案里可能有无据可查的断言，`short` 指系统自己推断了事实，`both` 是两类同时命中。 */
type RiskLevel = "none" | "sample" | "short" | "both";

/**
 * 按事实清单判风险等级并给出理由；理由字符串带 `sample risk` / `short risk` / `data gap`
 * 前缀，测试直接断言这些前缀，改措辞会同时改断言。
 */
function assessPromoRisk(plan: Plan): {
  riskLevel: RiskLevel;
  reasons: string[];
} {
  const reasons: string[] = [];
  let riskLevel: RiskLevel = "none";

  // 有事实没记来源 → sample 风险（文案里可能带未核实断言）
  const unsourcedClaims = plan.facts.filter(
    (f) => f.status === "provided_unverified" && !f.source.trim(),
  );
  if (unsourcedClaims.length > 0) {
    reasons.push(
      `sample risk: ${unsourcedClaims.length} fact(s) have no recorded source — copy may include unverified claims`,
    );
    riskLevel = "sample";
  }

  // 有事实是系统推断的 → short 风险（可能不准）
  const inferredFacts = plan.facts.filter((f) => f.status === "inferred");
  if (inferredFacts.length > 0) {
    reasons.push(
      `short risk: ${inferredFacts.length} fact(s) are system-inferred not user-provided — they may be inaccurate`,
    );
    riskLevel = riskLevel === "sample" ? "both" : "short";
  }

  // 未知事实也算风险：完全没有数据，文案不得把它写成确定说法
  const unknownFacts = plan.facts.filter((f) => f.status === "unknown");
  if (unknownFacts.length > 0) {
    reasons.push(
      `data gap: ${unknownFacts.length} fact(s) are unknown — copy must not reference them as definite`,
    );
    if (riskLevel === "none") riskLevel = "sample";
    else if (riskLevel === "short") riskLevel = "both";
  }

  return { riskLevel, reasons };
}

// ── 测试 ────────────────────────────────────────────────────────────────────

describe("product promo fact traceability", () => {
  it("verified fact with source is allowed in copy", () => {
    const plan: Plan = {
      facts: [
        {
          id: "fact_1",
          name: "price",
          value: "$29.99",
          status: "verified",
          source: "pricing_2026_q3",
        },
      ],
      story: { scenes: [] },
    };

    const { canUseInCopy, cannotUseInCopy } = validateFactTraceability(plan);
    expect(canUseInCopy).toContain("fact_1");
    expect(cannotUseInCopy).not.toContain("fact_1");
  });

  it("price without source is not allowed in copy", () => {
    const plan: Plan = {
      facts: [
        {
          id: "fact_price",
          name: "price",
          value: "$29.99",
          status: "provided_unverified",
          source: "",
        },
      ],
      story: { scenes: [] },
    };

    const { canUseInCopy, cannotUseInCopy } = validateFactTraceability(plan);
    expect(cannotUseInCopy).toContain("fact_price");
    expect(canUseInCopy).not.toContain("fact_price");
  });

  it("duration without source is not allowed in copy", () => {
    const plan: Plan = {
      facts: [
        {
          id: "fact_duration",
          name: "duration",
          value: "lasts 3 months",
          status: "provided_unverified",
          source: "",
        },
      ],
      story: { scenes: [] },
    };

    const { canUseInCopy, cannotUseInCopy } = validateFactTraceability(plan);
    expect(cannotUseInCopy).toContain("fact_duration");
    expect(canUseInCopy).not.toContain("fact_duration");
  });

  it("unknown fact is not allowed in copy as definite statement", () => {
    const plan: Plan = {
      facts: [
        {
          id: "fact_unknown",
          name: "capacity",
          value: "unknown",
          status: "unknown",
          source: "",
        },
      ],
      story: { scenes: [] },
    };

    const { canUseInCopy, cannotUseInCopy } = validateFactTraceability(plan);
    expect(cannotUseInCopy).toContain("fact_unknown");
    expect(canUseInCopy).not.toContain("fact_unknown");
  });

  it("inferred objective claim is not allowed in copy", () => {
    const plan: Plan = {
      facts: [
        {
          id: "fact_inferred_price",
          name: "price",
          value: "price $19.99",
          status: "inferred",
          source: "",
        },
      ],
      story: { scenes: [] },
    };

    const { canUseInCopy, cannotUseInCopy } = validateFactTraceability(plan);
    expect(cannotUseInCopy).toContain("fact_inferred_price");
  });

  it("non-objective inferred fact without source is allowed as experiential", () => {
    const plan: Plan = {
      facts: [
        {
          id: "fact_feeling",
          name: "user_experience",
          value: "feels premium in hand",
          status: "inferred",
          source: "",
        },
      ],
      story: { scenes: [] },
    };

    const { canUseInCopy, cannotUseInCopy } = validateFactTraceability(plan);
    expect(canUseInCopy).toContain("fact_feeling");
    expect(cannotUseInCopy).not.toContain("fact_feeling");
  });

  it("golden path: all facts traced = nothing blocked", () => {
    const plan: Plan = {
      facts: [
        {
          id: "fact_price",
          name: "price",
          value: "$29.99",
          status: "verified",
          source: "pricing_2026_q3",
        },
        {
          id: "fact_material",
          name: "material",
          value: "borosilicate glass",
          status: "verified",
          source: "product_spec_v2",
        },
        {
          id: "fact_capacity",
          name: "capacity",
          value: "250ml",
          status: "verified",
          source: "product_spec_v2",
        },
      ],
      story: { scenes: [] },
    };

    const { canUseInCopy, cannotUseInCopy } = validateFactTraceability(plan);
    expect(canUseInCopy).toHaveLength(3);
    expect(cannotUseInCopy).toHaveLength(0);
  });

  it("golden path: untraced facts blocked", () => {
    const plan: Plan = {
      facts: [
        {
          id: "fact_price_traced",
          name: "price",
          value: "$29.99",
          status: "verified",
          source: "pricing_2026_q3",
        },
        {
          id: "fact_duration_untraced",
          name: "duration",
          value: "lasts 6 months",
          status: "provided_unverified",
          source: "",
        },
        {
          id: "fact_capacity_inferred",
          name: "capacity",
          value: "500ml capacity",
          status: "inferred",
          source: "",
        },
      ],
      story: { scenes: [] },
    };

    const { canUseInCopy, cannotUseInCopy } = validateFactTraceability(plan);
    expect(canUseInCopy).toContain("fact_price_traced");
    expect(cannotUseInCopy).toContain("fact_duration_untraced");
    expect(cannotUseInCopy).toContain("fact_capacity_inferred");
    expect(canUseInCopy).not.toContain("fact_duration_untraced");
  });
});

describe("product promo risk assessment", () => {
  it("no risk when all facts are verified with sources", () => {
    const plan: Plan = {
      facts: [
        { id: "f1", name: "price", value: "$29.99", status: "verified", source: "src_a" },
        { id: "f2", name: "size", value: "250ml", status: "verified", source: "src_b" },
      ],
      story: { scenes: [] },
    };

    const { riskLevel } = assessPromoRisk(plan);
    expect(riskLevel).toBe("none");
  });

  it("sample risk when facts have no source", () => {
    const plan: Plan = {
      facts: [
        {
          id: "f1",
          name: "price",
          value: "$29.99",
          status: "provided_unverified",
          source: "",
        },
      ],
      story: { scenes: [] },
    };

    const { riskLevel, reasons } = assessPromoRisk(plan);
    expect(riskLevel).toBe("sample");
    expect(reasons.some((r) => r.includes("sample risk"))).toBe(true);
  });

  it("short risk when facts are inferred", () => {
    const plan: Plan = {
      facts: [
        {
          id: "f1",
          name: "material",
          value: "aluminum alloy",
          status: "inferred",
          source: "",
        },
      ],
      story: { scenes: [] },
    };

    const { riskLevel, reasons } = assessPromoRisk(plan);
    expect(riskLevel).toBe("short");
    expect(reasons.some((r) => r.includes("short risk"))).toBe(true);
  });

  it("both risks when sample and short are present", () => {
    const plan: Plan = {
      facts: [
        {
          id: "f1",
          name: "price",
          value: "$29.99",
          status: "provided_unverified",
          source: "",
        },
        {
          id: "f2",
          name: "material",
          value: "aluminum alloy",
          status: "inferred",
          source: "",
        },
      ],
      story: { scenes: [] },
    };

    const { riskLevel } = assessPromoRisk(plan);
    expect(riskLevel).toBe("both");
  });

  it("unknown facts trigger data gap warning", () => {
    const plan: Plan = {
      facts: [
        {
          id: "f1",
          name: "capacity",
          value: "unknown",
          status: "unknown",
          source: "",
        },
      ],
      story: { scenes: [] },
    };

    const { riskLevel, reasons } = assessPromoRisk(plan);
    expect(riskLevel).toBe("sample");
    expect(reasons.some((r) => r.includes("data gap"))).toBe(true);
  });
});
