/**
 * 预发送守卫的规则配置：把「这次 LLM 调用该走哪个技能、该带哪些提示词片段」写成可判定规则。
 *
 * 数据通道：项目类型/题材/风格 → `resolveFlowGuardSkillCandidates` 经技能路由矩阵解析候选 →
 * `buildFlowGuardRules` 派生规则 → `agent.ts` 建会话时交给 `createFlowGuard`；提示词生成的
 * 依赖前置条件另由 `promptGeneration` 在入队与 worker 启动时调 `assertPromptPrerequisites` 复查。
 * 边界：本模块只提供规则与判据，判定逻辑在 `@markartland/agent` 的 `flowGuard.ts`；两点都是深防不是 owner
 * —— 真正的路由 owner 是技能路由矩阵，真正的提示词 owner 是 `promptGeneration.ts`。
 * 不变量：
 *   1. 规则数组顺序即判定顺序，首个「命中且缺项」的规则决定结果（改顺序等于改行为）；
 *   2. `rewrite` 只注入一条补路由消息后继续调用，`block` 直接失败；`flowguard_*` 错误码稳定，
 *      调用方按码分类，不要解析 message；
 *   3. 路由解析失败或技能失效一律降级为「无该组要求」，绝不阻断会话创建。
 * 单位：规则里的阈值都是正则或名字清单，没有数值阈值；`onMissing` 的后果见每条规则的注释。
 */
import { type FlowGuardRule, createFlowGuard } from "@markartland/agent";
import type { MarkArtLandDb } from "@markartland/db";
import { SkillRouteError, resolveSkillRoute } from "./skillRouting";
import { skillSource } from "./skills";

/** 校验依赖前置条件用的最小提示词视图；字段与 `promptGeneration` 的 `ResolvedPrompt` 对齐。 */
type PromptLike = {
  /** 目标对象；`kind` 决定要检查哪一组依赖。 */
  target: { kind: string; id: string };
  /** 基础资产类型；仅 `kind === "asset"` 且为 `character` 时要求风格小节与提示词片段。 */
  assetType?: "character" | "scene" | "prop" | null;
  /** 已解析的依赖清单；`closed` 为 false 表示有节点没拿到消费回执。 */
  manifest: {
    nodes: Array<{ id: string; source: string }>;
    closed: boolean;
  };
  /** 拼好的 system prompt；角色资产要求其中含三个契约片段。 */
  system?: string;
  /** 用户输入正文；本文件不检查，留给将来扩展。 */
  source?: string;
};

/**
 * 依赖前置条件不满足时抛出的错误。`code` 固定 `flowguard_missing_prompt_dependency`，
 * `reasons` 是缺项清单（节点 id、来源前缀或片段名），供日志与调用方分类。
 */
export class FlowGuardPromptPrerequisiteError extends Error {
  readonly code = "flowguard_missing_prompt_dependency";

  constructor(readonly reasons: string[]) {
    super(`flowguard_missing_prompt_dependency: ${reasons.join("; ")}`);
    this.name = "FlowGuardPromptPrerequisiteError";
  }
}

/**
 * 基础规则集。数组顺序即判定顺序，判定逻辑见 `flowGuard.ts`；`instruction` 是注入模型的
 * 英文指令原文（属于行为，不翻译）。
 *
 * - `agent.storyboard_table`：本轮提到分镜表却没用 `storyboard-table` 技能或
 *   `write_storyboard_rows` 工具时，注入补路由消息，让模型改用技能与结构化写入而不是只回一张表格。
 * - `agent.story_skeleton` / `agent.director_plan`：只对 legacy 执行模式生效，见各条 `appliesTo`。
 * - `prompt.asset.character`：角色资产提示词的 system prompt 缺 `[OUTPUT CONTRACT]`、`[STYLE TECHNIQUE]`
 *   或 `[TARGET PROFILE]` 时 `block`，抛 `FlowGuardError`（code `flowguard_missing_prompt_dependency`）。
 *   同一组片段判据在提示词生成路径上由 `assertPromptPrerequisites` 执行（见下）。
 *   注意：守卫只在 Agent 会话的调用上判定，而 `asset_prompt` purpose 的调用在 `promptGeneration` 里走
 *   记录型客户端、不经过本守卫，所以这条规则当前没有实际生效路径。
 */
export const flowGuardRules: FlowGuardRule[] = [
  {
    id: "agent.storyboard_table",
    scope: "llm_call",
    when: {
      purpose: "agent_turn",
      userTextPattern: "分镜表|故事板|storyboard|shot\\s*list|镜头列表",
    },
    requireAnySkill: ["storyboard-table"],
    requireAnyTool: ["write_storyboard_rows"],
    onMissing: "rewrite",
    instruction: [
      'This task must first call invoke_skill with skill_name="storyboard-table".',
      "Use the skill-scoped write_storyboard_rows tool to persist structured rows.",
      "Do not finish with a Markdown table or prose-only storyboard.",
    ].join("\n"),
  },
  {
    id: "agent.story_skeleton",
    scope: "llm_call",
    when: {
      purpose: "agent_turn",
      userTextPattern: "故事骨架|剧情结构|story\\s*skeleton|plot\\s*structure",
    },
    requireAnySkill: ["story-skeleton"],
    onMissing: "rewrite",
    instruction:
      'This task must call invoke_skill with skill_name="story-skeleton" before saving or summarizing the story skeleton.',
    // 只对 legacy 的「小说优先」流程生效：production_v1 走统一规划管线自己合成故事结构，
    // 在这里要求旧文档技能会把合法的原创创作误判成缺路由。
    appliesTo: { executionMode: ["legacy"] },
  },
  {
    id: "agent.director_plan",
    scope: "llm_call",
    when: {
      purpose: "agent_turn",
      userTextPattern:
        "(导演|拍摄计划|director|shooting\\s*plan).*(做|写|创建|生成|create|generate|make|plan)",
    },
    requireAnySkill: ["director-plan"],
    onMissing: "rewrite",
    instruction:
      'This task must call invoke_skill with skill_name="director-plan" before writing the shooting plan.',
    // 同样只对 legacy 流程生效，理由见上面的 `agent.story_skeleton`。
    appliesTo: { executionMode: ["legacy"] },
  },
  {
    id: "prompt.asset.character",
    scope: "llm_call",
    when: {
      purpose: "asset_prompt",
      messagePattern: '"type":"character"|character',
    },
    requireAllPromptFragments: ["[OUTPUT CONTRACT]", "[STYLE TECHNIQUE]", "[TARGET PROFILE]"],
    onMissing: "block",
    instruction:
      "Character asset prompts must include output contract, style technique, and target profile before calling the authoring model.",
  },
];

/** 创建项目级守卫时传入的项目属性；三项都为空时只保留不依赖题材/风格的规则。 */
export type ProjectFlowGuardOptions = {
  projectType?: string | null;
  genre?: string | null;
  artStyle?: string | null;
};

/**
 * 按项目属性组装一个守卫实例。内部先解析题材/风格技能候选再派生规则；
 * 解析失败只降级为「无该组要求」，不会让会话创建失败。
 */
export function createProjectFlowGuard(db: MarkArtLandDb, options: ProjectFlowGuardOptions = {}) {
  return createFlowGuard({
    rules: buildFlowGuardRules(resolveFlowGuardSkillCandidates(db, options)),
  });
}

/** 守卫规则里要用的技能候选；`genreSkills`/`styleSkills` 为空表示该组不做要求。 */
export interface FlowGuardSkillCandidates {
  projectType?: string | null;
  genreSkills: string[];
  styleSkills: string[];
}

/**
 * 深防候选改经技能路由矩阵解析（slot: genre_pack / style_pack）。FlowGuard 是
 * 深防不是 owner：路由未命中/技能失效时降级为「无该组要求」，绝不阻断会话创建
 * —— 与原字符串派生「查无候选则规则不变」的语义等价。
 */
export function resolveFlowGuardSkillCandidates(
  db: MarkArtLandDb,
  options: ProjectFlowGuardOptions = {},
): FlowGuardSkillCandidates {
  const genreSkills: string[] = [];
  const styleSkills: string[] = [];
  if (options.genre?.trim()) {
    const genreRoute = safeRoute(db, "genre_pack", { genre: options.genre });
    if (genreRoute) genreSkills.push(genreRoute);
  }
  if (options.artStyle?.trim()) {
    const styleRoute = safeRoute(db, "style_pack", { artStyle: options.artStyle });
    if (styleRoute) styleSkills.push(styleRoute);
  }
  return { projectType: options.projectType, genreSkills, styleSkills };
}

/** 路由一个 slot；未命中或技能失效返回 null（降级为「无该组要求」），只有非路由类错误继续抛。 */
function safeRoute(
  db: MarkArtLandDb,
  slot: "genre_pack" | "style_pack",
  context: { genre?: string; artStyle?: string },
): string | null {
  try {
    return (
      resolveSkillRoute(db, { slot, context, required: false }, skillSource())?.skillName ?? null
    );
  } catch (error) {
    if (error instanceof SkillRouteError) return null;
    throw error;
  }
}

/**
 * 在基础规则上叠加项目题材/风格要求，只改命中 id 的两条规则：
 * `agent.story_skeleton` 增加题材能力组（`ad_series` 换成 `ad-campaign-blueprint`），
 * `agent.director_plan` 增加风格能力组并拒绝本项目的非指定 `style-*` 技能。
 * 不修改 `flowGuardRules` 里的对象（返回的是新对象），候选为空时原样返回该条规则。
 */
export function buildFlowGuardRules(candidates: FlowGuardSkillCandidates): FlowGuardRule[] {
  const { projectType, genreSkills, styleSkills } = candidates;
  return flowGuardRules.map((rule) => {
    if (rule.id === "agent.story_skeleton" && genreSkills.length > 0) {
      const skillName = projectType === "ad_series" ? "ad-campaign-blueprint" : "story-skeleton";
      return {
        ...rule,
        requireAnySkill: [skillName],
        requireSkillGroups: [[skillName], genreSkills],
        instruction:
          projectType === "ad_series"
            ? `This task must call invoke_skill with skill_name="${skillName}" before saving or summarizing the campaign blueprint.`
            : rule.instruction,
      };
    }
    if (rule.id === "agent.director_plan" && styleSkills.length > 0) {
      return {
        ...rule,
        requireSkillGroups: [["director-plan"], styleSkills],
        rejectSkillPatterns: [
          {
            pattern: "^style-",
            allowed: styleSkills,
            reason: `wrong style skill for this project: expected one of ${styleSkills.join(", ")}`,
          },
        ],
      };
    }
    return rule;
  });
}

/**
 * 提示词生成的依赖前置条件检查，不满足即抛 {@link FlowGuardPromptPrerequisiteError}。
 *
 * 判据（按目标类型）：
 *   - 任意目标：`manifest.closed` 必须为 true，即每个节点都有消费回执；
 *   - 角色基础资产：必须含 `style_skill`、`style_section`、`target_profile` 三个节点，
 *     且至少一个节点的 `source` 以 `style-` 开头，system prompt 必须含 `[OUTPUT CONTRACT]`、
 *     `[STYLE TECHNIQUE]`、`[TARGET PROFILE]` 三个片段；
 *   - 分镜：必须含 `general_skill`、`style_section`、`target_profile` 三个节点。
 * 调用点：`promptGeneration` 在入队与 worker 启动时各调一次；抛错时本次生成终止，既有提示词保持不变。
 */
export function assertPromptPrerequisites(resolved: PromptLike): void {
  const reasons: string[] = [];
  const nodeIds = new Set(resolved.manifest.nodes.map((node) => node.id));
  const sources = new Set(resolved.manifest.nodes.map((node) => node.source));
  if (!resolved.manifest.closed) reasons.push("dependency manifest is not closed");
  if (resolved.target.kind === "asset" && resolved.assetType === "character") {
    requireNode(nodeIds, "style_skill", reasons);
    requireNode(nodeIds, "style_section", reasons);
    requireNode(nodeIds, "target_profile", reasons);
    requireSourcePrefix(sources, "style-", reasons);
    requireFragment(resolved.system ?? "", "[OUTPUT CONTRACT]", reasons);
    requireFragment(resolved.system ?? "", "[STYLE TECHNIQUE]", reasons);
    requireFragment(resolved.system ?? "", "[TARGET PROFILE]", reasons);
  }
  if (resolved.target.kind === "storyboard") {
    requireNode(nodeIds, "general_skill", reasons);
    requireNode(nodeIds, "style_section", reasons);
    requireNode(nodeIds, "target_profile", reasons);
  }
  if (reasons.length > 0) {
    throw new FlowGuardPromptPrerequisiteError(reasons);
  }
}

/** 缺必需节点即记一条原因；`id` 取值与 `promptGeneration` 的 `add(...)` 调用一一对应。 */
function requireNode(ids: Set<string>, id: string, reasons: string[]) {
  if (!ids.has(id)) reasons.push(`missing manifest node: ${id}`);
}

/** 所有节点的 `source` 都不以该前缀开头就记一条原因；用来确认风格技能真的参与了注入。 */
function requireSourcePrefix(sources: Set<string>, prefix: string, reasons: string[]) {
  if (![...sources].some((source) => source.startsWith(prefix))) {
    reasons.push(`missing manifest source prefix: ${prefix}`);
  }
}

/** system prompt 缺该片段就记一条原因；片段名是 `promptGeneration.promptSystem` 的固定分节标题。 */
function requireFragment(text: string, fragment: string, reasons: string[]) {
  if (!text.includes(fragment)) reasons.push(`missing prompt fragment: ${fragment}`);
}
