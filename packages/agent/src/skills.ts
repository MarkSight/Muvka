import { z } from "zod";
import type { ToolRegistry } from "./toolRegistry.js";
import type { ToolCatalogEntry, ToolDef, ToolVisibilityPolicy } from "./types.js";
import { assertSkillInvocable } from "./workflowPolicy.js";
import type { SkillWorkflowMetadata } from "./workflowPolicy.js";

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
  license?: string;
  compatibility?: string;
  metadata?: Record<string, unknown>;
  markartland?: SkillWorkflowMetadata;
  allowedTools?: string[];
  /** Tools that must succeed before this skill may be considered complete. */
  requiredTools?: string[];
  disallowedTools?: string[];
  whenToUse?: string;
  argumentHint?: string;
  arguments?: string[];
  userInvocable?: boolean;
  context?: string;
  agent?: string;
  model?: string;
  effort?: string;
  paths?: string[];
  shell?: "bash" | "powershell";
  hooks?: unknown;
  disableModelInvocation?: boolean;
  /** inject: expand into the main conversation; subagent: isolated run */
  execution: "inject" | "subagent";
  /** tool_commit ends immediately after all required tools succeed. */
  completion?: "model_response" | "tool_commit";
  instructions: string;
  enabled: boolean;
  isOverview?: boolean;
  version: number;
  /** Optional file-backed metadata used by hosts that can upload provider skills. */
  md5?: string;
  rootDir?: string;
  files?: string[];
  resources?: SkillResources;
}

export interface SkillResources {
  scripts: string[];
  references: string[];
  assets: string[];
}

export interface SkillSource {
  find(name: string): Skill | undefined;
  /** enabled skills only — feeds the system prompt skills index */
  index(): { name: string; description: string }[];
  all?(): Skill[];
  readResource?(name: string, path: string): Promise<SkillResourceRead | undefined>;
}

export interface SkillResourceRead {
  skill: string;
  path: string;
  content: string;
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
export function buildInvokeSkillTool(skills: SkillSource, registry: ToolRegistry): ToolDef<any> {
  return {
    name: "invoke_skill",
    description:
      "Invoke a specialized creative skill (scriptwriting, adaptation, director planning, storyboarding, video prompts, voice binding, style control…). Use when the task matches a skill listed in AVAILABLE SKILLS.",
    parameters: z.object({
      skill_name: z.string().describe("Name of the skill, e.g. 'story-skeleton'"),
      task: z.string().describe("The concrete task to pass to the skill"),
      arguments: z
        .string()
        .optional()
        .describe("Optional user-style arguments for skill placeholders"),
    }),
    execute: async (args, ctx) => {
      const skill = skills.find(args.skill_name);
      if (!skill) return { error: `Skill not found: ${args.skill_name}` };
      if (!skill.enabled) return { error: `Skill is disabled: ${args.skill_name}` };
      const invocationStack = ctx.invocationStack ?? [];
      if (invocationStack.includes(skill.name)) {
        return {
          error: {
            code: "skill_invocation_cycle",
            stack: [...invocationStack, skill.name],
          },
        };
      }
      if (invocationStack.length >= 4) {
        return {
          error: {
            code: "skill_invocation_depth",
            limit: 4,
            stack: [...invocationStack, skill.name],
          },
        };
      }
      assertSkillToolContract(skill, registry);
      if (ctx.workflowRoute) {
        const policy = assertSkillInvocable(ctx.workflowRoute, skill);
        if (!policy.ok) return { error: policy.error };
      }

      const instructions = await renderSkillPackageInstructionsAsync(
        skill,
        args.arguments,
        ctx.runSkillShellCommand,
        registry.catalog(),
      );

      const activation = skillActivationOptions(skill);
      ctx.onSkillStarted?.(skill.name);

      if (skill.execution === "subagent") {
        const result = await ctx.runSubagent(instructions, args.task, activation, skill.name);
        return { skill: skill.name, mode: "subagent", result };
      }

      // One inject-mode activation per round. A second one would silently
      // overwrite the first skill's tool policy (last-wins activation options)
      // while BOTH instruction sets flush into the same round — the model then
      // follows a mixture of two contracts. Force sequential execution instead.
      if (ctx.hasPendingInjection?.()) {
        return {
          error: {
            code: "skill_injection_pending",
            message:
              "Another skill's instructions are already queued for this round. Finish that skill's task first, then invoke this skill in a later round.",
          },
        };
      }

      ctx.enqueueInjection(instructions, args.task, activation, skill);
      return `Skill '${skill.name}' instructions expanded. Proceed to execute the task.`;
    },
  };
}

export function skillActivationOptions(skill: Skill) {
  const tools = skillToolPolicy(skill);
  if (
    !tools &&
    !skill.model &&
    !skill.effort &&
    !skill.requiredTools?.length &&
    !skill.completion
  ) {
    return undefined;
  }
  return {
    tools,
    model: skill.model,
    effort: skill.effort,
    requiredTools: skill.requiredTools,
    completion: skill.completion,
  };
}

export function skillToolPolicy(skill: Skill): ToolVisibilityPolicy | undefined {
  const hasToolPolicy =
    !!skill.allowedTools?.length || !!skill.disallowedTools?.length || !!skill.resources;
  if (!hasToolPolicy) {
    return undefined;
  }
  const always = ["invoke_skill", ...(skill.resources ? ["read_skill_resource"] : [])];
  return {
    allowed: skill.allowedTools,
    disallowed: skill.disallowedTools,
    always,
  };
}

export function assertSkillToolContract(
  skill: Skill,
  registry: Pick<ToolRegistry, "validatePolicy">,
): void {
  const validation = registry.validatePolicy(skillToolPolicy(skill));
  if (validation.valid) return;
  throw new Error(
    `invalid_skill_tool_contract:${skill.name}: unknown=${validation.unknown.join(",")}; conflicts=${validation.conflicts.join(",")}`,
  );
}

export function buildReadSkillResourceTool(skills: SkillSource): ToolDef<any> {
  return {
    name: "read_skill_resource",
    description:
      "Read a declared bundled resource from a skill package. Use only for relative paths listed in that skill's resources.",
    parameters: z.object({
      skill_name: z.string().describe("Name of the skill package"),
      path: z.string().describe("Relative resource path, e.g. 'references/schema.md'"),
    }),
    execute: async (args, ctx) => {
      // Stage guard: block resource reads from skills not invocable at the
      // current workflow stage (e.g. art-style prompts during novel writing).
      if (ctx.workflowRoute) {
        const targetSkill = skills.find(args.skill_name);
        if (targetSkill) {
          const policy = assertSkillInvocable(ctx.workflowRoute, targetSkill);
          if (!policy.ok) return { error: policy.error };
        }
      }
      if (!skills.readResource) {
        return { error: "Skill resource reading is not supported by this source" };
      }
      const result = await skills.readResource(args.skill_name, args.path);
      if (!result) {
        return {
          error: `Skill resource not found or not declared: ${args.skill_name}/${args.path}`,
        };
      }
      return result;
    },
  };
}

export function renderSkillPackageInstructions(
  skill: Skill,
  argumentsText?: string,
  toolCatalog?: ToolCatalogEntry[],
): string {
  const instructions = renderSkillInstructions(skill, argumentsText);
  const sections = [`# ${skill.name}`, instructions];
  const packageContext = skillPackageContext(skill);
  if (packageContext) sections.splice(1, 0, packageContext);
  const toolContext = skillToolContext(skill, toolCatalog);
  if (toolContext) sections.splice(1, 0, toolContext);
  return sections.filter(Boolean).join("\n\n");
}

export async function renderSkillPackageInstructionsAsync(
  skill: Skill,
  argumentsText?: string,
  runShellCommand?: SkillShellCommandRunner,
  toolCatalog?: ToolCatalogEntry[],
): Promise<string> {
  const rendered = renderSkillPackageInstructions(skill, argumentsText, toolCatalog);
  return expandDynamicShellContext(rendered, skill, runShellCommand);
}

export type SkillShellCommandRunner = (
  command: string,
  context: { skill: string; shell: "bash" | "powershell"; rootDir?: string },
) => Promise<string>;

function renderSkillInstructions(skill: Skill, argumentsText: string | undefined): string {
  let instructions = skill.instructions.trim();
  instructions = instructions.replace(/\$\{CLAUDE_SKILL_DIR\}/g, skill.rootDir ?? "");

  if (!argumentsText) return unescapeDollarPlaceholders(instructions);

  const args = tokenizeSkillArguments(argumentsText);
  const hadArgumentsPlaceholder =
    /(^|[^\\])\$ARGUMENTS(?:\[\d+\])?/.test(instructions) ||
    /(^|[^\\])\$\d+/.test(instructions) ||
    (skill.arguments ?? []).some((name) =>
      new RegExp(`(^|[^\\\\])\\$${escapeRegExp(name)}\\b`).test(instructions),
    );

  instructions = replaceUnescaped(instructions, /\$ARGUMENTS\[(\d+)\]/g, (_match, index) => {
    return args[Number(index)] ?? "";
  });
  instructions = replaceUnescaped(instructions, /\$ARGUMENTS/g, () => argumentsText);
  instructions = replaceUnescaped(instructions, /\$(\d+)/g, (_match, index) => {
    return args[Number(index)] ?? "";
  });

  for (const [index, name] of (skill.arguments ?? []).entries()) {
    instructions = replaceUnescaped(
      instructions,
      new RegExp(`\\$${escapeRegExp(name)}\\b`, "g"),
      () => args[index] ?? "",
    );
  }

  instructions = unescapeDollarPlaceholders(instructions);
  if (!hadArgumentsPlaceholder) instructions = `${instructions}\n\nARGUMENTS: ${argumentsText}`;
  return instructions;
}

function replaceUnescaped(
  text: string,
  pattern: RegExp,
  replacement: (...match: string[]) => string,
): string {
  return text.replace(pattern, (...args) => {
    const match = args[0] as string;
    const offset = args[args.length - 2] as number;
    if (offset > 0 && text[offset - 1] === "\\") return match;
    return replacement(...(args.slice(0, -2) as string[]));
  });
}

function unescapeDollarPlaceholders(text: string): string {
  return text.replace(/\\(\$(?:ARGUMENTS(?:\[\d+\])?|\d+|[A-Za-z_][A-Za-z0-9_]*))/g, "$1");
}

function tokenizeSkillArguments(text: string): string[] {
  const args: string[] = [];
  let current = "";
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i] ?? "";
    if ((ch === '"' || ch === "'") && !quote) {
      quote = ch;
      continue;
    }
    if (ch === quote) {
      quote = null;
      continue;
    }
    if (/\s/.test(ch) && !quote) {
      if (current) args.push(current);
      current = "";
      continue;
    }
    current += ch;
  }
  if (current) args.push(current);
  return args;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

async function expandDynamicShellContext(
  text: string,
  skill: Skill,
  runShellCommand: SkillShellCommandRunner | undefined,
): Promise<string> {
  const shell = skill.shell ?? "bash";
  const context = { skill: skill.name, shell, rootDir: skill.rootDir };
  const lines = text.split(/\r?\n/);
  const rendered: string[] = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    if (line.trim() === "```!") {
      const commandLines: string[] = [];
      i++;
      while (i < lines.length && (lines[i] ?? "").trim() !== "```") {
        commandLines.push(lines[i] ?? "");
        i++;
      }
      rendered.push(await runSkillCommand(commandLines.join("\n"), context, runShellCommand));
      continue;
    }
    rendered.push(await expandInlineShellContext(line, context, runShellCommand));
  }

  return rendered.join("\n");
}

async function expandInlineShellContext(
  line: string,
  context: { skill: string; shell: "bash" | "powershell"; rootDir?: string },
  runShellCommand: SkillShellCommandRunner | undefined,
): Promise<string> {
  const matches = [...line.matchAll(/(^|\s)!`([^`]+)`/g)];
  if (matches.length === 0) return line;

  let out = "";
  let cursor = 0;
  for (const match of matches) {
    const full = match[0] ?? "";
    const prefix = match[1] ?? "";
    const command = match[2] ?? "";
    const index = match.index ?? 0;
    out += line.slice(cursor, index) + prefix;
    out += await runSkillCommand(command, context, runShellCommand);
    cursor = index + full.length;
  }
  out += line.slice(cursor);
  return out;
}

async function runSkillCommand(
  command: string,
  context: { skill: string; shell: "bash" | "powershell"; rootDir?: string },
  runShellCommand: SkillShellCommandRunner | undefined,
): Promise<string> {
  if (!runShellCommand) return "[shell command execution disabled by policy]";
  return runShellCommand(command, context);
}

function skillPackageContext(skill: Skill): string {
  const lines: string[] = [];
  if (skill.rootDir) {
    lines.push(`Skill root: ${skill.rootDir}`);
    lines.push("Resolve relative paths against the skill root when loading bundled resources.");
  }

  const resources = skill.resources;
  if (resources) {
    appendResourceList(lines, "scripts", resources.scripts);
    appendResourceList(lines, "references", resources.references);
    appendResourceList(lines, "assets", resources.assets);
  }

  if (lines.length === 0) return "";
  return ["## Skill Package", ...lines].join("\n");
}

function skillToolContext(skill: Skill, catalog: ToolCatalogEntry[] | undefined): string {
  if (!catalog) return "";
  const policy = skillToolPolicy(skill);
  const tools = catalog.filter((tool) => isToolVisible(tool.name, policy));
  if (tools.length === 0) return "";
  const lines = ["## Available Tools", "", "Only call tools listed in this section."];
  for (const tool of tools) {
    lines.push(
      "",
      `### \`${tool.name}\``,
      tool.description,
      `Parameters: ${JSON.stringify(tool.parameters)}`,
    );
  }
  return lines.join("\n");
}

function isToolVisible(name: string, policy: ToolVisibilityPolicy | undefined): boolean {
  if (!policy) return true;
  const allowed = new Set([...(policy.allowed ?? []), ...(policy.always ?? [])]);
  const disallowed = new Set(policy.disallowed ?? []);
  if (allowed.size > 0 && !allowed.has(name)) return false;
  return !disallowed.has(name);
}

function appendResourceList(lines: string[], label: string, files: string[]): void {
  if (files.length === 0) return;
  lines.push(`${label}:`);
  for (const file of files) lines.push(`- ${file}`);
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
