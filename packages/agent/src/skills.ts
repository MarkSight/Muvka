/**
 * 技能模型与 `invoke_skill` 元工具：把技能包渲染成注入指令，并决定激活期间给会话施加
 * 什么限制（工具可见性、模型、完成条件）。
 *
 * 边界：本模块只依赖 `Skill` 接口，不解析 SKILL.md 的文件格式（那是 `@markartland/skills`
 * 的事），运行时因此与技能文件格式解耦。执行环节在这里判：工具契约、调用栈环、深度上限；
 * 「当前 workflow 阶段能不能激活」交给 `workflowPolicy.assertSkillInvocable`。
 *
 * 两种执行模式：
 *   inject：指令排进待注入队列，工具结果之后才 flush 进会话——保持 assistant/tool 消息次序
 *           合法，且不改动尾部之前的消息，前缀缓存不受影响。
 *   subagent：另起隔离子会话，主会话只看到最终文本。
 *
 * 不变量：
 *   1. 同一轮最多一次 inject 激活，第二次直接返回 `skill_injection_pending`；两次同时
 *      flush 会让后一个技能的工具策略覆盖前一个，模型收到两套互相矛盾的契约。
 *   2. 调用栈里出现同名技能即判环；深度上限 4 层。
 */
import { z } from "zod";
import type { ToolRegistry } from "./toolRegistry.js";
import type { ToolCatalogEntry, ToolDef, ToolVisibilityPolicy } from "./types.js";
import { assertSkillInvocable } from "./workflowPolicy.js";
import type { SkillWorkflowMetadata } from "./workflowPolicy.js";

/**
 * 一个已加载技能的运行时视图，字段对应 SKILL.md 的 frontmatter 与正文。
 *
 * 加载器负责解析与校验；这里只声明运行时用得到的部分，未列出的 frontmatter 键留在
 * `metadata` 里。`execution` 决定激活方式，其余字段多为「声明了才生效」的可选能力。
 */
export interface Skill {
  name: string;
  description: string;
  /** 许可证标识，原样来自技能包。 */
  license?: string;
  compatibility?: string;
  /** 技能包自带的扩展元数据；`markartland` 键这里另有结构化字段。 */
  metadata?: Record<string, unknown>;
  /** workflow 归属：阶段、角色、技能种类、完成契约；缺省由描述推断（见 `workflowPolicy`）。 */
  markartland?: SkillWorkflowMetadata;
  /** 工具白名单。为空时不给技能加白名单限制（黑名单与资源清单仍可生效）。 */
  allowedTools?: string[];
  /** 必须成功执行过，技能才算完成的工具名。 */
  requiredTools?: string[];
  /** 工具黑名单。 */
  disallowedTools?: string[];
  /** 给模型看的适用场景说明。 */
  whenToUse?: string;
  /** 参数提示文案，展示在技能入口上。 */
  argumentHint?: string;
  /** 具名参数声明；渲染时按声明顺序把位置参数填进 `$name`。 */
  arguments?: string[];
  /** 用户能否用斜杠命令直接调用；`false` 表示只能由模型或宿主触发。 */
  userInvocable?: boolean;
  context?: string;
  agent?: string;
  /** 激活期间切换模型；宿主把它折叠成实际 provider/model。 */
  model?: string;
  /** 激活期间切换推理档位。 */
  effort?: string;
  /** 从 frontmatter 载入的路径模式；仓库内暂无消费者。 */
  paths?: string[];
  /** 动态上下文（```! 代码块与行内 !`命令`）使用的 shell。 */
  shell?: "bash" | "powershell";
  hooks?: unknown;
  /** `true` 表示用户可显式调用，但模型不得自动激活（`assertSkillInvocable` 拒绝）。 */
  disableModelInvocation?: boolean;
  /** `inject`：展开进主会话；`subagent`：另起隔离会话。 */
  execution: "inject" | "subagent";
  /** `tool_commit`：必需工具全部成功后立即结束，不再等模型输出收尾。 */
  completion?: "model_response" | "tool_commit";
  /** 技能正文，未渲染的原始文本。 */
  instructions: string;
  enabled: boolean;
  /** 概览类技能：只作目录展示，不允许被调用。 */
  isOverview?: boolean;
  version: number;
  /** 文件级校验值，供能上传 provider 技能的宿主判断是否需要重传。 */
  md5?: string;
  /** 技能包根目录（宿主文件系统路径）；渲染时替换 `${CLAUDE_SKILL_DIR}`，也用于解析相对资源路径。 */
  rootDir?: string;
  files?: string[];
  /** 包内资源清单，按 scripts/references/assets 分类。 */
  resources?: SkillResources;
}

/** 技能包内声明的资源路径，均为相对技能根目录的路径。 */
export interface SkillResources {
  scripts: string[];
  references: string[];
  assets: string[];
}

/** 技能来源。生产实现读技能库，测试用内存实现。 */
export interface SkillSource {
  /** 按名字取技能；不存在返回 `undefined`（调用方据此回 `Skill not found`）。 */
  find(name: string): Skill | undefined;
  /** 只含启用中的技能，喂给 system prompt 的技能索引；在会话创建时定型。 */
  index(): { name: string; description: string }[];
  /** 全部技能（含禁用与概览），供路由过滤使用。 */
  all?(): Skill[];
  /** 读一个已声明的包内资源；未声明或不存在返回 `undefined`。 */
  readResource?(name: string, path: string): Promise<SkillResourceRead | undefined>;
}

/** 一次成功的资源读取。 */
export interface SkillResourceRead {
  skill: string;
  path: string;
  content: string;
}

/**
 * 构造 `invoke_skill` 元工具——所有创作能力的唯一入口，两种执行模式：
 *
 * inject：技能指令不放进工具结果，而是排进队列、由会话循环在工具结果消息之后 flush；
 *   这样 assistant/tool 消息次序合法，且尾部之前的前缀不变（缓存命中）。
 *
 * subagent：技能在独立子会话里跑，自带上下文，只把最终文本带回来；主会话看不到技能的
 *   工作消息，前缀同样稳定。
 *
 * 失败语义：技能不存在或未启用返回纯文本错误；调用栈成环、超过 4 层、同一轮已有待注入
 * 技能，都返回带 `code` 的错误对象，让模型读懂原因后再决定下一步。
 * 技能声明的工具名不在注册表里时 `assertSkillToolContract` 抛错，最终由注册表转成
 * `{ error }` 工具结果。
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

      // 一轮只允许一次 inject 激活。第二次激活会静默覆盖第一个技能的工具策略
      // （激活选项取后者），但两套指令会同时 flush 进同一轮——模型于是按两份互相
      // 矛盾的契约行事。这里直接拒绝，强制串行执行。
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

/**
 * 把技能声明归拢成会话激活选项；技能什么都没声明时返回 `undefined`。
 *
 * 返回 `undefined` 而不是空对象：会话用 `compositeScope` 合并同一轮的多次激活，而它把
 * 「选项里没有 `tools`」理解成「这一段不限工具」——空对象混进去会把别的技能的白名单
 * 整体抹掉。
 */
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

/**
 * 计算技能生效期间的工具可见性策略；技能没有 `allowedTools`/`disallowedTools`/`resources`
 * 时返回 `undefined`，表示沿用会话当前可见性。
 *
 * `always` 里固定加 `invoke_skill`：技能要能继续激活下一层技能，否则一次白名单就把
 * 技能链锁死。带 `resources` 的技能额外放行 `read_skill_resource`，否则它读不到自己
 * 声明的参考资料。
 */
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

/**
 * 校验技能声明的工具名都存在于注册表，且没有被同时允许和禁止。
 *
 * 失败时抛 `invalid_skill_tool_contract:<技能名>: unknown=…; conflicts=…`，错误信息带
 * 全量名单，便于照技能文件修。工具执行路径会把这个抛错转成 `{ error }` 工具结果。
 */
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

/**
 * 构造 `read_skill_resource` 工具：读取技能包里已声明的相对路径资源。
 *
 * 三重把关：当前 workflow route 不允许该技能时按技能策略拒绝（跨阶段的资源同样不该读）；
 * 技能源不支持读取时回纯文本错误；路径没在资源清单里或文件不存在，同样拒绝——即
 * 「只读已声明的资源」，不能借它读技能目录以外的文件。
 */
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
      // 阶段守卫：拦住当前 workflow 阶段读不到的技能资源（例如写小说阶段去读美术风格提示词）。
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

/**
 * 渲染技能包文本，供注入或作为子会话的 system prompt。
 *
 * 段落顺序：`# 技能名` → 工具清单（有 catalog 且策略下还有可见工具时）→ 包上下文
 * （技能根目录 + 资源清单）→ 技能正文。空段直接过滤掉，不留空标题。
 */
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

/**
 * 同步渲染 + 展开动态 shell 上下文。`runShellCommand` 缺省时，所有 shell 占位符会被
 * 替换成「执行已禁用」提示而不是报错——技能文本仍可读，只是少了动态内容。
 */
export async function renderSkillPackageInstructionsAsync(
  skill: Skill,
  argumentsText?: string,
  runShellCommand?: SkillShellCommandRunner,
  toolCatalog?: ToolCatalogEntry[],
): Promise<string> {
  const rendered = renderSkillPackageInstructions(skill, argumentsText, toolCatalog);
  return expandDynamicShellContext(rendered, skill, runShellCommand);
}

/** 执行技能动态上下文命令的宿主入口；命令文本与根目录由技能声明决定。 */
export type SkillShellCommandRunner = (
  command: string,
  context: { skill: string; shell: "bash" | "powershell"; rootDir?: string },
) => Promise<string>;

/**
 * 替换技能正文里的占位符，返回最终指令文本。
 *
 * 替换顺序（后面的步骤能看到前面的结果）：`${CLAUDE_SKILL_DIR}` → `$ARGUMENTS[n]` →
 * `$ARGUMENTS` → `$1`/`$2`… → 具名参数（按 `arguments` 声明顺序对应位置参数）。
 * 被 `\` 转义的 `$` 原样保留，最后统一去掉反斜杠。
 *
 * 正文里一个参数占位符都没有时，把用户参数以 `ARGUMENTS: …` 追加到末尾——否则用户
 * 写的参数会被静默丢掉。
 */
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

/**
 * 按正则替换，但跳过被反斜杠转义的匹配项。
 *
 * 判定只看匹配起点前一个字符，`\\$ARGUMENTS` 这种双反斜杠也会一并跳过——不区分转义
 * 层级，够用即可。
 */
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

/** 把转义的 `\$ARGUMENTS`/`\$1`/`\$name` 还原成字面量 `$…`；渲染末尾统一调用。 */
function unescapeDollarPlaceholders(text: string): string {
  return text.replace(/\\(\$(?:ARGUMENTS(?:\[\d+\])?|\d+|[A-Za-z_][A-Za-z0-9_]*))/g, "$1");
}

/**
 * 把用户给技能写的参数串拆成位置参数：按空白分词，单/双引号内的空白不拆；引号本身
 * 丢弃，不支持转义与嵌套引号。空串返回空数组。
 */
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

/** 转义正则元字符，供具名参数（`$name`）拼正则时使用。 */
function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * 展开技能正文里的两类动态 shell 上下文，需要逐行扫描。
 *
 * 1. 独占一行的 ` ```! ` 围栏：到下一个 ` ``` ` 之间的所有行合成一条命令执行；围栏没
 *    闭合时会一直吃到文本末尾（技能作者的笔误，不另做兜底）；
 * 2. 行内 `` !`命令` ``：要求 `!` 前是行首或空白，避免把普通文本里的感叹号当命令。
 *
 * 两种形态都用命令输出原地替换；缺执行器时替换成禁用提示。
 */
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

/** 逐行处理行内 shell 占位符，按出现顺序依次执行并替换；没有匹配时原样返回该行。 */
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

/**
 * 执行一条技能动态上下文命令。没有执行器（宿主按策略禁用了 shell）时返回
 * `[shell command execution disabled by policy]` 占位，不抛错：模板照常渲染。
 */
async function runSkillCommand(
  command: string,
  context: { skill: string; shell: "bash" | "powershell"; rootDir?: string },
  runShellCommand: SkillShellCommandRunner | undefined,
): Promise<string> {
  if (!runShellCommand) return "[shell command execution disabled by policy]";
  return runShellCommand(command, context);
}

/**
 * 生成 `## Skill Package` 段：技能根目录说明 + 三类资源清单。
 * 没有根目录也没有资源时返回空串，让上层过滤掉这一整段。
 */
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

/**
 * 生成 `## Available Tools` 段：按技能的工具策略过滤 catalog，逐个附上描述与参数
 * JSON Schema，并写明「只允许调用本节列出的工具」。没有 catalog 或过滤后没有可见工具时
 * 返回空串，由上层把整段去掉。
 */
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

/**
 * 判断某工具在给定策略下是否可见。无策略时全可见；有策略时允许集合 = `allowed` ∪
 * `always`，允许集合为空表示不做白名单过滤，`disallowed` 始终优先拒绝。
 *
 * 与 `toolRegistry.ts` 里的同名私有函数是同一套判据的两份实现：一处改必须两处同改，
 * 否则技能看到的工具清单和实际序列化出去的工具会不一致。
 */
function isToolVisible(name: string, policy: ToolVisibilityPolicy | undefined): boolean {
  if (!policy) return true;
  const allowed = new Set([...(policy.allowed ?? []), ...(policy.always ?? [])]);
  const disallowed = new Set(policy.disallowed ?? []);
  if (allowed.size > 0 && !allowed.has(name)) return false;
  return !disallowed.has(name);
}

/** 往段落里追加 `label:` 与资源路径清单；清单为空时不写这一节。 */
function appendResourceList(lines: string[], label: string, files: string[]): void {
  if (files.length === 0) return;
  lines.push(`${label}:`);
  for (const file of files) lines.push(`- ${file}`);
}

/**
 * 把技能指令包成「只对当前任务生效」的注入消息。
 *
 * 消息里的英文标记（`[SKILL INSTRUCTIONS …]`、`[TASK]`）是模型识别边界的协议文本，
 * 保持英文原样，不随注释一起中文化。
 */
export function frameInjection(instructions: string, task: string): string {
  return [
    "[SKILL INSTRUCTIONS — follow for the current task only]",
    instructions.trim(),
    "",
    `[TASK] ${task}`,
  ].join("\n");
}
