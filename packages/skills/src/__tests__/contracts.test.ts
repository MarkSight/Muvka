import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type ToolCatalogEntry,
  ToolRegistry,
  buildCoreTools,
  buildInvokeSkillTool,
  buildReadSkillResourceTool,
  renderSkillPackageInstructions,
} from "@markartland/agent";
import { describe, expect, it } from "vitest";
import {
  FileSkillSource,
  type LoadedSkill,
  builtinLibraryDir,
  validateSkillToolContracts,
} from "../index.js";

const catalog: ToolCatalogEntry[] = [
  {
    name: "read_project_state",
    description: "Read state",
    parameters: { type: "object", properties: { kind: { type: "string" } } },
    executable: true,
  },
  {
    name: "write_project_state",
    description: "Write state",
    parameters: { type: "object", properties: { kind: { type: "string" } } },
    executable: true,
  },
  {
    name: "invoke_skill",
    description: "Invoke skill",
    parameters: { type: "object", properties: { skill_name: { type: "string" } } },
    executable: true,
  },
  {
    name: "read_skill_resource",
    description: "Read resource",
    parameters: { type: "object", properties: { path: { type: "string" } } },
    executable: true,
  },
];

function loaded(overrides: Partial<LoadedSkill> = {}): LoadedSkill {
  return {
    name: "test-skill",
    description: "Test skill",
    execution: "inject",
    instructions: "Call `read_project_state`.",
    allowedTools: ["read_project_state"],
    enabled: true,
    version: 1,
    path: "/skills/test-skill/SKILL.md",
    md5: "x",
    rootDir: "/skills/test-skill",
    resources: { scripts: [], references: [], assets: [] },
    files: [],
    relativePath: "test-skill",
    isOverview: false,
    hasChildSkills: false,
    ...overrides,
  };
}

describe("skill tool contract validation", () => {
  it("reports unknown, conflicting, undeclared, and obsolete tool references", () => {
    const diagnostics = validateSkillToolContracts(
      [
        loaded({
          allowedTools: ["read_project_state", "missing_tool"],
          disallowedTools: ["read_project_state"],
          instructions:
            "Call `write_project_state`, then read_project_state(ids), get_planData(), and run_sub_agent_story().",
        }),
      ],
      catalog,
    );

    expect(diagnostics).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "unknown_allowed_tool", skillName: "test-skill" }),
        expect.objectContaining({ code: "conflicting_tool_policy", skillName: "test-skill" }),
        expect.objectContaining({ code: "undeclared_tool_reference", skillName: "test-skill" }),
        expect.objectContaining({ code: "invalid_tool_call_shape", skillName: "test-skill" }),
        expect.objectContaining({ code: "obsolete_tool_reference", skillName: "test-skill" }),
      ]),
    );
  });

  it("requires an explicit tool declaration and resource access declaration", () => {
    const diagnostics = validateSkillToolContracts(
      [
        loaded({ allowedTools: undefined }),
        loaded({
          name: "resource-skill",
          path: "/skills/resource-skill/SKILL.md",
          rootDir: "/skills/resource-skill",
          relativePath: "resource-skill",
          resources: { scripts: [], references: ["references/guide.md"], assets: [] },
        }),
      ],
      catalog,
    );

    expect(diagnostics).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "missing_allowed_tools", skillName: "test-skill" }),
        expect.objectContaining({
          code: "missing_resource_tool",
          skillName: "resource-skill",
        }),
      ]),
    );
  });

  it("keeps an invalid external skill manageable but excludes it from model invocation", () => {
    const root = mkdtempSync(join(tmpdir(), "mal-contract-skill-"));
    const dir = join(root, "external-skill");
    mkdirSync(dir);
    writeFileSync(
      join(dir, "SKILL.md"),
      [
        "---",
        "name: external-skill",
        "description: Invalid external skill",
        "allowed-tools: [missing_tool]",
        "---",
        "",
        "Call `missing_tool`.",
      ].join("\n"),
    );

    const source = new FileSkillSource([root], { toolCatalog: catalog });

    expect(source.all().map((skill) => skill.name)).toContain("external-skill");
    expect(source.index()).not.toContainEqual(expect.objectContaining({ name: "external-skill" }));
    expect(source.find("external-skill")?.enabled).toBe(false);
    expect(source.diagnostics()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "unknown_allowed_tool",
          skillName: "external-skill",
        }),
      ]),
    );
  });

  it("validates every built-in skill against the production tool catalog", () => {
    const source = new FileSkillSource([builtinLibraryDir()]);
    const registry = new ToolRegistry();
    for (const tool of buildCoreTools()) registry.register(tool);
    registry.register(buildInvokeSkillTool(source, registry));
    registry.register(buildReadSkillResourceTool(source));

    const diagnostics = validateSkillToolContracts(source.all(), registry.catalog());

    expect(diagnostics.filter((item) => item.severity === "error")).toEqual([]);
    for (const item of source.index()) {
      const skill = source.find(item.name);
      expect(skill?.allowedTools?.length, item.name).toBeGreaterThan(0);
      expect(
        renderSkillPackageInstructions(skill!, undefined, registry.catalog()),
        item.name,
      ).toContain("## Available Tools");
    }
  });

  it("golden: derive-assets 的「无需衍生资产」声明与 scriptEpisodeId 写入契约在场（20260702-衍生资产确定性任务入口.md）", () => {
    // 后台任务 worker（apps/web creativeDocumentTasks）以这两条硬契约判定完成：
    // 0 写入时必须出现该声明短语；写入 data 必须携带 scriptEpisodeId 建立本集链接。
    // pack 文字漂移会静默破坏完成判定，这里把它们钉死。
    const source = new FileSkillSource([builtinLibraryDir()]);
    const skill = source.find("derive-assets");
    expect(skill).toBeDefined();
    expect(skill?.instructions).toContain("无需衍生资产");
    expect(skill?.instructions).toContain("scriptEpisodeId: string");
  });

  it("keeps built-in hooks out of runtime skills and overview packages out of model invocation", () => {
    const source = new FileSkillSource([builtinLibraryDir()]);
    const modelFacingNames = new Set(source.index().map((item) => item.name));

    for (const skill of source.all()) {
      expect(skill.hooks, `${skill.name} must not declare runtime hooks`).toBeUndefined();
      if (skill.isOverview) {
        expect(
          modelFacingNames.has(skill.name),
          `${skill.name} overview must not be invocable`,
        ).toBe(false);
      }
    }
  });

  it("requires model-facing built-in skills to declare MarkArtLand workflow metadata", () => {
    const source = new FileSkillSource([builtinLibraryDir()]);

    for (const item of source.index()) {
      const skill = source.find(item.name);
      expect(skill, item.name).toBeDefined();
      expect(
        skill?.markartland,
        `${item.name} must declare markartland workflow metadata`,
      ).toBeDefined();
    }
  });

  it("keeps imported read-only reference packs out of autonomous model invocation", () => {
    const source = new FileSkillSource([builtinLibraryDir()]);
    const modelFacingNames = new Set(source.index().map((item) => item.name));

    for (const skill of source.all()) {
      const readOnly =
        skill.allowedTools?.length === 1 && skill.allowedTools[0] === "read_skill_resource";
      if (!readOnly) continue;

      expect(
        skill.enabled === false || skill.disableModelInvocation === true,
        `${skill.name} is imported read-only material and must be disabled or non-invocable`,
      ).toBe(true);
      expect(
        modelFacingNames.has(skill.name),
        `${skill.name} must not enter model skill index`,
      ).toBe(false);
    }
  });

  it("regression: 状态写入 Skill 不再因双提交诱发重复 Tool Call（20260622-分集剧本重复工具调用.md）", () => {
    const source = new FileSkillSource([builtinLibraryDir()]);
    const legacyCaptureTags = [
      "<storySkeleton",
      "<adaptationStrategy",
      "<scriptItem",
      "<scriptPlan",
      "<storyboardTable",
    ];

    for (const skill of source.all()) {
      if (!skill.allowedTools?.includes("write_project_state")) continue;
      for (const tag of legacyCaptureTags) {
        expect(skill.instructions, `${skill.name} must not dual-commit ${tag}`).not.toContain(tag);
      }
    }
  });
});
