import type { ToolCatalogEntry } from "@markartland/agent";
import type { LoadedSkill, SkillDiagnostic } from "./loader.js";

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

export interface SkillContractDiagnostic extends SkillDiagnostic {
  severity: "warning" | "error";
}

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

    // Disabled/reference skills are still parsed so the UI can inspect them,
    // but they are not executable model instructions and therefore may have
    // no runtime tool contract. Active skills must always declare one.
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

function diagnostic(skill: LoadedSkill, code: string, message: string): SkillContractDiagnostic {
  return {
    path: skill.path,
    skillName: skill.name,
    severity: "error",
    code,
    message,
  };
}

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

function obsoleteToolReferences(instructions: string): string[] {
  const references = [...OBSOLETE_TOOL_NAMES].filter((name) =>
    new RegExp(`\\b${escapeRegExp(name)}\\b`).test(instructions),
  );
  for (const match of instructions.matchAll(/\brun_sub_agent_[A-Za-z0-9_]+\b/g)) {
    if (match[0]) references.push(match[0]);
  }
  return references;
}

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

function hasResources(skill: LoadedSkill): boolean {
  return (
    skill.resources.scripts.length > 0 ||
    skill.resources.references.length > 0 ||
    skill.resources.assets.length > 0
  );
}

function uniqueDiagnostics(diagnostics: SkillContractDiagnostic[]): SkillContractDiagnostic[] {
  const seen = new Set<string>();
  return diagnostics.filter((item) => {
    const key = `${item.path}:${item.code}:${item.message}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
