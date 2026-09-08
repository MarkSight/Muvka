import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { FileSkillSource, parseSkillFile } from "../loader.js";

const SAMPLE = `---
name: test-skill
description: A test skill
execution: subagent
---

# Instructions

Do the thing.`;

const STANDARD_SAMPLE = `---
name: standard-skill
description: Extracts text and tables from PDFs. Use when the user mentions PDFs, forms, or document extraction.
license: Apache-2.0
compatibility: Requires Python 3.14+ and uv
allowed-tools: Bash(python *) Read
metadata:
  author: example-org
  version: "1.0"
  markartland.execution: subagent
---

# Instructions

Use scripts/extract.py for extraction.
Read references/forms.md when filling forms.`;

const YAML_SAMPLE = `---
name: yaml-skill
description: "Review PRs: summarize changes, risks, and tests"
when_to_use: Use when the user asks for a PR summary or risk review.
argument-hint: "[pr-number]"
context: fork
agent: Explore
arguments: [issue, branch]
user-invocable: false
allowed-tools: [Read, "Bash(gh *)"]
disallowed-tools: AskUserQuestion
model: opus
effort: high
paths: "apps/web/**, packages/agent/**"
shell: powershell
compatibility: |
  Requires git.
  Requires gh for pull request metadata.
metadata:
  author: example-org
  markartland:
    execution: subagent
disable-model-invocation: true
---

# Instructions

Review the pull request.`;

describe("parseSkillFile", () => {
  it("parses frontmatter and body", () => {
    const skill = parseSkillFile(SAMPLE, "/x/test-skill/SKILL.md");
    expect(skill.name).toBe("test-skill");
    expect(skill.execution).toBe("subagent");
    expect(skill.enabled).toBe(true);
    expect(skill.instructions).toContain("Do the thing.");
    expect(skill.md5).toHaveLength(32);
  });

  it("parses official Agent Skills frontmatter fields", () => {
    const skill = parseSkillFile(STANDARD_SAMPLE, "/x/standard-skill/SKILL.md");
    expect(skill.name).toBe("standard-skill");
    expect(skill.description).toContain("PDFs");
    expect(skill.license).toBe("Apache-2.0");
    expect(skill.compatibility).toBe("Requires Python 3.14+ and uv");
    expect(skill.allowedTools).toEqual(["Bash(python *)", "Read"]);
    expect(skill.metadata).toEqual({
      author: "example-org",
      version: "1.0",
      "markartland.execution": "subagent",
    });
    expect(skill.execution).toBe("subagent");
  });

  it("parses YAML frontmatter with quoted colons, block scalars, and nested maps", () => {
    const skill = parseSkillFile(YAML_SAMPLE, "/x/yaml-skill/SKILL.md");
    expect(skill.description).toBe("Review PRs: summarize changes, risks, and tests");
    expect(skill.whenToUse).toBe("Use when the user asks for a PR summary or risk review.");
    expect(skill.argumentHint).toBe("[pr-number]");
    expect(skill.context).toBe("fork");
    expect(skill.agent).toBe("Explore");
    expect(skill.arguments).toEqual(["issue", "branch"]);
    expect(skill.userInvocable).toBe(false);
    expect(skill.allowedTools).toEqual(["Read", "Bash(gh *)"]);
    expect(skill.disallowedTools).toEqual(["AskUserQuestion"]);
    expect(skill.model).toBe("opus");
    expect(skill.effort).toBe("high");
    expect(skill.paths).toEqual(["apps/web/**", "packages/agent/**"]);
    expect(skill.shell).toBe("powershell");
    expect(skill.compatibility).toBe("Requires git.\nRequires gh for pull request metadata.\n");
    expect(skill.metadata).toEqual({
      author: "example-org",
      markartland: { execution: "subagent" },
    });
    expect(skill.execution).toBe("subagent");
    expect(skill.disableModelInvocation).toBe(true);
  });

  it("parses MarkArtLand workflow metadata without changing legacy metadata", () => {
    const skill = parseSkillFile(
      `---
name: workflow-skill
description: Stage-aware production planning.
allowed-tools: [read_project_state]
markartland:
  stage: production
  roles: [planner, supervisor]
  skillKind: planner
  completion: answer
metadata:
  author: local
  markartland:
    legacy: true
---

# Instructions

Plan the production stage.`,
      "/x/workflow-skill/SKILL.md",
    );

    expect(skill.markartland).toEqual({
      stage: "production",
      roles: ["planner", "supervisor"],
      skillKind: "planner",
      completion: "answer",
    });
    expect(skill.metadata).toEqual({ author: "local", markartland: { legacy: true } });
  });

  it("maps Claude Code fork context to isolated subagent execution", () => {
    const raw = `---
name: fork-skill
description: Run in an isolated context.
context: fork
agent: Explore
---

# Instructions

Explore privately.`;

    const skill = parseSkillFile(raw, "/x/fork-skill/SKILL.md");

    expect(skill.context).toBe("fork");
    expect(skill.agent).toBe("Explore");
    expect(skill.execution).toBe("subagent");
  });

  it("rejects names that do not match the parent directory", () => {
    expect(() => parseSkillFile(SAMPLE, "/x/other-name/SKILL.md")).toThrow(/parent directory/i);
  });

  it("rejects names that violate the Agent Skills naming rules", () => {
    const raw = SAMPLE.replace("test-skill", "bad--skill");
    expect(() => parseSkillFile(raw, "/x/bad--skill/SKILL.md")).toThrow(/name/i);
  });

  it("rejects files without frontmatter", () => {
    expect(() => parseSkillFile("no frontmatter", "/x/SKILL.md")).toThrow();
  });
});

describe("FileSkillSource", () => {
  it("loads skills from directories and supports enable/disable", () => {
    const root = mkdtempSync(join(tmpdir(), "mal-skills-"));
    mkdirSync(join(root, "test-skill"));
    writeFileSync(join(root, "test-skill", "SKILL.md"), SAMPLE);

    const source = new FileSkillSource([root]);
    expect(source.find("test-skill")?.description).toBe("A test skill");
    expect(source.index()).toEqual([{ name: "test-skill", description: "A test skill" }]);

    source.setEnabled("test-skill", false);
    expect(source.find("test-skill")?.enabled).toBe(false);
    expect(source.index()).toEqual([]);
  });

  it("discovers bundled resources for progressive disclosure", () => {
    const root = mkdtempSync(join(tmpdir(), "mal-skills-"));
    const skillDir = join(root, "standard-skill");
    mkdirSync(join(skillDir, "scripts"), { recursive: true });
    mkdirSync(join(skillDir, "references"), { recursive: true });
    mkdirSync(join(skillDir, "assets"), { recursive: true });
    writeFileSync(join(skillDir, "SKILL.md"), STANDARD_SAMPLE);
    writeFileSync(join(skillDir, "scripts", "extract.py"), "print('ok')");
    writeFileSync(join(skillDir, "references", "forms.md"), "# Forms");
    writeFileSync(join(skillDir, "assets", "template.md"), "# Template");

    const source = new FileSkillSource([root]);
    const skill = source.find("standard-skill");

    expect(skill?.rootDir).toBe(skillDir);
    expect(skill?.resources.scripts).toEqual(["scripts/extract.py"]);
    expect(skill?.resources.references).toEqual(["references/forms.md"]);
    expect(skill?.resources.assets).toEqual(["assets/template.md"]);
  });

  it("reads only declared resources and rejects path traversal", async () => {
    const root = mkdtempSync(join(tmpdir(), "mal-skills-"));
    const skillDir = join(root, "standard-skill");
    mkdirSync(join(skillDir, "references"), { recursive: true });
    writeFileSync(join(skillDir, "SKILL.md"), STANDARD_SAMPLE);
    writeFileSync(join(skillDir, "references", "forms.md"), "# Forms");
    writeFileSync(join(skillDir, "hidden.md"), "# Hidden");

    const source = new FileSkillSource([root]);

    await expect(source.readResource("standard-skill", "references/forms.md")).resolves.toEqual({
      skill: "standard-skill",
      path: "references/forms.md",
      content: "# Forms",
    });
    await expect(source.readResource("standard-skill", "hidden.md")).resolves.toBeUndefined();
    await expect(
      source.readResource("standard-skill", "../standard-skill/hidden.md"),
    ).resolves.toBeUndefined();
  });

  it("lets later roots shadow earlier roots by skill name", () => {
    const builtin = mkdtempSync(join(tmpdir(), "mal-builtin-skills-"));
    const user = mkdtempSync(join(tmpdir(), "mal-user-skills-"));
    mkdirSync(join(builtin, "test-skill"));
    mkdirSync(join(user, "test-skill"));
    writeFileSync(join(builtin, "test-skill", "SKILL.md"), SAMPLE);
    writeFileSync(
      join(user, "test-skill", "SKILL.md"),
      SAMPLE.replace("A test skill", "User shadow skill"),
    );

    const source = new FileSkillSource([builtin, user]);

    expect(source.find("test-skill")?.description).toBe("User shadow skill");
  });

  it("discovers nested skill packages under a root", () => {
    const root = mkdtempSync(join(tmpdir(), "mal-skills-"));
    const nested = join(root, "packages", "web", ".claude", "skills", "test-skill");
    mkdirSync(nested, { recursive: true });
    writeFileSync(join(nested, "SKILL.md"), SAMPLE);

    const source = new FileSkillSource([root]);

    expect(source.find("test-skill")?.rootDir).toBe(nested);
  });

  it("keeps scanning child skill packages when a parent directory has an overview SKILL.md", () => {
    const root = mkdtempSync(join(tmpdir(), "mal-skills-"));
    const library = join(root, "workspace-skills");
    const child = join(library, "test-skill");
    mkdirSync(child, { recursive: true });
    writeFileSync(
      join(library, "SKILL.md"),
      "---\nname: workspace-skills\ndescription: Workspace skill library overview\n---\n\n# Overview",
    );
    writeFileSync(join(child, "SKILL.md"), SAMPLE);

    const source = new FileSkillSource([root]);

    expect(source.find("workspace-skills")?.isOverview).toBe(true);
    expect(source.find("test-skill")?.isOverview).toBe(false);
    expect(source.find("test-skill")?.packagePath).toBe("workspace-skills");
    expect(source.index()).toEqual([{ name: "test-skill", description: "A test skill" }]);
  });

  it("excludes skills that opt out of model-driven invocation from the catalog", () => {
    const root = mkdtempSync(join(tmpdir(), "mal-skills-"));
    mkdirSync(join(root, "yaml-skill"));
    writeFileSync(join(root, "yaml-skill", "SKILL.md"), YAML_SAMPLE);

    const source = new FileSkillSource([root]);

    expect(source.find("yaml-skill")?.enabled).toBe(true);
    expect(source.index()).toEqual([]);
  });

  it("appends when_to_use to the model-facing catalog entry", () => {
    const root = mkdtempSync(join(tmpdir(), "mal-skills-"));
    mkdirSync(join(root, "yaml-skill"));
    writeFileSync(
      join(root, "yaml-skill", "SKILL.md"),
      YAML_SAMPLE.replace("disable-model-invocation: true\n", ""),
    );

    const source = new FileSkillSource([root]);

    expect(source.index()).toEqual([
      {
        name: "yaml-skill",
        description:
          "Review PRs: summarize changes, risks, and tests\nUse when the user asks for a PR summary or risk review.",
      },
    ]);
  });

  it("loads the builtin library", () => {
    const source = new FileSkillSource([join(__dirname, "..", "..", "library")]);
    const names = source.all().map((s) => s.name);
    expect(names).toContain("novel-skills");
    expect(names).toContain("execution");
    expect(names).toContain("story-skills");
    expect(names).toContain("art-skills");
    expect(names).toContain("production-skills");
    expect(names).not.toContain("reference-skills");
    expect(names).toContain("novel-story-bible");
    expect(names).toContain("story-skeleton");
    expect(names).toContain("promo-clip-script");
    expect(source.find("promo-clip-script")?.disableModelInvocation).toBe(true);
    expect(names).toContain("promo-clip-plan");
    expect(source.find("promo-clip-plan")?.disableModelInvocation).toBe(true);
    expect(names).toContain("promo-world-bible");
    expect(names).toContain("promo-narrative-strategy");
    expect(source.find("promo-world-bible")?.disableModelInvocation).toBe(true);
    expect(source.find("promo-narrative-strategy")?.disableModelInvocation).toBe(true);
    for (const name of [
      "promo-narrative-worldbuild-epic",
      "promo-narrative-character-spotlight",
      "promo-narrative-mechanic-showcase",
      "promo-narrative-cinematic-teaser",
      "promo-narrative-versus-clash",
      "promo-narrative-card-reveal",
    ]) {
      expect(names).toContain(name);
      expect(source.find(name)?.disableModelInvocation).toBe(true);
      expect(source.find(name)?.markartland?.stages).toEqual(["script"]);
    }
    expect(source.find("story-skeleton")?.packagePath).toBe("execution");
    expect(source.find("story-skeleton")?.relativePath).toBe("execution/story-skeleton");
    expect(source.find("novel-story-bible")?.packagePath).toBe("novel-skills");
    for (const name of [
      "story-skeleton",
      "adaptation-strategy",
      "script-content",
      "director-plan",
    ]) {
      const skill = source.find(name);
      expect(skill?.requiredTools, name).toEqual(["write_project_state"]);
      expect(skill?.completion, name).toBe("tool_commit");
      expect(skill?.execution, name).toBe("subagent");
    }
    expect(source.index().map((s) => s.name)).not.toEqual(
      expect.arrayContaining([
        "reference-skills",
        "execution",
        "story-skills",
        "art-skills",
        "production-skills",
      ]),
    );
    // 当前已跟踪库总数；新增或删除库内容时应同时更新此契约和脚本契约。
    // 模型索引仍是 43：导入组与场景工作流组全部索引隔离（后者靠
    // disable-model-invocation），冻结提示词与前缀缓存逐字节不变。
    expect(names).toHaveLength(221);
    expect(new Set(names).size).toBe(221);
    const modelIndexBeforePromoSkills = 43;
    expect(source.index()).toHaveLength(modelIndexBeforePromoSkills);
    expect(source.index().length).toBe(modelIndexBeforePromoSkills);
    expect(source.diagnostics().filter((diagnostic) => diagnostic.severity === "error")).toEqual(
      [],
    );
  });

  it("loads cosmetically invalid skills leniently and records diagnostics", () => {
    const root = mkdtempSync(join(tmpdir(), "mal-skills-"));
    const mismatchDir = join(root, "directory-name");
    const longName = "this-skill-name-is-longer-than-sixty-four-characters-but-still-loads";
    mkdirSync(mismatchDir, { recursive: true });
    mkdirSync(join(root, longName), { recursive: true });
    writeFileSync(join(mismatchDir, "SKILL.md"), SAMPLE.replace("test-skill", "frontmatter-name"));
    writeFileSync(join(root, longName, "SKILL.md"), SAMPLE.replace("test-skill", longName));

    const source = new FileSkillSource([root]);

    expect(source.find("frontmatter-name")?.rootDir).toBe(mismatchDir);
    expect(source.find(longName)?.description).toBe("A test skill");
    expect(source.diagnostics()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "name_directory_mismatch", severity: "warning" }),
        expect.objectContaining({ code: "name_too_long", severity: "warning" }),
      ]),
    );
  });

  it("skips undisclosable skills and records diagnostics instead of failing reload", () => {
    const root = mkdtempSync(join(tmpdir(), "mal-skills-"));
    const skillDir = join(root, "missing-description");
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(
      join(skillDir, "SKILL.md"),
      "---\nname: missing-description\n---\n\nNo description.",
    );

    const source = new FileSkillSource([root]);

    expect(source.find("missing-description")).toBeUndefined();
    expect(source.diagnostics()).toEqual([
      expect.objectContaining({
        code: "missing_description",
        severity: "error",
        path: join(skillDir, "SKILL.md"),
      }),
    ]);
  });
});

  const STAGED_GROUPS = [
    "media-knowledge",
    "video-pipelines",
    "creative-techniques",
    "engine-conventions",
    "orchestration-patterns",
  ];

  it("导入组全部入库、loader 零 error、且一个都不进模型索引（冻结提示词零变化）", () => {
    const source = new FileSkillSource([join(__dirname, "..", "..", "library")]);
    const all = source.all();
    const imported = all.filter(
      (skill) =>
    );
    // 库存下限：78 知识包 + 12 流水线 + 35 技法 + 6 引擎约定 + 11 编排 = 142
    expect(imported.length).toBeGreaterThanOrEqual(142);
    for (const group of STAGED_GROUPS) {
      expect(all.map((skill) => skill.name)).toContain(group);
    }
    expect(source.diagnostics().filter((diagnostic) => diagnostic.severity === "error")).toEqual(
      [],
    );
    // B2 入索引隔离：模型可见索引里不得出现任何导入技能或导入组概览。
    const indexNames = new Set(source.index().map((skill) => skill.name));
    for (const skill of imported) {
      expect(indexNames.has(skill.name), skill.name).toBe(false);
    }
    for (const group of STAGED_GROUPS) {
      expect(indexNames.has(group)).toBe(false);
    }
  });

  it("知识包显式指名可用（enabled + 索引不可见），staged 工作流/技法包默认禁用", () => {
    const source = new FileSkillSource([join(__dirname, "..", "..", "library")]);
    // B6 正分支：媒体知识包 find 可得且 enabled，仅对模型索引隐藏。
    const knowledge = source.find("ffmpeg");
    expect(knowledge?.enabled).toBe(true);
    expect(knowledge?.disableModelInvocation).toBe(true);
    expect(knowledge?.packagePath).toBe("media-knowledge");
    // B6 负分支：编排包适配前必须禁用。
    for (const name of ["creative-intake"]) {
      expect(source.find(name)?.enabled, name).toBe(false);
    }
    // B6 适配完成正分支：已适配技法/流水线/引擎约定包 enabled + DMI + 契约有效。
    for (const name of [
      "image-gen-usage",
      "image-provider-usage",
      "pipeline-explainer",
      "pipeline-cinematic",
      "pipeline-animation",
      "pipeline-talking-head",
      "ffmpeg-conventions",
      "video-reference-analyst",
    ]) {
      const skill = source.find(name);
      expect(skill?.enabled, name).toBe(true);
      expect(skill?.disableModelInvocation, name).toBe(true);
      expect(skill?.allowedTools?.length, name).toBeGreaterThan(0);
    }
    // 与既有技能名不冲突：核心执行技能仍在原组。
    expect(source.find("storyboard-table")?.packagePath).toBe("execution");
  });
});
