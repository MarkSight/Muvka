/**
 * 交付时间线导出剪辑工程的集成测试：真实数据库与真实文件系统，不 mock 投影层与媒体解析之间的边界。
 *
 * 跨层：`deliveryTimeline` 状态机 / `deliveryGateCommands` → 内存 sqlite（跑真实迁移）→
 * `editingProjectExport` 的投影与 `createLocalMediaResolver` 的媒体解析 → 宿主目录文件系统。
 *
 * 这里刻意不给「投影 → 媒体解析」这一段换替身：媒体文件在导出时消失这条分支只有走真实文件系统
 * 才能验证「整单拒绝且一个字节都不落盘」。所以 `MARKARTLAND_DATA_DIR` 指向每个用例新建的临时目录，
 * `a.mp4`/`b.mp4` 在 `beforeEach` 里写入，`afterEach` 恢复环境变量并删除目录。
 * 数据库用 `:memory:`，导出结果直接读返回值，不落工程文件。
 */
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type MarkArtLandDb,
  createDb,
  mediaCandidates,
  projects,
  runMigrations,
  scriptEpisodes,
  storyboards,
  users,
  videoTracks,
} from "@markartland/db";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  createOrReuseDeliveryGateRun,
  recordDeliveryGateResult,
  setDeliveryGateRunStatus,
} from "../dataObjects/deliveryGateCommands";
import {
  type PreviewDeliveryTimelineInput,
  completeDeliveryTimeline,
  getDeliveryTimeline,
  markDeliveryTimelineRunning,
  previewDeliveryTimeline,
  startDeliveryTimeline,
} from "../deliveryTimeline";
import { buildEditingProject, createLocalMediaResolver } from "../editingProjectExport";

const migrationFolder = join(
  __dirname,
  "..",
  "..",
  "..",
  "..",
  "..",
  "..",
  "packages",
  "db",
  "drizzle",
);
const context = {
  projectId: "p",
  actor: "system" as const,
  source: "task" as const,
  operationId: "editing-project-export-integration",
};

/**
 * 造一条可导出的时间线：两个片段，分别覆盖三条映射分支。
 *
 * 片段 a 转场、字幕、overlay 全为空（硬切）；片段 b 有 `cross_dissolve` 转场、字幕文本和
 * 一个 overlay 标题。每个候选都先跑完 delivery gate（record 结果 → 置 `pass`），
 * 因为 gate 未通过时导出会被上游拒绝，测不到投影逻辑。
 * 时间统一用 1/2 这类整数时间戳，避免用例依赖真实时钟。
 */
function fixture() {
  const db = createDb(":memory:");
  runMigrations(db, migrationFolder);
  db.insert(users)
    .values({ id: "u", name: "Export user", passwordHash: "hash", locale: "zh", createdAt: 1 })
    .run();
  db.insert(projects)
    .values({ id: "p", userId: "u", name: "Export project", createdAt: 1, updatedAt: 1 })
    .run();

  const inputs: PreviewDeliveryTimelineInput["items"] = [];
  for (const source of [
    { suffix: "a", order: 0, transition: {}, subtitle: {}, overlay: {} },
    {
      suffix: "b",
      order: 1,
      transition: { kind: "cross_dissolve" },
      subtitle: { text: "字幕文本" },
      overlay: { title: "GAME LOGO" },
    },
  ] as const) {
    const episodeId = `ep_${source.suffix}`;
    const storyboardId = `sb_${source.suffix}`;
    const trackId = `track_${source.suffix}`;
    const candidateId = `candidate_${source.suffix}`;
    db.insert(scriptEpisodes)
      .values({
        id: episodeId,
        projectId: "p",
        episode: source.order + 1,
        name: episodeId,
        content: "",
        createdAt: 1,
        updatedAt: 1,
      })
      .run();
    db.insert(storyboards)
      .values({
        id: storyboardId,
        projectId: "p",
        scriptEpisodeId: episodeId,
        episode: source.order + 1,
        order: 1,
        createdAt: 1,
        updatedAt: 1,
      })
      .run();
    db.insert(videoTracks)
      .values({
        id: trackId,
        projectId: "p",
        scriptEpisodeId: episodeId,
        storyboardId,
        order: source.order,
        aspectRatio: "16:9",
        selectedCandidateId: candidateId,
        createdAt: 1,
        updatedAt: 1,
      })
      .run();
    db.insert(mediaCandidates)
      .values({
        id: candidateId,
        projectId: "p",
        targetKind: "video_track",
        targetId: trackId,
        mediaKind: "video_composite",
        filePath: `${source.suffix}.mp4`,
        state: "succeeded",
        selected: true,
        selectedAt: 1,
        createdAt: 1,
      })
      .run();
    const gate = createOrReuseDeliveryGateRun(db, context, {
      candidateKind: "media_candidate",
      candidateId,
      policyVersion: "delivery-v1",
      sourceFingerprint: `source-${source.suffix}`,
    });
    if (!gate.ok) throw new Error(gate.message);
    const evidence = recordDeliveryGateResult(db, context, gate.value.id, {
      checkSource: "spec",
      checkId: "editing-project-export-ready",
      status: "pass",
      ruleSource: "integration",
    });
    if (!evidence.ok) throw new Error(evidence.message);
    const passed = setDeliveryGateRunStatus(db, context, gate.value.id, "pass");
    if (!passed.ok) throw new Error(passed.message);
    inputs.push({
      scriptEpisodeId: episodeId,
      videoTrackId: trackId,
      selectedCompositeId: candidateId,
      inMs: 0,
      outMs: 5000,
      transition: source.transition,
      audio: {},
      subtitle: source.subtitle,
      overlay: source.overlay,
      gateRunIds: [gate.value.id],
    });
  }
  return { db, inputs };
}

/**
 * 把时间线按 `preview` → `running` → `succeeded` 推完，并补一行产物候选。
 *
 * 不走 worker：这里要的是「已完成的交付时间线」这个前置状态，跑真实任务会引入队列和
 * 环境依赖。产物候选的 `filePath` 只是占位，测试只读它的 id。
 */
function toSucceeded(db: MarkArtLandDb, timelineId: string, taskId: string) {
  const outputCandidateId = `${timelineId}-output`;
  db.insert(mediaCandidates)
    .values({
      id: outputCandidateId,
      projectId: "p",
      targetKind: "delivery_timeline",
      targetId: timelineId,
      mediaKind: "video_composite",
      filePath: "flattened.mp4",
      state: "succeeded",
      selected: false,
      createdAt: 2,
    })
    .run();
  startDeliveryTimeline(db, context, timelineId, taskId);
  markDeliveryTimelineRunning(db, context, timelineId, taskId);
  const completed = completeDeliveryTimeline(db, context, timelineId, taskId, outputCandidateId);
  if (!completed.ok) throw new Error(completed.message);
}

describe("editing project export integration (E03-F01-002, no mocked boundary between projection and media resolution)", () => {
  let dataDir: string;
  let previousDataDir: string | undefined;

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), "markartland-editing-export-integration-"));
    previousDataDir = process.env.MARKARTLAND_DATA_DIR;
    process.env.MARKARTLAND_DATA_DIR = dataDir;
    writeFileSync(join(dataDir, "a.mp4"), "clip-a-bytes");
    writeFileSync(join(dataDir, "b.mp4"), "clip-b-bytes");
  });

  afterEach(() => {
    if (previousDataDir === undefined) delete process.env.MARKARTLAND_DATA_DIR;
    else process.env.MARKARTLAND_DATA_DIR = previousDataDir;
    rmSync(dataDir, { recursive: true, force: true });
  });

  it("(1) C-D1 正常导出: clip 数、顺序、入出点与 delivery_timeline_items 逐条一致", () => {
    const { db, inputs } = fixture();
    const preview = previewDeliveryTimeline(db, context, {
      timelineKey: "main",
      aspectRatio: "16:9",
      locale: "zh",
      items: inputs,
    });
    if (!preview.ok) throw new Error(preview.message);
    toSucceeded(db, preview.value.timeline.id, "task-1");

    const snapshot = getDeliveryTimeline(db, context, preview.value.timeline.id);
    if (!snapshot.ok) throw new Error(snapshot.message);
    expect(snapshot.value.effectiveStatus).toBe("succeeded");

    const result = buildEditingProject(snapshot.value, createLocalMediaResolver(db));
    expect(result.missing).toHaveLength(0);
    expect(result.xml).toContain('duration="5000/1000s"');
    // 两个片段顺序拼接，第二个片段的起点是第一个的 outMs，即 5000ms；时间值按 FCPXML 的分数秒写
    expect(result.xml.indexOf("clip-0")).toBeLessThan(result.xml.indexOf("clip-1"));
    expect(result.xml).toContain('offset="0/1000s"');
    expect(result.xml).toContain('offset="5000/1000s"');
  });

  it("(2) C-D2 媒体缺失: 拒绝且零文件产出（目标目录无新增文件）", () => {
    const { db, inputs } = fixture();
    const preview = previewDeliveryTimeline(db, context, {
      timelineKey: "missing-media",
      aspectRatio: "16:9",
      locale: "zh",
      items: inputs,
    });
    if (!preview.ok) throw new Error(preview.message);
    toSucceeded(db, preview.value.timeline.id, "task-2");
    rmSync(join(dataDir, "b.mp4")); // 删掉 b.mp4，媒体解析应当按「文件已丢失」上报

    const snapshot = getDeliveryTimeline(db, context, preview.value.timeline.id);
    if (!snapshot.ok) throw new Error(snapshot.message);
    const before = new Set(readdirSync(dataDir));

    const result = buildEditingProject(snapshot.value, createLocalMediaResolver(db));
    expect(result.xml).toBe("");
    expect(result.missing.length).toBeGreaterThan(0);
    const after = new Set(readdirSync(dataDir));
    expect(after).toEqual(before); // 目录里没有新增文件，导出整体被拒绝
  });

  it("(3) C-D3 时间线未完成: 拒绝导出", () => {
    const { db, inputs } = fixture();
    const preview = previewDeliveryTimeline(db, context, {
      timelineKey: "not-ready",
      aspectRatio: "16:9",
      locale: "zh",
      items: inputs,
    });
    if (!preview.ok) throw new Error(preview.message);
    // 一直停在 preview 状态，不推 running/succeeded

    const snapshot = getDeliveryTimeline(db, context, preview.value.timeline.id);
    if (!snapshot.ok) throw new Error(snapshot.message);
    expect(snapshot.value.effectiveStatus).not.toBe("succeeded");

    const result = buildEditingProject(snapshot.value, createLocalMediaResolver(db));
    expect(result.xml).toBe("");
    expect(result.missing).toEqual([{ itemId: "*", reason: "timeline_not_completed" }]);
  });

  it("(4) C-D4/C-D5/C-D6 三条映射分支：硬切、字幕轨、overlay 未映射", () => {
    const { db, inputs } = fixture();
    const preview = previewDeliveryTimeline(db, context, {
      timelineKey: "mapping",
      aspectRatio: "16:9",
      locale: "zh",
      items: inputs,
    });
    if (!preview.ok) throw new Error(preview.message);
    toSucceeded(db, preview.value.timeline.id, "task-4");
    const snapshot = getDeliveryTimeline(db, context, preview.value.timeline.id);
    if (!snapshot.ok) throw new Error(snapshot.message);

    const result = buildEditingProject(snapshot.value, createLocalMediaResolver(db));
    // 片段 a 转场为空，不生成 <transition>，即硬切；片段 b 有转场，应当生成一个 <transition>
    expect(result.xml).toContain("<transition");
    // 片段 b 的字幕映射到 <caption>
    expect(result.xml).toContain("<caption>字幕文本</caption>");
    // 片段 b 的 overlay 刻意不映射，只在 unmapped 里报出来
    expect(result.xml).not.toContain("GAME LOGO");
    expect(result.unmapped).toEqual([{ itemId: expect.any(String), field: "overlay" }]);
  });

  it("(5) 幂等: 同一时间线导出两次产物严格相等", () => {
    const { db, inputs } = fixture();
    const preview = previewDeliveryTimeline(db, context, {
      timelineKey: "idempotent",
      aspectRatio: "16:9",
      locale: "zh",
      items: inputs,
    });
    if (!preview.ok) throw new Error(preview.message);
    toSucceeded(db, preview.value.timeline.id, "task-5");
    const snapshot = getDeliveryTimeline(db, context, preview.value.timeline.id);
    if (!snapshot.ok) throw new Error(snapshot.message);

    const resolver = createLocalMediaResolver(db);
    const first = buildEditingProject(snapshot.value, resolver);
    const second = buildEditingProject(snapshot.value, resolver);
    expect(first).toEqual(second);
  });
});
