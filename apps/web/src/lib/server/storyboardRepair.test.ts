/** 已有分镜修订的事务与任务回归；只使用临时SQLite，不调用真实模型。 */
import { join } from "node:path";
import {
  assets,
  createDb,
  episodeProductionWorkspaces,
  projects,
  runMigrations,
  scriptEpisodeAssets,
  scriptEpisodes,
  storyboardAssets,
  storyboards,
  users,
  versionSnapshots,
} from "@muvka/db";
import { TaskCenter } from "@muvka/tasks";
import { eq } from "drizzle-orm";
import { describe, expect, it, vi } from "vitest";
import {
  enqueueCreativeDocumentGeneration,
  runCreativeDocumentGeneration,
} from "./creativeDocumentTasks";
import { writeStoryboards } from "./dataObjects/storyboardCommands";
import { collectStoryboardPlanFindings } from "./storyboardPlanFindings";
import { storyboardRepairSource } from "./storyboardRepairContract";
import { createStoryboardRepairState } from "./storyboardRepairState";

const line = "请你现在立刻离开这里不要再回头看我也不要告诉任何人";
function fixture() {
  const db = createDb(":memory:");
  runMigrations(db, join(__dirname, "../../../../../packages/db/drizzle"));
  db.insert(users)
    .values({ id: "u", name: "U", passwordHash: "h", locale: "en", createdAt: 1 })
    .run();
  db.insert(projects)
    .values({ id: "p", userId: "u", name: "P", episodeDurationSec: 30, createdAt: 1, updatedAt: 1 })
    .run();
  db.insert(scriptEpisodes)
    .values({
      id: "ep",
      projectId: "p",
      episode: 1,
      name: "EP1",
      content: line,
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
  db.insert(assets)
    .values({
      id: "a",
      projectId: "p",
      type: "character",
      name: "林岚",
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
  db.insert(scriptEpisodeAssets)
    .values({
      id: "link",
      projectId: "p",
      scriptEpisodeId: "ep",
      assetId: "a",
      assetKind: "asset",
      createdAt: 1,
    })
    .run();
  db.insert(episodeProductionWorkspaces)
    .values([
      {
        id: "plan",
        projectId: "p",
        scriptEpisodeId: "ep",
        kind: "shooting_plan",
        content: "车站对话",
        updatedAt: 1,
      },
      {
        id: "table",
        projectId: "p",
        scriptEpisodeId: "ep",
        kind: "storyboard_table",
        content: "旧表",
        updatedAt: 1,
      },
    ])
    .run();
  db.insert(storyboards)
    .values({
      id: "s",
      projectId: "p",
      scriptEpisodeId: "ep",
      episode: 1,
      sceneNo: 1,
      order: 0,
      durationSec: 3,
      visualPrompt: "调查员走进车站",
      videoDesc: {
        shotSize: "medium",
        cameraMovement: "push_in",
        lighting: "窗光",
        cameraPosition: "同高朝向入口",
        visual: "调查员走进车站",
        characterAction: "停步",
        dialogue: [{ characterAssetId: "a", speaker: "林岚", line, kind: "dialogue" }],
      },
      imagePath: "media/kept.png",
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
  db.insert(storyboardAssets)
    .values({
      id: "ref",
      projectId: "p",
      storyboardId: "s",
      assetId: "a",
      assetKind: "asset",
      order: 0,
    })
    .run();
  const center = new TaskCenter(db);
  return { db, center };
}
function candidate(sec = 7) {
  return {
    videoDesc: {
      shotSize: "medium",
      cameraMovement: "push_in",
      lighting: "窗光",
      cameraPosition: "同高朝向入口",
      visual: "调查员走进车站",
      characterAction: "停步",
      dialogue: [{ characterAssetId: "a", speaker: "林岚", line, kind: "dialogue" }],
    },
    id: "s",
    sceneNo: 1,
    order: 0,
    durationSec: sec,
    shotSize: "medium",
    cameraMovement: "push_in",
    lighting: "窗光",
    cameraPosition: "同高朝向入口",
    visualPrompt: "调查员走进车站",
    videoDescription: "调查员停步观察入口",
    characterAction: "停步",
    dialogue: [{ characterAssetId: "a", speaker: "林岚", line, kind: "dialogue" }],
  };
}
const context = {
  projectId: "p",
  actor: "agent" as const,
  source: "task" as const,
  operationId: "repair",
};

describe("regression: 已有分镜预警没有进入自动修订（2026-10-20）", () => {
  // 对应 docs/fixlog/2026-10-20-已有分镜自动修订.md。
  it("已有行与旧表不阻止修订入队，重复启动复用活动任务", () => {
    const { db, center } = fixture();
    const input = { target: "storyboard_table" as const, episodeId: "ep", mode: "repair" as const };
    const first = enqueueCreativeDocumentGeneration(db, center, "p", input);
    expect(first.task.payload.mode).toBe("repair");
    expect(first.task.payload.repairSourceFingerprint).toBe(
      storyboardRepairSource(db, "p", "ep").fingerprint,
    );
    expect(enqueueCreativeDocumentGeneration(db, center, "p", input)).toMatchObject({
      reused: true,
      task: { id: first.task.id },
    });
    expect(() =>
      enqueueCreativeDocumentGeneration(db, center, "p", {
        target: "storyboard_table",
        episodeId: "ep",
      }),
    ).toThrow("content_exists");
  });
  it("首稿被拒零副作用，修订通过后保留ID、台词、媒体与旧版本快照", () => {
    const { db } = fixture();
    const source = storyboardRepairSource(db, "p", "ep").fingerprint;
    const old = db.select().from(storyboards).all();
    expect(
      writeStoryboards(db, context, { id: "ep", episode: 1 }, [candidate(3)], false, undefined, {
        sourceFingerprint: source,
      }).ok,
    ).toBe(false);
    expect(db.select().from(storyboards).all()).toEqual(old);
    expect(db.select().from(versionSnapshots).all()).toHaveLength(0);
    const result = writeStoryboards(
      db,
      context,
      { id: "ep", episode: 1 },
      [candidate()],
      false,
      undefined,
      { sourceFingerprint: source },
    );
    expect(result).toMatchObject({ ok: true });
    expect(collectStoryboardPlanFindings(db, "p", "ep")).toEqual([]);
    expect(db.select().from(storyboards).get()).toMatchObject({
      id: "s",
      imagePath: "media/kept.png",
      durationSec: 7,
      videoDesc: { dialogue: [{ line }] },
    });
    expect(db.select().from(storyboardAssets).all()).toHaveLength(1);
    expect(db.select().from(versionSnapshots).all()).toHaveLength(1);
  });
  it.each(["dialogue", "id", "slot", "concurrent"])("%s 破坏保留契约时整批拒绝", (branch) => {
    const { db } = fixture();
    const source = storyboardRepairSource(db, "p", "ep").fingerprint;
    let rows: Record<string, unknown>[] = [candidate()];
    if (branch === "dialogue")
      rows = [{ ...candidate(), videoDesc: { ...candidate().videoDesc, dialogue: [] } }];
    if (branch === "id") rows = [{ ...candidate(), id: "new" }];
    if (branch === "slot") rows = [candidate(), { ...candidate(), id: undefined }];
    if (branch === "concurrent")
      db.update(storyboards)
        .set({ subtitle: "人工修改", updatedAt: 2 })
        .where(eq(storyboards.id, "s"))
        .run();
    const before = db.select().from(storyboards).all();
    expect(
      writeStoryboards(db, context, { id: "ep", episode: 1 }, rows, false, undefined, {
        sourceFingerprint: source,
      }).ok,
    ).toBe(false);
    expect(db.select().from(storyboards).all()).toEqual(before);
    expect(db.select().from(versionSnapshots).all()).toHaveLength(0);
  });
  it("已有旧行和旧文档不能让未写入的技能谎报成功", async () => {
    const { db, center } = fixture();
    const { task } = enqueueCreativeDocumentGeneration(db, center, "p", {
      target: "storyboard_table",
      episodeId: "ep",
      mode: "repair",
    });
    const run = vi.fn(async () => "已修好");
    await expect(
      runCreativeDocumentGeneration(db, task, new AbortController().signal, run),
    ).rejects.toThrow("generated_content_missing");
    expect(run).toHaveBeenCalledOnce();
    expect(collectStoryboardPlanFindings(db, "p", "ep").map((x) => x.code)).toContain(
      "dialogue_overflow",
    );
  });
  it("受守卫状态先拒绝旧表假完成，修订成功才允许人读表，取消不写入", async () => {
    const { db } = fixture();
    const source = storyboardRepairSource(db, "p", "ep").fingerprint;
    const base = { read: vi.fn(async () => ({})), write: vi.fn(async () => ({ ok: true })) };
    const state = createStoryboardRepairState(db, "p", "ep", source, base);
    expect(
      await state.write(
        "episode_production_workspace",
        { scriptEpisodeId: "ep", kind: "storyboard_table", content: "假完成" },
        "upsert",
      ),
    ).toHaveProperty("error");
    expect(
      await state.write("storyboards", { scriptEpisodeId: "ep", rows: [candidate(3)] }, "upsert"),
    ).toHaveProperty("error");
    expect(
      await state.write("storyboards", { scriptEpisodeId: "ep", rows: [candidate()] }, "upsert"),
    ).toMatchObject({ ok: true });
    expect(
      await state.write("storyboards", { scriptEpisodeId: "ep", rows: [candidate()] }, "upsert"),
    ).toHaveProperty("error");
    expect(
      await state.write(
        "episode_production_workspace",
        { scriptEpisodeId: "ep", kind: "storyboard_table", content: "7s" },
        "upsert",
      ),
    ).toMatchObject({ ok: true });
    expect(base.write).toHaveBeenCalledOnce();
  });
});

describe("修订取消、恢复与正面分支", () => {
  it("排队后人工修改源版本时拒绝调用模型", async () => {
    const { db, center } = fixture();
    const { task } = enqueueCreativeDocumentGeneration(db, center, "p", {
      target: "storyboard_table",
      episodeId: "ep",
      mode: "repair",
    });
    db.update(storyboards).set({ subtitle: "人工改动" }).where(eq(storyboards.id, "s")).run();
    const run = vi.fn();
    await expect(
      runCreativeDocumentGeneration(db, task, new AbortController().signal, run),
    ).rejects.toThrow("version_conflict");
    expect(run).not.toHaveBeenCalled();
  });
  it("任务取消不启动技能且保留旧分镜", async () => {
    const { db, center } = fixture();
    const { task } = enqueueCreativeDocumentGeneration(db, center, "p", {
      target: "storyboard_table",
      episodeId: "ep",
      mode: "repair",
    });
    const controller = new AbortController();
    controller.abort();
    const run = vi.fn();
    await expect(runCreativeDocumentGeneration(db, task, controller.signal, run)).rejects.toThrow();
    expect(run).not.toHaveBeenCalled();
    expect(db.select().from(storyboards).get()?.durationSec).toBe(3);
  });
  it("已合格旧集不重复调用模型", async () => {
    const { db, center } = fixture();
    const source = storyboardRepairSource(db, "p", "ep").fingerprint;
    expect(
      writeStoryboards(db, context, { id: "ep", episode: 1 }, [candidate()], false, undefined, {
        sourceFingerprint: source,
      }).ok,
    ).toBe(true);
    const { task } = enqueueCreativeDocumentGeneration(db, center, "p", {
      target: "storyboard_table",
      episodeId: "ep",
      mode: "repair",
    });
    const run = vi.fn();
    await runCreativeDocumentGeneration(db, task, new AbortController().signal, run);
    expect(run).not.toHaveBeenCalled();
  });
  it("保留完整对白的拆镜可通过，旧媒体仍在原ID", () => {
    const { db } = fixture();
    const source = storyboardRepairSource(db, "p", "ep").fingerprint;
    const first = candidate(4);
    const second = {
      ...candidate(4),
      id: undefined,
      order: 1,
      characterBindings: [{ characterAssetId: "a", effectiveAssetKind: "asset", stateNote: "" }],
      associatedAssetsIds: ["a"],
    };
    first.videoDesc.dialogue[0]!.line = line.slice(0, 13);
    second.videoDesc = {
      ...second.videoDesc,
      dialogue: [{ ...second.videoDesc.dialogue[0]!, line: line.slice(13) }],
    };
    const result = writeStoryboards(
      db,
      context,
      { id: "ep", episode: 1 },
      [first, second],
      false,
      undefined,
      { sourceFingerprint: source },
    );
    expect(result.ok ? "ok" : JSON.stringify(result)).toBe("ok");
    expect(db.select().from(storyboards).all()).toHaveLength(2);
    expect(collectStoryboardPlanFindings(db, "p", "ep")).toEqual([]);
  });
  it("不允许清空原有有效引用或跨集写入", async () => {
    const { db } = fixture();
    const source = storyboardRepairSource(db, "p", "ep").fingerprint;
    expect(
      writeStoryboards(
        db,
        context,
        { id: "ep", episode: 1 },
        [{ ...candidate(), associatedAssetsIds: [] }],
        false,
        undefined,
        { sourceFingerprint: source },
      ).ok,
    ).toBe(false);
    const state = createStoryboardRepairState(db, "p", "ep", source, {
      read: vi.fn(),
      write: vi.fn(),
    });
    expect(
      await state.write("storyboards", { scriptEpisodeId: "other", rows: [candidate()] }, "upsert"),
    ).toHaveProperty("error");
  });
});

it("修订读取直接携带原引用，遗漏反馈精确到镜头和资产", async () => {
  const { db } = fixture();
  const source = storyboardRepairSource(db, "p", "ep").fingerprint;
  const state = createStoryboardRepairState(db, "p", "ep", source, {
    read: vi.fn(async () => []),
    write: vi.fn(),
  });
  expect(await state.read("storyboards", { scriptEpisodeId: "ep" })).toMatchObject({
    storyboardAssets: [{ storyboardId: "s", assetId: "a", assetKind: "asset" }],
  });
  const result = await state.write(
    "storyboards",
    { scriptEpisodeId: "ep", rows: [{ ...candidate(), associatedAssetsIds: [] }] },
    "upsert",
  );
  expect(result).toMatchObject({ error: "invalid_relation" });
  expect((result as { message: string }).message).toContain("shot s");
  expect((result as { message: string }).message).toContain("asset:a");
});
