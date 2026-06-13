import { z } from "zod";
import type { ToolDef } from "./types.js";

/**
 * Skill model. Skills are markdown files (SKILL.md) with frontmatter:
 *
 *   ---
 *   name: story-skeleton
 *   description: Build the story skeleton from the chapter event table
 *   execution: inject | subagent
 *   ---
 *   ...instructions...
 *
 * They are loaded by @markartland/skills; the agent only depends on this
 * interface so the runtime stays decoupled from the file format.
 */
export interface Skill {
  name: string;
  description: string;
  /** inject: expand into the main conversation; subagent: isolated run */
  execution: "inject" | "subagent";
  instructions: string;
  enabled: boolean;
  version: number;
}

export interface SkillSource {
  find(name: string): Skill | undefined;
  /** enabled skills only — feeds the system prompt skills index */
  index(): { name: string; description: string }[];
}

/**
 * The invoke_skill meta-tool — the single gateway through which all creative
 * capabilities are dispatched. Two execution modes:
 *
 * inject: the skill's instructions are NOT returned in the tool result.
 *   They are enqueued and flushed by the session loop AFTER the tool result
 *   message, preserving valid assistant/tool message ordering and keeping the
 *   prefix cache intact (nothing before the tail changes).
 *
 * subagent: the skill runs in an isolated sub-session with its own context;
 *   only the final text returns. The main conversation never sees the skill's
 *   working messages, so its prefix stays stable.
 */
export function buildInvokeSkillTool(skills: SkillSource): ToolDef<any> {
  return {
    name: "invoke_skill",
    description:
      "Invoke a specialized creative skill (scriptwriting, adaptation, director planning, storyboarding, video prompts, voice binding, style control…). Use when the task matches a skill listed in AVAILABLE SKILLS.",
    parameters: z.object({
      skill_name: z.string().describe("Name of the skill, e.g. 'story-skeleton'"),
      task: z.string().describe("The concrete task to pass to the skill"),
    }),
    execute: async (args, ctx) => {
      const skill = skills.find(args.skill_name);
      if (!skill) return { error: `Skill not found: ${args.skill_name}` };
      if (!skill.enabled) return { error: `Skill is disabled: ${args.skill_name}` };

      if (skill.execution === "subagent") {
        const result = await ctx.runSubagent(skill.instructions, args.task);
        return { skill: skill.name, mode: "subagent", result };
      }

      ctx.enqueueInjection(skill.instructions, args.task);
      return `Skill '${skill.name}' instructions expanded. Proceed to execute the task.`;
    },
  };
}

/** Frame injected skill instructions so the model treats them as a scoped task. */
export function frameInjection(instructions: string, task: string): string {
  return [
    "[SKILL INSTRUCTIONS — follow for the current task only]",
    instructions.trim(),
    "",
    `[TASK] ${task}`,
  ].join("\n");
}
