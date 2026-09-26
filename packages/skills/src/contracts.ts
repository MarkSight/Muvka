/**
 * 校验 SKILL.md 声明的工具契约，把不合规的技能挡在模型调用之外。
 *
 * 契约来源是 `docs/ARCHITECTURE.md` 的「Skill 和工具契约」：`allowed-tools` 只是权限清单，
 * 不得当成完成条件；`required-tools` 才是完成前必须成功提交的工具。本模块只做静态检查，
 * 运行时的完成判定（`completion=tool_commit`）、轮次与输出预算由 agent 会话负责，这里不涉及。
 *
 * 数据通道：内置技能库与用户/项目技能目录里的 SKILL.md → `loader.ts` 解析 → 本模块校验
 * → `FileSkillSource` 把 error 级诊断对应的技能标为不可调用。
 * 边界：只认工具目录里的名字，不判断工具实现是否正确；工具目录由宿主注入（生产环境是
 * `buildAgentToolRegistry(source).catalog()`），本模块不 import 任何 registry。
 */

import type { ToolCatalogEntry } from "@markartland/agent";
import type { LoadedSkill, SkillDiagnostic } from "./loader.js";

/**
 * 已退役的工具名；这些工具不在工具目录里，但旧技能正文可能仍在引用。
 * 正文命中即报 `obsolete_tool_reference`——出现新退役的工具时往这里补名字。
 */
const OBSOLETE_TOOL_NAMES = new Set([
  "get_planData",
  "get_novel_events",
  "get_novel_text",
  "get_script_content",
  "get_flowData",
  "add_flowData_storyboard",
  "add_deriveAsset",
  "set_planData_storySkeleton",
  "set_planData_adaptationStrategy",
  "insert_script_to_sqlite",
  "deepRetrieve",
]);

/**
 * 工具契约校验的诊断条目。`code` 是稳定标识（如 `unknown_allowed_tool`），
 * 管理界面与测试按它分流；`severity=error` 的技能会被标记为不可调用。
 */
export interface SkillContractDiagnostic extends SkillDiagnostic {
  severity: "warning" | "error";
}

/**
 * 按工具目录逐个技能校验声明的工具；返回诊断列表，不抛错、不改动技能。
 *
 * 前置：`catalog` 是模型可见工具的权威清单。声明了 `disable-model-invocation` 的技能只是
 * 参考材料，不进模型调用，因此允许不声明 `allowed-tools`；其余技能缺声明即报错。
 * 诊断按 `path:code:message` 去重，调用方据此决定是否把技能踢出模型索引。
 */
export function validateSkillToolContracts(
  skills: LoadedSkill[],
  catalog: ToolCatalogEntry[],
): SkillContractDiagnostic[] {
  const diagnostics: SkillContractDiagnostic[] = [];
  const catalogByName = new Map(catalog.map((tool) => [tool.name, tool]));

  for (const skill of skills) {
    const allowed = new Set(skill.allowedTools ?? []);
    const required = new Set(skill.requiredTools ?? []);
    const disallowed = new Set(skill.disallowedTools ?? []);

    // 参考材料型技能（disable-model-invocation）仍会被解析，好让管理界面能看到它，
    // 但它不参与模型调用，也就不需要有运行时工具契约。可调用的技能必须声明权限清单。
    if (allowed.size === 0 && !skill.disableModelInvocation) {
      diagnostics.push(
        diagnostic(skill, "missing_allowed_tools", "Skill must declare allowed-tools"),
      );
    }

    for (const name of allowed) {
      const tool = catalogByName.get(name);
      if (!tool) {
        diagnostics.push(
          diagnostic(skill, "unknown_allowed_tool", `Unknown allowed tool: ${name}`),
        );
        continue;
      }
      if (!tool.executable) {
        diagnostics.push(
          diagnostic(skill, "non_executable_tool", `Tool has no executable handler: ${name}`),
        );
      }
      if (!tool.parameters || Object.keys(tool.parameters).length === 0) {
        // 无参数 schema 的工具（包括 `z.object({})` 生成的空对象）模型看不到可填字段，
        // 与调用约定不符，按同一条错误处理。
        diagnostics.push(
          diagnostic(skill, "empty_tool_schema", `Tool has no parameter schema: ${name}`),
        );
      }
    }

    for (const name of required) {
      if (!allowed.has(name)) {
        diagnostics.push(
          diagnostic(
            skill,
            "required_tool_not_allowed",
            `Required tool must also be allowed: ${name}`,
          ),
        );
      }
      if (!catalogByName.has(name)) {
        diagnostics.push(
          diagnostic(skill, "unknown_required_tool", `Unknown required tool: ${name}`),
        );
      }
    }

    for (const name of disallowed) {
      if (!catalogByName.has(name)) {
        diagnostics.push(
          diagnostic(skill, "unknown_disallowed_tool", `Unknown disallowed tool: ${name}`),
        );
      }
      if (allowed.has(name)) {
        diagnostics.push(
          diagnostic(
            skill,
            "conflicting_tool_policy",
            `Tool is both allowed and disallowed: ${name}`,
          ),
        );
      }
    }

    for (const name of canonicalToolReferences(skill.instructions, catalogByName.keys())) {
      if (!allowed.has(name)) {
        diagnostics.push(
          diagnostic(
            skill,
            "undeclared_tool_reference",
            `Instructions reference undeclared tool: ${name}`,
          ),
        );
      }
    }

    for (const name of invalidCanonicalToolCallReferences(
      skill.instructions,
      catalogByName.keys(),
    )) {
      diagnostics.push(
        diagnostic(
          skill,
          "invalid_tool_call_shape",
          `Tool calls must use one object argument: ${name}`,
        ),
      );
    }

    for (const name of obsoleteToolReferences(skill.instructions)) {
      diagnostics.push(
        diagnostic(
          skill,
          "obsolete_tool_reference",
          `Instructions reference obsolete tool: ${name}`,
        ),
      );
    }

    if (hasResources(skill) && !allowed.has("read_skill_resource")) {
      diagnostics.push(
        diagnostic(
          skill,
          "missing_resource_tool",
          "Skill package has resources but does not declare read_skill_resource",
        ),
      );
    }
  }

  return uniqueDiagnostics(diagnostics);
}

/**
 * 造一条 error 级契约诊断。`code` 由调用处给稳定字面量，`message` 面向管理界面，
 * 两者都会进 `FileSkillSource` 的 diagnostics 列表。
 */
function diagnostic(skill: LoadedSkill, code: string, message: string): SkillContractDiagnostic {
  return {
    path: skill.path,
    skillName: skill.name,
    severity: "error",
    code,
    message,
  };
}

/**
 * 找出正文按规范写法提到的工具名：反引号包裹（`` `tool` ``）或 `tool(` 调用形态。
 * 只扫工具目录里的名字，正文里写目录外的名字不在这里报（历史工具名由
 * {@link obsoleteToolReferences} 单独抓）。
 */
function canonicalToolReferences(instructions: string, toolNames: Iterable<string>): string[] {
  const references: string[] = [];
  for (const name of toolNames) {
    const escaped = escapeRegExp(name);
    if (
      new RegExp(`\`${escaped}\``).test(instructions) ||
      new RegExp(`\\b${escaped}\\s*\\(`).test(instructions)
    ) {
      references.push(name);
    }
  }
  return references;
}

/**
 * 找出正文引用的废弃工具：{@link OBSOLETE_TOOL_NAMES} 里的名字，以及任何
 * `run_sub_agent_*` 形态的调用（该族已退役，只在旧参考文档里还能见到）。
 */
function obsoleteToolReferences(instructions: string): string[] {
  const references = [...OBSOLETE_TOOL_NAMES].filter((name) =>
    new RegExp(`\\b${escapeRegExp(name)}\\b`).test(instructions),
  );
  for (const match of instructions.matchAll(/\brun_sub_agent_[A-Za-z0-9_]+\b/g)) {
    if (match[0]) references.push(match[0]);
  }
  return references;
}

/**
 * 找出调用形态不合规的引用：`tool(` 后第一个非空白字符不是 `{`。
 * 工具调用约定是单个对象参数，位置参数写法会被工具注册表的 schema 校验挡下，
 * 因此在技能契约阶段就报出来。
 */
function invalidCanonicalToolCallReferences(
  instructions: string,
  toolNames: Iterable<string>,
): string[] {
  const references: string[] = [];
  for (const name of toolNames) {
    const escaped = escapeRegExp(name);
    if (new RegExp(`\\b${escaped}\\s*\\(\\s*(?!\\{)`).test(instructions)) {
      references.push(name);
    }
  }
  return references;
}

/** 技能包是否带着随包资源（scripts / references / assets 任一非空）。 */
function hasResources(skill: LoadedSkill): boolean {
  return (
    skill.resources.scripts.length > 0 ||
    skill.resources.references.length > 0 ||
    skill.resources.assets.length > 0
  );
}

/** 按 `path:code:message` 去重，保留先出现的一条；同 code 不同 message 不算重复。 */
function uniqueDiagnostics(diagnostics: SkillContractDiagnostic[]): SkillContractDiagnostic[] {
  const seen = new Set<string>();
  return diagnostics.filter((item) => {
    const key = `${item.path}:${item.code}:${item.message}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** 转义正则元字符，让工具名能安全拼进 `new RegExp`。 */
function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
