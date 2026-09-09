import { type FlowGuardRule, createFlowGuard } from "@markartland/agent";
import type { MarkArtLandDb } from "@markartland/db";
import { SkillRouteError, resolveSkillRoute } from "./skillRouting";
import { skillSource } from "./skills";

type PromptLike = {
  target: { kind: string; id: string };
  assetType?: "character" | "scene" | "prop" | null;
  manifest: {
    nodes: Array<{ id: string; source: string }>;
    closed: boolean;
  };
  system?: string;
  source?: string;
};

export class FlowGuardPromptPrerequisiteError extends Error {
  readonly code = "flowguard_missing_prompt_dependency";

  constructor(readonly reasons: string[]) {
    super(`flowguard_missing_prompt_dependency: ${reasons.join("; ")}`);
    this.name = "FlowGuardPromptPrerequisiteError";
  }
}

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
    // Legacy novel-first pipeline only: production_v1 plans synthesize the
    // story structure through the unified planning pipeline, so requiring the
    // legacy document skill would misblock authorized original creation.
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
    // Legacy pipeline only — see agent.story_skeleton above.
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

export type ProjectFlowGuardOptions = {
  projectType?: string | null;
  genre?: string | null;
  artStyle?: string | null;
};

export function createProjectFlowGuard(db: MarkArtLandDb, options: ProjectFlowGuardOptions = {}) {
  return createFlowGuard({
    rules: buildFlowGuardRules(resolveFlowGuardSkillCandidates(db, options)),
  });
}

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

function requireNode(ids: Set<string>, id: string, reasons: string[]) {
  if (!ids.has(id)) reasons.push(`missing manifest node: ${id}`);
}

function requireSourcePrefix(sources: Set<string>, prefix: string, reasons: string[]) {
  if (![...sources].some((source) => source.startsWith(prefix))) {
    reasons.push(`missing manifest source prefix: ${prefix}`);
  }
}

function requireFragment(text: string, fragment: string, reasons: string[]) {
  if (!text.includes(fragment)) reasons.push(`missing prompt fragment: ${fragment}`);
}
