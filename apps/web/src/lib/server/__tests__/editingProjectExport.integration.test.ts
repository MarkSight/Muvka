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
    // two clips, sequential offsets: 0 then 5000ms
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
    rmSync(join(dataDir, "b.mp4")); // self-heal will report this file as gone

    const snapshot = getDeliveryTimeline(db, context, preview.value.timeline.id);
    if (!snapshot.ok) throw new Error(snapshot.message);
    const before = new Set(readdirSync(dataDir));

    const result = buildEditingProject(snapshot.value, createLocalMediaResolver(db));
    expect(result.xml).toBe("");
    expect(result.missing.length).toBeGreaterThan(0);
    const after = new Set(readdirSync(dataDir));
    expect(after).toEqual(before); // no new file was produced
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
    // left in "preview" status — never started/completed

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
    // item a: empty transition -> no <transition> node for it (hard cut)
    // item b: non-empty transition -> a <transition> node exists
    expect(result.xml).toContain("<transition");
    // item b: subtitle -> caption
    expect(result.xml).toContain("<caption>字幕文本</caption>");
    // item b: overlay -> deliberately not mapped, listed as unmapped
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
