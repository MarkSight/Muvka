import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDb, mediaCandidates, runMigrations } from "@muvka/db";
import { newId, now } from "@muvka/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { DeliveryTimelineItem, DeliveryTimelineSnapshot } from "./deliveryTimeline";
import {
  type MediaResolver,
  assertEditingProjectWritable,
  buildEditingProject,
  createLocalMediaResolver,
} from "./editingProjectExport";

/**
 * 手写的良构检查：按设计 D-014 不引入 XML 解析器依赖（仓库本来没有，设计也禁止新增）。
 * 检查每个开标签都有正确嵌套的闭标签。
 */
function assertWellFormedXml(xml: string): void {
  const withoutProlog = xml.replace(/<\?xml[^?]*\?>/g, "").replace(/<!DOCTYPE[^>]*>/g, "");
  const tagPattern = /<\/?([a-zA-Z][\w-]*)\b[^>]*?(\/)?>/g;
  const stack: string[] = [];
  let match: RegExpExecArray | null;
  // biome-ignore lint/suspicious/noAssignInExpressions: standard regex exec loop
  while ((match = tagPattern.exec(withoutProlog)) !== null) {
    const [full, name, selfClosing] = match;
    if (!name || selfClosing) continue;
    if (full.startsWith("</")) {
      const top = stack.pop();
      if (top !== name) {
        throw new Error(`XML not well-formed: expected closing </${top}>, got </${name}>`);
      }
    } else {
      stack.push(name);
    }
  }
  if (stack.length > 0) {
    throw new Error(`XML not well-formed: unclosed tags [${stack.join(", ")}]`);
  }
}

function makeItem(overrides: Partial<DeliveryTimelineItem> = {}): DeliveryTimelineItem {
  return {
    id: "item-1",
    projectId: "proj-1",
    timelineId: "tl-1",
    scriptEpisodeId: "ep-1",
    videoTrackId: "track-1",
    selectedCompositeId: "composite-1",
    order: 0,
    episodeOrder: 0,
    clipOrder: 0,
    inMs: 0,
    outMs: 5000,
    transition: {},
    audio: {},
    subtitle: {},
    overlay: {},
    gateRunIds: [],
    createdAt: 0,
    ...overrides,
  } as DeliveryTimelineItem;
}

function makeSnapshot(items: DeliveryTimelineItem[]): DeliveryTimelineSnapshot {
  return {
    timeline: {
      id: "tl-1",
      projectId: "proj-1",
      timelineKey: "main",
      sourceFingerprint: "fp",
      aspectRatio: "16:9",
      locale: "zh",
      status: "succeeded",
      taskId: null,
      outputCandidateId: null,
      errorCode: null,
      createdAt: 0,
      updatedAt: 0,
      startedAt: 0,
      completedAt: 0,
    },
    items,
    effectiveStatus: "succeeded",
    stale: false,
    staleReason: null,
  } as DeliveryTimelineSnapshot;
}

const alwaysOk: MediaResolver = (item) => ({
  ok: true,
  filePath: `/objects/${item.selectedCompositeId}.mp4`,
});

describe("buildEditingProject (C-1)", () => {
  it("C-D4: empty transition produces a hard cut with no transition node", () => {
    const snapshot = makeSnapshot([makeItem({ transition: {} })]);
    const result = buildEditingProject(snapshot, alwaysOk);
    expect(result.missing).toHaveLength(0);
    expect(result.xml).not.toContain("<transition");
    assertWellFormedXml(result.xml);
  });

  it("C-D4: non-empty transition emits a transition node", () => {
    const snapshot = makeSnapshot([
      makeItem({ id: "a", order: 0, clipOrder: 0 }),
      makeItem({ id: "b", order: 1, clipOrder: 1, transition: { kind: "cross_dissolve" } }),
    ]);
    const result = buildEditingProject(snapshot, alwaysOk);
    expect(result.xml).toContain('<transition name="cross_dissolve"');
    assertWellFormedXml(result.xml);
  });

  it("C-D5: non-empty subtitle maps to a caption entry", () => {
    const snapshot = makeSnapshot([makeItem({ subtitle: { text: "你好" } })]);
    const result = buildEditingProject(snapshot, alwaysOk);
    expect(result.xml).toContain("<text-style>你好</text-style>");
    assertWellFormedXml(result.xml);
  });

  it("C-D6: non-empty overlay is deliberately not mapped and is listed as unmapped", () => {
    const snapshot = makeSnapshot([makeItem({ overlay: { title: "GAME NAME" } })]);
    const result = buildEditingProject(snapshot, alwaysOk);
    expect(result.xml).not.toContain("GAME NAME");
    expect(result.unmapped).toEqual([{ itemId: "item-1", field: "overlay" }]);
    assertWellFormedXml(result.xml);
  });

  it("preserves portrait framing, a nonzero source trim and an escaped media URL", () => {
    const snapshot = makeSnapshot([makeItem({ inMs: 1500, outMs: 3500 })]);
    snapshot.timeline.aspectRatio = "9:16";
    const result = buildEditingProject(snapshot, () => ({
      ok: true,
      filePath: "/media/My shot#1.mp4",
    }));
    expect(result.xml).toContain('width="1080" height="1920" frameDuration="1/24s"');
    expect(result.xml).toContain('offset="0/24s" start="36/24s" duration="48/24s"');
    expect(result.xml).toMatch(
      /<media-rep kind="original-media" src="file:\/\/\/[^"]*My%20shot%231\.mp4"/,
    );
  });

  it("produces XML the well-formedness check can parse without error", () => {
    const snapshot = makeSnapshot([
      makeItem({ id: "a", order: 0, clipOrder: 0, subtitle: { text: "line one" } }),
      makeItem({
        id: "b",
        order: 1,
        clipOrder: 1,
        transition: { kind: "dip_to_black" },
        overlay: { cta: true },
      }),
    ]);
    const result = buildEditingProject(snapshot, alwaysOk);
    expect(() => assertWellFormedXml(result.xml)).not.toThrow();
  });

  it("is deterministic: identical input produces byte-identical output across two calls", () => {
    const snapshot = makeSnapshot([
      makeItem({ id: "a", order: 0, clipOrder: 0 }),
      makeItem({ id: "b", order: 1, clipOrder: 1, subtitle: { text: "x" } }),
    ]);
    const first = buildEditingProject(snapshot, alwaysOk);
    const second = buildEditingProject(snapshot, alwaysOk);
    expect(first.xml).toBe(second.xml);
    expect(first).toEqual(second);
  });

  it("C-D3: a timeline whose effectiveStatus isn't 'succeeded' is rejected with no xml", () => {
    const snapshot = { ...makeSnapshot([makeItem()]), effectiveStatus: "running" as const };
    const result = buildEditingProject(snapshot, alwaysOk);
    expect(result.xml).toBe("");
    expect(result.missing).toEqual([{ itemId: "*", reason: "timeline_not_completed" }]);
  });

  it("C-D2: a resolver reporting a missing file rejects the whole export with no xml", () => {
    const snapshot = makeSnapshot([makeItem({ id: "a" }), makeItem({ id: "b" })]);
    const oneMissing: MediaResolver = (item) =>
      item.id === "b" ? { ok: false, reason: "media_file_missing" } : alwaysOk(item);
    const result = buildEditingProject(snapshot, oneMissing);
    expect(result.xml).toBe("");
    expect(result.missing).toEqual([{ itemId: "b", reason: "media_file_missing" }]);
  });
});

describe("assertEditingProjectWritable (D-015 write-guard)", () => {
  it("throws when missing is non-empty", () => {
    expect(() =>
      assertEditingProjectWritable({
        xml: "",
        missing: [{ itemId: "a", reason: "x" }],
        unmapped: [],
      }),
    ).toThrow(/editing_project_export_missing_media/);
  });

  it("does not throw when missing is empty", () => {
    expect(() =>
      assertEditingProjectWritable({ xml: "<fcpxml/>", missing: [], unmapped: [] }),
    ).not.toThrow();
  });
});

describe("createLocalMediaResolver (C-D2, real media_candidates + object store)", () => {
  let dataDir: string;
  let previousDataDir: string | undefined;

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), "muvka-editing-export-test-"));
    previousDataDir = process.env.MUVKA_DATA_DIR;
    process.env.MUVKA_DATA_DIR = dataDir;
  });

  afterEach(() => {
    if (previousDataDir === undefined) delete process.env.MUVKA_DATA_DIR;
    else process.env.MUVKA_DATA_DIR = previousDataDir;
    rmSync(dataDir, { recursive: true, force: true });
  });

  function setUpDb() {
    const db = createDb(":memory:");
    runMigrations(db);
    return db;
  }

  function insertCandidate(
    db: ReturnType<typeof createDb>,
    overrides: Partial<typeof mediaCandidates.$inferInsert> = {},
  ) {
    const id = overrides.id ?? newId("media");
    db.insert(mediaCandidates)
      .values({
        id,
        projectId: "proj-1",
        targetKind: "video_track",
        targetId: "track-1",
        mediaKind: "video",
        filePath: null,
        state: "idle",
        selected: false,
        createdAt: now(),
        ...overrides,
      })
      .run();
    return id;
  }

  it("resolves ok when the candidate is selected and its file exists", () => {
    const db = setUpDb();
    writeFileSync(join(dataDir, "clip.mp4"), "fake-media-bytes");
    const id = insertCandidate(db, { filePath: "clip.mp4", selected: true });
    const resolver = createLocalMediaResolver(db);
    const result = resolver(makeItem({ selectedCompositeId: id }));
    expect(result).toEqual({ ok: true, filePath: join(dataDir, "clip.mp4") });
  });

  it("C-D2: rejects when no candidate row matches selectedCompositeId", () => {
    const db = setUpDb();
    const resolver = createLocalMediaResolver(db);
    const result = resolver(makeItem({ selectedCompositeId: "does-not-exist" }));
    expect(result).toEqual({ ok: false, reason: "media_candidate_not_found" });
  });

  it("C-D2: rejects when the candidate exists but was never selected", () => {
    const db = setUpDb();
    const id = insertCandidate(db, { filePath: "clip.mp4", selected: false });
    const resolver = createLocalMediaResolver(db);
    const result = resolver(makeItem({ selectedCompositeId: id }));
    expect(result).toEqual({ ok: false, reason: "media_candidate_not_selected" });
  });

  it("C-D2: rejects when the stored file has been self-healed away (missing on disk)", () => {
    const db = setUpDb();
    const id = insertCandidate(db, { filePath: "gone.mp4", selected: true });
    const resolver = createLocalMediaResolver(db);
    const result = resolver(makeItem({ selectedCompositeId: id }));
    expect(result).toEqual({ ok: false, reason: "media_file_missing" });
  });
});
