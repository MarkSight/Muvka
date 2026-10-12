/**
 * 分镜表技能的源码断言：技能文档里的表头、结构化字段与 JSON 示例不得与共享契约脱节。
 *
 * 用源码文本断言的原因：技能是模型运行时读的 Markdown（storyboard-table/SKILL.md），
 * 没有可直接调用的运行时接口，只能在文本层锁定。前半段要求表头都能被
 * `classifyStoryboardHeader` 归类且覆盖 `STORYBOARD_COLUMNS` 全部列；后半段把技能自带的
 * JSON 示例喂给真实的 `StoryboardRowInputSchema` 解析，示例字段漂移会先在这里失败。
 * 后半段同时锁这些结构化输出义务：先读项目状态、`sceneAssetId`/`characterBindings`/
 * `propAssetIds`/`blocking`/`continuityState` 必须填真实资产 id、状态变更由 `allowedChanges`
 * 加 `predecessorStoryboardId` 规则声明、缺资产报 gap 而不编造、不得自行生成
 * `associatedAssetsIds`（该字段由共享投影产生）。
 * 边界：只保证契约文本不退化，不校验模型是否照做。来源：C-03，
 * 见 docs/backlogs/2026-09-06-unified-creation/test-migration.md。
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  STORYBOARD_COLUMNS,
  StoryboardRowInputSchema,
  classifyStoryboardHeader,
  projectStoryboardRowAssociatedAssetIds,
} from "@markartland/shared";
import { describe, expect, it } from "vitest";

/** 被扫描的技能文件；本测试只读，不改技能库（D-011）。 */
const SKILL_PATH = new URL("../../library/execution/storyboard-table/SKILL.md", import.meta.url);

/** 读技能全文；断言之间共享同一份文本，故不缓存。 */
function skillSource(): string {
  return readFileSync(fileURLToPath(SKILL_PATH), "utf8");
}

/** 取 `---` 之间的 frontmatter 段；没有闭合分隔符时返回空串。 */
function skillFrontmatter(source: string): string {
  return source.split("---")[1] ?? "";
}

/**
 * 解析技能文档里的镜头表表头单元格。
 *
 * 以含「画面描述」的那一行定位表头（技能里还有别的表格），找不到就抛错——表头行被删
 * 属于契约破坏，不能静默跳过。
 */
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

/** `### 执行流程` 一节按顺序的正文，也就是模型实际照着走的步骤。 */
function executionFlow(source: string): string {
  const start = source.indexOf("### 执行流程");
  expect(start, "skill must document its execution flow").toBeGreaterThan(-1);
  const end = source.indexOf("### 示例", start);
  return source.slice(start, end > start ? end : undefined);
}

/** 按文档顺序取出围栏 ```json 块。 */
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
    // 结构化字段的写法要求排在读状态之后，先读后填的次序不能反。
    expect(flow.indexOf("sceneAssetId")).toBeGreaterThan(readFirst);

    const readStep = flow.slice(readFirst);
    for (const kind of ["script_episode", "assets", "derived_assets", "storyboards"]) {
      expect(readStep, `read step must cover kind ${kind}`).toContain(`kind: "${kind}"`);
    }
    // 读状态一步要交代真实 id、类型、别名和生效分集绑定；别名只是提示，不能当 ID 用。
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

  it("resolves the dialogue-duration vs total-duration rule conflict with an explicit priority", () => {
    const source = skillSource();
    // 总时长上限不得再无条件压过台词时长：必须声明优先级与超限时的处置。
    expect(source).toMatch(/台词时长优先于总时长目标/);
    expect(source).toMatch(/duration_over_target/);
    expect(source).not.toMatch(/不得为凑齐剧情而突破目标时长/);
    // 超限处置是合并 / 删减无台词镜头，不是压缩台词镜头。
    expect(source).toMatch(/先合并[^\n]{0,30}无台词/);
  });

  it("keeps informational text out of the video model and routes it to post overlays", () => {
    const source = skillSource();
    expect(source).toMatch(/信息性文字不交给视频模型生成/);
    expect(source).toMatch(/后期叠层/);
    expect(source).toMatch(/屏幕[^\n]{0,40}倒计时[^\n]{0,40}文件内容/);
  });

  it("makes lighting, shotSize, cameraMovement, cameraPosition and axisNote mandatory per row", () => {
    const source = skillSource();
    for (const field of ["lighting", "shotSize", "cameraMovement", "cameraPosition", "axisNote"]) {
      const line = source.split("\n").find((l) => l.includes(`\`${field}\``) && l.includes("必填"));
      expect(line, `skill must mark \`${field}\` as required`).toBeDefined();
    }
    // 其它文本列仍禁光影词；lighting 只允许写在专用字段里。
    expect(source).toMatch(/其它所有列[^\n]{0,20}严禁[^\n]{0,20}光影/);
  });

  it("documents the structured soundEffects shape, category vocabulary and atSec rule", () => {
    const source = skillSource();
    expect(source).toMatch(/soundEffects[^\n]{0,60}\{ text, category, atSec\? \}/);
    for (const category of ["amb.room_tone", "sfx.phone_ui", "sfx.door", "other"]) {
      expect(source, `vocabulary must list ${category}`).toContain(category);
    }
    expect(source).toMatch(/atSec[^\n]{0,80}镜内/);
    expect(source).toMatch(/环境底噪[^\n]{0,80}镜头音效/);
  });

  it("ships a minimal JSON row example the shared row schema accepts", () => {
    const block = jsonBlocks(skillSource()).find((candidate) => candidate.includes("sceneAssetId"));
    expect(block, "skill must ship a JSON row example").toBeDefined();
    const example = block as string;

    // 投影列表是发给技能的输入，技能不得自己写。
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
    // 镜头语言字段示例必须齐全，缺任一项 schema 会拒收。
    expect(row.shotSize).toBeTruthy();
    expect(row.cameraMovement).toBeTruthy();
    expect(row.lighting.length).toBeGreaterThan(0);
    expect(row.soundEffects.length).toBeGreaterThan(0);
    expect(row.soundEffects.every((e) => e.text && e.category)).toBe(true);
    expect(row.cameraPosition.length).toBeGreaterThan(0);
    expect(row.axisNote.length).toBeGreaterThan(0);
    expect(row.propAssetIds.length).toBeGreaterThan(0);
    expect(row.blocking).toBeDefined();
    expect(row.continuityState).toBeDefined();
    expect(row.characterBindings.length).toBeGreaterThanOrEqual(2);
    expect(row.characterBindings.every((binding) => binding.effectiveAssetKind)).toBe(true);
    // 两种绑定都要示范：基础资产与衍生变体。
    expect(
      [...new Set(row.characterBindings.map((binding) => binding.effectiveAssetKind))].sort(),
    ).toEqual(["asset", "derived_asset"]);
    // 解析后的行带共享投影结果，据此反查示例里的 id 是否给全。
    expect(row.associatedAssetsIds).toEqual(
      projectStoryboardRowAssociatedAssetIds({
        sceneAssetId: row.sceneAssetId,
        characterBindings: row.characterBindings,
        propAssetIds: row.propAssetIds,
      }),
    );
  });
});
