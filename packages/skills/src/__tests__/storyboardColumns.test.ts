import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  STORYBOARD_COLUMNS,
  StoryboardRowInputSchema,
  classifyStoryboardHeader,
  projectStoryboardRowAssociatedAssetIds,
} from "@markartland/shared";
import { describe, expect, it } from "vitest";

/**
 * Drift guard: the storyboard-table skill authors a human-readable Markdown
 * table whose headers are defined by the shared STORYBOARD_COLUMNS manifest. The
 * structured shot rows now flow through the `write_storyboard_rows` tool, but the
 * Markdown doc the skill still renders must keep using manifest-recognized
 * headers; if a skill author renames one to something unknown, this test fails
 * first instead of silently producing an inconsistent table.
 *
 * The second half of this file is the structured-output tripwire (D-006 / D-017):
 * the skill must read project state first, fill `sceneAssetId` /
 * `characterBindings` / `propAssetIds` / `blocking` / `continuityState` with real
 * asset ids, declare legal state changes via `allowedChanges` plus a
 * `predecessorStoryboardId` rule, report missing assets as a gap instead of
 * inventing them, and never author the canonical-projected
 * `associatedAssetsIds` list. Its shipped JSON example is parsed through the
 * real shared row schema, so the documented shape cannot drift from the contract.
 */
const SKILL_PATH = new URL("../../library/execution/storyboard-table/SKILL.md", import.meta.url);

function skillSource(): string {
  return readFileSync(fileURLToPath(SKILL_PATH), "utf8");
}

function skillFrontmatter(source: string): string {
  return source.split("---")[1] ?? "";
}

function skillHeaderCells(): string[] {
  const headerLine = skillSource()
    .split("\n")
    .map((line) => line.trim())
    .find((line) => line.startsWith("|") && line.includes("画面描述"));
  if (!headerLine) throw new Error("storyboard-table skill is missing its shot-table header row");
  return headerLine
    .replace(/^\|/, "")
    .replace(/\|$/, "")
    .split("|")
    .map((cell) => cell.trim());
}

/** The ordered `### 执行流程` section — the steps the model actually follows. */
function executionFlow(source: string): string {
  const start = source.indexOf("### 执行流程");
  expect(start, "skill must document its execution flow").toBeGreaterThan(-1);
  const end = source.indexOf("### 示例", start);
  return source.slice(start, end > start ? end : undefined);
}

/** Fenced ```json blocks, in document order. */
function jsonBlocks(source: string): string[] {
  const blocks: string[] = [];
  const pattern = /```json\r?\n([\s\S]*?)```/g;
  let match = pattern.exec(source);
  while (match) {
    blocks.push(match[1]);
    match = pattern.exec(source);
  }
  return blocks;
}

describe("storyboard-table skill header parity", () => {
  it("classifies every documented header to a known column", () => {
    for (const header of skillHeaderCells()) {
      expect(classifyStoryboardHeader(header), `header "${header}" must map to a column`).not.toBe(
        null,
      );
    }
  });

  it("covers every column the parser can extract", () => {
    const documented = new Set(
      skillHeaderCells()
        .map(classifyStoryboardHeader)
        .filter((key): key is NonNullable<typeof key> => key !== null),
    );
    for (const col of STORYBOARD_COLUMNS) {
      expect(documented.has(col.key), `skill table is missing a "${col.key}" column`).toBe(true);
    }
  });

  it("runs structured storyboard writes in an isolated subagent", () => {
    const frontmatter = skillFrontmatter(skillSource());
    expect(frontmatter).toMatch(/^execution: subagent$/m);
    expect(frontmatter).toMatch(/^completion: tool_commit$/m);
    expect(frontmatter).toMatch(
      /^required-tools: \[write_storyboard_rows, write_project_state\]$/m,
    );
  });
});

describe("storyboard-table skill structured-output obligations", () => {
  it("reads project state before any row is authored", () => {
    const source = skillSource();
    expect(skillFrontmatter(source)).toMatch(/^allowed-tools: \[read_project_state, /m);

    const flow = executionFlow(source);
    const readFirst = flow.indexOf("先读取项目状态");
    expect(readFirst, "the flow must open with the read-state step").toBeGreaterThan(-1);
    // Authoring guidance (structured reference fields) comes after the read step.
    expect(flow.indexOf("sceneAssetId")).toBeGreaterThan(readFirst);

    const readStep = flow.slice(readFirst);
    for (const kind of ["script_episode", "assets", "derived_assets", "storyboards"]) {
      expect(readStep, `read step must cover kind ${kind}`).toContain(`kind: "${kind}"`);
    }
    // Real ids/types/aliases and the effective episode binding are the read's purpose.
    expect(readStep).toMatch(/aliases/);
    expect(readStep).toMatch(/effective 分集绑定/);
    expect(readStep).toMatch(/不得作为 ID 使用/);
  });

  it("requires the real-id structured reference fields on every row", () => {
    const source = skillSource();
    for (const field of [
      "sceneAssetId",
      "characterBindings",
      "characterAssetId",
      "effectiveAssetId",
      "effectiveAssetKind",
      "propAssetIds",
      "blocking",
      "continuityState",
    ]) {
      expect(source, `skill must require \`${field}\``).toContain(field);
    }
    expect(source).toMatch(/effectiveAssetKind`?[^\n]{0,10}\*\*每条必填\*\*/);
    expect(source).toMatch(/derived_asset/);
    expect(source).toMatch(/version: 1/);
  });

  it("forbids name-only association and a Markdown-only answer", () => {
    const source = skillSource();
    expect(source).toMatch(/禁止把资产名称[^\n]{0,60}别名[^\n]{0,40}结构化字段/);
    expect(source).toMatch(/禁止填写 `associatedAssetsIds`/);
    expect(source).toMatch(/只输出 Markdown 表[^\n]{0,10}不算完成/);
    expect(source).toMatch(/所有 ID 必须来自第 0 步的读取结果/);
  });

  it("defines legal state changes and the predecessor rule", () => {
    const source = skillSource();
    expect(source).toContain("allowedChanges");
    expect(source).toMatch(/allowedChanges\[\{ field, reason \}\]/);
    expect(source).toMatch(/reason`? 必须写出剧本依据/);
    expect(source).toMatch(/道具凭空出现或消失[^\n]{0,40}非法变化/);
    expect(source).toMatch(/predecessorStoryboardId/);
    expect(source).toMatch(/首镜头、跨场景第一个镜头一律填 `null`/);
    expect(source).toMatch(/禁止编造[^\n]{0,30}禁止填资产 ID 或名称/);
  });

  it("reports missing assets as a gap instead of inventing them", () => {
    const source = skillSource();
    expect(source).toContain("reference_unavailable");
    expect(source).toMatch(/报告 gap/);
    expect(source).toMatch(/ambiguous_identity/);
    expect(source).toMatch(/不生成、不补建更不要求生成任何资产/);
  });

  it("ships a minimal JSON row example the shared row schema accepts", () => {
    const block = jsonBlocks(skillSource()).find((candidate) => candidate.includes("sceneAssetId"));
    expect(block, "skill must ship a JSON row example").toBeDefined();
    const example = block as string;

    // The projected list is the skill's to receive, never to author.
    expect(example).not.toContain("associatedAssetsIds");
    expect(example).not.toContain("associateAssetsIds");
    for (const key of [
      "scriptEpisodeId",
      "sceneAssetId",
      "characterBindings",
      "effectiveAssetKind",
      "propAssetIds",
      "blocking",
      "continuityState",
      "predecessorStoryboardId",
      "allowedChanges",
    ]) {
      expect(example, `example must demonstrate \`${key}\``).toContain(key);
    }

    const envelope = JSON.parse(example) as { scriptEpisodeId?: unknown; rows?: unknown };
    expect(typeof envelope.scriptEpisodeId).toBe("string");
    expect(Array.isArray(envelope.rows)).toBe(true);
    const rows = envelope.rows as unknown[];
    expect(rows.length).toBeGreaterThan(0);

    const row = StoryboardRowInputSchema.parse(rows[0]);
    expect(row.sceneAssetId).toBeTruthy();
    expect(row.propAssetIds.length).toBeGreaterThan(0);
    expect(row.blocking).toBeDefined();
    expect(row.continuityState).toBeDefined();
    expect(row.characterBindings.length).toBeGreaterThanOrEqual(2);
    expect(row.characterBindings.every((binding) => binding.effectiveAssetKind)).toBe(true);
    // Both binding kinds must be demonstrated: base asset and derived variant.
    expect(
      [...new Set(row.characterBindings.map((binding) => binding.effectiveAssetKind))].sort(),
    ).toEqual(["asset", "derived_asset"]);
    // The parsed row carries the canonical projection, so the example's ids are complete.
    expect(row.associatedAssetsIds).toEqual(
      projectStoryboardRowAssociatedAssetIds({
        sceneAssetId: row.sceneAssetId,
        characterBindings: row.characterBindings,
        propAssetIds: row.propAssetIds,
      }),
    );
  });
});
