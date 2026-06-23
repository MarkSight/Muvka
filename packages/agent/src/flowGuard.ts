import type { AgentMessage, LlmCallInput, LlmPurpose } from "./types.js";

export type FlowGuardRule = {
  id: string;
  scope: "llm_call";
  when: {
    purpose?: LlmPurpose;
    userTextPattern?: string;
    messagePattern?: string;
  };
  requireAnySkill?: string[];
  requireAnyTool?: string[];
  requireAllPromptFragments?: string[];
  onMissing: "rewrite" | "block";
  instruction: string;
};

export type FlowGuardConfig = {
  rules: FlowGuardRule[];
};

export type FlowGuardContext = {
  userText?: string | null;
  invokedSkills?: Iterable<string>;
  appliedRewriteRuleIds?: ReadonlySet<string>;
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
    if (context.appliedRewriteRuleIds?.has(rule.id)) {
      return {
        action: "block",
        matchedRules,
        code: "flowguard_rewrite_limit",
        reasons: [`Rule ${rule.id} already rewrote this turn but prerequisites are still missing.`],
      };
    }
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
      code: "flowguard_missing_required_condition",
      reasons,
    };
  }
  return { action: "pass", matchedRules };
}

function matchesRule(rule: FlowGuardRule, input: LlmCallInput, context: FlowGuardContext): boolean {
  if (rule.when.purpose && input.purpose !== rule.when.purpose) return false;
  if (rule.when.userTextPattern) {
    const re = new RegExp(rule.when.userTextPattern, "i");
    if (!re.test(context.userText ?? "")) return false;
  }
  if (rule.when.messagePattern) {
    const re = new RegExp(rule.when.messagePattern, "i");
    if (!input.messages.some((message) => re.test(message.content))) return false;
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
  if (rule.requireAnyTool?.length && !rule.requireAnyTool.some((tool) => toolNames.has(tool))) {
    reasons.push(`missing required tool route: one of ${rule.requireAnyTool.join(", ")}`);
  }
  const combinedPrompt = [input.system, ...input.messages.map((message) => message.content)].join(
    "\n",
  );
  for (const fragment of rule.requireAllPromptFragments ?? []) {
    if (!combinedPrompt.includes(fragment)) reasons.push(`missing prompt fragment: ${fragment}`);
  }
  return reasons;
}
