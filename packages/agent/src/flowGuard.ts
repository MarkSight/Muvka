/**
 * LLM 调用的预发送守卫：按配置的规则检查这一轮请求（激活了哪些技能、带了哪些工具、
 * 提示词里有没有必需片段），不合规时要么注入一条补充路由消息（`rewrite`），要么直接抛错终止（`block`）。
 *
 * 规则由宿主提供（`apps/web/src/lib/server/flowGuardConfig.ts` 的 `flowGuardRules`），本模块只做判定。
 * 判定顺序就是规则数组顺序：**首个「命中且缺项」的规则决定结果并立即返回**，所以规则顺序是行为契约，
 * 换顺序等于换行为（`flowGuardConfig.test.ts` 对规则 id 顺序有断言）。
 * 失败语义：`FlowGuardError.code` 是稳定错误码（`flowguard_*`），调用方按码分类，不要解析 message 文本。
 */

import {
  type AgentMessage,
  type LlmCallInput,
  type LlmPurpose,
  agentMessageText,
} from "./types.js";

/** 一条守卫规则：什么时候生效（`when`）、要求什么（`require*`/`reject*`）、缺了怎么处置（`onMissing`）。 */
export type FlowGuardRule = {
  /** 规则标识，会出现在 `matchedRules` 与 `flow_guard` 事件里；改名会打断按 id 记账的告警与测试。 */
  id: string;
  /** 判定时机分类，目前只有 `llm_call`（每次 LLM 调用前）。 */
  scope: "llm_call";
  when: {
    /** 只对这类用途生效；不写表示不限用途。 */
    purpose?: LlmPurpose;
    /** 对用户本轮原文做大小写不敏感正则匹配。 */
    userTextPattern?: string;
    /** 对消息纯文本（`agentMessageText` 的取值）做大小写不敏感正则匹配，任一条命中即算命中。 */
    messagePattern?: string;
  };
  /** 至少要激活其中一个技能。 */
  requireAnySkill?: string[];
  /** 每组都要激活一个（组内或，组间与）。 */
  requireSkillGroups?: string[][];
  /** 技能路由白名单检查项。 */
  rejectSkillPatterns?: Array<{
    pattern: string;
    allowed: string[];
    /** 缺省时用内置文案拼原因，填了就换成这句。 */
    reason?: string;
  }>;
  /** 本次请求带的工具列表里至少要有一个（查的是可用工具，不是已经调用过的工具）。 */
  requireAnyTool?: string[];
  /** system 与消息文本拼起来后必须逐条包含这些片段。 */
  requireAllPromptFragments?: string[];
  /** 缺项时的处置：`rewrite` 注入指令后继续调用，`block` 直接失败。 */
  onMissing: "rewrite" | "block";
  /** `rewrite` 注入消息里的操作说明。 */
  instruction: string;
  /**
   * 限定规则只在某些执行模式下生效。不写 = 所有模式都适用（既有规则的语义保持不变，
   * 除非显式声明不进 `production_v1`）。
   */
  appliesTo?: { executionMode?: ReadonlyArray<"legacy" | "production_v1"> };
};

/** 守卫配置。`rules` 的数组顺序即判定顺序，是契约的一部分。 */
export type FlowGuardConfig = {
  rules: FlowGuardRule[];
};

/** 一次判定的上下文：本轮用户原文、已激活技能、已改写过的规则、执行模式。全部可选。 */
export type FlowGuardContext = {
  /** 本轮用户原文；null/缺省按空串参与匹配，所以带 `userTextPattern` 的规则此时不会命中。 */
  userText?: string | null;
  /** 本轮已激活的技能名。 */
  invokedSkills?: Iterable<string>;
  /**
   * 本轮已被改写过一次的规则 id。由调用方（`session.ts`）在改写后写入；
   * 本模块的判定逻辑目前不读它，去重实际靠注入消息改变了提示词内容。
   */
  appliedRewriteRuleIds?: ReadonlySet<string>;
  /**
   * `production_v1` 的轮次走统一的 run/plan 管线；只为「novel-first 优先」场景写的
   * 文档路由规则可以通过 `appliesTo.executionMode` 声明自己只跑 legacy。
   * 缺省（不传）按 `legacy` 处理，见 `matchesRule`。
   */
  executionMode?: "legacy" | "production_v1";
};

/**
 * 判定结果：`pass` 放行；`rewrite` 附带一条要注入的消息；`block` 附带稳定错误码与原因。
 * 三个分支的 `matchedRules` 都是「到决策点为止命中的规则 id」。
 */
export type FlowGuardDecision =
  | { action: "pass"; matchedRules: string[] }
  | {
      action: "rewrite";
      matchedRules: string[];
      injectedMessage: AgentMessage;
      reasons: string[];
    }
  | { action: "block"; matchedRules: string[]; code: string; reasons: string[] };

/** 阻断调用时抛出的错误；`code` 稳定，`reasons` 是给人和日志看的缺项清单。 */
export class FlowGuardError extends Error {
  /**
   * @param code 稳定错误码，见 `missingCode`
   * @param reasons 缺项原因列表，会被拼进 message
   * @param matchedRules 触发阻断的规则 id
   */
  constructor(
    readonly code: string,
    readonly reasons: string[],
    readonly matchedRules: string[],
  ) {
    super(`${code}: ${reasons.join("; ")}`);
    this.name = "FlowGuardError";
  }
}

/** 守卫接口。两个方法的区别只在 `block` 时抛错还是返回。 */
export interface FlowGuard {
  /** 只判定，不抛错；`block` 也以 decision 返回。 */
  evaluateLlmCall(input: LlmCallInput, context?: FlowGuardContext): FlowGuardDecision;
  /** 判定后在 `block` 时抛 `FlowGuardError`，其余原样返回 decision。 */
  assertLlmCallAllowed(input: LlmCallInput, context?: FlowGuardContext): FlowGuardDecision;
}

/** 把配置固化成守卫；`rules` 在这里复制一份，之后改外部数组不影响已建实例。 */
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

/**
 * 逐条规则判定：首个「命中且有缺项」的规则决定结果并立即返回。
 *
 * `matchedRules` 收集到决策点为止所有命中的规则 id——包括命中但已满足的规则，
 * 所以 `pass` 里也可能带 id（有调用方用它记审计）。
 */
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

/** 判断规则是否适用于这次调用；只看输入，不改状态。 */
function matchesRule(rule: FlowGuardRule, input: LlmCallInput, context: FlowGuardContext): boolean {
  if (rule.appliesTo?.executionMode) {
    // 调用方没说执行模式时按 legacy 算：老调用点不传 executionMode，必须保持改动前的行为。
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

/** 收集这条规则缺了什么，返回人可读的原因列表；空数组表示满足。 */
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
    // 只要 allowed 里的技能也激活了，就当模型选对了路由，不再挑错。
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

/**
 * 把缺项归类成稳定错误码。判定按优先级：提示词缺依赖 → 技能/工具路由不对 → 其余兜底。
 * 这里只匹配本模块自己生成的原因前缀（不是规则文案），所以原因文案换了要同步改这里。
 */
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
