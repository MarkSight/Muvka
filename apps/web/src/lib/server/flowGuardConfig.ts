import { type FlowGuardRule, createFlowGuard } from "@markartland/agent";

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
  constructor(
    readonly code: string,
    readonly reasons: string[],
  ) {
    super(`${code}: ${reasons.join("; ")}`);
    this.name = "FlowGuardPromptPrerequisiteError";
  }
}

export const flowGuardRules: FlowGuardRule[] = [
  {
    id: "agent.storyboard_table",
    scope: "llm_call",
    when: {
      purpose: "agent_turn",
      userTextPattern: "分镜表|故事板|storyboard",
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
      userTextPattern: "故事骨架|skeleton",
    },
    requireAnySkill: ["story-skeleton"],
    onMissing: "rewrite",
    instruction:
      'This task must call invoke_skill with skill_name="story-skeleton" before saving or summarizing the story skeleton.',
  },
  {
    id: "agent.director_plan",
    scope: "llm_call",
    when: {
      purpose: "agent_turn",
      userTextPattern: "导演|拍摄计划|director",
    },
    requireAnySkill: ["director-plan"],
    onMissing: "rewrite",
    instruction:
      'This task must call invoke_skill with skill_name="director-plan" before writing the shooting plan.',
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

export function createProjectFlowGuard() {
  return createFlowGuard({ rules: flowGuardRules });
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
    throw new FlowGuardPromptPrerequisiteError("flowguard_missing_prompt_dependency", reasons);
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
