import { describe, expect, it } from "vitest";

/**
 * L-02 — product promo skill semantics tests.
 *
 * Tests fact traceability: price/duration without source not allowed in copy.
 * Tests sample/short risk branches.
 * Tests golden path: facts traced vs untraced.
 */

// ---------------------------------------------------------------------------
// Shared helpers match the production pipeline truth.
// ---------------------------------------------------------------------------

type FactStatus = "verified" | "inferred" | "provided_unverified" | "unknown";

interface Fact {
  id: string;
  name: string;
  value: string;
  status: FactStatus;
  source: string;
}

interface Scene {
  id: string;
  kind: string;
  factIds: string[];
}

interface Plan {
  facts: Fact[];
  story: { scenes: Scene[] };
}

// ---------------------------------------------------------------------------
// Fact traceability — pure validation logic that mirrors the skill semantics.
// ---------------------------------------------------------------------------

const OBJECTIVE_CLAIM_PATTERN =
  /性能|价格|材质|容量|续航|保温|防水|规格|price|material|spec|waterproof|duration|capacity/i;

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

    // Verified facts with source are always safe.
    if (fact.status === "verified" && fact.source.trim()) {
      canUseInCopy.push(fact.id);
      continue;
    }

    // Unknown facts are never allowed in copy as definite statements.
    if (fact.status === "unknown") {
      cannotUseInCopy.push(fact.id);
      continue;
    }

    // Inferred objective claims are not allowed.
    if (fact.status === "inferred" && isObjective) {
      cannotUseInCopy.push(fact.id);
      continue;
    }

    // Provided_unverified without source is not allowed for objective claims.
    if (fact.status === "provided_unverified" && !fact.source.trim() && isObjective) {
      cannotUseInCopy.push(fact.id);
      continue;
    }

    // Non-objective provided_unverified with no source is a warning but allowed.
    if (fact.status === "provided_unverified" && !fact.source.trim() && !isObjective) {
      canUseInCopy.push(fact.id); // Allowed but should be labelled experiential
      continue;
    }

    // Provided_unverified with source is allowed if the source is recorded.
    if (fact.status === "provided_unverified" && fact.source.trim()) {
      canUseInCopy.push(fact.id);
      continue;
    }

    // Inferred non-objective facts are allowed as experiential statements.
    if (fact.status === "inferred" && !isObjective) {
      canUseInCopy.push(fact.id);
      continue;
    }

    // Default: safe.
    canUseInCopy.push(fact.id);
  }

  return { canUseInCopy, cannotUseInCopy };
}

// ---------------------------------------------------------------------------
// Sample/short risk branches
// ---------------------------------------------------------------------------

type RiskLevel = "none" | "sample" | "short" | "both";

function assessPromoRisk(plan: Plan): {
  riskLevel: RiskLevel;
  reasons: string[];
} {
  const reasons: string[] = [];
  let riskLevel: RiskLevel = "none";

  // Check if any fact is unsourced (sample risk: unverified claims)
  const unsourcedClaims = plan.facts.filter(
    (f) => f.status === "provided_unverified" && !f.source.trim(),
  );
  if (unsourcedClaims.length > 0) {
    reasons.push(
      `sample risk: ${unsourcedClaims.length} fact(s) have no recorded source — copy may include unverified claims`,
    );
    riskLevel = "sample";
  }

  // Check if any fact is inferred (short risk: system guessed)
  const inferredFacts = plan.facts.filter((f) => f.status === "inferred");
  if (inferredFacts.length > 0) {
    reasons.push(
      `short risk: ${inferredFacts.length} fact(s) are system-inferred not user-provided — they may be inaccurate`,
    );
    riskLevel = riskLevel === "sample" ? "both" : "short";
  }

  // Unknown facts are also a risk (no data at all)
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

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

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
