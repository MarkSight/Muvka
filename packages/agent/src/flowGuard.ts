import {
  type AgentMessage,
  type LlmCallInput,
  type LlmPurpose,
  agentMessageText,
} from "./types.js";

export type FlowGuardRule = {
  id: string;
  scope: "llm_call";
  when: {
    purpose?: LlmPurpose;
    userTextPattern?: string;
    messagePattern?: string;
  };
  requireAnySkill?: string[];
  requireSkillGroups?: string[][];
  rejectSkillPatterns?: Array<{
    pattern: string;
    allowed: string[];
    reason?: string;
  }>;
  requireAnyTool?: string[];
  requireAllPromptFragments?: string[];
  onMissing: "rewrite" | "block";
  instruction: string;
  /**
   * Restrict the rule to specific execution modes. Undefined = applies to
   * every mode (legacy guard semantics unchanged for existing rules unless
   * they explicitly opt out of production_v1).
   */
  appliesTo?: { executionMode?: ReadonlyArray<"legacy" | "production_v1"> };
};

export type FlowGuardConfig = {
  rules: FlowGuardRule[];
};

export type FlowGuardContext = {
  userText?: string | null;
  invokedSkills?: Iterable<string>;
  appliedRewriteRuleIds?: ReadonlySet<string>;
  /**
   * "production_v1" turns resolve their structure through the unified run/plan
   * pipeline; legacy document-routing rules that only make sense for the
   * novel-first pipeline may opt out by declaring appliesTo.executionMode.
   */
  executionMode?: "legacy" | "production_v1";
};

export type FlowGuardDecision =
  | { action: "pass"; matchedRules: string[] }
  | {
      action: "rewrite";
      matchedRules: string[];
      injectedMessage: AgentMessage;
      reasons: string[];
    }
  | { action: "block"; matchedRules: string[]; code: string; reasons: string[] };

export class FlowGuardError extends Error {
  constructor(
    readonly code: string,
    readonly reasons: string[],
    readonly matchedRules: string[],
  ) {
    super(`${code}: ${reasons.join("; ")}`);
    this.name = "FlowGuardError";
  }
}

export interface FlowGuard {
  evaluateLlmCall(input: LlmCallInput, context?: FlowGuardContext): FlowGuardDecision;
  assertLlmCallAllowed(input: LlmCallInput, context?: FlowGuardContext): FlowGuardDecision;
}

export function createFlowGuard(config: FlowGuardConfig): FlowGuard {
  const rules = [...config.rules];
  return {
    evaluateLlmCall(input, context = {}) {
      return evaluateLlmCall(rules, input, context);
    },
    assertLlmCallAllowed(input, context = {}) {
      const decision = evaluateLlmCall(rules, input, context);
      if (decision.action === "block") {
        throw new FlowGuardError(decision.code, decision.reasons, decision.matchedRules);
      }
      return decision;
    },
  };
}

function evaluateLlmCall(
  rules: FlowGuardRule[],
  input: LlmCallInput,
  context: FlowGuardContext,
): FlowGuardDecision {
  const matchedRules: string[] = [];
  for (const rule of rules) {
    if (!matchesRule(rule, input, context)) continue;
    matchedRules.push(rule.id);
    const reasons = missingReasons(rule, input, context);
    if (reasons.length === 0) continue;
    if (rule.onMissing === "rewrite") {
      return {
        action: "rewrite",
        matchedRules,
        reasons,
        injectedMessage: {
          role: "user",
          systemInjected: true,
          content: [
            "[FLOWGUARD REQUIRED ROUTING]",
            `Rule: ${rule.id}`,
            ...reasons.map((reason) => `- ${reason}`),
            "",
            rule.instruction,
          ].join("\n"),
        },
      };
    }
    return {
      action: "block",
      matchedRules,
      code: missingCode(reasons),
      reasons,
    };
  }
  return { action: "pass", matchedRules };
}

function matchesRule(rule: FlowGuardRule, input: LlmCallInput, context: FlowGuardContext): boolean {
  if (rule.appliesTo?.executionMode) {
    const mode = context.executionMode ?? "legacy";
    if (!rule.appliesTo.executionMode.includes(mode)) return false;
  }
  if (rule.when.purpose && input.purpose !== rule.when.purpose) return false;
  if (rule.when.userTextPattern) {
    const re = new RegExp(rule.when.userTextPattern, "i");
    if (!re.test(context.userText ?? "")) return false;
  }
  if (rule.when.messagePattern) {
    const re = new RegExp(rule.when.messagePattern, "i");
    if (!input.messages.some((message) => re.test(agentMessageText(message.content)))) return false;
  }
  return true;
}

function missingReasons(
  rule: FlowGuardRule,
  input: LlmCallInput,
  context: FlowGuardContext,
): string[] {
  const reasons: string[] = [];
  const skills = new Set(context.invokedSkills ?? []);
  const toolNames = new Set(input.tools.map((tool) => tool.name));
  if (rule.requireAnySkill?.length && !rule.requireAnySkill.some((skill) => skills.has(skill))) {
    reasons.push(`missing required skill: one of ${rule.requireAnySkill.join(", ")}`);
  }
  for (const group of rule.requireSkillGroups ?? []) {
    if (group.length > 0 && !group.some((skill) => skills.has(skill))) {
      reasons.push(`missing required skill group: one of ${group.join(", ")}`);
    }
  }
  for (const rejection of rule.rejectSkillPatterns ?? []) {
    const pattern = new RegExp(rejection.pattern, "i");
    const wrong = [...skills].filter(
      (skill) => pattern.test(skill) && !rejection.allowed.includes(skill),
    );
    const hasAllowed = rejection.allowed.some((skill) => skills.has(skill));
    if (wrong.length > 0 && !hasAllowed) {
      reasons.push(
        rejection.reason ??
          `wrong skill route: ${wrong.join(", ")}; expected one of ${rejection.allowed.join(", ")}`,
      );
    }
  }
  if (rule.requireAnyTool?.length && !rule.requireAnyTool.some((tool) => toolNames.has(tool))) {
    reasons.push(`missing required tool route: one of ${rule.requireAnyTool.join(", ")}`);
  }
  const combinedPrompt = [
    input.system,
    ...input.messages.map((message) => agentMessageText(message.content)),
  ].join("\n");
  for (const fragment of rule.requireAllPromptFragments ?? []) {
    if (!combinedPrompt.includes(fragment)) reasons.push(`missing prompt fragment: ${fragment}`);
  }
  return reasons;
}

function missingCode(reasons: string[]): string {
  if (reasons.some((reason) => reason.startsWith("missing prompt fragment:"))) {
    return "flowguard_missing_prompt_dependency";
  }
  if (
    reasons.some(
      (reason) =>
        reason.startsWith("missing required skill:") ||
        reason.startsWith("missing required skill group:") ||
        reason.startsWith("wrong skill route:") ||
        reason.startsWith("missing required tool route:"),
    )
  ) {
    return "flowguard_missing_required_skill";
  }
  return "flowguard_invalid_artifact";
}
