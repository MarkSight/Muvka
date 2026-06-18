# Hybrid Skill Discovery Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Expose category overview and leaf skill metadata together, use overview skills as explicit routers for ambiguous requests, and enforce complete category-to-leaf coverage.

**Architecture:** Add a focused catalog module that derives ownership from the existing directory hierarchy and applies a selectable visibility policy (`hybrid`, `progressive`, or `flat`). Keep `invoke_skill` as the only activation gateway. Convert the five built-in overview files into concise routing skills whose declared child catalogs are validated against the discovered hierarchy.

**Tech Stack:** TypeScript, Vitest, filesystem-based `SKILL.md` packages, Markdown routing catalogs.

---

## File structure

- Create `packages/skills/src/catalog.ts`: hierarchy derivation, visibility policy, overview child-catalog parsing, and validation diagnostics.
- Create `packages/skills/src/__tests__/catalog.integration.test.ts`: built-in end-to-end catalog, activation, and resource-read verification.
- Create `packages/agent/src/__tests__/systemPrompt.test.ts`: model-facing hybrid-routing rules.
- Modify `packages/skills/src/loader.ts`: delegate `index()` to the catalog policy and expose the selected mode.
- Modify `packages/skills/src/index.ts`: export catalog types and helpers.
- Modify `packages/skills/src/__tests__/loader.test.ts`: lock visibility modes and built-in hierarchy invariants.
- Modify the five category `SKILL.md` files: provide complete routing catalogs and remove model-invocation opt-out.
- Modify `packages/agent/src/systemPrompt.ts`: explain direct-leaf and overview-assisted routing.
- Modify `docs/ARCHITECTURE.md`: document the three disclosure levels and mode boundary.
- Modify `CHANGELOG.md`: record the reason, scope, and future migration boundary.

### Task 1: Add catalog visibility policies

**Files:**
- Create: `packages/skills/src/catalog.ts`
- Modify: `packages/skills/src/loader.ts`
- Modify: `packages/skills/src/index.ts`
- Test: `packages/skills/src/__tests__/loader.test.ts`

- [ ] **Step 1: Write failing tests for hybrid, progressive, and flat visibility**

Add synthetic overview and leaf fixtures to `loader.test.ts`:

```ts
const OVERVIEW_SAMPLE = `---
name: workspace-skills
description: Use when the correct workspace task skill is uncertain.
---

# Workspace skills

## Child skill catalog

- \`test-skill\`: Use when a concrete test task must be performed.

## Routing requirement

Do not perform the domain task from this overview.
Call \`invoke_skill\` with the selected leaf skill.`;
```

Replace the existing overview expectation with:

```ts
it("supports hybrid, progressive, and flat catalog visibility", () => {
  const root = mkdtempSync(join(tmpdir(), "mal-skills-"));
  const overview = join(root, "workspace-skills");
  const child = join(overview, "test-skill");
  const orphan = join(root, "orphan-skill");
  mkdirSync(child, { recursive: true });
  mkdirSync(orphan, { recursive: true });
  writeFileSync(join(overview, "SKILL.md"), OVERVIEW_SAMPLE);
  writeFileSync(join(child, "SKILL.md"), SAMPLE);
  writeFileSync(
    join(orphan, "SKILL.md"),
    SAMPLE.replaceAll("test-skill", "orphan-skill"),
  );

  expect(new FileSkillSource([root], { catalogMode: "hybrid" }).index().map((s) => s.name))
    .toEqual(["orphan-skill", "workspace-skills", "test-skill"]);
  expect(new FileSkillSource([root], { catalogMode: "progressive" }).index().map((s) => s.name))
    .toEqual(["orphan-skill", "workspace-skills"]);
  expect(new FileSkillSource([root], { catalogMode: "flat" }).index().map((s) => s.name))
    .toEqual(["orphan-skill", "test-skill"]);
});
```

Retain a separate test proving `disable-model-invocation: true` excludes either overview or leaf
entries in every mode.

- [ ] **Step 2: Run the focused test and verify RED**

Run:

```powershell
.\.codex-bin\pnpm.cmd --filter @markartland/skills test -- loader.test.ts
```

Expected: FAIL because `FileSkillSource` does not accept catalog options and `index()` always
excludes overview skills.

- [ ] **Step 3: Implement the catalog policy module**

Create `catalog.ts` with these public types and functions:

```ts
export type SkillCatalogMode = "hybrid" | "progressive" | "flat";

export interface CatalogSkill {
  name: string;
  description: string;
  whenToUse?: string;
  enabled: boolean;
  disableModelInvocation?: boolean;
  isOverview: boolean;
  relativePath: string;
  packagePath?: string;
}

export interface SkillCatalogEntry {
  name: string;
  description: string;
}

export interface SkillHierarchyGroup<T extends CatalogSkill> {
  overview: T;
  children: T[];
}

export interface SkillHierarchy<T extends CatalogSkill> {
  groups: SkillHierarchyGroup<T>[];
  orphans: T[];
}
```

Implement:

```ts
export function buildSkillHierarchy<T extends CatalogSkill>(skills: T[]): SkillHierarchy<T> {
  const groups = skills
    .filter((skill) => skill.isOverview)
    .map((overview) => ({
      overview,
      children: skills
        .filter((skill) => !skill.isOverview && skill.packagePath === overview.relativePath)
        .sort(compareSkillPath),
    }))
    .sort((a, b) => compareSkillPath(a.overview, b.overview));
  const owned = new Set(groups.flatMap((group) => group.children));
  const orphans = skills
    .filter((skill) => !skill.isOverview && !owned.has(skill))
    .sort(compareSkillPath);

  return { groups, orphans };
}

export function buildSkillCatalog<T extends CatalogSkill>(
  skills: T[],
  mode: SkillCatalogMode,
): SkillCatalogEntry[] {
  const hierarchy = buildSkillHierarchy(skills);
  const eligible = (skill: T) => skill.enabled && !skill.disableModelInvocation;
  const selected =
    mode === "hybrid"
      ? skills.filter(eligible)
      : mode === "progressive"
        ? [
            ...hierarchy.groups.map((group) => group.overview).filter(eligible),
            ...hierarchy.orphans.filter(eligible),
          ]
        : skills.filter((skill) => !skill.isOverview && eligible(skill));

  return selected.sort(compareSkillPath).map((skill) => ({
    name: skill.name,
    description: [skill.description, skill.whenToUse].filter(Boolean).join("\n"),
  }));
}
```

Use one private `compareSkillPath()` based on `relativePath.localeCompare()` so parent categories
sort before descendants without adding a second ordering model.

- [ ] **Step 4: Delegate `FileSkillSource.index()` to the policy**

Change the constructor without breaking existing callers:

```ts
export interface FileSkillSourceOptions {
  catalogMode?: SkillCatalogMode;
}

export class FileSkillSource implements SkillSource {
  private readonly catalogMode: SkillCatalogMode;

  constructor(
    private readonly roots: string[],
    options: FileSkillSourceOptions = {},
  ) {
    this.catalogMode = options.catalogMode ?? "hybrid";
    this.reload();
  }

  index(): { name: string; description: string }[] {
    return buildSkillCatalog(this.all(), this.catalogMode);
  }
}
```

Remove `skillCatalogDescription()` from `loader.ts` after the catalog module owns that behavior.
Export the catalog module from `packages/skills/src/index.ts`.

- [ ] **Step 5: Run focused tests and verify GREEN**

Run:

```powershell
.\.codex-bin\pnpm.cmd --filter @markartland/skills test -- loader.test.ts
```

Expected: PASS, including all three visibility modes and opt-out behavior.

### Task 2: Add hierarchy and overview-contract validation

**Files:**
- Modify: `packages/skills/src/catalog.ts`
- Modify: `packages/skills/src/__tests__/loader.test.ts`

- [ ] **Step 1: Write failing hierarchy validation tests**

Add the expected built-in ownership map:

```ts
const EXPECTED_BUILTIN_CHILDREN = {
  "art-skills": [
    "style-2-d-90s-japanese-anime",
    "style-2-d-chinese-guofeng",
    "style-2-d-flat-design",
    "style-2-d-mature-urban-romance",
    "style-3-d-anime-render",
    "style-3-d-chinese-traditional",
    "style-3-d-clay-stopmotion",
    "style-3-d-guofeng-cyber",
    "style-realpeople-ancient-chinese",
    "style-realpeople-modern-city",
    "style-realpeople-urban-modern",
  ],
  execution: [
    "adaptation-strategy",
    "agent-production-planning",
    "agent-production-supervision",
    "agent-script-planning",
    "agent-script-supervision",
    "derive-assets",
    "director-plan",
    "generate-assets",
    "script-content",
    "story-skeleton",
    "storyboard-gen",
    "storyboard-panel",
    "storyboard-table",
  ],
  "novel-skills": [
    "chapter-event-extraction",
    "novel-adaptation",
    "novel-chapter-outline",
    "novel-chapter-writing",
    "novel-story-bible",
  ],
  "production-skills": [
    "storyboard-prompt-techniques",
    "storyboard-table-techniques",
  ],
  "story-skills": [
    "genre-comedy-humor",
    "genre-coming-of-age",
    "genre-family-warmth",
    "genre-historical-epic",
    "genre-horror-supernatural",
    "genre-hot-blooded-action",
    "genre-mystery-thriller",
    "genre-psychological-drama",
    "genre-scifi-post-apocalypse",
    "genre-sweet-romance-novel",
    "genre-urban-workplace-drama",
    "genre-xianxia-fantasy",
  ],
} as const;
```

Add:

```ts
it("maps every built-in leaf to one complete overview catalog", () => {
  const source = new FileSkillSource([join(__dirname, "..", "..", "library")]);
  const hierarchy = buildSkillHierarchy(source.all());

  expect(Object.fromEntries(
    hierarchy.groups.map((group) => [
      group.overview.name,
      group.children.map((child) => child.name),
    ]),
  )).toEqual(EXPECTED_BUILTIN_CHILDREN);
  expect(hierarchy.orphans).toEqual([]);
  expect(validateOverviewCatalogs(source.all())).toEqual([]);
});
```

Add unit cases for a missing child, unknown declared child, duplicate declaration, missing routing
requirement, and non-invocable child.

- [ ] **Step 2: Run the focused test and verify RED**

Run:

```powershell
.\.codex-bin\pnpm.cmd --filter @markartland/skills test -- loader.test.ts
```

Expected: FAIL because overview catalog parsing and validation do not exist and current overview
bodies do not declare their children.

- [ ] **Step 3: Implement overview child parsing and diagnostics**

Extend `CatalogSkill` with `instructions` and `path`.

Add:

```ts
export interface SkillCatalogDiagnostic {
  path: string;
  skillName: string;
  severity: "error";
  code:
    | "missing_child_catalog"
    | "missing_child"
    | "unknown_child"
    | "duplicate_child"
    | "child_not_model_invocable"
    | "missing_leaf_invocation_rule"
    | "missing_no_direct_execution_rule";
  message: string;
}
```

Parse only the standardized section:

```ts
export function parseOverviewChildNames(instructions: string): string[] {
  const section = instructions.match(
    /(?:^|\n)## Child skill catalog\s*\n([\s\S]*?)(?=\n## |\s*$)/,
  )?.[1];
  if (!section) return [];
  return [...section.matchAll(/^- `([a-z0-9-]+)`:/gm)].map((match) => match[1] ?? "");
}
```

Implement `validateOverviewCatalogs()` by comparing declared names with
`buildSkillHierarchy().groups[].children`. Require these literal contract statements so validation
is deterministic:

```md
Do not perform the domain task from this overview.
Call `invoke_skill` with the selected leaf skill.
```

Do not add these diagnostics automatically to generic user/project skill loading. Call the helper
explicitly for built-in conformance so informal user overview packages remain loadable.

- [ ] **Step 4: Run the focused test and confirm it still fails for the intended reason**

Run the same command.

Expected: implementation compiles; built-in conformance still FAILS with
`missing_child_catalog`, proving Task 3 is required.

### Task 3: Turn the five category overviews into complete routers

**Files:**
- Modify: `packages/skills/library/art-skills/SKILL.md`
- Modify: `packages/skills/library/execution/SKILL.md`
- Modify: `packages/skills/library/novel-skills/SKILL.md`
- Modify: `packages/skills/library/production-skills/SKILL.md`
- Modify: `packages/skills/library/story-skills/SKILL.md`
- Test: `packages/skills/src/__tests__/loader.test.ts`

- [ ] **Step 1: Replace category metadata with trigger-oriented descriptions**

Use these exact descriptions and remove `disable-model-invocation: true` from all five files:

```yaml
# art-skills
description: Use when a visual-style request is broad, ambiguous, or requires choosing among available 2D, 3D, or live-action style skills.

# execution
description: Use when a script or production workflow request spans multiple stages or the correct execution, planning, or supervision skill is uncertain.

# novel-skills
description: Use when developing or adapting prose and the correct story-bible, outline, chapter-writing, event-extraction, or direct-adaptation skill is uncertain.

# production-skills
description: Use when choosing reusable storyboard breakdown or storyboard image-prompt techniques rather than executing a project workflow directly.

# story-skills
description: Use when a request needs genre-specific narrative guidance or the correct genre playbook is uncertain.
```

- [ ] **Step 2: Use one concise routing structure in every overview**

Each file must use:

```md
# <Category title>

Use this overview only to select a leaf skill when the leaf is not already obvious.

## Boundary

<Category-specific inclusion and exclusion boundary.>

## Child skill catalog

- `<leaf-name>`: <positive trigger and nearest-skill distinction>.

## Selection rules

1. <Category-specific precedence rules.>

## Routing requirement

Do not perform the domain task from this overview.
Call `invoke_skill` with the selected leaf skill.
Pass the original task and relevant arguments unchanged.
```

- [ ] **Step 3: Fill `novel-skills` with the exact routing catalog**

```md
- `novel-story-bible`: Use for a new original story's durable world, premise, characters, conflict, plot, and arcs before chapter planning.
- `novel-chapter-outline`: Use after a story bible exists to create or revise chapter titles and key beats across the book.
- `novel-chapter-writing`: Use to draft or revise one chapter from its outline and continuity memory.
- `chapter-event-extraction`: Use to turn existing chapter prose into structured event records for the downstream adaptation pipeline.
- `novel-adaptation`: Use to adapt a short passage directly into comic-drama script form when the full event-to-workspace pipeline is intentionally skipped.
```

Selection precedence:

1. Existing prose to structured records → `chapter-event-extraction`.
2. Existing prose directly to script → `novel-adaptation`.
3. Seed idea to durable canon → `novel-story-bible`.
4. Canon to chapter plan → `novel-chapter-outline`.
5. Chapter plan to prose → `novel-chapter-writing`.

- [ ] **Step 4: Fill `execution` with the exact routing catalog**

```md
- `agent-script-planning`: Use to decide which script-stage workspace should run next; do not use to write that workspace.
- `agent-script-supervision`: Use to review story skeleton, adaptation strategy, or script quality; do not use for initial drafting.
- `story-skeleton`: Use to build the structural story and episode skeleton from chapter events.
- `adaptation-strategy`: Use to decide deletion, merging, conflict intensification, pacing, and duration control after the skeleton.
- `script-content`: Use to write final shootable episode scripts from the skeleton and adaptation strategy.
- `agent-production-planning`: Use to decide which production-stage workspace should run next; do not use to produce the workspace.
- `agent-production-supervision`: Use to review production plans, assets, and storyboard outputs; do not use for initial generation.
- `director-plan`: Use to produce the shooting plan, scene breakdown, and shot strategy.
- `generate-assets`: Use to queue base asset image generation after asset records and prompts exist.
- `derive-assets`: Use to create continuity-preserving variants from existing base assets.
- `storyboard-table`: Use to design detailed shot rows and structured video descriptions from scripts and plans.
- `storyboard-panel`: Use to write keyframe image prompts and queue storyboard image generation from existing rows.
- `storyboard-gen`: Use only to initiate storyboard image generation for existing storyboard records; do not use to design shot rows.
```

Selection precedence must explicitly separate:

- planning versus execution;
- supervision versus creation;
- `storyboard-table` row design;
- `storyboard-panel` prompt preparation;
- `storyboard-gen` image-generation initiation.

- [ ] **Step 5: Fill `production-skills` with the exact routing catalog**

```md
- `storyboard-table-techniques`: Use as reusable shot-breakdown, continuity, field-filling, and transition guidance while another skill creates storyboard rows.
- `storyboard-prompt-techniques`: Use as reusable visual-prompt guidance while another skill creates storyboard keyframe prompts.
```

State that this category contains supporting technique skills, not project-state workflow
executors. Prefer `storyboard-table-techniques` for row structure and
`storyboard-prompt-techniques` for image prompt construction.

- [ ] **Step 6: Fill `story-skills` with all genre routes**

Use one bullet per genre:

```md
- `genre-comedy-humor`: Use for comedy driven by setup, timing, escalation, reversal, and visual or dialogue punchlines.
- `genre-coming-of-age`: Use for youth growth, identity formation, friendship, first choices, and maturation.
- `genre-family-warmth`: Use for family bonds, reconciliation, caregiving, domestic conflict, and emotional healing.
- `genre-historical-epic`: Use for large historical conflict, power, duty, collective stakes, and period-scale spectacle.
- `genre-horror-supernatural`: Use for fear, uncanny events, supernatural threats, suspense, and controlled revelation.
- `genre-hot-blooded-action`: Use for rivalry, team bonds, escalating confrontation, breakthrough, and action momentum.
- `genre-mystery-thriller`: Use for clues, concealment, investigation, deduction, reversals, and suspenseful information control.
- `genre-psychological-drama`: Use for internal conflict, manipulation, moral pressure, unreliable perception, and psychological confrontation.
- `genre-scifi-post-apocalypse`: Use for speculative survival, ruined systems, scarcity, technology, and human choices after collapse.
- `genre-sweet-romance-novel`: Use for romantic attraction, intimacy progression, emotional payoff, and relationship-centered conflict.
- `genre-urban-workplace-drama`: Use for contemporary workplace power, ambition, professional conflict, negotiation, and urban pressure.
- `genre-xianxia-fantasy`: Use for cultivation, sects, supernatural progression, destiny, ancient-fantasy conflict, and transcendent spectacle.
```

Selection rules:

1. Use the project's declared genre when available.
2. Otherwise select the genre that controls the central conflict, not incidental scene content.
3. Invoke multiple genre leaves only when the user explicitly requests a hybrid and each leaf has a
   distinct responsibility.

- [ ] **Step 7: Fill `art-skills` with all visual-style routes**

```md
- `style-2-d-90s-japanese-anime`: Use for nostalgic 1990s hand-drawn animation, cel shading, restrained color, and period-specific visual language.
- `style-2-d-chinese-guofeng`: Use for 2D Chinese-inspired animation with traditional motifs, stylized linework, and contemporary national-style design.
- `style-2-d-flat-design`: Use for simplified 2D shapes, clean silhouettes, graphic color blocks, and minimal depth.
- `style-2-d-mature-urban-romance`: Use for polished 2D adult urban romance with restrained elegance, fashion, and intimate city lighting.
- `style-3-d-anime-render`: Use for stylized 3D characters and environments rendered with animation-oriented proportions and surfaces.
- `style-3-d-chinese-traditional`: Use for 3D traditional Chinese settings, clothing, materials, and historical-fantasy visual language.
- `style-3-d-clay-stopmotion`: Use for tactile clay models, handcrafted surfaces, miniature sets, and stop-motion character.
- `style-3-d-guofeng-cyber`: Use for 3D Chinese-inspired design combined with futuristic technology, neon systems, and cyber environments.
- `style-realpeople-ancient-chinese`: Use for live-action realistic ancient Chinese people, clothing, architecture, and cinematic period lighting.
- `style-realpeople-modern-city`: Use for premium contemporary live-action urban cinematography with detailed production design and broad city storytelling.
- `style-realpeople-urban-modern`: Use for direct modern urban realism with everyday offices, homes, streets, and relationship-focused scenes.
```

Selection rules must distinguish:

1. 2D versus 3D versus live-action realism first.
2. Historical/traditional versus contemporary versus futuristic setting second.
3. For the two modern live-action leaves, choose `style-realpeople-modern-city` for broader
   cinematic production design and `style-realpeople-urban-modern` for everyday direct urban
   realism; if the project already names either style, preserve that exact choice.

- [ ] **Step 8: Run built-in hierarchy tests and verify GREEN**

Run:

```powershell
.\.codex-bin\pnpm.cmd --filter @markartland/skills test -- loader.test.ts
```

Expected:

- 48 built-in skills loaded;
- 48 hybrid catalog entries;
- 5 progressive catalog entries;
- 43 flat catalog entries;
- no hierarchy or overview-contract diagnostics.

### Task 4: Teach the frozen prompt how to use overview routers

**Files:**
- Create: `packages/agent/src/__tests__/systemPrompt.test.ts`
- Modify: `packages/agent/src/systemPrompt.ts`

- [ ] **Step 1: Write a failing system-prompt contract test**

Create:

```ts
import { describe, expect, it } from "vitest";
import { buildSystemPrompt } from "../systemPrompt.js";

describe("buildSystemPrompt skill routing", () => {
  it("explains direct leaf selection and overview-assisted routing", () => {
    const prompt = buildSystemPrompt({
      rolePrompt: "Role",
      basePrompt: "Rules",
      skillsIndex: [
        { name: "novel-skills", description: "Use when the correct novel skill is uncertain." },
        { name: "novel-story-bible", description: "Use for a new story bible." },
      ],
    });

    expect(prompt).toContain("Invoke a leaf skill directly when its description clearly matches");
    expect(prompt).toContain("invoke the narrowest relevant category overview");
    expect(prompt).toContain("invoke the selected leaf skill before performing the domain task");
    expect(prompt).toContain("Do not use category overview instructions as task instructions");
  });
});
```

- [ ] **Step 2: Run the test and verify RED**

Run:

```powershell
.\.codex-bin\pnpm.cmd --filter @markartland/agent test -- systemPrompt.test.ts
```

Expected: FAIL because the current prompt only says to call a matching skill.

- [ ] **Step 3: Add concise hybrid-routing rules**

Replace the two generic skill-use sentences in `buildSystemPrompt()` with:

```ts
"Invoke a leaf skill directly when its description clearly matches the task.",
"When several leaf skills could match or the correct leaf is uncertain, invoke the narrowest relevant category overview.",
"After an overview selects a leaf, invoke the selected leaf skill before performing the domain task.",
"Do not use category overview instructions as task instructions.",
"When activated skill instructions reference bundled relative paths, read them with read_skill_resource only as needed.",
```

Do not include category lists in `systemPrompt.ts`; the catalog remains data-driven.

- [ ] **Step 4: Run agent tests and verify GREEN**

Run:

```powershell
.\.codex-bin\pnpm.cmd --filter @markartland/agent test
```

Expected: all agent tests pass, including the new routing contract.

### Task 5: Add permanent end-to-end discovery and loading verification

**Files:**
- Create: `packages/skills/src/__tests__/catalog.integration.test.ts`

- [ ] **Step 1: Write the end-to-end integration test**

Import `buildInvokeSkillTool`, `buildReadSkillResourceTool`, and `buildSystemPrompt` from the agent
package. Use the real built-in source library.

The test must:

```ts
it("exposes and loads every built-in skill and declared resource", async () => {
  const source = new FileSkillSource([join(__dirname, "..", "..", "library")], {
    catalogMode: "hybrid",
  });
  const catalog = source.index();
  const prompt = buildSystemPrompt({
    rolePrompt: "Role",
    basePrompt: "Rules",
    skillsIndex: catalog,
  });
  const invoke = buildInvokeSkillTool(source);
  const read = buildReadSkillResourceTool(source);

  expect(source.all()).toHaveLength(48);
  expect(catalog).toHaveLength(48);
  expect(source.diagnostics()).toEqual([]);

  for (const entry of catalog) {
    expect(prompt).toContain(`- ${entry.name}: ${entry.description}`);
    const skill = source.find(entry.name);
    expect(skill).toBeDefined();

    let injected = "";
    const result = await invoke.execute(
      { skill_name: entry.name, task: "catalog verification" },
      {
        enqueueInjection: (instructions) => {
          injected = instructions;
        },
        runSubagent: async (instructions) => instructions,
      },
    );

    expect(result).not.toHaveProperty("error");
    if (skill?.execution === "inject") expect(injected).toContain(`# ${entry.name}`);

    for (const resourcePath of [
      ...(skill?.resources.scripts ?? []),
      ...(skill?.resources.references ?? []),
      ...(skill?.resources.assets ?? []),
    ]) {
      await expect(
        read.execute({ skill_name: entry.name, path: resourcePath }, {}),
      ).resolves.not.toHaveProperty("error");
    }
  }
});
```

Add a second test asserting `progressive` returns the five overviews and `flat` returns the 43
leaves. This prevents future policy changes from silently changing the current default.

- [ ] **Step 2: Run the integration test**

Run:

```powershell
.\.codex-bin\pnpm.cmd --filter @markartland/skills test -- catalog.integration.test.ts
```

Expected: PASS with all 48 skills activatable and all declared resources readable.

### Task 6: Document the architecture and migration boundary

**Files:**
- Modify: `docs/ARCHITECTURE.md`
- Modify: `CHANGELOG.md`

- [ ] **Step 1: Update architecture documentation**

Add a `Skill discovery and loading` subsection under `Agent runtime`:

```md
### Skill discovery and loading

Skills use three disclosure levels: lightweight name/description metadata in the frozen system
prompt, `SKILL.md` instructions after `invoke_skill`, and declared package resources only when the
instructions require them.

The current catalog runs in hybrid mode. It exposes category overviews and leaf skills together.
The agent invokes an obvious leaf directly; for broad or ambiguous requests it loads the narrowest
category overview, uses its complete child catalog to select a leaf, and then invokes that leaf
before doing domain work. Overview skills are routers and never replace leaf instructions.

Directory hierarchy defines ownership. Built-in validation requires every leaf to belong to one
nearest overview and requires every overview catalog to list all and only its owned leaves.

Catalog visibility is an isolated policy:

- `hybrid`: overviews and leaves;
- `progressive`: overviews and orphan leaves;
- `flat`: leaves only.

This allows later migration to full progressive discovery without moving skill packages or
changing activation and resource-loading behavior.
```

- [ ] **Step 2: Add the changelog entry**

Under `2026-06-18`, add:

```md
- Added hybrid hierarchical skill discovery: category overviews and leaf skills are both visible to the model, overview skills provide validated ambiguity-routing catalogs, and catalog visibility is isolated so a later switch to overview-first progressive disclosure does not require reorganizing skill packages.
```

- [ ] **Step 3: Check documentation policy**

Run:

```powershell
node --test scripts/repository-policy.test.mjs
```

Expected: PASS. Inspect the diff as well to ensure the new code, skill metadata, and documentation
contain no prohibited external repository, brand, or copyright names.

### Task 7: Full verification and cleanup

**Files:**
- Verify all changed files.

- [ ] **Step 1: Run focused package verification**

```powershell
.\.codex-bin\pnpm.cmd --filter @markartland/skills test
.\.codex-bin\pnpm.cmd --filter @markartland/skills build
.\.codex-bin\pnpm.cmd --filter @markartland/agent test
.\.codex-bin\pnpm.cmd --filter @markartland/agent build
```

Expected: all commands exit 0.

- [ ] **Step 2: Verify source and built skill libraries match**

```powershell
$source = Get-ChildItem 'packages\skills\library' -Recurse -File |
  ForEach-Object { $_.FullName.Substring((Resolve-Path 'packages\skills\library').Path.Length + 1).Replace('\','/') }
$built = Get-ChildItem 'packages\skills\dist\library' -Recurse -File |
  ForEach-Object { $_.FullName.Substring((Resolve-Path 'packages\skills\dist\library').Path.Length + 1).Replace('\','/') }
Compare-Object $source $built
"source=$($source.Count) built=$($built.Count)"
```

Expected: no comparison rows and equal counts.

- [ ] **Step 3: Run repository-level validation proportional to the shared runtime change**

```powershell
.\.codex-bin\pnpm.cmd typecheck
.\.codex-bin\pnpm.cmd test
.\.codex-bin\pnpm.cmd build
```

Expected: all commands exit 0. If an unrelated pre-existing failure occurs, record the exact
command and failure without changing unrelated code.

- [ ] **Step 4: Inspect the final diff**

```powershell
git diff --check
git diff --stat
git status --short
```

Confirm:

- no temporary test scripts remain;
- no unrelated worktree changes were overwritten;
- only catalog logic, routing overviews, tests, architecture documentation, changelog, design, and
  plan files are part of this feature;
- the five overviews contain all 43 leaves exactly once;
- no success claim is made without the fresh verification output.
